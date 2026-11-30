'use strict';

// Node self-defence: this node removes every app it runs the moment it is no
// longer a member. Membership is a chain fact every node reads the same way,
// so the node's own reading is the authority and nothing is corroborated:
//   - its daemon says it is not confirmed (the status topic publishes on
//     change, so this arrives with the block that dropped it);
//   - its daemon has gone stale (nodeConfirmationService, DAEMON_STALE_MS);
//   - its own DOS score has crossed the limit (nodeDosState.onNodeDos);
//   - an owner holds it out of service (nodeDosState.onStickyDos), a hold set
//     before this subscribes among them: the boot path removes nothing for a
//     hold and leaves it to this.
// Each is an event; there is no loop. The boot path makes the same three
// checks before it starts anything (appStartupManager.manageAppsOnBoot).
//
// The network's view of OTHER nodes is not this module's business: a listed
// node that dies is certified by its jurors (nodeDownService); an address
// that leaves the node list is negated by every node's own derivation
// (offListDepartures). Neither needs a probe or an event from here.
const config = require('config');
const serviceHelper = require('../serviceHelper');
const nodeDosState = require('../nodeDosState');
const nodeConfirmationService = require('../nodeConfirmationService');
const capabilities = require('../utils/capabilities');
const log = require('../../lib/log');
const appUninstaller = require('../appLifecycle/appUninstaller');
const appRecords = require('../appDatabase/appRecords');
const hostStallUnload = require('../appLifecycle/hostStallUnload');
const { removeWithinDeadline } = require('../appLifecycle/removalDeadline');
const operationRegistry = require('../utils/operationRegistry');
const appRemovedMessage = require('../utils/appRemovedMessage');

let removalInProgress = false;

/**
 * Removes every installed app, and every app an operation is installing or
 * redeploying: a removal stops that operation at its next step, so nothing it
 * goes on to create is left. Once the network reads a removal naming several
 * apps they are removed at once, and their announcements go out together
 * (keptRemovals); until then one after another, spaced.
 *
 * Re-lists after each pass: an app installed while the sweep ran, or one the
 * uninstaller deferred, is not in the first list. Stops when a pass finds
 * nothing, or removes nothing — what stayed is returned and logged by name
 * with the uninstaller's own answer, so a stuck app is a fact in the log and
 * not a "removed" that never happened. A second trigger during a sweep is
 * folded into it: the running sweep re-lists until nothing is left, so it sees
 * whatever the second trigger saw. Each removal is waited for within its
 * deadline (removalDeadline), and the sweep gives way to a host stall's unload,
 * which has the node.
 *
 * @param {string} reason why this node is no longer a member
 * @returns {Promise<{removed: number, remaining: Array<{name: string, status: string, reason: string|null}>, folded?: boolean}>}
 */
async function removeAllAppsLocally(reason) {
  if (removalInProgress) return { removed: 0, remaining: [], folded: true };
  removalInProgress = true;
  let removed = 0;
  let remaining = [];
  try {
    for (;;) {
      if (hostStallUnload.isUnloading()) break;
      // eslint-disable-next-line no-await-in-loop
      const names = [...new Set([...await appRecords.hostedInstances().names(), ...operationRegistry.listArriving()])];
      if (names.length === 0) break;

      let removedThisPass = 0;
      remaining = [];
      const removeOne = async (name) => {
        log.warn(`nodeSelfDefense - removing ${name}: ${reason}`);
        const answer = await removeWithinDeadline(name, (app) => appUninstaller.uninstallApplication(app, { forceKill: true, broadcastRemoval: true }));
        // TIMED_OUT or STILL_REMOVING: the removal is still running
        const result = typeof answer === 'string' ? { status: answer, reason: null } : answer;
        if (result.status === appUninstaller.UninstallStatus.REMOVED) {
          removedThisPass += 1;
          log.warn(`nodeSelfDefense - ${name} removed`);
        } else if (result.status !== appUninstaller.UninstallStatus.SKIPPED) {
          remaining.push({ name, status: result.status, reason: result.reason ?? null });
        }
      };
      if (appRemovedMessage.namesSeveralApps()) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(names.map(removeOne));
      } else {
        for (const name of names) {
          if (hostStallUnload.isUnloading()) break;
          // eslint-disable-next-line no-await-in-loop
          await removeOne(name);
          // Each removal sends its own fluxappremoved, and every node relays each
          // message: unspaced, a node holding maxAppsPerNode apps sends that many at once.
          // eslint-disable-next-line no-await-in-loop
          await serviceHelper.delay(config.get('fluxapps.nodeMonitorRemovalDelayMs'));
        }
      }
      removed += removedThisPass;
      if (removedThisPass === 0) break;
    }
  } finally {
    removalInProgress = false;
  }

  if (remaining.length) {
    const named = remaining.map((app) => `${app.name}=${app.status}${app.reason ? ` (${app.reason})` : ''}`).join(', ');
    log.error(`nodeSelfDefense - ${remaining.length} app(s) stayed after the sweep (${reason}): ${named}`);
  } else {
    log.info(`nodeSelfDefense - every app removed (${reason}): ${removed}`);
  }
  return { removed, remaining };
}

function sweep(reason) {
  return removeAllAppsLocally(reason).catch((error) => {
    log.error(`nodeSelfDefense - sweep failed (${reason}): ${error.message}`);
  });
}

function initialize() {
  capabilities.onDown('nodeConfirmed', () => {
    log.info('nodeSelfDefense - confirmation lost, removing every app');
    return sweep('node lost confirmation');
  });
  nodeConfirmationService.onDaemonStale(() => {
    log.info('nodeSelfDefense - daemon stale, removing every app');
    return sweep('daemon unreachable');
  });
  nodeDosState.onNodeDos(() => {
    log.info('nodeSelfDefense - DOS state reached the limit, removing every app');
    return sweep('DOS state >= 100');
  });
  nodeDosState.onStickyDos((owner, reason) => {
    log.info(`nodeSelfDefense - held out of service by ${owner} (${reason}), removing every app`);
    // a stalled host's removals could hang on the stall: they are its unload's
    if (owner === nodeDosState.StickyDosOwner.HOST_STALL) return hostStallUnload.unload();
    return sweep(`held out of service: ${reason}`);
  });
}

module.exports = {
  initialize,
  removeAllAppsLocally,
};
