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
const ownAddressRepository = require('../appDatabase/ownAddressRepository');
const messageStore = require('../appMessaging/messageStore');
const { globalAppStateEvents } = require('../utils/appConstants');

function keptStore() {
  return {
    database: dbHelper.databaseConnection().db(config.get('database.local.database')),
    collection: config.get('database.local.collections.unannouncedRemovals'),
  };
}

/**
 * Sends this node's fluxappremoved for an app, from `ip`.
 * @param {string} appName
 * @param {string|null} replica The replica removed; null for the loose instance.
 * @param {string} ip This node's socket address now.
 * @returns {Promise<void>}
 */
async function sendRemoval(appName, replica, ip) {
  const appRemovedMessage = {
    type: 'fluxappremoved', version: 1, appName, ip, broadcastedAt: Date.now(),
    ...(replica != null ? { replica } : {}),
  };
  log.info(`Broadcasting appremoved message for ${appName} to the network`);
  await fluxCommunicationMessagesSender.broadcastMessageToAll(appRemovedMessage);
}

/**
 * The addresses this node's own location rows can stand at: its address now, the
 * one it adopted, and the one a move took it from. A move leaves the rows the node
 * announced before it at the address it left.
 * @param {string|null} ip This node's socket address, when it knows it now.
 * @returns {Promise<string[]>}
 */
async function ownAddresses(ip) {
  const record = await ownAddressRepository.read();
  const candidates = [ip, fluxNetworkHelper.getKnownLocalSocketAddress(), record?.socketAddress, record?.movedFrom];
  return [...new Set(candidates.filter(Boolean))];
}

/**
 * Keeps a removal this node cannot announce now, until this node's own location
 * row of the app expires. With no unexpired row there is nothing for the
 * announcement to cancel, and nothing is kept. Never throws.
 * @param {string} appName
 * @param {string|null} replica The replica removed; null for the loose instance.
 * @param {string|null} ip This node's socket address, when it knows it now.
 * @returns {Promise<void>}
 */
async function keepRemoval(appName, replica, ip) {
  try {
    const addresses = await ownAddresses(ip);
    const rows = addresses.length
      ? await dbHelper.findInDatabase(
        dbHelper.databaseConnection().db(config.get('database.appsglobal.database')),
        globalAppStateEvents,
        { ip: { $in: addresses }, type: messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, appNames: appName.toLowerCase() },
        { projection: { _id: 0, expireAt: 1 } },
      )
      : [];
    const expireAt = rows.reduce((latest, row) => (row.expireAt && (!latest || row.expireAt > latest) ? row.expireAt : latest), null);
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
  announceKeptRemovals,
};
