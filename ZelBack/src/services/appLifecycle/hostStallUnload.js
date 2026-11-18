'use strict';

const config = require('config');
const appKill = require('./appKill');
const appUninstaller = require('./appUninstaller');
const appRecords = require('../appDatabase/appRecords');
const dockerService = require('../dockerService');
const nodeConfirmationService = require('../nodeConfirmationService');
const { removeWithinDeadline } = require('./removalDeadline');
const { withinDeadline, TIMED_OUT } = require('../utils/withinDeadline');
const fluxEventBus = require('../utils/fluxEventBus');
const log = require('../../lib/log');

let unloading = false;

/**
 * Ask docker to stop every container of the app, on its normal grace.
 * @param {string} name
 * @param {Array<object>|null} containers appKill.readContainers
 * @returns {Promise<void>}
 */
async function stopApp(name, containers) {
  await Promise.allSettled(appKill.containersOf(name, containers).map((container) => dockerService.appDockerStop(container)));
}

/**
 * Remove every app from a node whose host is stalled, and make sure none can
 * run again before the network is told.
 *
 * Every app is asked to stop at once, and all of them share one stop window
 * (hostStall.stopWindowMs): a docker that can still deliver a stop signal stops
 * each app cleanly, and one that cannot costs the window once, not once per
 * app. Whatever of each app can still run after the window is killed through
 * its cgroups and checked: an app whose every process is gone or has the kill
 * pending can never run its code again. Then each app gets its normal removal,
 * which tells the network, within its deadline (removalDeadline); nothing of it
 * runs by then, so the removals take turns.
 *
 * The apps are read from the database and from what is on disk, at once, so an
 * app the database cannot list is still found. Docker's records of its
 * containers are read once, within the stop window: on a disk that does not
 * answer they are not waited for further, and every app is still stopped and
 * killed through its slice, with every container outside the slices (appKill).
 * An app is reported with runnable null only when systemd does not say which
 * containers are outside the slices.
 * @param {function(): Promise<string[]>} listNames the installed apps' names
 * @param {function(string): Promise<string>} remove removes an app, answering its UninstallStatus
 * @returns {Promise<void>}
 */
async function unloadForHostStall(listNames, remove) {
  if (unloading) return;
  unloading = true;
  const stopWindowMs = config.get('hostStall.stopWindowMs');
  try {
    // Read at once: a stall that holds one of them is likely to hold the other.
    const [listed, read] = await Promise.all([
      withinDeadline(Promise.resolve().then(listNames), config.get('fluxapps.appRemovalDeadlineMs')).catch(() => null),
      withinDeadline(appKill.readContainers(), stopWindowMs),
    ]);
    const installed = Array.isArray(listed) ? listed : [];
    const containers = Array.isArray(read) ? read : null;
    if (!containers) log.error(`hostStallUnload - docker's container records could not be read (${read === TIMED_OUT ? 'no answer' : 'refused'}); every container outside the app slices is killed`);
    const names = [...new Set([...installed, ...await appKill.appsOnDisk(containers)])];
    log.warn(`hostStallUnload - stopping ${names.length} applications within one ${stopWindowMs / 1000}s window`);
    await withinDeadline(Promise.allSettled(names.map((name) => stopApp(name, containers))), stopWindowMs);

    // With no records, a container outside the slices cannot be named, whatever apps
    // were found: every one is killed and checked, once.
    let outsideSlices;
    if (!containers) {
      const killedIn = await appKill.killOutsideSlices();
      const runnable = await appKill.stillRunnableOutsideSlices();
      outsideSlices = { containers: killedIn?.length ?? null, runnable };
      if (runnable === null) log.error('hostStallUnload - which containers are outside the app slices cannot be known');
      else if (runnable.length) log.error(`hostStallUnload - processes ${runnable.join(', ')} of containers outside the app slices can still run`);
      else log.warn(`hostStallUnload - nothing of the ${killedIn.length} containers outside the app slices can run`);
    }

    const stopped = new Map();
    // eslint-disable-next-line no-restricted-syntax
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      let runnable = await appKill.stillRunnable(name, containers);
      const killed = Boolean(runnable?.length);
      if (killed) {
        log.error(`hostStallUnload - Application ${name} still runs after being asked to stop, killing it`);
        // eslint-disable-next-line no-await-in-loop
        await appKill.kill(name, containers);
        // eslint-disable-next-line no-await-in-loop
        runnable = await appKill.stillRunnable(name, containers);
        if (runnable?.length) {
          log.error(`hostStallUnload - Application ${name} could not be stopped: processes ${runnable.join(', ')} can still run`);
        } else if (runnable) {
          log.warn(`hostStallUnload - Application ${name} can no longer run`);
        }
      }
      if (runnable === null) log.error(`hostStallUnload - Application ${name}: whether it can still run cannot be known`);
      stopped.set(name, { killed, runnable });
    }
    // runnable: the processes of each app that can still run its code, empty when
    // none can, null when that cannot be known; outsideSlices, when the records could
    // not be read: how many containers outside the slices were killed, and which of
    // their processes can still run
    fluxEventBus.publish('hostStall:appsStopped', {
      apps: names.map((name) => ({ app: name, ...stopped.get(name) })),
      ...(outsideSlices ? { outsideSlices } : {}),
    });

    // eslint-disable-next-line no-restricted-syntax
    for (const name of names) {
      log.warn(`hostStallUnload - Application ${name} going to be removed: host stall`);
      // eslint-disable-next-line no-await-in-loop
      const outcome = await removeWithinDeadline(name, remove)
        .catch(() => appUninstaller.UninstallStatus.FAILED);
      const { killed, runnable } = stopped.get(name);
      if (runnable?.length === 0 && outcome !== appUninstaller.UninstallStatus.REMOVED && outcome !== appUninstaller.UninstallStatus.SKIPPED) {
        log.warn(`hostStallUnload - Application ${name} was not removed (${outcome}), and can no longer run`);
      }
      fluxEventBus.publish('hostStall:appUnloaded', {
        app: name, removal: outcome, killed, runnable,
      });
    }
  } finally {
    unloading = false;
  }
}

/**
 * The unload a host stall starts, over this node's installed apps, each removal
 * telling the network when the node can send. Nothing awaits it, so its failure
 * is logged here.
 * @returns {Promise<void>}
 */
async function unload() {
  try {
    await unloadForHostStall(
      () => appRecords.hostedInstances().names(),
      async (name) => (await appUninstaller.uninstallApplication(name, {
        forceKill: true, broadcastRemoval: nodeConfirmationService.canSendMessages(),
      })).status,
    );
  } catch (error) {
    log.error(`hostStallUnload - app removal (host stall) failed: ${error.message}`);
  }
}

/**
 * Whether a host stall's unload has the node: every other removal gives way to it.
 * @returns {boolean}
 */
function isUnloading() {
  return unloading;
}

module.exports = {
  unloadForHostStall,
  unload,
  isUnloading,
};
