'use strict';

// Node signatures. A node signs in the Bitcoin signed-message format with its
// key, and is checked against that key's P2PKH address. The rule is flux-spec's
// (verifyBtcMessage); the work runs in the verify pool's workers, with recovery
// on the native curve.

const verifyPool = require('./verifyPool');

/**
 * Whether each item was signed by its node's key.
 * @param {Array<{messageToVerify: string, pubKey: string, signature: string}>} items
 *   pubKey is the node's key, or its P2PKH address
 * @returns {Promise<boolean[]>} one per item, in the order given; false for one
 *   that does not verify, or a batch the pool could not compute
 */
async function verifyAll(items) {
  return verifyPool.verify(items);
}

/**
 * Whether a node's key signed a message.
 * @param {string} messageToVerify
 * @param {string} pubKey the node's key, or its P2PKH address
 * @param {string} signature base64
 * @returns {Promise<boolean>}
 */
async function verify(messageToVerify, pubKey, signature) {
  if (!messageToVerify || !pubKey || !signature) return false;
  const [verified] = await verifyAll([{ messageToVerify, pubKey, signature }]);
  return verified === true;
}

module.exports = { verify, verifyAll };
