'use strict';

const config = require('config');
const priceOracleState = require('../pricing/priceOracleState');
const { loaded } = require('./specLibrary');
const { nodeChain } = require('./nodeChain');

/**
 * The v1-v8 price cards in force from each height, oldest first: chain state,
 * held in memory with the other price histories.
 * @returns {Promise<object[]>} Rejects when the chain's cards cannot be read -
 *   a list without them prices against stale forks.
 */
async function getChainParamsPriceUpdates() {
  return [...await priceOracleState.getLegacyPriceSchedule()];
}

/**
 * The height app payments count from on this node's chain.
 * @returns {number}
 */
function appPaymentsFrom() {
  return loaded().APP_PAYMENTS_FROM.heightOn(nodeChain());
}

/**
 * Every address an app payment counts toward at a height on this node's chain,
 * oldest first.
 * @param {number} height
 * @returns {ReadonlyArray<string>}
 */
function appPaymentAddresses(height) {
  return loaded().APP_PAYMENT_ADDRESSES.at(nodeChain(), height);
}

/**
 * The address new deployments pay at a height on this node's chain.
 * @param {number} height
 * @returns {string}
 */
function currentAppPaymentAddress(height) {
  return loaded().appPaymentAddress(nodeChain(), height);
}

/**
 * The pre-v9 soft-fork message authorities. Used both as the legacy-price
 * authority and as part of the recognized-message-signer entry filter.
 * @returns {string[]}
 */
function legacyMessageAuthorities() {
  return config.get('fluxapps.legacyMessageAuthorities');
}

module.exports = {
  getChainParamsPriceUpdates,
  appPaymentsFrom,
  appPaymentAddresses,
  currentAppPaymentAddress,
  legacyMessageAuthorities,
};
