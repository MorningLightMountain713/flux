'use strict';

const crypto = require('node:crypto');
const config = require('config');
const serviceHelper = require('../serviceHelper');
const log = require('../../lib/log');
const { AsyncLock } = require('../utils/asyncLock');
const appRecords = require('../appDatabase/appRecords');
const registryManager = require('../appDatabase/registryManager');
const deploymentProvider = require('../appRuntime/deploymentProvider');
const hwRequirements = require('../appRequirements/hwRequirements');
const dockerService = require('../dockerService');
const generalService = require('../generalService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const globalState = require('../utils/globalState');
const capabilities = require('../utils/capabilities');
const { getSpecBackend } = require('../utils/specLibs');
const imageManager = require('../appSecurity/imageManager');
const shutdownPlan = require('./shutdownPlan');
const appUninstaller = require('./appUninstaller');
const appOperations = require('./appOperations');
const appGiveUp = require('./appGiveUp');
const leavingCopy = require('./leavingCopy');
const fluxEventBus = require('../utils/fluxEventBus');
const peerFolderLiveness = require('../appMonitoring/peerFolderLiveness');

// The single owner of one question: does what this node RUNS match what the
// chain says it should run? Every trigger — a block processed at the tip, a
// spec landing in the registry, a post-install propagation wait, boot — is only
// a REQUEST for convergence; the decision ladder below is the one body that
// decides, ordered by severity:
//
//   1. not listed, or listed    -> removal (graceful, backgrounded)
//      for another app
//   2. named, not targeted      -> removal (the declarative diff)
//   3. loose, surplus instance  -> removal (rank by runningSince)
//   4. spec hash differs        -> ADOPTION, scheduled with a stagger
//   5. nothing                  -> converged
//
// Whether an app is alive is the registry's answer, not this module's: it drops
// an app at the block its term ends, and its removal listener asks for that
// app's convergence at once.
//
// What the network's POLICY refuses is not this question: the compliance
// sweeper (imageManager) judges the node against the blocklist, driven by the
// policy bundle. An adoption asks it about the app it adopted, since an owner
// transfer can land without a component redeploying.
//
// Removals act immediately: they restart nobody else, and expiry/de-target are
// exactly what the owner asked for. Adoption never acts inline — a redeploy
// that changes this replica's own view restarts its container, and when an
// update confirms, every node holding the app learns in the same block. The
// stagger turns that into a rolling update instead of a fleet-wide restart:
//
//   named replica  ->  ordinal(my replica, sorted names) x step, where the
//                      step floors at the app's graceful-shutdown budget so
//                      replica N+1 never starts recreating while N drains
//   loose instance ->  hash(local address | app name) % window — the same
//                      fleet-spreading the old randomized sweep bought, but
//                      bounded and stable per (node, app)
//
// The docker-orphan janitor and the global registry cleanup stay periodic
// elsewhere: a crash fires no hooks and registry hygiene is not this node's
// desired state.

const pendingAdoptions = new Map(); // appName -> { timer, hash }

function staggerConfig() {
  return {
    stepMs: config.get('fluxapps.adoptionStaggerStepMs'),
    windowMs: config.get('fluxapps.adoptionStaggerWindowMs'),
  };
}

/**
 * The adoption delay for this node's copy of an app. Named placement rolls the
 * replicas in spec order; loose instances spread over a bounded window.
 * @param {object} registrySpec - hydrated desired spec (placement readable)
 * @param {string} localSocketAddr
 * @returns {Promise<number>} milliseconds
 */
async function adoptionDelayMs(registrySpec, localSocketAddr) {
  const { stepMs, windowMs } = staggerConfig();
  if (registrySpec.placement.mode() === 'pinned') {
    // Replica names live in the sealed assignment - decrypt to read them.
    const runtimeSpec = await deploymentProvider.resolveRuntimeSpec(registrySpec);
    const assigned = await deploymentProvider.resolveLocalReplicas(runtimeSpec);
    if (assigned.length === 0) return 0;
    const names = [...runtimeSpec.assignment.replicaNames()].sort();
    // A co-located node rolls once, at its earliest replica's slot: the local
    // adoption redeploys all its identities together, and the earliest ordinal
    // keeps the fleet-wide roll order intact.
    const ordinal = Math.max(0, Math.min(...assigned.map((replica) => names.indexOf(replica))));
    // Floor the step at the app's graceful-shutdown budget (+15s start margin)
    // so the rolling window never overlaps two replicas down at once. The
    // deployment build is acceptable here: an adoption is about to rebuild it
    // anyway.
    let step = stepMs;
    const deployment = await deploymentProvider.getInstalledDeployment(registrySpec.name);
    if (deployment && shutdownPlan.appRequiresDaemonShutdown(deployment)) {
      const budgetMs = shutdownPlan.appShutdownBudgetSeconds(deployment) * 1000;
      step = Math.max(step, budgetMs + 15_000);
    }
    return ordinal * step;
  }
  const digest = crypto.createHash('sha256').update(`${localSocketAddr}|${registrySpec.name}`).digest();
  return digest.readUInt32BE(0) % windowMs;
}

/**
 * Schedule the staggered adoption of a newer spec, coalescing per app: a newer
 * store supersedes a pending one. At fire time the hashes are re-read — the
 * update may have been superseded again, or another path may already have
 * adopted it.
 */
function scheduleAdoption(appName, registryHash, delayMs) {
  const pending = pendingAdoptions.get(appName);
  if (pending) {
    if (pending.hash === registryHash) return; // already scheduled for this exact spec
    clearTimeout(pending.timer);
  }
  log.info(`specReconciler: adoption of ${appName} (${registryHash}) scheduled in ${Math.round(delayMs / 1000)}s`);
  const timer = setTimeout(() => {
    pendingAdoptions.delete(appName);
    fireAdoption(appName).catch((error) => log.error(`specReconciler: adoption of ${appName} failed: ${error.message}`));
  }, delayMs);
  if (timer.unref) timer.unref();
  pendingAdoptions.set(appName, { timer, hash: registryHash });
}

/**
 * The app instance an install belongs to: the uuid it was installed with, or,
 * for an install that recorded none, the uuid the decision for the spec it runs
 * carries (none for a refused message). Null when neither says.
 * @param {object} installed - hydrated installed spec
 * @returns {Promise<?string>}
 */
async function installedUuid(installed) {
  if (installed.uuid) return installed.uuid;
  const decision = (await appRecords.decisions().byHashes([installed.hash])).get(installed.hash);
  return decision?.uuid ?? null;
}

/**
 * Whether a registry row is the app an install belongs to. A name is a lease:
 * once it expires anyone can register it again, and that row names another app.
 * @param {object} installed - hydrated installed spec
 * @param {object} registrySpec - hydrated registry row
 * @returns {Promise<boolean>}
 */
async function isInstalledApp(installed, registrySpec) {
  return await installedUuid(installed) === registrySpec.uuid;
}

async function fireAdoption(appName) {
  const installed = await appRecords.hostedInstances().byName(appName);
  if (!installed) return;
  const registrySpec = await appRecords.registry().byName(appName);
  if (!registrySpec || registrySpec.hash === installed.hash) return;
  if (!await isInstalledApp(installed, registrySpec)) return;
  await appOperations.reconcileApp(installed, registrySpec);
  imageManager.requestComplianceSweep(new Set([appName]));
}

/**
 * The per-app decision ladder. Returns the action taken ('removed' |
 * 'adoption-scheduled' | 'converged' | 'skipped'), counted under
 * specReconciler:installedApp beside the registry's reason for a removal it
 * decides ('notInRegistry' | 'anotherApp').
 * @param {object} installed - hydrated installed spec
 * @param {object} registrySpec - hydrated desired spec, or null
 * @param {object} ctx - { localSocketAddr }
 */
async function convergeApp(installed, registrySpec, ctx) {
  const action = await decideApp(installed, registrySpec, ctx);
  fluxEventBus.count('specReconciler:installedApp', installed.name, action);
  return action;
}

async function decideApp(installed, registrySpec, ctx) {
  // The registry lists every app this node may run while it is alive, and this
  // runs only while it is consistent: an installed app it does not list was
  // refused, has expired or was never registered. The installed copy's own
  // expiry decides nothing.
  if (!registrySpec) {
    fluxEventBus.count('specReconciler:installedApp', installed.name, 'notInRegistry');
    log.warn(`REMOVAL REASON: not in the app registry - ${installed.name} (specReconciler)`);
    await appUninstaller.uninstallApplication(installed.name, {
      forceKill: false, broadcastRemoval: true, background: true,
    });
    return 'removed';
  }
  if (!await isInstalledApp(installed, registrySpec)) {
    fluxEventBus.count('specReconciler:installedApp', installed.name, 'anotherApp');
    log.warn(`REMOVAL REASON: the app registry lists another app under this name - ${installed.name} (specReconciler)`);
    await appUninstaller.uninstallApplication(installed.name, {
      forceKill: false, broadcastRemoval: true, background: true,
    });
    return 'removed';
  }

  // The identities the spec assigns this node: the named replicas targeting it,
  // or the single unqualified identity that loose placement always has.
  // mode() is cleartext, so candidate/none apps are decided without a decrypt.
  // Only a pinned app decrypts (assignedIdentities) to read its sealed names.
  const named = registrySpec.placement.mode() === 'pinned';
  const assigned = named ? await deploymentProvider.assignedIdentities(registrySpec) : [null];
  if (named && assigned.length === 0) {
    // Named placement is declarative: the targeting maps name exactly which
    // nodes run a replica, so an installed copy on a node the current spec
    // does not name is removed — precisely the replica the owner deleted.
    // Checked regardless of hash equality, so it also heals a node whose
    // identity drifted out of the maps.
    log.warn(`REMOVAL REASON: Named placement does not target this node - ${installed.name}`);
    await appUninstaller.uninstallApplication(installed.name, { broadcastRemoval: true });
    return 'removed';
  }
  // A candidate set names the nodes the app may run on, for every version (a v7/v8
  // `nodes` list converts to one). A node the current spec no longer names hands
  // the app back and tells its peers; one that cannot establish its own identity
  // leaves the app as it is rather than give up one the spec may name.
  if (!named && registrySpec.placement.hasTargets()) {
    const targeted = await hwRequirements.targetsNameThisNode(registrySpec);
    if (targeted === null) {
      log.warn(`specReconciler - cannot establish whether ${installed.name} names this node, left as it is`);
      return 'skipped';
    }
    if (!targeted) {
      log.warn(`REMOVAL REASON: Candidate set does not name this node - ${installed.name}`);
      await appUninstaller.uninstallApplication(installed.name, { broadcastRemoval: true });
      return 'removed';
    }
  }

  // Per-identity diff: shed exactly the identities this node holds but the spec
  // no longer assigns it - a de-targeted replica, a pre-qualification
  // (unlabeled) install that must requalify, or a qualified replica left behind
  // when the owner switched the app back to loose - while its siblings run on
  // untouched. Both modes are diffed: loose placement assigns the unqualified
  // identity and only that, so every qualified container it still holds is
  // stale by the same rule. Missing assigned identities install via the
  // spawner, not here.
  const present = await dockerService.getAppContainerObjects(installed.name).catch(() => []);
  const { LABEL_KEYS } = await getSpecBackend();
  const presentIdentities = [...new Set(present.map((c) => (c.Labels && c.Labels[LABEL_KEYS.REPLICA]) || null))];
  const stale = presentIdentities.filter((identity) => !assigned.includes(identity));
  if (present.length > 0 && stale.length > 0) {
    let removedOne = false;
    // eslint-disable-next-line no-restricted-syntax
    for (const identity of stale) {
      let reason;
      if (identity === null) reason = 'Pre-qualification install requalifying';
      else if (named) reason = `Named placement no longer assigns replica ${identity} to this node`;
      else reason = `Placement is loose - replica ${identity} must de-qualify`;
      log.warn(`REMOVAL REASON: ${reason} - ${installed.name}`);
      // eslint-disable-next-line no-await-in-loop
      const result = await appUninstaller.uninstallApplication(installed.name, { broadcastRemoval: true, replica: identity });
      removedOne = removedOne || result.status === appUninstaller.UninstallStatus.REMOVED;
    }
    if (removedOne) return 'removed';
  }

  // The count-based eviction is loose-only: it sheds by instance rank, which
  // during a named scale-down or mode switch can be a still-targeted replica.
  if (!named && ctx.localSocketAddr) {
    // Loose placement sheds surplus by instance rank (oldest instances keep
    // their seats). Every surplus node self-identifies in one pass, so an
    // election overshoot trims in a single cycle. Graceful: trimming surplus
    // is never an emergency, so it defers on any in-flight operation and
    // drains rather than force-kills.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GIVEUP_BEFORE_PASS);
    const runningAppList = await registryManager.appLocation(installed.name);
    // The decision is appGiveUp's, and the ordering inside it is development's
    // shared one - it normalises Date and string timestamps to epoch ms and,
    // load-bearing, breaks a tie on ip. Without that tiebreak two instances
    // sharing a runningSince rank differently on different nodes, and "every
    // surplus node self-identifies in one pass" stops being true.
    //
    // This USED to be the whole rule: rank the instances, and if this node is
    // past the required count, delete. A count cannot tell a redundant copy
    // from the last one holding the data, and it cannot tell a spare copy from
    // the one currently being WRITTEN to - the election may seat the writer
    // anywhere in the order. Both questions are asked now, and the second gate
    // is the predicate appEvacuationSafety was written to be.
    const liveness = peerFolderLiveness.createPeerFolderLiveness();
    // A deployment that cannot be built names no writer; the safety gate then refuses.
    const deployment = await deploymentProvider.buildDeployment(installed, { replica: null }).catch(() => null);
    const verdict = await appGiveUp.surplusVerdict(
      { name: installed.name, deployment, instances: installed.spec.instances },
      runningAppList, ctx.localSocketAddr,
      { runningLocally: appGiveUp.isComponentRunningLocally, liveness },
    );
    if (verdict.code) {
      // Declining IS a decision: without this, "there is a surplus and I will
      // not act on a guess" reaches a reader identically to "there is nothing
      // here to trim".
      fluxEventBus.publish('giveUp:considered', {
        appName: installed.name,
        giveUp: verdict.giveUp,
        reason: appGiveUp.GiveUpReason.SURPLUS,
        code: verdict.code,
        detail: verdict.detail,
      });
    }
    if (verdict.giveUp) {
      const { safety, attempted } = await appGiveUp.removalSafety(installed.name, appGiveUp.GiveUpReason.SURPLUS, {
        isElectedPrimary: appOperations.isElectedPrimary,
        isComponentRunningLocally: appGiveUp.isComponentRunningLocally,
      });
      if (safety.safe) {
        appGiveUp.clearRefusals(installed.name);
        log.warn(`REMOVAL REASON: SURPLUS - ${installed.name} (${verdict.detail}; ${safety.reason})`);
        if (installed.hash && globalState.trySpawningGlobalAppCache) globalState.trySpawningGlobalAppCache.delete(installed.hash);
        let result;
        try {
          result = await appUninstaller.uninstallApplication(installed.name, { broadcastRemoval: true, wait: true });
        } catch (error) {
          if (attempted) leavingCopy.giveBack(attempted);
          throw error;
        }
        if (attempted) {
          if (result?.status === appUninstaller.UninstallStatus.REMOVED) leavingCopy.removed(attempted);
          else leavingCopy.giveBack(attempted);
        }
        return 'removed';
      }
      if (attempted) leavingCopy.giveBack(attempted);
      // The same counter the give-up pass keeps, because it is the same
      // question refused for the same reasons - a node stuck on one is stuck on
      // both, and two separate streaks would each escalate at half the rate.
      appGiveUp.noteRefusal(installed.name, `surplus not trimmed: ${safety.reason}`);
      // A folder restart is this convergence's one action.
      if (!attempted && await appGiveUp.repairIfStrandedOnRefusal(installed.name, safety, runningAppList, ctx.localSocketAddr, liveness)) {
        return 'stranded-index-refetched';
      }
    }
  }

  // Apps whose spec demands Arcane — an encrypted envelope, or any
  // Arcane-requiring feature (telemetry, content delivery, graceful
  // shutdown, preStop) — may only run on an attested ArcaneOS node. The
  // verdict is resolved before convergence runs, so a non-arcane verdict
  // is definitive.
  if (registrySpec.requiresArcane() && !globalState.isArcane()) {
    log.warn(`REMOVAL REASON: App requires arcaneOS - ${installed.name}`);
    await appUninstaller.uninstallApplication(installed.name, { forceKill: true, broadcastRemoval: true });
    return 'removed';
  }

  if (registrySpec.hash !== installed.hash) {
    const delayMs = await adoptionDelayMs(registrySpec, ctx.localSocketAddr);
    scheduleAdoption(installed.name, registrySpec.hash, delayMs);
    return 'adoption-scheduled';
  }
  return 'converged';
}

/**
 * Gates shared by every convergence request: never act while syncing, and never
 * before the boot has decided what this node keeps. The boot runs its own pass
 * (convergeAtBoot) between the migrations that rewrite installed apps and the
 * start of any container.
 * @param {{atBoot?: boolean}} [opts]
 */
async function convergenceAllowed({ atBoot = false } = {}) {
  if (!capabilities.isUp('appRegistryConsistent')) return false;
  if (!atBoot && !capabilities.isUp('bootReconcileDecided')) return false;
  const synced = await generalService.checkSynced();
  return synced === true;
}

// A full pass is not re-entrant: two passes over one app destroy it. A pass that
// arrives while one runs is declined rather than queued - the next block asks again.
const fullPassLock = new AsyncLock();

/**
 * Converge every installed app.
 * @param {{ reason: string, atBoot?: boolean }} opts
 */
async function fullConvergence({ reason, atBoot = false } = {}) {
  const release = fullPassLock.tryAcquire({ label: 'specReconciler' });
  if (!release) {
    log.info(`specReconciler(${reason}): a full pass is already running, leaving this one to it`);
    return;
  }
  try {
    if (!await convergenceAllowed({ atBoot })) return;
    const installedApps = await appRecords.hostedInstances().apps();
    if (!installedApps.length) return;
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    const globalRows = await appRecords.registry().byNames(installedApps.map((app) => app.name));
    const globalByName = new Map(globalRows.map((spec) => [spec.name.toLowerCase(), spec]));
    const ctx = { localSocketAddr };
    const outcomes = { removed: 0, 'adoption-scheduled': 0, converged: 0, skipped: 0 };
    for (const installed of installedApps) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const outcome = await convergeApp(installed, globalByName.get(installed.name.toLowerCase()) || null, ctx);
        outcomes[outcome] += 1;
        if (outcome === 'removed') {
          // eslint-disable-next-line no-await-in-loop
          await serviceHelper.delay(config.get('fluxapps.removal.delay') * 1000);
        }
      } catch (error) {
        log.error(`specReconciler: convergence failed for ${installed.name}: ${error.message}`);
      }
    }
    if (outcomes.removed || outcomes['adoption-scheduled']) {
      log.info(`specReconciler(${reason}): ${installedApps.length} apps — ${outcomes.removed} removed, ${outcomes['adoption-scheduled']} adoptions scheduled`);
    }
  } catch (error) {
    log.error(`specReconciler(${reason}): ${error.message}`);
  } finally {
    release();
  }
}

/**
 * Converge every installed app once the boot has decided what this node keeps.
 * @param {{ reason: string }} opts
 */
async function requestFullConvergence({ reason } = {}) {
  return fullConvergence({ reason });
}

/**
 * The boot's pass, run by the boot reconcile after the migrations and before it
 * starts any container: an installed app the registry does not list is removed
 * before it can start.
 */
async function convergeAtBoot() {
  return fullConvergence({ reason: 'boot', atBoot: true });
}

/**
 * Converge one app, optionally after a delay (e.g. the post-install
 * propagation wait). Fire-and-forget safe.
 */
async function requestAppConvergence(appName, { reason, delayMs = 0 } = {}) {
  try {
    if (delayMs) await serviceHelper.delay(delayMs);
    if (!await convergenceAllowed()) return;
    const installed = await appRecords.hostedInstances().byName(appName);
    if (!installed) return;
    const registrySpec = await appRecords.registry().byName(appName);
    const ctx = { localSocketAddr: await fluxNetworkHelper.getLocalSocketAddress() };
    const outcome = await convergeApp(installed, registrySpec, ctx);
    if (outcome !== 'converged') log.info(`specReconciler(${reason}): ${appName} -> ${outcome}`);
  } catch (error) {
    log.error(`specReconciler(${reason}): ${appName}: ${error.message}`);
  }
}

/**
 * Spec-stored control hook (production, composed in serviceManager): a spec
 * landing in the registry for an app installed here converges that app now —
 * responsiveness between blocks; the per-block pass is the level-triggered
 * backstop.
 */
async function notifySpecStored(specDoc) {
  try {
    if (!specDoc || !specDoc.name) return;
    const installedHere = (await appRecords.hostedInstances().keys(specDoc.name)).length > 0;
    if (!installedHere) return;
    await requestAppConvergence(specDoc.name, { reason: 'specStored' });
  } catch (error) {
    log.error(`specReconciler.notifySpecStored: ${error.message}`);
  }
}

module.exports = {
  requestFullConvergence,
  convergeAtBoot,
  requestAppConvergence,
  notifySpecStored,
  // exposed for tests
  convergeApp,
  adoptionDelayMs,
};
