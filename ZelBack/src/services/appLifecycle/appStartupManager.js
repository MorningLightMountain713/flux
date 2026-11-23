'use strict';

/**
 * App Startup Manager
 *
 * Owns all boot-time app lifecycle decisions. Uses boot context (machine reboot
 * detection, downtime, shutdown reason) to determine whether to start, remove,
 * or wait before managing containers.
 */

const config = require('config');
const log = require('../../lib/log');
const dockerService = require('../dockerService');
const serviceHelper = require('../serviceHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const appsRepository = require('../appDatabase/appsRepository');
const ownAddressRepository = require('../appDatabase/ownAddressRepository');
const appRecords = require('../appDatabase/appRecords');
const nodeDosState = require('../nodeDosState');
const appReconciler = require('../appMonitoring/appReconciler');
const migrations = require('../migrations');
const appUninstaller = require('./appUninstaller');
const { removeWithinDeadline, TIMED_OUT } = require('./removalDeadline');
const specReconciler = require('./specReconciler');
const hardwareValidationService = require('./hardwareValidationService');
const portManager = require('../appNetwork/portManager');
const crontabAndMountsCleanup = require('./crontabAndMountsCleanup');
const containerMountRecovery = require('./containerMountRecovery');
const fileOperationRecovery = require('../appSystem/fileOperationRecovery');
const appNetworkLinker = require('./appNetworkLinker');
const appSlice = require('./appSlice');
const placementDates = require('./placementDates');
const upnpService = require('../upnpService');
const { routerEvents } = require('../upnpRouter');
const meshReconciler = require('../appMesh/meshReconciler');
const { getSpecBackend } = require('../utils/specLibs');
const contentSlotService = require('./contentSlotService');
const telemetrySinkCache = require('../telemetrySinkCache');
const telemetryIdentityService = require('../telemetryIdentityService');
const globalState = require('../utils/globalState');
const capabilities = require('../utils/capabilities');
const fluxEventBus = require('../utils/fluxEventBus');
const nodeConfirmationService = require('../nodeConfirmationService');
const { NODE_DOWN_GRACE_MS } = require('../utils/appConstants');
const { parseContainerName } = require('../utils/appUtilities');
const { untilSucceeds, BOOT_STEP_RETRY_MS } = require('../utils/untilSucceeds');
const nodeDownStore = require('../appMessaging/nodeDownStore');

const SYNC_TIMEOUT_MS = config.get('system.bootSyncTimeoutMs');
// How long boot takes to decide the apps it finds stopped, start to end; past it
// every app is removed.
const BOOT_APPS_RECONCILE_TIMEOUT_MS = config.get('system.bootAppsReconcileTimeoutMs');

// The router taking this node's ports ends the hold boot put on it for not taking them.
routerEvents.on('upnpReady', () => {
  if (nodeDosState.isStickyDosHeldBy(nodeDosState.StickyDosOwner.UPNP_ROUTER)) {
    nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.UPNP_ROUTER);
  }
});

/**
 * Await a promise, giving up after a deadline. The timer is cleared however the
 * race ends, so work that finishes early leaves nothing pending behind it.
 * @param {Promise<any>} work What to wait for.
 * @param {number} timeoutMs How long to wait.
 * @param {string} reason Message of the error thrown when the deadline passes.
 * @returns {Promise<any>} Whatever `work` resolved to.
 */
async function awaitWithin(work, timeoutMs, reason) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Names of the apps installed on this node. Rejects when the installed apps
 * cannot be read: an empty answer would read as "nothing installed" — a boot
 * sweep with nothing to do, and every placement record taken for a stray.
 * @returns {Promise<Array<string>>}
 */
async function getInstalledAppNamesFromDb() {
  return appRecords.hostedInstances().names();
}

/**
 * Get all stopped Flux containers
 * @returns {Promise<Array>} Array of stopped container info
 */
async function getStoppedFluxContainers() {
  try {
    // Get all containers including stopped ones
    const containers = await dockerService.dockerListContainers(true);

    if (!containers || containers.length === 0) {
      return [];
    }

    // Ours by the identity label, not by the shape of the name. The name test
    // it replaces also matched only `flux`, walking past every legacy `zel`
    // container on the node.
    const { LABEL_KEYS } = await getSpecBackend();
    const stoppedContainers = containers.filter((container) => {
      const managed = dockerService.isManagedContainer(
        { labels: container.Labels, name: container.Names?.[0] }, LABEL_KEYS,
      );
      // Check if container is stopped (State is 'exited' or not 'running')
      const isStopped = container.State !== 'running';
      return managed && isStopped;
    });

    return stoppedContainers;
  } catch (error) {
    log.error(`appStartupManager - Error getting stopped containers: ${error.message}`);
    return [];
  }
}

/**
 * Opens every installed app's ports in the firewall, in one ufw batch, before
 * the apps start. ufw keeps the rules across restarts and skips one it already
 * holds, so this changes nothing unless the rules were lost, as a ufw reset
 * loses them. An app whose specification cannot be read is left out and
 * logged; a failure is logged and the apps still start.
 */
async function openInstalledAppPorts() {
  try {
    const apps = await portManager.assignedPortsInstalledApps();
    const opened = new Set(apps.map((app) => app.name.toLowerCase()));
    const unreadable = (await getInstalledAppNamesFromDb()).filter((name) => !opened.has(name.toLowerCase()));
    if (unreadable.length) log.warn(`appStartupManager - ports of ${unreadable.length} installed app(s) not opened in the firewall: specification unreadable`);
    const ports = apps.flatMap((app) => app.ports);
    if (!ports.length) return;
    const { failed, locked } = await fluxNetworkHelper.allowAppPorts(ports);
    if (locked) log.warn('appStartupManager - app ports not opened in the firewall: ufw is locked by another ufw command');
    failed.forEach(({ rule, error }) => log.warn(`appStartupManager - app port not opened in the firewall: ufw ${rule}: ${error}`));
  } catch (error) {
    log.error(`appStartupManager - app ports not opened in the firewall: ${error.message}`);
  }
}


const iso = (value) => (value ? new Date(value).toISOString() : 'none');

/**
 * What this node held for its own address when it found no row placing it:
 * each stored event and the address rules the derivation applied.
 * @param {string} address
 * @returns {Promise<string>}
 */
async function describePlacementEvidence(address) {
  try {
    const {
      now, events, offList, returnedBefore, superseded,
    } = await appsRepository.placementEvidence(address);
    const held = events.length === 0 ? 'no events' : events.map((event) => {
      const apps = event.type === 'apprunning' ? ` apps=[${(event.data?.apps ?? []).map((a) => a.name).join(',')}]` : '';
      const app = event.data?.appName ? ` app=${event.data.appName}` : '';
      const since = event.since ? ` since=${iso(event.since)}` : '';
      return `${event.type} ${event.dedupKey} broadcastedAt=${iso(event.broadcastedAt)} expireAt=${iso(event.expireAt)} receivedAt=${iso(event.receivedAt)}${apps}${app}${since}`;
    }).join('; ');
    return `held for ${address} at now=${iso(now)}: ${held}; offList=${offList ? 'yes' : 'no'}; returned=${iso(returnedBefore)}; superseded=${superseded ? 'yes' : 'no'}`;
  } catch (error) {
    return `what this node holds for ${address} could not be read: ${error.message}`;
  }
}

/**
 * Boot did not decide every app it found stopped within
 * BOOT_APPS_RECONCILE_TIMEOUT_MS.
 */
class BootAppsReconcileTimeout extends Error {
  constructor() {
    super(`boot did not decide its apps within ${BOOT_APPS_RECONCILE_TIMEOUT_MS / 1000}s`);
  }
}

/**
 * Whether this node's own derived rows still place it: the one question a node
 * asks after its sync and before any announce. The rows are read at the address
 * this node has told the network it is at, which a move changes only once it is
 * told. The rows a certificate negated once its grace ran, rows that expired
 * while the node was away, and rows that never existed all answer no together.
 * A locked-out node — four certifications standing against its collateral — is
 * not placed whatever its rows say: the lockout's self-uninstall.
 * @param {string} localSocketAddr This node's address as reported now.
 * @returns {Promise<{placed: boolean, why: string, lockedOut: boolean, address: string}>}
 *   `why` says what a no rests on; `address` is the address the rows were read at
 * @throws {Error} When the rows, the address told or the collateral cannot be read.
 */
async function readPlacement(localSocketAddr) {
  const address = await ownAddressRepository.addressToldToNetwork(localSocketAddr);
  const { txhash, txindex } = await nodeConfirmationService.ownCollateral();
  const [rows, lockout] = await Promise.all([
    appsRepository.appLocationFromEvents({ ip: address }),
    nodeDownStore.lockoutFor(`${txhash}:${txindex}`),
  ]);
  if (lockout.lockedOut) {
    return {
      placed: false, why: `locked out (${lockout.count} certifications standing)`, lockedOut: true, address,
    };
  }
  if (rows.length > 0) return { placed: true, why: '', lockedOut: false, address };
  return {
    placed: false, why: `no row places ${address} any more, the network has moved on`, lockedOut: false, address,
  };
}

/**
 * Removes every installed app because the network has moved on from this node.
 * Nothing is broadcast: the removal event's only reader is the derivation,
 * whose rows are already gone.
 * @param {string[]} installedApps
 * @returns {Promise<{removed: string[], failed: Array<{app: string, error: string}>}>}
 */
async function removeUnplacedApps(installedApps) {
  const removed = [];
  const failed = [];
  for (const appName of installedApps) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await appUninstaller.uninstallApplication(appName, { forceKill: true, skipGuard: true, broadcastRemoval: false });
      removed.push(appName);
    } catch (error) {
      log.error(`appStartupManager - failed to remove ${appName}: ${error.message}`);
      failed.push({ app: appName, error: error.message });
    }
  }
  return { removed, failed };
}

/**
 * Every installed app's storage, under the names the boot's migrations left: its
 * data volumes mounted (and the superseded legacy @reboot remount entries
 * dropped), a container that started before its mount restarted, and the
 * staging a restart left on the volumes reclaimed, which needs them mounted.
 * Each step is best effort.
 */
async function prepareInstalledAppStorage() {
  log.info('appStartupManager - mounting installed app volumes');
  await crontabAndMountsCleanup.cleanupCrontabAndMounts()
    .catch((error) => log.error(`appStartupManager - crontab and mounts: ${error.message}`));
  await containerMountRecovery.performContainerMountRecovery()
    .catch((error) => log.error(`appStartupManager - container mount recovery: ${error.message}`));
  await fileOperationRecovery.recoverInterruptedFileOperations()
    .catch((error) => log.error(`appStartupManager - file operation recovery: ${error.message}`));
}

/**
 * The node-wide firewall every app container runs behind: the rules that keep
 * containers off private networks and off each other's networks, applied over
 * the flux networks that exist now, and the port deny rules ufw still holds purged. Docker brings the
 * chain back empty after a host reboot, so this runs before any container starts.
 */
async function prepareAppFirewall() {
  await dockerService.applyContainerFirewall()
    .catch((error) => log.error(`appStartupManager - container network isolation: ${error.message}`));
  await fluxNetworkHelper.purgeUFW()
    .catch((error) => log.error(`appStartupManager - ufw deny rules: ${error.message}`));
}

/**
 * The one question, asked at boot, on the return from total unreachability
 * after the resync, and on hearing a certificate about this node. Placed: every
 * app is kept and the caller announces. Not placed: every installed app is
 * removed, whatever its containers are doing, and nothing is broadcast. There is
 * no per-app test and no middle ground. A locked-out node takes the not-placed
 * branch whatever its rows say. A node isolated for the whole grace asks nothing
 * of its rows: the fleet has certified it by that constant, and it removes every
 * app where it stands.
 *
 * A database wobble or a missing address is never the reason an app is deleted:
 * no address keeps every app, and rows that cannot be read answer `placed: null`,
 * which removes nothing and decides nothing.
 *
 * @param {string} trigger 'boot' | 'return' | 'certificate' | 'isolated'
 * @returns {Promise<{placed: boolean|null, removed: string[], failed: Array<{app: string, error: string}>}>}
 */
async function enforceNodePlacement(trigger) {
  const installedApps = await getInstalledAppNamesFromDb();
  if (installedApps.length === 0) return { placed: true, removed: [], failed: [] };
  if (trigger === 'isolated') {
    log.warn(`appStartupManager - placement check (isolated): no network for the ${NODE_DOWN_GRACE_MS / 1000}s grace, the fleet has certified this node; removing ${installedApps.length} app(s), no broadcast`);
    return { placed: false, ...await removeUnplacedApps(installedApps) };
  }
  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  if (!localSocketAddr) {
    log.warn(`appStartupManager - placement check (${trigger}) skipped: no local address`);
    return { placed: true, removed: [], failed: [] };
  }
  let placement;
  try {
    placement = await readPlacement(localSocketAddr);
  } catch (error) {
    log.error(`appStartupManager - placement check (${trigger}) could not read the rows, deciding nothing: ${error.message}`);
    return { placed: null, removed: [], failed: [] };
  }
  if (placement.placed) return { placed: true, removed: [], failed: [] };

  if (!placement.lockedOut) log.warn(`appStartupManager - placement check (${trigger}): ${await describePlacementEvidence(placement.address)}`);
  log.warn(`appStartupManager - placement check (${trigger}): ${placement.why}; removing ${installedApps.length} app(s), no broadcast`);
  return { placed: false, ...await removeUnplacedApps(installedApps) };
}

/**
 * The placement question, asked every BOOT_STEP_RETRY_MS until the rows can be
 * read, the first time one step from now: they have just failed to.
 * @param {string} localSocketAddr
 * @param {number} deadline ms epoch
 * @returns {Promise<{placed: boolean, why: string}>}
 * @throws {BootAppsReconcileTimeout} When the rows have not been read by `deadline`.
 */
async function readPlacementBy(localSocketAddr, deadline) {
  for (;;) {
    if (Date.now() + BOOT_STEP_RETRY_MS >= deadline) throw new BootAppsReconcileTimeout();
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.delay(BOOT_STEP_RETRY_MS);
    try {
      // eslint-disable-next-line no-await-in-loop
      return await readPlacement(localSocketAddr);
    } catch (error) {
      log.error(`appStartupManager - placement check failed, asking again in ${BOOT_STEP_RETRY_MS / 1000}s: ${error.message}`);
    }
  }
}

/**
 * Decides the apps boot held in globalState.unconfirmedApps because the
 * placement question could not be answered. Placed: each app still held is
 * released and handed to the reconciler. Not placed: every installed app is
 * removed. An app whose hold has ended by then - uninstalled meanwhile, perhaps
 * installed again since - is not this check's to decide, and it does nothing to it.
 * @param {Map<string, symbol>} holds app name -> the hold boot set for it
 * @param {string} localSocketAddr
 * @param {number} deadline ms epoch
 * @returns {Promise<boolean>} Whether the node is placed.
 * @throws {BootAppsReconcileTimeout} When the rows have not been read by `deadline`.
 */
async function confirmHeldApps(holds, localSocketAddr, deadline) {
  const isHeld = (appName) => globalState.unconfirmedApps.get(appName) === holds.get(appName);
  const { placed, why } = await readPlacementBy(localSocketAddr, deadline);
  // eslint-disable-next-line no-restricted-syntax
  for (const appName of holds.keys()) {
    // eslint-disable-next-line no-await-in-loop
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_BEFORE_LOCATION_DECISION, appName);
  }
  if (placed) {
    // eslint-disable-next-line no-restricted-syntax
    for (const appName of holds.keys()) {
      if (!isHeld(appName)) {
        log.info(`appStartupManager - App ${appName}: its hold ended before the placement check answered, nothing to decide`);
        fluxEventBus.publish('boot:appConfirmed', { name: appName, valid: true, released: true });
      } else {
        log.info(`appStartupManager - App ${appName}: this node is still placed, starting it`);
        globalState.unconfirmedApps.delete(appName);
        fluxEventBus.publish('boot:appConfirmed', { name: appName, valid: true });
        appReconciler.enqueueApp(appName);
      }
    }
    return true;
  }
  log.warn(`appStartupManager - placement check (boot): ${why}; removing every app, no broadcast`);
  holds.forEach((hold, appName) => fluxEventBus.publish('boot:appConfirmed', { name: appName, valid: false }));
  try {
    const installed = await getInstalledAppNamesFromDb();
    await removeUnplacedApps(installed.filter((appName) => !holds.has(appName) || isHeld(appName)));
  } finally {
    holds.forEach((hold, appName) => { if (isHeld(appName)) globalState.unconfirmedApps.delete(appName); });
  }
  return false;
}

/**
 * Reconcile local app state against the network on boot, after the node-level
 * placement question (enforceNodePlacement):
 * - Placed: each app with a stopped container is handed to the reconciler,
 *   which expands it to per-component reconciles through the deployment layer
 *   (replicated components hold at awaitingController until a decider speaks).
 * - Not placed: every installed app was removed by the question itself.
 * - Unanswerable: every installed app, running or stopped, is held until the
 *   question can be answered, then decided as above (confirmHeldApps); this
 *   returns only once it is. Not answered by system.bootAppsReconcileTimeoutMs,
 *   it throws BootAppsReconcileTimeout and the caller removes every app.
 * @returns {Promise<Object>} Results of the reconciliation
 */
async function reconcileAppsOnBoot({ placement: decided = null } = {}) {
  const results = {
    appsChecked: 0,
    appsEnqueued: [],
    appsSkippedNotInstalled: [],
    appsRemoved: [],
    appsUnconfirmed: [], // placement unanswerable: held until it can be answered
    appsFailed: [],
  };

  const deadline = Date.now() + BOOT_APPS_RECONCILE_TIMEOUT_MS;
  try {
    log.info('appStartupManager - Starting boot reconciliation check');

    const installedApps = await getInstalledAppNamesFromDb();
    if (installedApps.length === 0) {
      log.info('appStartupManager - No installed apps found');
      return results;
    }

    // Create a set for quick lookup of installed app names
    const installedAppNames = new Set(installedApps);

    // Get all stopped Flux containers + the apps they belong to. The app label
    // is the name's source of truth: a container's NAME embeds the app's minted
    // identity, which is not the app name and matches no installed row. Name
    // parsing remains only for pre-label legacy containers.
    const { LABEL_KEYS } = await getSpecBackend();
    const stoppedContainers = await getStoppedFluxContainers();
    const appsWithStoppedContainers = new Set();
    for (const container of stoppedContainers) {
      const appName = container.Labels?.[LABEL_KEYS.APP]
        ?? parseContainerName(container.Names[0]).appName;
      appsWithStoppedContainers.add(appName);
    }

    // Boot content recovery for EVERY installed app, BEFORE any container (re)starts (the
    // boot gate opens only after this function returns, so content writes land before any
    // start). Re-arms a pending future-dated rollout whose in-memory timer died with the
    // process — for a surviving container (a FluxOS process restart) as well as a stopped
    // one (a machine reboot) — and stages current content before start for a container that
    // is actually restarting. Runs even when nothing is stopped (the re-arm still matters).
    // Best-effort per app: a content failure must never block the app from starting on its
    // persisted on-disk content.
    for (const installedAppName of installedApps) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await contentSlotService.reconcileBootContent(installedAppName, { restarting: appsWithStoppedContainers.has(installedAppName) });
      } catch (contentError) {
        log.warn(`appStartupManager - boot content recovery for ${installedAppName} failed (starting on on-disk content) - ${contentError.message ?? contentError}`);
      }
    }

    // Reap follower apps (shared collectors) that no installed workload requires
    // any more — e.g. the workload was removed while the node was down. Runs on
    // every boot with installed apps (an orphan's containers are usually auto-
    // restarted, so the stopped-container early-return below must not skip it).
    // Detached and best-effort; boot recovery must not block on removals. Gated
    // off in production: the flux console owns the collector lifecycle.
    if (config.get('fluxapps.manageCollectorLifecycle')) {
      appUninstaller.removeUnrequiredDependencies()
        .catch((error) => log.error(`appStartupManager - boot dependency cleanup failed: ${error.message}`));
    }

    // The node-level question, for every installed app whatever its
    // containers are doing — a FluxOS restart with nothing stopped included:
    // a node the network moved on from starts nothing and keeps nothing. The
    // boot asks it before the migrations and hands the answer in.
    const placement = decided ?? await enforceNodePlacement('boot');
    if (placement.placed === false) {
      results.appsRemoved.push(...placement.removed);
      results.appsFailed.push(...placement.failed);
      return results;
    }

    // Whether the network still places this node is not known: every installed
    // app, running or stopped, is held - not started, not announced, no request
    // about it taken - and boot does not settle until the question answers or
    // its deadline passes.
    if (placement.placed === null) {
      const holds = new Map();
      installedApps.forEach((appName) => {
        log.warn(`appStartupManager - App ${appName}: the placement check could not be answered, held until it can be`);
        const hold = Symbol(appName);
        globalState.unconfirmedApps.set(appName, hold);
        holds.set(appName, hold);
        fluxEventBus.publish('boot:appUnconfirmed', { name: appName });
        results.appsUnconfirmed.push(appName);
      });
      const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
      if (!await confirmHeldApps(holds, localSocketAddr, deadline)) return results;
    } else {
      if (stoppedContainers.length === 0) {
        log.info('appStartupManager - No stopped containers found');
        return results;
      }
      log.info(`appStartupManager - Found ${stoppedContainers.length} stopped Flux containers, belonging to ${appsWithStoppedContainers.size} app(s)`);
      // eslint-disable-next-line no-restricted-syntax
      for (const appName of appsWithStoppedContainers) {
        if (Date.now() >= deadline) throw new BootAppsReconcileTimeout();
        results.appsChecked += 1;
        log.info(`appStartupManager - Checking app ${appName}`);
        if (!installedAppNames.has(appName)) {
          log.warn(`appStartupManager - App ${appName} not in installed apps list, skipping all its containers`);
          results.appsSkippedNotInstalled.push(appName);
          // eslint-disable-next-line no-continue
          continue;
        }
        // Handed to the reconciler, which expands it to per-component reconciles
        // through the deployment layer (component names for encrypted v9 specs only
        // exist behind decryption, which the reconciler defer-retries until
        // fluxbenchd serves it). It actuates once the boot gate opens and applies
        // desired-state + restart policy; replicated components hold at
        // awaitingController until a decider speaks.
        log.info(`appStartupManager - App ${appName} has valid location, queued for reconcile`);
        appReconciler.enqueueApp(appName);
        results.appsEnqueued.push(appName);
      }
    }

    log.info(
      'appStartupManager - Recovery complete. '
      + `Apps checked: ${results.appsChecked}, `
      + `Apps enqueued for reconcile: ${results.appsEnqueued.length}, `
      + `Apps removed (expired location): ${results.appsRemoved.length}, `
      + `Apps held (location unreadable): ${results.appsUnconfirmed.length}, `
      + `Apps skipped (not installed): ${results.appsSkippedNotInstalled.length}, `
      + `Apps failed: ${results.appsFailed.length}`,
    );

    // Re-apply app-to-app network links (the network.shareWith spec field).
    // Idempotent and best-effort — defensive in case docker did not restore a
    // secondary network membership across the reboot.
    await appNetworkLinker.reconcileAllAppNetworkLinks();

    // Rebuild every mesh app's runtime — namespaces, veths, units, chains and
    // the resolver snapshot are all boot-volatile (/run is tmpfs, iptables is
    // not persisted). Level-based and best-effort like the link pass; the
    // periodic sweep re-drives anything that could not converge here.
    await meshReconciler.reconcileAllMeshApps().catch((e) => {
      log.error(`appStartupManager - mesh boot reconcile failed: ${e.message}`);
    });

    // Rebuild per-app telemetry routing from installed apps and re-sync the
    // daemon. Arcane-only; a no-op elsewhere.
    await telemetrySinkCache.reconcileFromInstalled();
    telemetryIdentityService.resyncAll();

    return results;
  } catch (error) {
    if (error instanceof BootAppsReconcileTimeout) throw error;
    log.error(`appStartupManager - Critical error during recovery: ${error.message}`);
  }
}

/**
 * Removes every installed app, each removal broadcast and each waited for
 * within its deadline (removalDeadline): one removal that never returns does
 * not hold boot.
 * @param {string} reason journal only
 * @returns {Promise<string[]>} the names removal was started for
 */
async function removeAllApps(reason) {
  const removed = [];
  for (const name of await getInstalledAppNamesFromDb()) {
    log.warn(`REMOVAL REASON: ${reason} - removing ${name}`);
    // eslint-disable-next-line no-await-in-loop
    const answer = await removeWithinDeadline(name, (app) => appUninstaller.uninstallApplication(app, { forceKill: true, broadcastRemoval: true }));
    if (answer === TIMED_OUT) log.error(`appStartupManager - ${name} was not removed within its deadline, moving on`);
    removed.push(name);
  }
  return removed;
}

/**
 * Waits for the state pull: what peers kept while this node was dark, a
 * certificate about it and every other node's announcements, without which the
 * rows are this node's own stale view. Bounded by what is left of the sync
 * budget; a pull that does not complete leaves the decision to the clock.
 * @param {number} deadline epoch ms at which the sync budget ends
 * @returns {Promise<boolean>} whether the pull completed in time
 */
async function awaitStatePull(deadline) {
  try {
    await awaitWithin(capabilities.whenUp('appStateSynced', { for: 'bootReconcileDecided' }), Math.max(0, deadline - Date.now()), 'state_pull_timeout');
    return true;
  } catch (error) {
    if (error.message !== 'state_pull_timeout') throw error;
    log.warn('appStartupManager - the state pull did not complete within the sync budget; deciding placement by the clock');
    return false;
  }
}

/**
 * The placement a node without the network's view decides for itself, by the
 * jurors' own rule: a node not back on the network within NODE_DOWN_GRACE_MS
 * of its drop is certified, and its rows are dead from the drop plus the grace,
 * so past that it removes every app, each removal broadcast, as the fast path at
 * process start does. Measured from the drop the stopped process stamped, not
 * from the downtime read at process start. A first boot has no drop. A boot
 * context that could not be read has no drop either, and answers nothing
 * (placed: null): the reconcile holds the apps until the rows answer.
 * @param {{firstBoot: boolean, unreadable?: boolean, lastAlive: ?number}} bootContext
 * @returns {Promise<{placed: boolean|null, removed: string[], failed: Array<{app: string, error: string}>}>}
 */
async function placementByClock(bootContext) {
  if (bootContext.firstBoot) return { placed: true, removed: [], failed: [] };
  if (bootContext.unreadable || !Number.isFinite(bootContext.lastAlive)) return { placed: null, removed: [], failed: [] };
  const sinceDropMs = Date.now() - bootContext.lastAlive;
  if (sinceDropMs <= NODE_DOWN_GRACE_MS) return { placed: true, removed: [], failed: [] };
  log.warn(`appStartupManager - no network view and ${Math.round(sinceDropMs / 1000)}s since the drop, past the ${NODE_DOWN_GRACE_MS / 1000}s grace: the fleet has certified this node; removing all apps`);
  const removed = await removeAllApps('Boot past the node-down grace');
  return { placed: false, removed, failed: [] };
}

// What a wait answers when an owner holds the node out of service.
const OUT_OF_SERVICE = Symbol('outOfService');

/**
 * Decide the apps this node runs after boot: remove them all when the node may
 * run none, otherwise wait for fluxd, confirmation and the app database and
 * reconcile them. A node an owner holds out of service, at any point of this,
 * is left to the removal the hold starts (nodeSelfDefense.initialize): boot
 * removes nothing for it and starts nothing. Boot settles however it ends.
 * @param {object} bootContext AppSyncOrchestrator.readBootContext
 * @returns {Promise<void>}
 */
async function manageAppsOnBoot(bootContext) {
  // On every boot, whatever this one decides, and without waiting for it: a
  // file operation the restart left behind answers its caller's poll as soon as
  // Docker and the database do.
  fileOperationRecovery.takeBackFileOperations()
    .catch((error) => log.error(`appStartupManager - file operation take-back: ${error.message}`));
  capabilities.claim('bootReconcileDecided', 'appStartupManager').starting('deciding what this node keeps');
  let stopWatching = () => {};
  const takenOut = new Promise((resolve) => {
    stopWatching = nodeDosState.onStickyDos(() => resolve(OUT_OF_SERVICE));
  });
  const isOutOfService = () => nodeDosState.getStickyDosMessage() !== null;
  // OUT_OF_SERVICE when the node is held out of service by the time the wait
  // ends, however it ends. A hold released while it waits leaves it waiting.
  const unlessTakenOut = async (work) => {
    const answer = await Promise.race([takenOut, work]);
    if (isOutOfService()) return OUT_OF_SERVICE;
    if (answer !== OUT_OF_SERVICE) return answer;
    const done = await work;
    return isOutOfService() ? OUT_OF_SERVICE : done;
  };
  // What the boot decided, published with boot:settled.
  let decision = 'reconciled';
  const leaveToItsRemoval = () => {
    decision = 'outOfService';
    log.error(`appStartupManager - Node is out of service (${nodeDosState.getStickyDosMessage()}); its removal unloads the apps, and boot starts none`);
  };
  try {
    // ahead of every container start, so no slice in use can be empty here
    await appSlice.stopEmptySlices();
    if (isOutOfService()) {
      leaveToItsRemoval();
      return;
    }
    if (bootContext.firstBoot) {
      log.info('appStartupManager - First boot (no heartbeat history), waiting for sync');
    } else if (bootContext.unreadable) {
      log.warn('appStartupManager - Boot context unreadable: whether locations expired is decided app by app');
    } else {
      // Every stop gets the same grace, announced or not: a node down longer
      // was replaced by the fleet at since + the grace, and the same constant
      // decides here before the sync. This is the fast path of the check the
      // sync then makes for real against the derived rows.
      const locationsExpired = bootContext.downtimeMs > NODE_DOWN_GRACE_MS;

      if (locationsExpired) {
        log.info(`appStartupManager - Locations expired (downtime ${Math.round(bootContext.downtimeMs / 1000)}s, cleanShutdown=${bootContext.cleanShutdown}), removing all apps`);
        await removeAllApps('Locations expired');
        decision = 'locationsExpired';
        return;
      }
    }

    // Locations still valid — wait for daemon + sync then reconcile.
    const DAEMON_TIMEOUT_MS = config.get('system.bootDaemonTimeoutMs');
    try {
      if (await awaitWithin(unlessTakenOut(capabilities.whenUp('daemonReachable', { for: 'bootReconcileDecided' })), DAEMON_TIMEOUT_MS, 'daemon_timeout') === OUT_OF_SERVICE) {
        leaveToItsRemoval();
        return;
      }
    } catch (error) {
      if (error.message === 'daemon_timeout') {
        log.error(`appStartupManager - Daemon not ready after ${DAEMON_TIMEOUT_MS / 1000}s, removing all apps`);
        await removeAllApps('Daemon unavailable');
        decision = 'daemonTimeout';
        return;
      }
      throw error;
    }

    if (await unlessTakenOut(capabilities.whenUp('confirmationStatusKnown', { for: 'bootReconcileDecided' })) === OUT_OF_SERVICE) {
      leaveToItsRemoval();
      return;
    }
    if (!nodeConfirmationService.isConfirmed()) {
      log.info('appStartupManager - Node not confirmed, removing all apps');
      await removeAllApps('Node not confirmed');
      decision = 'notConfirmed';
      return;
    }

    if (nodeDosState.isStickyDosHeldBy(nodeDosState.StickyDosOwner.HOST_STALL)) {
      log.error('appStartupManager - Node is out of service for a host stall; its own removal unloads the apps');
      decision = 'outOfService';
      return;
    }

    if (nodeDosState.isNodeDos()) {
      log.error('appStartupManager - Node is in DOS state, removing all apps');
      await removeAllApps('Node DOS');
      decision = 'dos';
      return;
    }

    const syncDeadline = Date.now() + SYNC_TIMEOUT_MS;
    // A UPnP node is ready once its router has taken its own ports, as it is once
    // its database is: both within the one deadline.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.BOOT_BEFORE_SYNC_WAIT);
    const upnpNode = upnpService.isUPNP();
    try {
      if (await awaitWithin(unlessTakenOut(Promise.all([capabilities.whenUp('appRegistryConsistent', { for: 'bootReconcileDecided' }), upnpNode ? upnpService.whenUPNPReady() : null])), SYNC_TIMEOUT_MS, 'sync_timeout') === OUT_OF_SERVICE) {
        leaveToItsRemoval();
        return;
      }
    } catch (error) {
      if (error.message === 'sync_timeout') {
        if (upnpNode && !upnpService.isUPNPReady()) {
          const reason = `UPnP: the router has not taken this node's ports within ${SYNC_TIMEOUT_MS / 1000}s of its start`;
          nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.UPNP_ROUTER, reason);
          leaveToItsRemoval();
          return;
        }
        log.error(`appStartupManager - DB not ready after ${SYNC_TIMEOUT_MS / 1000}s, removing all apps`);
        await removeAllApps('Sync timeout');
        decision = 'syncTimeout';
        return;
      }
      throw error;
    }

    // The off-list register starts empty on every boot: sweep the row
    // addresses the current list does not carry so their grace runs from now.
    // Best effort — a sweep that fails is logged, and the apps still start.
    try {
      const swept = await appsRepository.sweepOffListRows();
      log.info(`appStartupManager - off-list boot sweep covered ${swept} row address(es)`);
    } catch (error) {
      log.warn(`appStartupManager - off-list boot sweep failed, the register starts empty: ${error.message}`);
    }

    const statePulled = await awaitStatePull(syncDeadline);

    // Anything that would rather act on a container while it is down runs here:
    // FluxOS keeps every container on RestartPolicy 'no', so after a host reboot
    // nothing is running until the reconcile below starts it. Never allowed to stop
    // that reconcile - a node that cannot migrate must still start its apps.
    await migrations.runBefore('bootReconcileDecided');
    // Every instance installed before its resources held a date gets one, once
    // the migrations have written the resources of what they adopt and move. Not
    // awaited: it waits for this node's address, which a node can boot without,
    // and until it lands the announcer dates such an instance by the same rule.
    untilSucceeds('Dating placements', () => placementDates.dateUndatedPlacements());

    // The node-level question, asked where the apps are about to start: by the
    // rows when this node holds the network's view, by the jurors' clock when it
    // does not. A node the network has moved on from removes every app and
    // starts nothing. Rows that cannot be read (placed: null) go on: the
    // reconcile holds the apps until the question answers.
    const placement = statePulled ? await enforceNodePlacement('boot') : await placementByClock(bootContext);
    if (placement.placed === false) {
      log.info(`appStartupManager - the network has moved on from this node; ${placement.removed.length} app(s) removed, nothing to start`);
      decision = 'notPlaced';
      return;
    }

    await prepareInstalledAppStorage();
    // Whether each installed app is still one this node may run, asked of the
    // registry after the migrations have moved every app onto its identity and
    // before any container starts: an app the registry does not list is removed
    // rather than started.
    await specReconciler.convergeAtBoot();
    // What is left must fit this node's hardware, summed over the apps the
    // registry lets it keep: the newest are removed until the rest fit.
    await hardwareValidationService.performBootTimeHardwareValidation();
    // The networks are final here: the migrations renamed them and the removals
    // above deleted theirs.
    await prepareAppFirewall();
    log.info('appStartupManager - Daemon, DB, and node confirmed, reconciling apps');
    await openInstalledAppPorts();
    // Every installed app's ports are wanted before the reconcile can remove an
    // app, whose removal then releases them; the apps start without waiting on
    // the mappings, which follow in the background.
    await portManager.declareInstalledAppsPorts();
    try {
      await reconcileAppsOnBoot({ placement });
    } catch (error) {
      if (!(error instanceof BootAppsReconcileTimeout)) throw error;
      log.error(`appStartupManager - ${error.message}, removing all apps`);
      await removeAllApps('Apps not decided at boot');
      decision = 'notDecided';
    }
  } finally {
    stopWatching();
    capabilities.claim('bootReconcileDecided', 'appStartupManager').raise('boot reconcile has decided what this node keeps');
    fluxEventBus.publish('boot:settled', { decision, firstBoot: bootContext.firstBoot === true });
    log.info('appStartupManager - Boot container state settled');
  }
}

module.exports = {
  manageAppsOnBoot,
  openInstalledAppPorts,
  reconcileAppsOnBoot,
  enforceNodePlacement,
  getStoppedFluxContainers,
  getInstalledAppNamesFromDb,
};
