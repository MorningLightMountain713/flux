'use strict';

const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');
const verificationHelper = require('../verificationHelper');
const { Privilege, authOf } = require('../utils/privileges');

let response = messageHelper.createErrorMessage();

/**
 * To get block subsidy. Height required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getBlockSubsidy(req, res) {
  const { height } = req.inputs;

  const rpccall = 'getBlockSubsidy';
  const rpcparameters = [];
  if (height !== undefined) {
    rpcparameters.push(height);
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get block template. JSON request object required as parameter for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Block template.
 */
async function getBlockTemplate(req, res) {
  const { jsonrequestobject } = req.inputs;

  const rpccall = 'getBlockTemplate';
  const rpcparameters = [];
  if (jsonrequestobject) {
    rpcparameters.push(jsonrequestobject);
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get local solutions (hash computations created) per second.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getLocalSolPs(req, res) {
  const rpccall = 'getLocalSolPs';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get mining info.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getMiningInfo(req, res) {
  const rpccall = 'getMiningInfo';

  response = await daemonServiceUtils.executeCall(rpccall);

  return res ? res.json(response) : response;
}

/**
 * To get number of network hashes per second. Blocks (defaults to value of 120) and height (defaults to value of -1) required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getNetworkHashPs(req, res) {
  const { blocks = 120, height = -1 } = req.inputs;

  const rpccall = 'getNetworkHashPs';
  const rpcparameters = [blocks, height];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To get network solutions (hash computations created) per second. Blocks (defaults to value of 120) and height (defaults to value of -1) required as parameters for RPC call.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getNetworkSolPs(req, res) {
  const { blocks = 120, height = -1 } = req.inputs;
  const rpccall = 'getNetworkSolPs';
  const rpcparameters = [blocks, height];

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To prioritise transaction. Transaction ID, priority delta and fee delta required as parameters for RPC call. Only accessible by the node operator and the flux team: it changes what this node's mempool and block producer do.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function prioritiseTransaction(req, res) {
  const { txid, prioritydelta, feedelta } = req.inputs;
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    response = messageHelper.errUnauthorizedMessage();
    return res.json(response);
  }
  const rpccall = 'prioritiseTransaction';
  let rpcparameters = [];
  if (txid && prioritydelta !== undefined && feedelta !== undefined) {
    rpcparameters = [txid, prioritydelta, feedelta];
  }

  response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To submit a block. Hex data required as parameter for RPC call. JSON parameters object can also be provided as a parameter for RPC call. Only accessible by users.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function submitBlock(req, res) {
  const { hexdata, jsonparametersobject } = req.inputs;
  const authorized = await verificationHelper.verifyPrivilege(Privilege.USER, authOf(req));
  if (authorized === true) {
    const rpccall = 'submitBlock';
    let rpcparameters = [];
    if (hexdata && jsonparametersobject) {
      rpcparameters = [hexdata, jsonparametersobject];
    } else if (hexdata) {
      rpcparameters = [hexdata];
    }

    response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res.json(response);
}

/**
 * To submit a block after data is processed. Hex data required as parameter for RPC call. JSON parameters object can also be provided as a parameter for RPC call. Only accessible by users.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function submitBlockPost(req, res) {
  const { hexdata, jsonparametersobject } = req.inputs.body;

  const authorized = await verificationHelper.verifyPrivilege(Privilege.USER, authOf(req));
  if (authorized === true) {
    const rpccall = 'submitBlock';
    let rpcparameters = [];
    if (hexdata && jsonparametersobject) {
      rpcparameters = [hexdata, jsonparametersobject];
    } else if (hexdata) {
      rpcparameters = [hexdata];
    }

    response = await daemonServiceUtils.executeCall(rpccall, rpcparameters);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res.json(response);
}

module.exports = {
  getBlockSubsidy,
  getBlockTemplate,
  getLocalSolPs,
  getMiningInfo,
  getNetworkHashPs, // == available but DEPRECATED ==
  getNetworkSolPs,
  prioritiseTransaction,
  submitBlock,
  submitBlockPost,
};
