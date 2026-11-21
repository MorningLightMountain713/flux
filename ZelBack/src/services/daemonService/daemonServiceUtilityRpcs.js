'use strict';

const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');
const verificationHelper = require('../verificationHelper');
const { Privilege, authOf } = require('../utils/privileges');

let response = messageHelper.createErrorMessage();

/**
 * To create a multi-signature scheme (to require multiple keys to authorize a transaction). Number of signatures and keys object required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function createMultiSig(req, res) {
  const { n, keys } = req.inputs;

  const rpccall = 'createMultiSig';
  let rpcparameters = [];
  if (n !== undefined && keys) {
    rpcparameters = [n, keys];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To create a multi-signature scheme (to require multiple keys to authorize a transaction) after data is processed. Number of signatures and keys object required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function createMultiSigPost(req, res) {
  const { n, keys } = req.inputs.body;

  const rpccall = 'createMultiSig';
  let rpcparameters = [];
  if (n !== undefined && keys) {
    rpcparameters = [n, keys];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To estimate a transaction fee. Number of blocks required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function estimateFee(req, res) {
  const { nblocks } = req.inputs;

  const rpccall = 'estimateFee';
  let rpcparameters = [];
  if (nblocks !== undefined) {
    rpcparameters = [nblocks];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To estimate transaction priority. Number of blocks required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function estimatePriority(req, res) {
  const { nblocks } = req.inputs;

  const rpccall = 'estimatePriority';
  let rpcparameters = [];
  if (nblocks !== undefined) {
    rpcparameters = [nblocks];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To validate an address. Address required as parameter for RPC call. Only accessible by admins.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function validateAddress(req, res) {
  const { fluxaddress } = req.inputs;

  const rpccall = 'validateAddress';
  let rpcparameters = [];
  if (fluxaddress) {
    rpcparameters = [fluxaddress];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  if (!res) {
    delete response.data.ismine;
    delete response.data.iswatchonly;

    return response;
  }

  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  if (authorized !== true) {
    delete response.data.ismine;
    delete response.data.iswatchonly;
  }

  return res.json(response);
}

/**
 * To verify a message. Address, signature and message required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function verifyMessage(req, res) {
  const { fluxaddress, signature, message } = req.inputs;

  const rpccall = 'verifyMessage';
  let rpcparameters = [];
  if (fluxaddress && signature && message) {
    rpcparameters = [fluxaddress, signature, message];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To verify a message after data is processed. Address, signature and message required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function verifyMessagePost(req, res) {
  const { fluxaddress, signature, message } = req.inputs.body;

  const rpccall = 'verifyMessage';
  let rpcparameters = [];
  if (fluxaddress && signature && message) {
    rpcparameters = [fluxaddress, signature, message];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To validate a Z address. Z address required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function zValidateAddress(req, res) {
  const { zaddr } = req.inputs;

  const rpccall = 'z_validateaddress';
  let rpcparameters = [];
  if (zaddr) {
    rpcparameters = [zaddr];
  }
  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

module.exports = {
  createMultiSig,
  createMultiSigPost,
  estimateFee,
  estimatePriority,
  validateAddress,
  verifyMessage,
  verifyMessagePost,
  zValidateAddress,
};
