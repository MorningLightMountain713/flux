'use strict';

const config = require('config');
const log = require('../../lib/log');
const appRecords = require('../appDatabase/appRecords');
const temporaryPoolSweep = require('./temporaryPoolSweep');

// How long a pending app message is held, from the time it was signed.
const TEMPORARY_MESSAGE_LIFETIME_MS = config.get('fluxapps.tempMsgTtlS') * 1000;

/**
 * When an unpaid message ends. Every node lets one go at the same moment, however it came
 * by it, so a sync cannot extend one. One dated ahead of this node's clock ends no later
 * than a message signed now.
 * @param {number} timestamp The time the message was signed.
 * @returns {number} ms since the epoch.
 */
function temporaryMessageExpiry(timestamp) {
  return Math.min(timestamp, Date.now()) + TEMPORARY_MESSAGE_LIFETIME_MS;
}

/**
 * Write a pending app message. Every check it is held to has already passed.
 * @param {object} message type, version, appSpecifications (formatted), hash,
 *   timestamp, signature, and a v9 message's contentHash, extend,
 *   arcaneAttestation and contentManifest where present.
 * @param {object} [admissionFields] What admission recorded: clientTag,
 *   clientTagHeight, clientTagCap when a submitter range granted one, origin,
 *   originKey.
 * @returns {Promise<boolean>} false when another copy was stored first.
 */
async function insertTemporaryMessage(message, admissionFields = {}) {
  const contents = {
    appSpecifications: message.appSpecifications,
    type: message.type,
    version: message.version,
    hash: message.hash,
    timestamp: message.timestamp,
    signature: message.signature,
    ...(message.contentHash !== undefined && { contentHash: message.contentHash, extend: message.extend }),
    ...(message.arcaneAttestation !== undefined && { arcaneAttestation: message.arcaneAttestation }),
    ...(message.contentManifest !== undefined && { contentManifest: message.contentManifest }),
  };
  const { stored } = await appRecords.messages().storeContents(contents, {
    receivedAt: new Date(),
    // The pool is swept by the chain (temporaryPoolSweep): a record leaves once its
    // payment window has closed MAX_REORG_LENGTH blocks back.
    payableUntil: temporaryPoolSweep.payableUntil(message.timestamp),
    ...admissionFields,
  }).catch((error) => {
    log.error(error);
    throw error;
  });
  return stored;
}

/**
 * Whether a pending app message with this hash is held here.
 * @param {string} hash
 * @returns {Promise<boolean>}
 */
async function holdsTemporaryMessage(hash) {
  const record = await appRecords.messages().byHash(hash);
  return Boolean(record?.isHeld && !record.isPaid);
}

module.exports = { insertTemporaryMessage, holdsTemporaryMessage, temporaryMessageExpiry };
