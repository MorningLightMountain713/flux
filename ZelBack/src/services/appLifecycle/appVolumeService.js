'use strict';

const config = require('config');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const serviceHelper = require('../serviceHelper');
const dockerService = require('../dockerService');
const messageHelper = require('../messageHelper');
const volumeService = require('../utils/volumeService');
const appRecords = require('../appDatabase/appRecords');
const globalState = require('../utils/globalState');
const folderStates = require('../appMonitoring/folderStates');
const syncthingIgnorePolicy = require('../appSystem/syncthingIgnorePolicy');
const { withHostMutationLock } = require('../utils/hostMutationLock');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const owedRemovals = require('./owedRemovals');
const log = require('../../lib/log');
const { requirePlainMountSources } = require('../utils/plainPaths');

const fluxDirPath = process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux');
const appsFolderPath = process.env.FLUX_APPS_FOLDER || path.join(fluxDirPath, 'ZelApps');
const appsFolder = `${appsFolderPath}/`;

function emitStatus(res, status) {
  // the human text goes to the journal; the object shape is the stream's contract
  log.info(typeof status === 'string' ? status : status.status);
  if (res) messageHelper.writeStatus(res, status);
}

async function createAppVolume(deployComp, res) {
  const { identifier } = deployComp;
  const appId = dockerService.getAppIdentifier(identifier);
  const requiredGb = deployComp.storage;

  // Defensive: the provisioner already skips stateless components. Returning
  // here rather than allocating means a future caller cannot accidentally
  // fallocate a 0G file and hand mke2fs an empty image.
  if (deployComp.isStateless) {
    emitStatus(res, { status: 'Stateless component — no volume required' });
    return;
  }

  emitStatus(res, { status: 'Searching available space...' });

  // The disks an image may be placed on, emptiest first (volumeService decides
  // which disks qualify). Logical resource admission already ran
  // (admissionControl.checkNodeResources, before createAppVolume is reached), so
  // this only picks a disk that physically has room: the first with space for the
  // volume and a small reserve, so the system is never left on a disk with no
  // headroom.
  const reserveGb = config.get('lockedSystemResources.extrahdd');
  const candidates = await volumeService.placementVolumesInGib();
  const useThisVolume = candidates.find((volume) => volume.available >= requiredGb + reserveGb);
  if (!useThisVolume) {
    throw new Error(`Insufficient space for ${identifier}: needs ${requiredGb}GB + ${reserveGb}GB reserve, no usable disk has room (${candidates.map((v) => `${v.mount} ${v.available}GB`).join(', ') || 'no usable disk'})`);
  }

  emitStatus(res, { status: 'Space found' });

  try {
    emitStatus(res, { status: 'Allocating space...' });

    let volumeFile;
    if (useThisVolume.mount === '/') {
      await serviceHelper.runCommand('mkdir', { params: ['-p', `${fluxDirPath}appvolumes`], runAsRoot: true });
      volumeFile = `${fluxDirPath}appvolumes/${appId}FLUXFSVOL`;
    } else {
      volumeFile = `${useThisVolume.mount}/${appId}FLUXFSVOL`;
    }

    // Build the loop-mounted FLUXFSVOL under the node-wide host-mutation lock — the same
    // lock a same-app cancel's teardown holds for its umount + rm -rf of this volume.
    // Without it, a register racing a cancel could mke2fs a volume the teardown is mid
    // rm -rf'ing (byte-level corruption). Re-check condemned/teardown-owed at the top of
    // the locked region: if the cancel won the lock first, abort rather than recreate a
    // volume its teardown already passed (componentProvisioner's pre-create backstop
    // covers the reverse order). These are bounded host ops (seconds) — the same class
    // the teardown holds the lock across — so the lock's no-unbounded-wait rule holds;
    // createAppVolume's only caller is a bare call, so it never nests the lock.
    await withHostMutationLock(async () => {
      if (await appsRuntimeState.isCondemned(identifier) || await owedRemovals.removalOwedFor(deployComp.appName)) {
        throw new Error(`createAppVolume of ${identifier} aborted: a removal/cancel of ${deployComp.appName} arrived before volume creation`);
      }
      // This node's published claim about the folder describes the volume being
      // replaced, and peers rank a seed on it. Withdrawn at the first act that cannot
      // be undone: every abort above leaves the volume and its data as they were.
      if (deployComp.hasSyncthing()) {
        folderStates.recreated(deployComp.syncFolderId);
        globalState.seedMarks.delete(deployComp.syncFolderId);
      }
      // The image's file, its disk and its mount directory are this node's
      // choices, in the resources before the file exists: a later boot mounts the
      // file the resources name and nothing else. The filesystem is stamped with
      // a UUID this node chooses, in the resources once the filesystem carries it,
      // so the boot tells this image from a file left under the same name and
      // an image never formatted from one overwritten. resources that cannot be
      // written fails the install, since nothing later could find the image.
      const volumeFsUuid = crypto.randomUUID();
      const volume = {
        file: volumeFile, disk: useThisVolume.mount, fsUuid: null, mountDir: appsFolder + appId,
      };
      await appRecords.instanceResources().setComponent(deployComp.appName, deployComp.replica ?? null, deployComp.componentKey, 'volume', volume);
      await serviceHelper.runCommand('fallocate', { params: ['-l', `${requiredGb}G`, volumeFile], runAsRoot: true });
      emitStatus(res, { status: 'Space allocated' });

      emitStatus(res, { status: 'Creating filesystem...' });
      await serviceHelper.runCommand('mke2fs', { params: ['-t', 'ext4', '-U', volumeFsUuid, volumeFile], runAsRoot: true });
      await appRecords.instanceResources().setComponent(deployComp.appName, deployComp.replica ?? null, deployComp.componentKey, 'volume', { ...volume, fsUuid: volumeFsUuid });
      // an unfinished restore describes the data on the volume this one replaces
      if (await appsRuntimeState.isRestoreUnfinished(identifier)) await appsRuntimeState.setRestoreUnfinished(identifier, false);
      emitStatus(res, { status: 'Filesystem created' });

      emitStatus(res, { status: 'Making directory...' });
      await serviceHelper.runCommand('mkdir', { params: ['-p', appsFolder + appId], runAsRoot: true });
      emitStatus(res, { status: 'Directory made' });

      // Lock the empty bare mountpoint immutable BEFORE mounting so writes through
      // it while the volume is unmounted (the first-reboot-after-install window,
      // before the boot mount pass remounts) fail with EPERM instead of silently
      // landing on the host filesystem. The mounted volume shadows the flag;
      // uninstall clears it. Defense-in-depth on top of the mount, so a failure
      // (unexpected on ext4/XFS) must never fail the install.
      const chattr = await serviceHelper.runCommand('chattr', { runAsRoot: true, params: ['+i', appsFolder + appId], logError: false });
      if (chattr.error) {
        log.error(`createAppVolume - could not set ${appsFolder + appId} immutable (unexpected on ext4/XFS): ${chattr.error.message}`);
      }

      emitStatus(res, { status: 'Mounting volume...' });
      // The host's namespace: a mount made in FluxOS's own is invisible to the container engine.
      const mounted = await serviceHelper.runCommand('mount', {
        params: ['-o', 'loop', volumeFile, appsFolder + appId], runAsRoot: true, hostMountNamespace: true,
      });
      if (mounted.error) throw mounted.error;
      emitStatus(res, { status: 'Volume mounted' });
    });

    emitStatus(res, { status: 'Making application data directories and files...' });
    const compDir = `${appsFolder}${appId}`;
    log.info(`Creating ${deployComp.mounts.length} mount source(s) for ${appId}`);

    for (const mount of deployComp.mounts) {
      const sourceName = mount.Source.replace(`${compDir}/`, '');
      if (mount.sourceType === 'file') {
        emitStatus(res, { status: `Creating file mount: ${sourceName}...` });
        // eslint-disable-next-line no-await-in-loop
        await runMountStep('touch', { params: [mount.Source], runAsRoot: true });
        emitStatus(res, { status: `File mount created: ${sourceName}` });
      } else {
        emitStatus(res, { status: `Creating directory: ${sourceName}...` });
        // eslint-disable-next-line no-await-in-loop
        await runMountStep('mkdir', { params: ['-p', mount.Source], runAsRoot: true });
        emitStatus(res, { status: `Directory created: ${sourceName}` });
      }
    }
    emitStatus(res, { status: 'Application data directories and files created' });

    emitStatus(res, { status: 'Adjusting permissions...' });
    await serviceHelper.runCommand('chmod', { params: ['777', compDir], runAsRoot: true });
    for (const mount of deployComp.mounts) {
      // eslint-disable-next-line no-await-in-loop
      await applyMountPerms(mount);
    }
    emitStatus(res, { status: 'Permissions adjusted' });

    if (deployComp.sync) {
      emitStatus(res, { status: 'Creating .stfolder for syncthing...' });
      await serviceHelper.runCommand('mkdir', { params: ['-p', `${compDir}/.stfolder`], runAsRoot: true });
      emitStatus(res, { status: '.stfolder created' });

      await writeStignore(deployComp);
      emitStatus(res, { status: '.stignore created' });
    }

    // No @reboot crontab entry: FluxOS owns mounting (boot pass in
    // crontabAndMountsCleanup + the reconciler). crontabAndMountsCleanup only
    // idempotently removes legacy entries older versions left behind.
    return messageHelper.createSuccessMessage('Flux App volume creation completed.');
  } catch (error) {
    clearInterval(global.allocationInterval);
    clearInterval(global.verificationInterval);
    emitStatus(res, { status: 'ERROR OCCURED: Pre-removal cleaning...' });
    const umountResult = await serviceHelper.runCommand('umount', {
      params: [appsFolder + appId], runAsRoot: true, hostMountNamespace: true, logError: false,
    });
    if (umountResult.error) {
      log.warn('Volume not mounted or already unmounted during cleanup');
    }
    let volumeFilePath;
    if (useThisVolume.mount === '/') {
      volumeFilePath = `${fluxDirPath}appvolumes/${appId}FLUXFSVOL`;
    } else {
      volumeFilePath = `${useThisVolume.mount}/${appId}FLUXFSVOL`;
    }
    await serviceHelper.runCommand('rm', { params: ['-rf', volumeFilePath], runAsRoot: true });
    // clear the immutable flag set on the bare mountpoint before mounting, or the removal below fails
    await serviceHelper.runCommand('chattr', { params: ['-i', appsFolder + appId], runAsRoot: true, logError: false });
    await serviceHelper.runCommand('rm', { params: ['-rf', appsFolder + appId], runAsRoot: true });
    emitStatus(res, { status: 'Pre-removal cleaning completed. Forcing removal.' });
    throw error;
  }
}

/**
 * Runs one step of making or permitting a mount source. runCommand reports a
 * failure in its result rather than throwing, and a source that was not made or
 * not permitted leaves a container starting over a mount its user cannot use.
 * @param {string} cmd
 * @param {object} options - runCommand options
 * @throws the command's error when it failed
 */
async function runMountStep(cmd, options) {
  const { error } = await serviceHelper.runCommand(cmd, options);
  if (error) throw error;
}

/**
 * Apply a bind-mount source's effective ownership/permissions, resolved by
 * flux-spec into `mount.perms`. `null` is the data-mount role default — world-
 * writable, today's behavior (no regression). An object pins owner + mode so
 * injected content (root-owned `0644` default) is never left world-writable in the
 * container. One helper for every site, so the rule lives in exactly one place.
 *
 * @param {object} mount - a DeploymentComponent mount ({ Source, perms })
 */
async function applyMountPerms(mount) {
  if (!mount.perms) {
    await runMountStep('chmod', { params: ['777', mount.Source], runAsRoot: true });
    return;
  }
  const { uid, gid, mode } = mount.perms;
  await runMountStep('chown', { params: [`${uid}:${gid}`, mount.Source], runAsRoot: true });
  await runMountStep('chmod', { params: [mode, mount.Source], runAsRoot: true });
}

/**
 * (Re)generate a component's `.stignore` from its current spec — the single source
 * of truth, idempotent (full overwrite, skipped when the content is already
 * current), so it never goes stale across a redeploy that keeps the volume
 * (where `createAppVolume` does not run). Returns true when an EXISTING ignore
 * file's content changed — syncthing reloads patterns only before its next
 * scan/sync, so the caller should follow with a targeted folder scan
 * (`syncthingMonitorHelpers.requestFolderScan`). False on a first write (the
 * folder is not registered yet; syncthing loads the patterns when it adds the
 * folder), when the content is unchanged, and when sync is off. Reserved entries
 * come FIRST (syncthing is first-match-wins), so the owner's `sync.exclude` can
 * extend the set but can never un-exclude a platform entry or an injected
 * content path. The platform's entries at the volume root are the spec
 * library's list, and none of them is the app's data. Injected content is
 * node-local — content delivery writes it on every node — and must never
 * replicate. Without sync it instead removes any lingering
 * `.stignore`/`.stfolder` from the kept volume (idempotent), so dropping sync in
 * a spec update leaves no stale syncthing bookkeeping behind.
 *
 * @param {object} deployComp - DeploymentComponent (carries dir, sync, injected views)
 */
async function writeStignore(deployComp) {
  if (!deployComp.dir) return false;
  const compDir = deployComp.dir;
  if (!deployComp.sync) {
    // No sync (never had it, or a spec update dropped it on a kept volume):
    // remove the syncthing bookkeeping files so they don't linger. The monitor
    // prunes the folder registration separately; a briefly missing .stfolder
    // marker on a folder that is about to be pruned is harmless.
    await fs.rm(`${compDir}/.stignore`, { force: true });
    await fs.rm(`${compDir}/.stfolder`, { recursive: true, force: true });
    return false;
  }
  const lines = await syncthingIgnorePolicy.ignoreLinesFor(deployComp);
  const content = `${lines.join('\n')}\n`;
  const stignorePath = `${compDir}/.stignore`;
  const existing = await fs.readFile(stignorePath, 'utf8').catch(() => null);
  if (existing === content) return false;
  await fs.writeFile(stignorePath, content);
  return existing !== null;
}

/**
 * Delete injected content a spec update dropped. A volume-keeping redeploy reuses
 * the old mount sources, so a removed `contentRef`/`contentSlot` would otherwise
 * keep being served from the kept volume — including a stale slot file left inside
 * a still-mounted shared atomic managed dir. Diffs the OLD vs NEW injected FILE set
 * and removes only what was injected and no longer is, never owner data.
 *
 * @param {object} oldComp - the pre-update DeploymentComponent
 * @param {object} newComp - the post-update DeploymentComponent
 */
async function removeOrphanedInjectedContent(oldComp, newComp) {
  const keep = new Set(newComp.injectedContentFiles());
  const orphans = oldComp.injectedContentFiles().filter((source) => !keep.has(source));
  for (const source of orphans) {
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.runCommand('rm', { params: ['-f', source], runAsRoot: true });
  }
}

/**
 * Makes an owner data source as root and reports whether this call made it. The
 * source is one name under the volume root, which is mounted before any source is
 * made, so a directory is made without -p: a missing parent is a fault, not a
 * directory to make on the host under a future mountpoint. A file is created with
 * the shell's noclobber redirection, the exclusive create coreutils has no command
 * for; the path is a positional argument, never shell text. A refused create is
 * followed by the test whose exit status alone says whether a source of the right
 * type is there: it is, and this call made nothing; it is not, and the refusal is
 * the fault.
 * @param {object} mount - a DeploymentComponent mount ({ Source, sourceType })
 * @returns {Promise<boolean>} true when this call made the source
 * @throws the create's error when the source is neither made nor there
 */
async function createOwnerMountSource(mount) {
  const isFile = mount.sourceType === 'file';
  const create = isFile
    ? await serviceHelper.runCommand('sh', { params: ['-c', 'set -C && : > "$1"', 'sh', mount.Source], runAsRoot: true, logError: false })
    : await serviceHelper.runCommand('mkdir', { params: [mount.Source], runAsRoot: true, logError: false });
  if (!create.error) return true;
  const present = await serviceHelper.runCommand('test', { params: [isFile ? '-f' : '-d', mount.Source], runAsRoot: true, logError: false });
  if (present.error) throw create.error;
  return false;
}

/**
 * Makes one bind-mount source and sets its mode by role. Injected content
 * (declared `perms`) is made in place, its directory may sit inside the
 * platform's namespace, and is held at its declared owner and mode on every
 * pass: platform content is never left world-writable. An owner data source is
 * opened to every container user only when this pass made it; one that already
 * exists keeps the mode its application gave it.
 * @param {object} mount - a DeploymentComponent mount ({ Source, sourceType, perms })
 */
async function ensureMountSource(mount) {
  // A link where a mount source belongs is refused, not followed: the make and the
  // mode below, and docker's bind, would each act on what it points at.
  await requirePlainMountSources([mount.Source]);
  if (mount.perms) {
    if (mount.sourceType === 'file') {
      await runMountStep('touch', { params: [mount.Source], runAsRoot: true });
    } else {
      await runMountStep('mkdir', { params: ['-p', mount.Source], runAsRoot: true });
    }
    await applyMountPerms(mount);
    return;
  }
  if (await createOwnerMountSource(mount)) await applyMountPerms(mount);
}

/**
 * Ensure every bind-mount source for a component exists before its container is
 * (re)created on the volume-reuse path. Every source is made first and asked
 * about only when the make was refused, so there is no check-then-act (TOCTOU)
 * window inside this helper. Also regenerates `.stignore` so a volume-keeping
 * redeploy picks up an added/removed exclude (decoupled from `createAppVolume`) -
 * FIRST, because a source this makes in a registered folder is indexed by
 * syncthing's watcher within seconds, and an ignore does not withdraw what already
 * replicated. Passes writeStignore's verdict through: true when an existing ignore
 * set changed and the caller should request a targeted syncthing folder scan.
 */
async function ensureMountSourcesExist(deployComp) {
  const stignoreChanged = await writeStignore(deployComp);
  for (const mount of deployComp.mounts) {
    // eslint-disable-next-line no-await-in-loop
    await ensureMountSource(mount);
  }
  return stignoreChanged;
}

module.exports = {
  createAppVolume,
  ensureMountSourcesExist,
  applyMountPerms,
  writeStignore,
  removeOrphanedInjectedContent,
};
