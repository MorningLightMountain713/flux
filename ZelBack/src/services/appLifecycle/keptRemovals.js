'use strict';

// How this node tells the network it removed an app (fluxappremoved), and the
// removals it could not announce when it made them. Removals asked to be sent while
// others are being sent go out together in the next turn: once the network reads a
// removal naming several apps (appRemovedMessage), the turn's apps go in one
// message. A kept removal is kept, by app and replica, for as long as a peer could
// still hold this node's location row of the app - until this node's own row of it
// expires - and the announcement cycle sends it once peers accept this node's
// messages.

const config = require('config');
const dbHelper = require('../dbHelper');
const log = require('../../lib/log');
const nodeConfirmationService = require('../nodeConfirmationService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const appRecords = require('../appDatabase/appRecords');
const registryManager = require('../appDatabase/registryManager');
const ownMessages = require('../appMessaging/ownMessages');
const appRemovedMessage = require('../utils/appRemovedMessage');

// the removals asked to be sent and not yet in a turn, in the order asked
const asked = [];
// the turn being sent, while one is
let sending = null;

function keptStore() {
  return {
    database: dbHelper.databaseConnection().db(config.get('database.local.database')),
    collection: config.get('database.local.collections.unannouncedRemovals'),
  };
}

// A removal names apps, not replicas: every node reads a removal by the app's name, and
// a replica's siblings here are named again by this node's next announcement.
function removalMessage(appName, ip) {
  return {
    type: 'fluxappremoved', version: 1, appName, ip, broadcastedAt: Date.now(),
  };
}

/**
 * The messages that tell one turn's removals from `ip`: one message naming every app
 * once the network reads that, one message each until then.
 * @param {{appName: string}[]} removals
 * @param {string} ip
 * @returns {object[]}
 */
function turnMessages(removals, ip) {
  const names = [...new Set(removals.map((removal) => removal.appName))];
  if (appRemovedMessage.namesSeveralApps()) {
    return [{
      type: 'fluxappremoved', version: 2, apps: names, ip, broadcastedAt: Date.now(),
    }];
  }
  return names.map((appName) => removalMessage(appName, ip));
}

/**
 * Sends what is asked for, in turns: the removals asked for while one turn is sent
 * go out together in the next. Each message is recorded here as a peer records it,
 * then sent (ownMessages); one this node cannot sign is neither, and one that fails
 * leaves the others of its turn to go.
 * @returns {Promise<void>}
 */
async function sendAsked() {
  while (asked.length) {
    const turn = asked.splice(0);
    try {
      const byIp = new Map();
      turn.forEach((removal) => byIp.set(removal.ip, [...(byIp.get(removal.ip) || []), removal]));
      const sent = new Set();
      // eslint-disable-next-line no-restricted-syntax
      for (const [ip, removals] of byIp) {
        // eslint-disable-next-line no-restricted-syntax
        for (const message of turnMessages(removals, ip)) {
          log.info(`Broadcasting appremoved message for ${message.apps ? message.apps.join(', ') : message.appName} to the network`);
          const names = message.apps || [message.appName];
          try {
            // eslint-disable-next-line no-await-in-loop
            const announced = await ownMessages.announce(message);
            if (announced) names.forEach((appName) => sent.add(`${ip}\u0000${appName}`));
            else log.warn(`appremoved message for ${names.join(', ')} not sent: this node cannot sign as itself`);
          } catch (error) {
            log.warn(`appremoved message for ${names.join(', ')} not sent: ${error.message}`);
          }
        }
      }
      turn.forEach(({ appName, ip, resolve }) => resolve(sent.has(`${ip}\u0000${appName}`)));
    } catch (error) {
      turn.forEach(({ reject }) => reject(error));
    }
  }
  sending = null;
}

/**
 * Sends this node's fluxappremoved for an app, from `ip`, and records it here.
 * @param {string} appName
 * @param {string} ip This node's socket address now.
 * @returns {Promise<boolean>} Once the turn naming it is done: whether its message
 *   was sent - false when this node cannot sign as itself, or recording or sending it
 *   failed.
 */
function sendRemoval(appName, ip) {
  const sent = new Promise((resolve, reject) => {
    asked.push({
      appName, ip, resolve, reject,
    });
  });
  if (!sending) sending = sendAsked();
  return sent;
}

/**
 * Records here, signed from `ip`, a removal this node cannot announce now, as a peer
 * records it, so it counts itself as not running the app while the removal waits to
 * be sent. Never throws.
 * @param {string} appName
 * @param {string} ip This node's socket address now.
 * @returns {Promise<void>}
 */
async function recordUnannouncedRemoval(appName, ip) {
  try {
    await ownMessages.record(removalMessage(appName, ip));
  } catch (error) {
    log.error(`${appName} removed, and its removal could not be recorded here: ${error.message}`);
  }
}

/**
 * Keeps a removal this node cannot announce now, until this node's own location
 * row of the app expires: its newest signed announcement naming the app, from
 * whichever address it made it. With no unexpired row there is nothing for the
 * announcement to cancel, and nothing is kept. Never throws.
 * @param {string} appName
 * @param {string|null} replica The replica removed; null for the loose instance.
 * @returns {Promise<void>}
 */
async function keepRemoval(appName, replica) {
  try {
    const key = await fluxNetworkHelper.getFluxNodePublicKey();
    const own = key ? (await registryManager.signedHoldersOf(appName, Date.now())).find((holder) => holder.key === key) : null;
    const expireAt = own?.expireAt ?? null;
    if (!expireAt || expireAt <= new Date()) {
      log.warn(`${appName} removed without announcing it, and no location row of it on this node is left for an announcement to cancel`);
      return;
    }
    const { database, collection } = keptStore();
    await dbHelper.updateOneInDatabase(
      database,
      collection,
      { appName, replica: replica ?? null },
      { $set: { appName, replica: replica ?? null }, $max: { expireAt } },
      { upsert: true },
    );
    log.warn(`${appName} removed without announcing it; its removal is kept for the announcement cycle`);
  } catch (error) {
    log.error(`${appName} removed without announcing it, and its removal could not be kept: ${error.message}`);
  }
}

/**
 * Whether this node hosts the instance a kept removal names again: that replica,
 * or, for the loose instance, any instance of the app.
 * @param {string} appName
 * @param {string|null} replica
 * @returns {Promise<boolean>}
 */
async function hostedAgain(appName, replica) {
  const replicas = (await appRecords.hostedInstances().keys(appName)).map((key) => key.replica ?? null);
  return replica == null ? replicas.length > 0 : replicas.includes(replica);
}

/**
 * Announces the kept removals from this node's address now, together, and forgets
 * them. One whose location row has expired since, or whose instance this node
 * hosts again, is forgotten unsent. Sends and forgets nothing while peers do not
 * accept this node's messages; a removal not sent - this node cannot sign, or the
 * send fails - stays kept.
 * @param {string} ip This node's socket address now.
 * @returns {Promise<void>}
 */
async function announceKeptRemovals(ip) {
  if (!ip || !nodeConfirmationService.canSendMessages()) return;
  const { database, collection } = keptStore();
  const kept = await dbHelper.findInDatabase(database, collection, {}, { projection: { _id: 0, appName: 1, replica: 1, expireAt: 1 } });
  const now = new Date();
  const due = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const { appName, replica = null, expireAt } of kept) {
    // eslint-disable-next-line no-await-in-loop
    if (expireAt > now && !await hostedAgain(appName, replica)) {
      due.push({ appName, replica });
    } else {
      // eslint-disable-next-line no-await-in-loop
      await dbHelper.removeDocumentsFromCollection(database, collection, { appName, replica });
    }
  }
  const sent = await Promise.all(due.map(({ appName }) => sendRemoval(appName, ip)));
  // eslint-disable-next-line no-restricted-syntax
  for (const [index, { appName, replica }] of due.entries()) {
    // eslint-disable-next-line no-continue
    if (!sent[index]) continue;
    // eslint-disable-next-line no-await-in-loop
    await dbHelper.removeDocumentsFromCollection(database, collection, { appName, replica });
  }
}

module.exports = {
  sendRemoval,
  keepRemoval,
  recordUnannouncedRemoval,
  announceKeptRemovals,
};
