'use strict';

// What a node does to its own stores on taking a message about a node's app state:
// one step per message type, the same whether the message came from a peer or the
// node made it about itself (ownMessages). Relaying the message on, and the
// network:* events, are the receive handler's and not part of it.

const log = require('../../lib/log');
const messageStore = require('./messageStore');

function envelopeOf(signed) {
  const {
    version, timestamp, pubKey, signature,
  } = signed;
  return {
    version, timestamp, pubKey, signature,
  };
}

const APPLY = {
  /**
   * @returns {Promise<{isNewer: boolean}>} isNewer: whether the event log moved.
   */
  async fluxapprunning(signed, { announcer = null } = {}) {
    // Whether this told the node anything new is the event log's answer, not the
    // claim release's: the log holds the node's running state.
    const { isNewer } = await messageStore.storeAppStateEvent(
      messageStore.APP_STATE_EVENT_TYPES.APPRUNNING,
      { signedBroadcast: signed, announcer },
    );
    const released = await messageStore.releaseInstallingClaims(signed.data);
    if (released instanceof Error) {
      log.warn(`appStateApply - claims of ${signed.data?.ip} not released: ${released.message}`);
    }
    return { isNewer };
  },

  /**
   * @returns {Promise<boolean|Error>} true for a claim or withdrawal that moved the
   *   installing table.
   */
  async fluxappinstalling(signed) {
    const stored = await messageStore.storeAppInstallingMessage(signed.data);
    // The signed claim is what the node serves to peers syncing from it.
    await messageStore.storeSignedAppInstallingBroadcast(signed);
    return stored;
  },

  /**
   * @returns {Promise<boolean|Error>} true for an error that moved the error table.
   */
  async fluxappinstallingerror(signed) {
    const stored = await messageStore.storeAppInstallingErrorMessage(signed.data);
    await messageStore.storeSignedAppInstallingErrorBroadcast(signed);
    return stored;
  },

  /**
   * @returns {Promise<boolean|Error>} true for a move that is applied, false for one
   *   too old to apply, an Error for one refused.
   */
  async fluxipchanged(signed) {
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, { message: signed.data, envelope: envelopeOf(signed) });
    return messageStore.storeIPChangedMessage(signed.data);
  },

  /**
   * @returns {Promise<boolean|Error>} true for a removal that is applied, false for
   *   one too old to apply, an Error for one refused.
   */
  async fluxappremoved(signed) {
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, { message: signed.data, envelope: envelopeOf(signed) });
    return messageStore.storeAppRemovedMessage(signed.data);
  },
};

/**
 * Applies a signed message to this node's stores, by its type. A type with no step
 * changes nothing here.
 * @param {{version: number, timestamp: number, pubKey: string, signature: string, data: object}} signed
 * @param {object} [options]
 * @param {string|null} [options.announcer] The peer that announced it, for a running announcement.
 * @returns {Promise<*>} The step's answer; undefined for a type with none.
 */
function apply(signed, options = {}) {
  const step = APPLY[signed.data.type];
  return step ? step(signed, options) : Promise.resolve(undefined);
}

module.exports = { apply };
