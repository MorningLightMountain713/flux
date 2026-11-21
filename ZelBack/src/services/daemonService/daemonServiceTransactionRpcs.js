'use strict';

const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');
const daemonServiceBlockchainRpcs = require('./daemonServiceBlockchainRpcs');

let response = messageHelper.createErrorMessage();

// == Rawtransactions ==
/**
 * To create raw transaction. Transactions, addresses, lock time (defaults to value of 0) and
 * expiry height (defaults to block count + 20) required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function createRawTransaction(req, res) {
  const {
    transactions, addresses, locktime = 0, expiryheight,
  } = req.inputs;
  const blockCount = await daemonServiceBlockchainRpcs.getBlockCount();
  if (blockCount.reason) {
    return res.json(messageHelper.messageOf(blockCount));
  }
  const rpccall = 'createRawTransaction';
  let rpcparameters = [];
  if (transactions && addresses) {
    rpcparameters = [transactions, addresses, locktime, expiryheight ?? blockCount.value + 20];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To create raw transaction after data is processed. Transactions, addresses,
 * lock time (defaults to value of 0) and expiry height (defaults to block count + 20) required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function createRawTransactionPost(req, res) {
  const {
    transactions, addresses, locktime = 0, expiryheight,
  } = req.inputs.body;
  const blockCount = await daemonServiceBlockchainRpcs.getBlockCount();
  if (blockCount.reason) {
    return res.json(messageHelper.messageOf(blockCount));
  }
  const rpccall = 'createRawTransaction';
  let rpcparameters = [];
  if (transactions && addresses) {
    rpcparameters = [transactions, addresses, locktime, expiryheight ?? blockCount.value + 20];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To decode raw transaction. Hex string required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function decodeRawTransaction(req, res) {
  const { hexstring } = req.inputs;

  const rpccall = 'decodeRawTransaction';
  let rpcparameters = [];
  if (hexstring) {
    rpcparameters = [hexstring];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To decode raw transaction after data is processed. Hex string required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function decodeRawTransactionPost(req, res) {
  const { hexstring } = req.inputs.body;

  const rpccall = 'decodeRawTransaction';
  let rpcparameters = [];
  if (hexstring) {
    rpcparameters = [hexstring];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To decode script. Hex required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function decodeScript(req, res) {
  const { hex } = req.inputs;

  const rpccall = 'decodeScript';
  let rpcparameters = [];
  if (hex) {
    rpcparameters = [hex];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To decode script after data is processed. Hex required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function decodeScriptPost(req, res) {
  const { hex } = req.inputs.body;

  const rpccall = 'decodeScript';
  let rpcparameters = [];
  if (hex) {
    rpcparameters = [hex];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}



/**
 * A transaction as the daemon holds it: hex, or decoded with a verbose of 1.
 * @param {string} txid
 * @param {number} [verbose]
 * @returns {Promise<{value: string|object|null, reason?: object}>}
 */
async function getRawTransaction(txid, verbose = 0) {
  const rpcparameters = txid ? [txid, verbose] : [];
  return messageHelper.answerOf(await daemonServiceUtils.executeCall('getRawTransaction', rpcparameters));
}

/**
 * GET /daemon/getrawtransaction/:txid?/:verbose?
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getRawTransactionAPI(req, res) {
  const { txid, verbose = 0 } = req.inputs;
  res.json(messageHelper.messageOf(await getRawTransaction(txid, verbose)));
}

/**
 * To send raw transaction. Hex string and whether to allow high fees (defaults to false) required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function sendRawTransaction(req, res) {
  const { hexstring, allowhighfees = false } = req.inputs;

  const rpccall = 'sendRawTransaction';
  let rpcparameters = [];
  if (hexstring) {
    rpcparameters = [hexstring, allowhighfees];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To send raw transaction after data is processed. Hex string and whether to allow high fees (defaults to false) required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function sendRawTransactionPost(req, res) {
  const { hexstring, allowhighfees = false } = req.inputs.body;

  const rpccall = 'sendRawTransaction';
  let rpcparameters = [];
  if (hexstring) {
    rpcparameters = [hexstring, allowhighfees];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}



module.exports = {
  createRawTransaction,
  createRawTransactionPost,
  decodeRawTransaction,
  decodeRawTransactionPost,
  decodeScript,
  decodeScriptPost,
  getRawTransaction,
  getRawTransactionAPI,
  sendRawTransaction,
  sendRawTransactionPost,
};
