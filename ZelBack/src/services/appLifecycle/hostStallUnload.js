'use strict';

const config = require('config');
const appKill = require('./appKill');
const appUninstaller = require('./appUninstaller');
const appRecords = require('../appDatabase/appRecords');
const dockerService = require('../dockerService');
const { removeWithinDeadline } = require('./removalDeadline');
const { withinDeadline } = require('../utils/withinDeadline');
const fluxEventBus = require('../utils/fluxEventBus');
const log = require('../../lib/log');

let unloading = false;

/**
 * Ask docker to stop every container of the app, on its normal grace, each named
 * by the id its slice holds it under.
 * @param {string} name
 * @returns {Promise<void>}
 */
async function stopApp(name) {
  const ids = await appKill.containersOf(name);
  await Promise.allSettled((ids ?? []).map((id) => dockerService.appDockerStopById(id)));
}

/**
 * Remove every app from a node whose host is stalled, and make sure none can
 * run again before the network is told.
 *
 * Every app is asked to stop at once, and all of them share one stop window
 * (hostStall.stopWindowMs): a docker that can still deliver a stop signal stops
 * each app cleanly, and one that cannot costs the window once, not once per
 * app. Whatever of each app can still run after the window is killed through
 * its slice and checked: an app whose every process is gone or has the kill
 * pending can never run its code again. Then each app gets its normal removal,
 * which tells the network, within its deadline (removalDeadline); nothing of it
 * runs by then, so the removals take turns.
 *
 * The apps are read from the database and from their slices, at once, so an
 * app the database cannot list is still found. Everything about an app's
 * containers is read from its slice (appKill), so nothing here waits on docker
 * but the stop itself. The reconciler starts nothing while the stall holds the
 * node out of service. An app is reported with runnable null only when systemd
 * does not answer for its slice.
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
    const [listed, onDisk] = await Promise.all([
      withinDeadline(Promise.resolve().then(listNames), config.get('fluxapps.appRemovalDeadlineMs')).catch(() => null),
      withinDeadline(appKill.appsOnDisk(), stopWindowMs).catch(() => null),
    ]);
    const names = [...new Set([...(Array.isArray(listed) ? listed : []), ...(Array.isArray(onDisk) ? onDisk : [])])];
    log.warn(`hostStallUnload - stopping ${names.length} applications within one ${stopWindowMs / 1000}s window`);
    await withinDeadline(Promise.allSettled(names.map((name) => stopApp(name))), stopWindowMs);

    const stopped = new Map();
    // eslint-disable-next-line no-restricted-syntax
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      let runnable = await appKill.stillRunnable(name);
      const killed = Boolean(runnable?.length);
      if (killed) {
        log.error(`hostStallUnload - Application ${name} still runs after being asked to stop, killing it`);
        // eslint-disable-next-line no-await-in-loop
        await appKill.kill(name);
        // eslint-disable-next-line no-await-in-loop
        runnable = await appKill.stillRunnable(name);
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
    // none can, null when that cannot be known
    fluxEventBus.publish('hostStall:appsStopped', {
      apps: names.map((name) => ({ app: name, ...stopped.get(name) })),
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
 * told to the network and cancelling an install of its app that is running.
 * Nothing awaits it, so its failure is logged here.
 * @returns {Promise<void>}
 */
async function unload() {
  try {
    await unloadForHostStall(
      () => appRecords.hostedInstances().names(),
      async (name) => (await appUninstaller.uninstallApplication(name, {
        forceKill: true, skipGuard: true, broadcastRemoval: true,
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
