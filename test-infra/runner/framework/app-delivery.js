// An app's specification reaches a node the way the network delivers it: the
// owner's signed message waits among the node's pending messages, its payment is
// on the node's record, and the node resolves the payment itself
// (GET /apps/checkhashes). Resolving verifies the message - its height not yet
// expired, the price paid, an update signed by the app's previous owner - and
// stores the message and the specification through the registry's own locked
// write, so a registry rebuild running at the time cannot lose it.
//
// The payment is what an owner's wallet pays: the node's own quote
// (POST /apps/calculateprice), or the network's minimum for an update the quote
// calls free.
//
// deliverAppByBlock puts the payment in the chain's next block instead, which
// every node scans whatever state it is in, and the app's height is that block's.
import { createRequire } from 'node:module';
import { authenticate } from '../auth.js';
import { dbClient } from './db-client.js';
import { fluxTeamKey } from './keys.js';
import { advanceBlock, getState, queueAppTx } from './daemon-control.js';
import { partition, healPartition } from './partition.js';
import { getSubnetConfig } from './subnet-config.js';
import { waitFor, waitForBootSettled } from './wait.js';

const require = createRequire(import.meta.url);
const productConfig = require('../../../ZelBack/config/default.js');

// A pending message lives an hour, as the node keeps one it received.
const PENDING_MESSAGE_LIFE_MS = 60 * 60 * 1000;
const STORED_WAIT_MS = 60000;

/**
 * The least any registration or update must pay at a height: the minimum of the
 * price table in force there.
 * @param {number} height
 * @returns {number} FLUX
 */
function minimumPaymentAt(height) {
  const inForce = productConfig.fluxapps.price.filter((interval) => interval.height < height);
  return inForce[inForce.length - 1].minPrice;
}

/**
 * What the node quotes for this specification, in FLUX.
 * @param {object} client
 * @param {object} specification
 * @returns {Promise<number>}
 */
async function quote(client, specification) {
  // The price route reads its body as a stream, and a JSON content type is not one.
  const response = await fetch(`${client.url}/apps/calculateprice`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(specification),
  });
  const answer = await response.json();
  if (answer?.status !== 'success' || typeof answer.data?.flux !== 'number') {
    throw new Error(`node ${client.url} quoted no price for ${specification.name}: ${JSON.stringify(answer)}`);
  }
  return answer.data.flux;
}

/**
 * The zero-based indices of the fleet's nodes that are running: the nodes an
 * owner's broadcast reaches.
 * @param {object} env
 * @returns {number[]}
 */
export function onlineNodes(env) {
  return env.clients.map((client, i) => (client ? i : null)).filter((i) => i !== null);
}

/**
 * A message as a node holds one it received and has not seen paid for.
 * @param {object} message the app's permanent message
 * @param {number} now epoch ms
 * @returns {object}
 */
function pendingMessage(message, now) {
  return {
    type: message.type,
    version: message.version,
    appSpecifications: message.appSpecifications,
    hash: message.hash,
    timestamp: message.timestamp,
    signature: message.signature,
    receivedAt: new Date(now),
    expireAt: new Date(now + PENDING_MESSAGE_LIFE_MS),
  };
}

/**
 * A delivered app must still be alive on the chain the fleet runs: an expired one
 * is dropped from every spawner's candidates and removed by the expiry pass, which
 * presents as a spawner timeout rather than as the fixture's fault.
 * @param {object} env
 * @param {object} app
 */
function assertAliveOnThisChain(env, app) {
  const deliveredAt = app.permanentMessage.height;
  const expiresAt = deliveredAt + (app.spec.expire ?? 22000);
  if (expiresAt <= env.initialHeight) {
    throw new Error(
      `delivered app ${app.spec.name} expires at block ${expiresAt}, at or below this suite's `
      + `chain start (${env.initialHeight}): build it relative to the chain, buildSeedableApp({ env, ... }).`,
    );
  }
}

/**
 * Delivers a registration or an update to the given nodes, and returns once each
 * holds it as the specification in force. A node that already holds this exact
 * specification is left as it is.
 * @param {object} env
 * @param {object} app what buildSeedableApp or buildSeedableUpdate returned
 * @param {number[]} indices zero-based node indices
 * @returns {Promise<void>}
 */
export async function deliverApp(env, app, indices) {
  assertAliveOnThisChain(env, app);
  const message = app.permanentMessage;
  const { name } = message.appSpecifications;
  const teamKey = fluxTeamKey();
  await Promise.all(indices.map(async (i) => {
    const client = env.clients[i];
    if (!client) throw new Error(`node ${i} is not started, so nothing can be delivered to it`);
    const dc = dbClient(i + 1);
    // A node quotes a price once its daemon is synced, and resolves a payment once
    // its app sync is running; its boot settling follows both.
    await waitForBootSettled(client);
    if ((await dc.globalAppSpec(name))?.hash === app.hash) return;

    const paid = Math.max(await quote(client, message.appSpecifications), minimumPaymentAt(message.height));
    const now = Date.now();
    // A payment is recorded at a block the chain has mined: a message built ahead of the
    // tip is paid at the tip, or a later payment of the same app would order before it.
    const { currentHeight } = await getState();
    await dc.seedTemporaryMessage(pendingMessage(message, now));
    await dc.seedAppHashes([{
      hash: message.hash,
      txid: message.txid,
      height: Math.min(message.height, currentHeight),
      value: Math.round(paid * 1e8),
      message: false,
      messageNotFound: false,
      createdAt: new Date(now),
    }]);

    const mark = client.getLastEventId();
    const auth = await authenticate(client.url, teamKey);
    const asked = await client.getAuthed('/apps/checkhashes', auth.zelidauth);
    if (asked?.status !== 'success') {
      throw new Error(`node ${i} refused to resolve its app payments: ${JSON.stringify(asked)}`);
    }
    try {
      await client.waitForEvent('app:specStored', (d) => d.name === name && d.hash === app.hash, STORED_WAIT_MS, { afterId: mark });
    } catch (error) {
      throw new Error(`node ${i} did not store ${name} (${app.hash}) from its payment of ${paid} FLUX: ${error.message}`);
    }
  }));
}

/**
 * Puts a registration or an update in front of the given nodes, as an owner's
 * broadcast reaches the nodes online, and its payment in the chain's next block,
 * at the quote of the first of them that gives one. Each node stores the
 * specification when its own scan reaches that block; a node not given the message
 * fetches it from its peers, as one that was offline does. The caller stops the
 * block ticker first, and mines the block.
 * @param {object} env
 * @param {object} app what buildSeedableApp or buildSeedableUpdate returned
 * @param {number[]} indices zero-based indices of the nodes online
 * @returns {Promise<{nextBlockHeight: number}>} the block the payment is in
 */
export async function deliverAppByBlock(env, app, indices) {
  const message = app.permanentMessage;
  const now = Date.now();
  await Promise.all(indices.map((i) => dbClient(i + 1).seedTemporaryMessage(pendingMessage(message, now))));
  let quoted = null;
  const refusals = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const client of indices.map((i) => env.clients[i])) {
    try {
      // eslint-disable-next-line no-await-in-loop
      quoted = await quote(client, message.appSpecifications);
      break;
    } catch (error) {
      refusals.push(error.message);
    }
  }
  if (quoted === null) throw new Error(`no node quoted ${message.appSpecifications.name}: ${refusals.join('; ')}`);
  // The ticker is stopped, so the block the payment lands in is the next one.
  const landsAt = (await getState()).currentHeight + 1;
  const { nextBlockHeight } = await queueAppTx(
    message.hash,
    Math.round(Math.max(quoted, minimumPaymentAt(landsAt)) * 1e8),
  );
  return { nextBlockHeight };
}

/**
 * Delivers a registration or an update to the whole running fleet the way the
 * network learns of an app: the owner's message to every node running, and the
 * payment in the next block, which each node scans whatever its state. Mines that
 * block when the ticker is stopped, and returns once every running node holds
 * the specification.
 * @param {object} env
 * @param {object} app what buildSeedableApp or buildSeedableUpdate returned
 * @returns {Promise<void>}
 */
export async function deliverToFleet(env, app) {
  assertAliveOnThisChain(env, app);
  const online = onlineNodes(env);
  await Promise.all(online.map((i) => waitForBootSettled(env.clients[i])));
  await deliverAppByBlock(env, app, online);
  if (!(await getState()).tickerRunning) await advanceBlock();
  const name = app.permanentMessage.appSpecifications.name;
  try {
    await waitFor(async () => (await Promise.all(online.map((i) => dbClient(i + 1).globalAppSpec(name))))
      .every((row) => row?.hash === app.hash), { timeout: STORED_WAIT_MS * 2, interval: 2000, label: `every running node holds ${name}` });
  } catch (error) {
    throw new Error(`${error.message}: the fleet did not store ${name} (${app.hash}) from its payment in a block`);
  }
}

/**
 * Hands a node a paid message it is missing. The node answers that it has
 * recorded no payment until its scan reaches the paying block, so the hand-over
 * is repeated until the node takes the message or refuses it.
 */
async function hand(client, message, name, timeout) {
  let refusal = null;
  await waitFor(async () => {
    const { status, data } = await client.request('POST', '/v2/apps/messages', { body: message });
    if (status === 422) {
      refusal = data?.error?.message ?? 'no reason given';
      return true;
    }
    return status === 201 || status === 200;
  }, { timeout, interval: 1000, label: `node ${client.num} takes the message of ${name} once its scan has the payment` });
  if (refusal !== null) throw new Error(`node ${client.num} refused the message of ${name}: ${refusal}`);
}

/**
 * Waits for a node to decide a message it holds, and returns the decision. The
 * registry row of an applied message is written before its decision is, so an
 * applied answer means the node lists the app. With `anyDecision` false, any
 * other decision fails the call with the node's reason.
 */
async function decided(client, message, name, timeout, anyDecision) {
  let verdict = null;
  await waitFor(async () => {
    const { status, data } = await client.request('GET', `/v2/apps/messages/${message.hash}/decision`);
    if (status !== 200 || data.data.decision === 'undecided') return false;
    verdict = data.data;
    return true;
  }, { timeout, interval: 1000, label: `node ${client.num} decides the message of ${name}` });
  if (!anyDecision && verdict.decision !== 'applied') {
    throw new Error(`node ${client.num} decided the message of ${name} ${verdict.decision}${verdict.reason ? `: ${verdict.reason}` : ''}`);
  }
  return verdict;
}

/**
 * Hands each of the given nodes a message whose payment the chain already
 * carries, through the node's message route. Resolves once every one of them
 * has applied it; a node that refuses the message, or decides against it, fails
 * the call with the node's own reason.
 *
 * @param {object} env - the test environment
 * @param {object} message - the message as signed
 * @param {number[]} indices - the nodes to hand it to; an index with no node is passed over
 * @param {{timeout?: number, anyDecision?: boolean}} [options] - how long each node is
 *   given, and whether a decision other than applied is accepted
 * @returns {Promise<object[]>} each node's decision, in the order of `indices`
 */
export async function handAppMessage(env, message, indices, { timeout = 120000, anyDecision = false } = {}) {
  const clients = indices.map((i) => env.clients[i]).filter(Boolean);
  const { name } = message.appSpecifications;
  return Promise.all(clients.map(async (client) => {
    await hand(client, message, name, timeout);
    return decided(client, message, name, timeout, anyDecision);
  }));
}

/**
 * Hands each of the given nodes every message of a log whose payments the chain
 * already carries, `concurrency` messages to a node at once.
 *
 * @param {object} env - the test environment
 * @param {object[]} messages - the messages as signed
 * @param {number[]} indices - the nodes to hand them to
 * @param {{concurrency?: number, anyDecision?: boolean, timeout?: number}} [options]
 */
export async function handAppMessages(env, messages, indices, { concurrency = 20, anyDecision = false, timeout = 300000 } = {}) {
  await Promise.all(indices.map(async (index) => {
    const next = [...messages];
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next.length) {
        // eslint-disable-next-line no-await-in-loop
        await handAppMessage(env, next.shift(), [index], { timeout, anyDecision });
      }
    }));
  }));
}

/**
 * Waits until each of the given nodes has applied every message. A node decides
 * a message when it is handed it, and decides it again when an earlier message
 * of its app arrives: an update handed before its registration is refused at
 * first and applied once the registration lands.
 *
 * @param {object} env - the test environment
 * @param {object[]} messages - the messages as signed
 * @param {number[]} indices - the nodes
 * @param {{timeout?: number}} [options]
 */
export async function awaitApplied(env, messages, indices, { timeout = 300000 } = {}) {
  await Promise.all(indices.map(async (index) => {
    const client = env.clients[index];
    let pending = messages.map((message) => message.hash);
    await waitFor(async () => {
      const still = [];
      for (let i = 0; i < pending.length; i += 50) {
        // eslint-disable-next-line no-await-in-loop
        const answers = await Promise.all(pending.slice(i, i + 50).map(async (hash) => {
          const { status, data } = await client.request('GET', `/v2/apps/messages/${hash}/decision`);
          return status === 200 && data.data.decision === 'applied' ? null : hash;
        }));
        still.push(...answers.filter(Boolean));
      }
      pending = still;
      return pending.length === 0;
    }, { timeout, interval: 5000, label: `node ${index} applies every message (${pending.length} not yet)` });
  }));
}

/**
 * Messages a running node missed: while it is cut off from the fleet (its chain
 * feed kept), their payments are mined in one block, in the order given, and the
 * node's scan records them; the peers are handed the messages and announce them
 * to everyone but it. Then it reaches the fleet again and holds a peer. No other
 * block is mined, so its hash sync has failed to find the messages once and asks
 * again at the next block, which the caller mines. The ticker must be stopped.
 *
 * @param {object} env - the test environment
 * @param {object[]} messages - the messages as signed, in chain order
 * @param {{cutOff: number, peers: number[]}} nodes - the node that misses them, and
 *   the nodes handed them
 */
export async function deliverWhileCutOff(env, messages, { cutOff, peers }) {
  const node = env.clients[cutOff];
  await partition(env, [cutOff], { cutChain: false });
  for (const message of messages) {
    // eslint-disable-next-line no-await-in-loop
    await queueAppTx(message.hash);
  }
  await advanceBlock();
  const hashes = messages.map((message) => message.hash);
  await waitFor(async () => (await dbClient(cutOff + 1).appMessages({ hash: { $in: hashes }, paid: true })).length === hashes.length, {
    timeout: 120000, interval: 2000, label: `node ${cutOff} records the payments of ${hashes.length} messages`,
  });
  await handAppMessages(env, messages, peers, { anyDecision: true });
  await awaitApplied(env, messages, peers);
  await healPartition(env, [cutOff]);
  const peerIps = new Set(peers.map((i) => getSubnetConfig().nodeIp(i + 1)));
  const mark = node.getLastEventId();
  await env.startDiscovery([cutOff]);
  await node.waitForEvent('peers:added', (d) => peerIps.has(d.ip), 300000, { afterId: mark });
}
