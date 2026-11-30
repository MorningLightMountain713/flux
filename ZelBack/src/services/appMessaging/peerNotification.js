'use strict';

const os = require('os');
const nodeConfirmationService = require('../nodeConfirmationService');
const networkStateService = require('../networkStateService');
const capabilities = require('../utils/capabilities');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const geolocationService = require('../geolocationService');
const ownMessages = require('./ownMessages');
const appRunningMessageVersion = require('../utils/appRunningMessage');
const { isAppRunningEntry } = require('../utils/broadcastShape');
const meshBroadcast = require('../appMesh/meshBroadcast');
const log = require('../../lib/log');
const globalState = require('../utils/globalState');
const appRecords = require('../appDatabase/appRecords');
const placementDates = require('../appLifecycle/placementDates');
const keptRemovals = require('../appLifecycle/keptRemovals');
const appReconciler = require('../appMonitoring/appReconciler');
const { resolveRegisteredSpec } = require('../utils/specCutover');

const fluxEventBus = require('../utils/fluxEventBus');
const { ANNOUNCE_INTERVAL_MS } = require('../utils/appConstants');


let broadcastTimer = null;
let broadcastInProgress = false;
let rebroadcastNeeded = false;
let overrunning = false;

// Whether this node announces at all, and the only thing that decides whether a
// cycle arms the next one. A cycle ends by scheduling its successor, so a stop
// that clears the pending timer alone is undone a moment later by the work it
// was trying to end - the announcement loop outlives every stop taken while it
// is running.
//
// Ours rather than an abort signal's: FluxController's `aborted` is reset the
// moment its lock frees, so which of the two resumes first decides whether the
// loop survives its own abort. Nothing resets this.
let broadcasting = false;

// Held for the whole of a cycle, so a stop can wait for the cycle in flight
// rather than returning while it is still running. A teardown that returns
// before the thing is torn down is the same lie as a stop that does not stop.
// A removal waits on it too, which is why it lives in globalState. It has no max-hold
// bound: scheduleNextBroadcast already measures every cycle and warns when one outruns
// ANNOUNCE_INTERVAL_MS, so an overrun is detected where it means something.
const cycleLock = globalState.announceCycle;

/**
 * Schedule the next announcement so that the PERIOD is fixed, rather than the
 * gap between one cycle ending and the next beginning.
 *
 * The cycle's own duration is subtracted, so the work does not sit inside the
 * thing it is timed against: a timer recreated after the cycle makes the real
 * period `interval + however long the cycle took`, and a node announcing every
 * 70s while its configuration says 30 keeps a row alive that expires at 63.
 *
 * Measured monotonically. A wall clock can step backwards over an NTP
 * correction, and a negative elapsed would push the next announcement away by
 * the size of the step.
 *
 * @param {bigint} startedAt process.hrtime.bigint() taken when the cycle began
 */
function scheduleNextBroadcast(startedAt) {
  if (broadcastTimer) clearTimeout(broadcastTimer);
  // Asked here rather than at the caller, because every path that ends a cycle
  // arrives here and a stop must be honoured by all of them.
  if (!broadcasting) {
    broadcastTimer = null;
    return;
  }

  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  // Said once on the transition and once when it clears, never per cycle. A
  // node whose cycle no longer fits its interval announces itself less often
  // than the row it keeps alive, and its presence on the network decays with
  // nothing anywhere saying so.
  if (elapsedMs > ANNOUNCE_INTERVAL_MS) {
    if (!overrunning) {
      overrunning = true;
      log.warn(`peerNotification - a broadcast cycle took ${Math.round(elapsedMs)}ms against a ${ANNOUNCE_INTERVAL_MS}ms interval; this node is announcing itself less often than the location row it refreshes`);
    }
  } else if (overrunning) {
    overrunning = false;
    log.info('peerNotification - broadcast cycles fit inside their interval again');
  }

  // Clamped at zero rather than scheduled into the past. A cycle that outran
  // its interval runs again immediately, which is the most the node can do.
  broadcastTimer = setTimeout(() => {
    checkAndNotifyPeersOfRunningApps();
  }, Math.max(0, ANNOUNCE_INTERVAL_MS - elapsedMs));
}

// An announcement is the refutation of a certificate about this node — but
// only if the network heard it. From the moment every peer is gone until the
// return check has read the store the network kept while this node was dark,
// nothing is announced and nothing is stored: an announcement no peer carried
// would refute, in this node's own store, a certificate it never heard of,
// and the check would keep apps the network has already replaced.
let announcementsHeld = null;

/**
 * Hold the announcements: no cycle broadcasts or stores until released.
 * Said once per hold.
 * @param {string} reason
 */
function holdAnnouncements(reason) {
  if (announcementsHeld) return;
  announcementsHeld = reason;
  log.info(`peerNotification - announcements held: ${reason}`);
}

/** Release the hold; the caller announces if the rows still place it. */
function releaseAnnouncements() {
  if (!announcementsHeld) return;
  announcementsHeld = null;
  log.info('peerNotification - announcements released');
}

/**
 * Start announcing, and keep announcing.
 *
 * Idempotent: a second call while the loop is running is not a second loop.
 *
 * @returns {void}
 */
function startBroadcasting() {
  if (broadcasting) return;
  broadcasting = true;
  checkAndNotifyPeersOfRunningApps();
}

/**
 * Stop announcing, and return once the cycle in flight has finished.
 *
 * @returns {Promise<void>}
 */
async function stopBroadcasting() {
  broadcasting = false;
  if (broadcastTimer) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }
  // The queued repeat goes with the stop. Left set, it is a cycle the next
  // start would run before the one it schedules for itself.
  rebroadcastNeeded = false;
  await cycleLock.waitReady();
}

// How many of its own list updates a node that moved waits before it announces.
// Its peers refuse an announcement at an address their lists do not hold yet, and
// each list updates on its own schedule, on a block and not within 25 s of the last
// update. Three of this node's updates span all but a peer that has fallen behind,
// which keeps the rows the move carried and hears the next timed announcement.
const LIST_UPDATES_AFTER_MOVE = 3;

// A move of this node's own has not been announced at its new address.
let moveUnannounced = false;
// This node's list updates still to come before it announces that move.
let listUpdatesDue = 0;

function onListUpdated() {
  if (!listUpdatesDue) return;
  listUpdatesDue -= 1;
  if (listUpdatesDue) return;
  log.info('peerNotification - peers have had time to list this node where it moved, broadcasting');
  checkAndNotifyPeersOfRunningApps();
}

// How long the first announcement waits for the reconciler's first pass over the
// apps held at boot before it goes out anyway.
const BOOT_RECONCILE_PASS_DEADLINE_MS = 2 * 60 * 1000;

/**
 * The entries of a version 2 announcement: each app once, by its name, hash and the
 * earliest time this node took any of its replicas.
 * @param {object[]} apps the version 3 entries, one per replica
 * @returns {Array<{name: string, hash: string, runningSince: string}>}
 */
function versionTwoEntries(apps) {
  const byName = new Map();
  apps.forEach(({ name, hash, runningSince }) => {
    const held = byName.get(name);
    if (!held || runningSince < held.runningSince) byName.set(name, { name, hash, runningSince });
  });
  return [...byName.values()];
}

/**
 * Resolves when `bootReconcilePassed` is up, or at the deadline.
 * @returns {Promise<void>}
 */
async function waitForBootReconcilePass() {
  if (capabilities.isUp('bootReconcilePassed')) return;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve('deadline'), BOOT_RECONCILE_PASS_DEADLINE_MS);
    timer.unref?.();
  });
  const outcome = await Promise.race([capabilities.whenUp('bootReconcilePassed'), deadline]);
  clearTimeout(timer);
  if (outcome === 'deadline') {
    const draining = appReconciler.bootDrainingIds();
    log.warn(`peerNotification - announcing before the boot reconcile pass finished, ${draining.length} still in flight: ${draining.join(', ')}`);
  }
}

function initialize() {
  fluxNetworkHelper.onOwnMoveUnderwayChange((underway) => {
    if (underway) moveUnannounced = true;
  });
  networkStateService.onUpdated(onListUpdated);
  capabilities.onDown('nodeMessageCapable', () => { listUpdatesDue = 0; });
  capabilities.onUp('nodeMessageCapable', () => {
    listUpdatesDue = 0;
    if (!broadcasting) return;
    if (moveUnannounced) {
      listUpdatesDue = LIST_UPDATES_AFTER_MOVE;
      return;
    }
    log.info('peerNotification - Message capability regained, triggering immediate broadcast');
    checkAndNotifyPeersOfRunningApps();
  });
}

async function checkAndNotifyPeersOfRunningApps() {
  if (broadcastInProgress) {
    rebroadcastNeeded = true;
    log.info('Broadcast cycle already in progress, will rebroadcast when complete');
    return;
  }
  broadcastInProgress = true;
  // Taken before any work, so the schedule below subtracts the WHOLE cycle -
  // including the paths that give up early, which cost time too.
  const startedAt = process.hrtime.bigint();
  // The release is bound to THIS acquisition, so the finally below can only
  // hand back the slot this cycle took, and only once it has taken one.
  let releaseCycle = null;
  try {
    // Observation only. The lock above is what a caller waiting on a cycle in
    // flight actually waits for.
    fluxEventBus.publish('app:announcing', {});
    if (!nodeConfirmationService.canSendMessages()) {
      log.info('checkAndNotifyPeersOfRunningApps - Node cannot send messages, skipping broadcast');
      return;
    }
    if (announcementsHeld) return; // said once, at the hold

    // The snapshot waits for the reconciler's first pass over the apps held at
    // boot (`bootReconcilePassed`): a pass that cannot recreate a container
    // uninstalls the app, and a claim made before it would have to be taken back
    // by a broadcast that is best-effort. Resolves immediately in steady state.
    // Capped here, so a wedged reconcile cannot block the node's network presence.
    await waitForBootReconcilePass();

    await fluxNetworkHelper.waitForLocalSocketAddress();

    // A cycle is in flight from the snapshot to the broadcast, and a removal waits
    // for it so the two go out in the order they happened. The waits above are
    // outside it, so a node waiting for its address holds up no removal.
    releaseCycle = await cycleLock.acquire();

    // The removals this node could not announce when it made them, sent before the
    // snapshot is stamped, so a claim in it outranks them. After a move of this
    // node's own, not before its peers have had time to list it where it is now,
    // or they refuse them.
    if (!listUpdatesDue) {
      await keptRemovals.announceKeptRemovals(fluxNetworkHelper.getKnownLocalSocketAddress())
        .catch((error) => log.error(`checkAndNotifyPeersOfRunningApps - kept removals not announced: ${error.message}`));
    }

    // Stamped where the snapshot is taken, not where the message is built: every
    // consumer reads broadcastedAt as the time these apps were installed here, and
    // a stamp taken after the per-app reads below would out-rank a removal that
    // happened while they ran. The address is read with it: a move of this node's
    // own switches its address inside the cycle lock, so the two are on the same
    // side of it, and the move carries every row reported before it.
    const snapshotAt = Date.now();
    const localSocketAddr = fluxNetworkHelper.getKnownLocalSocketAddress();
    if (!localSocketAddr) {
      throw new Error('Unable to detect Flux IP address');
    }

    const hostedInstances = (await appRecords.hostedInstances().apps()).map((record) => record.record);

    // Resolve each installed spec to its cleartext view for component/syncthing
    // introspection. Enterprise (encrypted) apps must be decrypted first — the
    // SealedSpecV8 wrapper has no componentNames()/hasSyncthing(). The node
    // installed these apps, so it can decrypt them. One that fails to resolve is logged
    // and still announced (below); only what needs its readable view is left off.
    const resolvedViews = new Map();
    // eslint-disable-next-line no-restricted-syntax
    for (const inst of hostedInstances) {
      // eslint-disable-next-line no-await-in-loop
      const view = await resolveRegisteredSpec(inst);
      if (view) {
        resolvedViews.set(inst.name, view);
      } else {
        log.warn(`peerNotification - could not resolve spec for ${inst.name}; announcing it without mesh fields this cycle`);
      }
    }

    // hourly resync trigger: let the reconciler bring any drifted containers
    // (crashed, orphaned, missed events) back to their desired state — a local
    // health concern; its result no longer gates what we broadcast.
    appReconciler.enqueueAll('hourly').catch((err) => log.error(`peerNotification - reconcile sweep failed: ${err.message}`));

    // Broadcast presence: every app installed on this node, irrespective of
    // container liveness. A fluxapprunning entry means "assigned here", not
    // "containers up" — a crashed container is recovered locally, not relocated,
    // and liveness is handled at the routing layer. Each entry's `state`
    // (active/draining/stopping) carries the LB lifecycle.
    //
    // The snapshot is whole, so an app left out of it is released at every peer. An app
    // whose spec cannot be decrypted this cycle is still held here and is still named;
    // only the mesh fields, which are read off the readable view, are left off it.
    //
    // An app a broadcast removal is handing back is not held any more, from the
    // decision onwards (globalState.departingApps), and neither is a replica of one.
    // So is an app boot has not yet confirmed this node still holds: naming it would
    // renew a location record that may have expired, and the boot check would then
    // read it as valid.
    const applicationsToBroadcast = hostedInstances.filter(
      (inst) => !globalState.departingApps.has(inst.name) && !globalState.unconfirmedApps.has(inst.name),
    );
    const mesh = await meshBroadcast.meshBroadcastFields(
      applicationsToBroadcast.filter((inst) => resolvedViews.has(inst.name)),
      resolvedViews,
    );
    const apps = [];
    try {
      // eslint-disable-next-line no-restricted-syntax
      for (const application of applicationsToBroadcast) {
        const appName = application.name;
        // One entry per identity this node holds: a co-located app reports each
        // replica; loose and pre-qualification installs report the single untagged
        // entry. Read from the installed set, NOT from docker — this message states
        // what the node is assigned, and assignment does not change when a container
        // stops, dies or is rebuilt.
        // eslint-disable-next-line no-await-in-loop
        const replicas = (await appRecords.hostedInstances().keys(appName)).map((key) => key.replica);
        const identities = (replicas.length > 0 ? replicas : [null])
          .filter((identity) => !globalState.departingApps.has(appName, identity));
        // eslint-disable-next-line no-restricted-syntax
        for (const identity of identities) {
          // eslint-disable-next-line no-await-in-loop
          const runningOnMyNodeSince = await placementDates.announcedSince(appName, identity, localSocketAddr);
          apps.push({
            name: appName,
            hash: application.hash || '',
            runningSince: runningOnMyNodeSince,
            state: globalState.getAppShutdownPipelineState(appName) ?? 'active',
            ...(identity != null ? { replica: identity } : {}),
            ...(mesh.perApp.get(appName) ?? {}),
          });
        }
      }
      // An empty snapshot is NEVER broadcast: peers read an empty v2 message as
      // "this node holds nothing", which releases every seat it had reserved and
      // erases it from the derived running set. Every legitimate correction has a
      // targeted mechanism instead (fluxappremoved on uninstall, sigterm/TTL
      // expiry for wiped or dead nodes).
      if (apps.length === 0) {
        return;
      }
      // Version 3 once every node reads it; until then version 2 exactly, one entry
      // per app. Every peer refuses a message whose entries are not exactly its
      // version's, so an app this node cannot state that way - an installed app
      // without its specification's hash - is left out, and named.
      const version = appRunningMessageVersion.sendsVersion3() ? 3 : 2;
      const entries = version === 3 ? apps : versionTwoEntries(apps);
      const announced = entries.filter((entry) => isAppRunningEntry(entry, version));
      const unannounced = [...new Set(entries.filter((entry) => !isAppRunningEntry(entry, version)).map((entry) => entry.name))];
      if (unannounced.length) {
        log.warn(`checkAndNotifyPeersOfRunningApps - installed apps without a name and hash are not announced: ${unannounced.join(', ')}`);
      }
      if (announced.length === 0) {
        return;
      }
      const appRunningMessage = {
        type: 'fluxapprunning',
        version,
        apps: announced,
        ip: localSocketAddr,
        broadcastedAt: snapshotAt,
        osUptime: os.uptime(),
        staticIp: geolocationService.isStaticIP(),
        // The block every mesh voucher in this broadcast commits to; present
        // only when at least one entry carries mesh fields.
        ...(mesh.anchor && announced.some((entry) => Object.hasOwn(entry, 'meshCa')) ? { meshAnchor: mesh.anchor } : {}),
      };
      // The announcement is one fact, recorded here as a peer records it and then
      // sent: a peer that links while it is being sent is answered from this record
      // by the state sync its link starts. A node that cannot sign as itself sends
      // nothing a peer would accept, so it records nothing either: its own view of
      // where it runs stays the network's view.
      const own = await ownMessages.record(appRunningMessage);
      if (!own) {
        log.warn('checkAndNotifyPeersOfRunningApps - this node cannot sign as itself; its running apps are not announced');
        return;
      }
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPS_BEFORE_ANNOUNCEMENT_SENT);
      await own.send();
      fluxEventBus.publish('app:running', { apps: announced, ip: appRunningMessage.ip, unannounced });
      log.info(`App Running Message broadcasted: ${announced.length} apps`);
      moveUnannounced = false;
      listUpdatesDue = 0;
    } catch (err) {
      log.error(err);
    }
    const { runningAppsCache } = globalState;
    runningAppsCache.clear();
    apps.forEach((app) => {
      runningAppsCache.add(app.name);
    });
    log.info(`Running Apps cache updated with ${runningAppsCache.size} apps`);
    log.info('Running Apps broadcasted');
  } catch (error) {
    log.error(error);
  } finally {
    broadcastInProgress = false;
    if (releaseCycle) releaseCycle();
    if (rebroadcastNeeded) {
      rebroadcastNeeded = false;
      setImmediate(() => checkAndNotifyPeersOfRunningApps());
    } else {
      scheduleNextBroadcast(startedAt);
    }
  }
}

module.exports = {
  initialize,
  checkAndNotifyPeersOfRunningApps,
  startBroadcasting,
  stopBroadcasting,
  holdAnnouncements,
  releaseAnnouncements,
};
