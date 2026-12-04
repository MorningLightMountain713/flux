'use strict';

// Every message a node originates goes through here: it is signed, its hash marked
// seen - so the node never takes its own message back from a peer - and applied to
// the node's own stores exactly as a peer applies it (appStateApply, or the apply
// the caller names), and only then sent. A message the node cannot sign records
// nothing and is not sent; one whose apply fails is not sent.

const hash = require('object-hash');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const { announcementSeen } = require('../utils/cacheManager').default;
const appStateApply = require('./appStateApply');

/**
 * Signs a message this node originates, marks it seen and applies it here, for the
 * caller to send when it chooses.
 * @param {object} data The message.
 * @param {object} [options]
 * @param {function(object): Promise<*>} [options.apply] How this node keeps the
 *   signed message, for a type appStateApply does not keep.
 * @returns {Promise<{message: object, send: function(object=): Promise<void>}|null>}
 *   The signed message and its send (sendToAll's options); null when this node cannot
 *   sign as itself.
 */
async function record(data, { apply = appStateApply.apply } = {}) {
  const signed = await fluxCommunicationMessagesSender.signBroadcast(data);
  if (!signed) return null;
  announcementSeen.set(hash(data), true);
  await apply(signed.message);
  return {
    message: signed.message,
    send: (options = {}) => fluxCommunicationMessagesSender.sendToAll(signed.serialised, options),
  };
}

/**
 * Signs, marks seen, applies and sends a message this node sends about itself.
 * @param {object} data The message.
 * @param {object} [options] sendToAll's options (requireCapability, excludeCapability).
 * @returns {Promise<object|null>} The signed message; null when this node cannot
 *   sign as itself, in which case nothing is recorded or sent.
 */
async function announce(data, options = {}) {
  const own = await record(data);
  if (!own) return null;
  await own.send(options);
  return own.message;
}

module.exports = { record, announce };
