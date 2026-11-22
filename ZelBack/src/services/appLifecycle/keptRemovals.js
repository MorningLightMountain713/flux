'use strict';

// The removals this node could not announce when it made them. Each is kept, by
// app and replica, for as long as a peer could still hold this node's location
// row of the app - until this node's own row of it expires - and the announcement
// cycle sends it once peers accept this node's messages.

const config = require('config');
const dbHelper = require('../dbHelper');
const log = require('../../lib/log');
const nodeConfirmationService = require('../nodeConfirmationService');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const appRecords = require('../appDatabase/appRecords');
const registryManager = require('../appDatabase/registryManager');
const messageStore = require('../appMessaging/messageStore');
const { serialiseAndSignFluxBroadcast } = require('../utils/fluxBroadcastHelper');

function keptStore() {
  return {
    database: dbHelper.databaseConnection().db(config.get('database.local.database')),
    collection: config.get('database.local.collections.unannouncedRemovals'),
  };
}

function removalMessage(appName, replica, ip) {
  return {
    type: 'fluxappremoved', version: 1, appName, ip, broadcastedAt: Date.now(),
    ...(replica != null ? { replica } : {}),
  };
}

/**
 * Records this node's own signed fluxappremoved as a peer records one it is
 * sent: from then on this node counts itself as not running the app.
 * @param {{version: number, timestamp: number, pubKey: string, signature: string, data: object}} signed
 * @returns {Promise<void>}
 */
async function recordRemoval(signed) {
  const {
    version, timestamp, pubKey, signature, data,
  } = signed;
  await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, {
    message: data, envelope: { version, timestamp, pubKey, signature },
  });
}

/**
 * Sends this node's fluxappremoved for an app, from `ip`, and records it here.
 * @param {string} appName
 * @param {string|null} replica The replica removed; null for the loose instance.
 * @param {string} ip This node's socket address now.
 * @returns {Promise<void>}
 */
async function sendRemoval(appName, replica, ip) {
  log.info(`Broadcasting appremoved message for ${appName} to the network`);
  const signed = await fluxCommunicationMessagesSender.broadcastMessageToAll(removalMessage(appName, replica, ip));
  if (signed) await recordRemoval(signed);
}

/**
 * Records here, signed from `ip`, a removal this node cannot announce now, so it
 * counts itself as not running the app while the removal waits to be sent.
 * Never throws.
 * @param {string} appName
 * @param {string|null} replica The replica removed; null for the loose instance.
 * @param {string} ip This node's socket address now.
 * @returns {Promise<void>}
 */
async function recordUnannouncedRemoval(appName, replica, ip) {
  try {
    const serialised = await serialiseAndSignFluxBroadcast(removalMessage(appName, replica, ip));
    if (serialised) await recordRemoval(JSON.parse(serialised));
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
      log.warn(`${appName} removed without announcing it - peers do not accept this node's messages, and no location row of it on this node is left for an announcement to cancel`);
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
    log.warn(`${appName} removed while peers do not accept this node's messages; its removal is announced once they do`);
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
 * Announces each kept removal from this node's address now, and forgets it. One
 * whose location row has expired since, or whose instance this node hosts again,
 * is forgotten unsent. Sends and forgets nothing while peers do not accept this
 * node's messages; a send that fails leaves it and every later one kept.
 * @param {string} ip This node's socket address now.
 * @returns {Promise<void>}
 */
async function announceKeptRemovals(ip) {
  if (!ip || !nodeConfirmationService.canSendMessages()) return;
  const { database, collection } = keptStore();
  const kept = await dbHelper.findInDatabase(database, collection, {}, { projection: { _id: 0, appName: 1, replica: 1, expireAt: 1 } });
  const now = new Date();
  // eslint-disable-next-line no-restricted-syntax
  for (const { appName, replica = null, expireAt } of kept) {
    // eslint-disable-next-line no-await-in-loop
    if (expireAt > now && !await hostedAgain(appName, replica)) await sendRemoval(appName, replica, ip);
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
