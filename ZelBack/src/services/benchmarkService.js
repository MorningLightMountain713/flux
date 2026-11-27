'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

const config = require('config');
const log = require('../lib/log');

const messageHelper = require('./messageHelper');
const verificationHelper = require('./verificationHelper');
const generalService = require('./generalService');
const upnpService = require('./upnpService');
const fluxRpc = require('./utils/fluxRpc');
const dbHelper = require('./dbHelper');
const { Privilege, authOf } = require('./utils/privileges');
const { isValidAppNameAndOwner } = require('./utils/appIdentity');
const linkCrypto = require('./utils/linkCrypto');

const { benchmark: benchmarkCollection } = config.get('database.local.collections');
const validTiers = ['CUMULUS', 'NIMBUS', 'STRATUS'];
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

let benchdClient = null;
let lastDbUpdateTimestamp = 0;

/**
 * The socket fluxbench serves FluxOS on, from FLUXBENCH_CONNECTION
 * (`unix:///run/fluxbenchd/full.sock`). The install that starts fluxbench on
 * sockets sets it in FluxOS's service unit, and every call then goes over that
 * socket and never over TCP: fluxbench binds no TCP port there. Unset, every call
 * goes over TCP with the bench credentials.
 * @returns {string|null}
 */
function benchdSocketPath() {
  const connection = process.env.FLUXBENCH_CONNECTION;
  if (!connection) return null;
  const parsed = new URL(connection);
  if (parsed.protocol !== 'unix:' || !parsed.pathname || parsed.pathname === '/') {
    throw new Error(`FLUXBENCH_CONNECTION must be unix:///<socket path>, not ${connection}`);
  }
  return parsed.pathname;
}

async function buildBenchdClient() {
  // just use process.cwd() or os.homedir() or something
  const homeDirPath = path.join(__dirname, '../../../../');
  const fluxbenchdPath = process.env.FLUXBENCH_PATH || path.join(homeDirPath, '.fluxbenchmark');

  const exists = await fs.stat(fluxbenchdPath).catch(() => false);

  const prefix = exists ? 'flux' : 'zel';

  const username = `${prefix}benchuser`;
  const password = `${prefix}benchpassword`;

  const rpcPort = config.get('benchmark.rpcport');

  const rpcHost = config.get('benchmark.host');
  const client = new fluxRpc.FluxRpc(`http://${rpcHost}:${rpcPort}`, {
    auth: { username, password },
    socketPath: benchdSocketPath(),
    timeout: 10_000,
    mode: 'fluxbenchd',
  });

  benchdClient = client;
  return client;
}

/**
 * To execute a remote procedure call (RPC).
 *
 * @param {string} rpc Remote procedure call.
 * @param {string[]} params RPC parameters.
 * @returns {object} Message.
 */
async function executeCall(rpc, params) {
  const rpcparameters = params || [];

  if (!benchdClient) await buildBenchdClient();

  let callResponse;

  try {
    const data = await benchdClient.run(rpc, { params: rpcparameters });
    const successResponse = messageHelper.createDataMessage(data);
    callResponse = successResponse;
  } catch (error) {
    const daemonError = messageHelper.createErrorMessage(error.message, error.name, error.code);
    callResponse = daemonError;
  }

  return callResponse;
}

/**
 * The benchmark daemon's answer to one call: its value, or why there is none.
 * @param {string} rpc
 * @returns {Promise<{value: *, reason?: {message: string, name?: string, code?: *}}>}
 */
async function answer(rpc) {
  return messageHelper.answerOf(await executeCall(rpc));
}

/**
 * Stores benchmark data to the database (only if tier is valid and not updated within a day)
 * @param {object} benchmarkData - The benchmark data to store
 * @param {string} tierStatus - The node tier status (CUMULUS, NIMBUS, STRATUS)
 */
async function storeBenchmarkToDb(benchmarkData, tierStatus) {
  try {

    // Only update once per day
    const now = Date.now();
    if (now - lastDbUpdateTimestamp < ONE_DAY_MS) {
      return;
    }

    // Only store if status is a valid tier
    if (!validTiers.includes(tierStatus)) {
      log.debug(`Benchmark status ${tierStatus} is not a valid tier, skipping database storage`);
      return;
    }

    const dbClient = dbHelper.databaseConnection();
    if (!dbClient) {
      log.warn('Database connection not available for storing benchmark');
      return;
    }

    const database = dbClient.db(config.get('database.local.database'));
    const query = { _id: 'nodeBenchmark' };
    const update = {
      $set: {
        benchmark: benchmarkData,
        tier: tierStatus,
        updatedAt: now,
      },
    };
    const options = { upsert: true };
    await dbHelper.updateOneInDatabase(database, benchmarkCollection, query, update, options);
    lastDbUpdateTimestamp = now;
    log.info('Benchmark data stored to database');
  } catch (error) {
    log.error(`Failed to store benchmark to database: ${error.message}`);
  }
}

/**
 * Retrieves stored benchmark data from the database via API
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getStoredBenchmark(req, res) {
  const data = await getBenchmarkFromDb();
  let response;
  if (data.benchmark) {
    response = messageHelper.createDataMessage(data);
  } else {
    response = messageHelper.createErrorMessage('No stored benchmark data available');
  }
  return res ? res.json(response) : response;
}

/**
 * Retrieves benchmark data from the database
 * @returns {Promise<{benchmark: object|null, tier: string|null}>}
 */
async function getBenchmarkFromDb() {
  try {
    const dbClient = dbHelper.databaseConnection();
    if (!dbClient) {
      return { benchmark: null, tier: null };
    }
    const database = dbClient.db(config.get('database.local.database'));
    const query = { _id: 'nodeBenchmark' };
    const result = await dbHelper.findOneInDatabase(database, benchmarkCollection, query);
    if (result && result.benchmark) {
      // Update lastDbUpdateTimestamp if we have a recent record
      if (result.updatedAt && (Date.now() - result.updatedAt < ONE_DAY_MS)) {
        lastDbUpdateTimestamp = result.updatedAt;
      }
      return { benchmark: result.benchmark, tier: result.tier || null };
    }
    return { benchmark: null, tier: null };
  } catch (error) {
    log.error(`Failed to retrieve benchmark from database: ${error.message}`);
    return { benchmark: null, tier: null };
  }
}

// == Benchmarks ==
/**
 * The benchmark daemon's status.
 * @returns {Promise<{value: object|null, reason?: object}>}
 */
async function getStatus() {
  return answer('getstatus');
}

/**
 * GET /benchmark/getstatus
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getStatusAPI(req, res) {
  res.json(messageHelper.messageOf(await getStatus()));
}

/**
 * To get the node type from the benchmark channel: a tri-state
 * `{ nodetype: 'pending' | 'arcane' | 'legacy' }`. Reads a latch decided once at
 * benchmark-daemon boot, so a definitive `arcane`/`legacy` is stable for the
 * process lifetime; `pending` means the latch has not settled yet (retry).
 * @returns {Promise<{value: {nodetype: string}|null, reason?: object}>}
 */
async function getNodeType() {
  return answer('getnodetype');
}

/**
 * To restart node benchmarks. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function restartNodeBenchmarks(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));

  let response;

  if (authorized === true) {
    const rpccall = 'restartnodebenchmarks';

    response = await executeCall(rpccall);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res ? res.json(response) : response;
}

/**
 * To sign Flux transaction. Only accessible by admins.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function signFluxTransaction(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  const { hexstring } = req.inputs;

  let response;

  if (authorized === true) {
    const rpccall = 'signzelnodetransaction';
    const rpcparameters = [];
    if (hexstring) {
      rpcparameters.push(hexstring);
    }

    response = await executeCall(rpccall, rpcparameters);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res.json(response);
}

/**
 * To sign Flux transaction from a posted body. Only accessible by admins.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function signFluxTransactionPost(req, res) {
  const { hexstring } = req.inputs.body;
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));

  let response;

  if (authorized === true) {
    const rpccall = 'signzelnodetransaction';
    const rpcparameters = [];
    if (hexstring) {
      rpcparameters.push(hexstring);
    }
    response = await executeCall(rpccall, rpcparameters);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }
  return res.json(response);
}

/**
 * Whether a request names a well-formed app and owner.
 * @param {string} message JSON object with `appName` and `fluxID`.
 * @returns {boolean}
 */
function isValidAppRequest(message) {
  let request;
  try {
    request = JSON.parse(message);
  } catch {
    return false;
  }
  if (!request || typeof request !== 'object') return false;

  return isValidAppNameAndOwner(request.appName, request.fluxID);
}

/**
 * Ask FluxBench to handle an app request. A request without a valid app
 * name and owner is refused here and never sent.
 * @param {string} rpc FluxBench RPC.
 * @param {string} message JSON object with `appName` and `fluxID`.
 * @returns {Promise<object>} Message.
 */
async function executeAppCall(rpc, message) {
  if (!isValidAppRequest(message)) {
    return messageHelper.createErrorMessage('Invalid app name or owner');
  }
  return executeCall(rpc, [message]);
}

// fluxbench refuses at once, with this message, a call it has no room for; it makes room as the
// calls it is running finish, and a full queue of 20 decrypts empties in about half a second.
const FLUXBENCH_BUSY = 'Work queue depth exceeded';
const BUSY_RETRIES = 3;
const BUSY_RETRY_MS = 1000;

/**
 * Ask FluxBench to decrypt an RSA message (an app's wrapped AES key), asking again up to
 * BUSY_RETRIES times, BUSY_RETRY_MS apart, while it refuses the call as busy. Any other answer is
 * returned as it came.
 * @param {string} message JSON object with information to be decrypted.
 * @returns {Promise<object>} fluxbench's answer
 * @throws {Error} when fluxbench refuses the call as busy BUSY_RETRIES + 1 times
 */
async function decryptRSAMessage(message) {
  let refusals = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const reply = await executeAppCall('decryptrsamessage', message);
    if (reply.status !== 'error' || reply.data?.message !== FLUXBENCH_BUSY) return reply;
    refusals += 1;
    if (refusals > BUSY_RETRIES) throw new Error(`fluxbench refused a key unwrap as busy ${refusals} times`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, BUSY_RETRY_MS); });
  }
}

/**
 * Ask FLuxBench to encrypt message
 * @param {string} message JSON object with information to be encrypted.
 */
async function encryptMessage(message) {
  return executeAppCall('encryptmessage', message);
}

/**
 * fluxbench's encryption of `text` under the node-auth identity: the same bytes
 * on every Arcane node and unobtainable anywhere else. A legacy node's fluxbench
 * refuses the identity.
 *
 * Called with executeCall, not executeAppCall: the identity is not an app name
 * and owner (ARCANEOS_SYSTEM carries an underscore, ARCANEOS_NODE_AUTH is not an
 * address). The result never leaves this node.
 * @param {string} text
 * @returns {Promise<string|null>} The base64 ciphertext, or null when fluxbench
 *   refused or did not answer.
 */
async function nodeAuthEncrypt(text) {
  const response = await executeCall('encryptmessage', [linkCrypto.nodeAuthRequest(text)]);
  if (response.status !== 'success') return null;
  let result = response.data;
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      return null;
    }
  }
  if (result?.status !== 'ok' || typeof result.message !== 'string' || !result.message) return null;
  return result.message;
}

/**
 * Ask FLuxBench to get public key to encrypt enterprise content
 * @param {string} message JSON object with the app and its owner.
 */
async function getPublicKey(message) {
  return executeAppCall('getpublickey', message);
}

// App-secret encryption (AES-256-GCM, key derived per app+owner). The RPC
// takes the request object as a single JSON string param.
async function seal(params) {
  const rpccall = 'appencrypt';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

async function unseal(params) {
  const rpccall = 'appdecrypt';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

// transportPublicKey takes a single query-string param over the benchmark RPC
// (the same opaque string-param convention as the other proxy methods).
async function transportPublicKey({ appName, fluxID }) {
  const rpccall = 'transportpublickey';
  const query = `appName=${encodeURIComponent(appName)}&fluxID=${encodeURIComponent(fluxID)}`;
  const rpcparameters = [query];
  return executeCall(rpccall, rpcparameters);
}

// Arcane attestation: sign a message proving an encrypted spec was processed
// by a genuine instance. The sign call takes the JSON body as a single string
// param (same convention as the other proxy methods).
async function attest(params) {
  const rpccall = 'attest';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

// Content blob key (per-blob): the benchmark channel returns the key; FluxOS does
// the AES-256-GCM locally so bulk bytes never cross the channel.
async function contentKey(params) {
  const rpccall = 'contentkey';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

// Content blob locator (opaque, fleet-deterministic) for FluxDrive indexing.
async function blobLocator(params) {
  const rpccall = 'bloblocator';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

// Backend-TLS: submit a CSR through fluxbench and get back a signed 30-day host
// cert from the app's CA, which is keyed by the app's identity and named after
// the app. The RPC takes the request object as a single JSON string param (same
// convention as the other POST proxy methods).
async function signCertificate({ csr, appName, identity }) {
  const rpccall = 'signcertificate';
  const rpcparameters = [JSON.stringify({ csr, appName, identity })];
  return executeCall(rpccall, rpcparameters);
}

// Backend-TLS: fetch the per-app CA cert (byte-deterministic, ~100-year window),
// keyed by the app's identity and named after the app. Query-string params, same
// convention as transportPublicKey.
async function caCertificate({ appName, identity }) {
  const rpccall = 'cacertificate';
  const rpcparameters = [`appName=${encodeURIComponent(appName)}&identity=${encodeURIComponent(identity)}`];
  return executeCall(rpccall, rpcparameters);
}

// Arcane upload signature (the anti-abuse factor) over the blob upload message.
async function signBlobUpload(params) {
  const rpccall = 'signblobupload';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

// Transport: HPKE decap + export of the per-submission symmetric key; FluxOS
// opens the spec ciphertext locally.
async function transportDecap(params) {
  const rpccall = 'transportdecap';
  const rpcparameters = [JSON.stringify(params)];
  return executeCall(rpccall, rpcparameters);
}

// == Control ==
/**
 * To request help message.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function help(req, res) {
  const { command = '' } = req.inputs;

  const rpccall = 'help';
  const rpcparameters = [command];

  const response = await executeCall(rpccall, rpcparameters);

  return res.json(response);
}

/**
 * To stop node benchmarks. Only accessible by admins.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function stop(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));

  let response;

  if (authorized === true) {
    const rpccall = 'stop';

    response = await executeCall(rpccall);
  } else {
    response = messageHelper.errUnauthorizedMessage();
  }

  return res ? res.json(response) : response;
}

// == Fluxnode ==
/**
 * This node's benchmarks. A record with a tier is stored, at most once a day for
 * a valid tier.
 * @returns {Promise<{value: object|null, reason?: object}>}
 */
async function getBenchmarks() {
  const benchmarks = await answer('getbenchmarks');
  if (benchmarks.value?.status) {
    storeBenchmarkToDb(benchmarks.value, benchmarks.value.status).catch((error) => {
      log.error(`Error storing benchmark to database: ${error.message}`);
    });
  }
  return benchmarks;
}

/**
 * GET /benchmark/getbenchmarks
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getBenchmarksAPI(req, res) {
  res.json(messageHelper.messageOf(await getBenchmarks()));
}

/**
 * The benchmark daemon's version and RPC port.
 * @returns {Promise<{value: object|null, reason?: object}>}
 */
async function getInfo() {
  return answer('getInfo');
}

/**
 * GET /benchmark/getinfo
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getInfoAPI(req, res) {
  res.json(messageHelper.messageOf(await getInfo()));
}

/**
 * The public address the benchmark daemon has detected.
 * @returns {Promise<{value: string|null, reason?: object}>}
 */
async function getPublicIp() {
  return answer('getpublicip');
}

/**
 * Asks the benchmark daemon to bench every UPnP node on this address at once.
 * @returns {Promise<{value: *, reason?: object}>}
 */
async function startMultiPortBench() {
  return answer('startmultiportbench');
}

/**
 * Execute benchmark on all upnp nodes at the same time
 */
async function executeUpnpBench() {
  // check if we are synced
  const synced = await generalService.checkSynced();
  if (synced !== true) {
    log.info('executeUpnpBench - Flux not yet synced');
    return;
  }
  // The multi-port bench is for nodes sharing one address, which is what UPnP on a
  // non-default port means. The declared setting answers that on its own — the
  // apiport comparison was a second copy of the same inference.
  if (upnpService.isUPNP()) {
    log.info('Calling FluxBench startMultiPortBench');
    log.info(await startMultiPortBench());
  }
}

async function isSystemSecure() {
  try {
    const { value: benchmarks } = await getBenchmarks();
    if (!benchmarks) {
      throw new Error('Not possible to check if node is ArcaneOS.');
    }
    return benchmarks.systemsecure;
  } catch (error) {
    log.error(error);
    return false;
  }
}

if (require.main === module) {
  getInfo().then((res) => console.log(res));
}

module.exports = {
  // == Export for testing purposes ==
  buildBenchdClient,
  executeCall,
  // == Benchmarks ==
  getStatus,
  getStatusAPI,
  getNodeType,
  restartNodeBenchmarks,
  signFluxTransaction,
  signFluxTransactionPost,
  startMultiPortBench,

  // == Control ==
  help,
  stop,

  // == Fluxnode ==
  isSystemSecure,
  getBenchmarks,
  getBenchmarksAPI,
  getBenchmarkFromDb,
  getStoredBenchmark,
  getInfo,
  getInfoAPI,
  getPublicIp,

  // == UPNP FluxBecnh ==
  executeUpnpBench,
  //
  getPublicKey,
  decryptRSAMessage,
  encryptMessage,
  nodeAuthEncrypt,
  seal,
  unseal,
  transportPublicKey,
  transportDecap,
  contentKey,
  blobLocator,
  signBlobUpload,
  attest,
  signCertificate,
  caCertificate,
};
