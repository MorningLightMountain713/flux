'use strict';

const config = require('config');
const daemonServiceUtils = require('./daemonServiceUtils');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const capabilities = require('../utils/capabilities');
const { nodeChain } = require('../utils/nodeChain');

let currentDaemonHeight = 0;
let currentDaemonHeader = config.get('daemon.initialHeaderFloor');

// Called with the daemon's height each time it is read, from the push socket or a poll.
const heightListeners = new Set();

/**
 * Tells every height listener the daemon's height.
 * @param {number} height
 * @returns {void}
 */
function notifyHeight(height) {
  heightListeners.forEach((listener) => {
    Promise.resolve().then(() => listener(height)).catch((error) => log.error(error));
  });
}
// Monotonic. A wall clock jump — an NTP correction, a resumed VM — must not be able to
// age this out, because a stale reading here is what sheds every app on the node.
let lastChainUpdateAt = null;

// Long enough that an ordinary slow block is not suspicious.
const CHAIN_STALE_AFTER_MS = config.get('daemon.subscriptions.chainStaleAfterMs');

function elapsedSinceChainUpdateMs() {
  if (lastChainUpdateAt === null) return null;
  return Number(process.hrtime.bigint() - lastChainUpdateAt) / 1_000_000;
}

let staleTimer = null;

/**
 * Publish `daemonSynced` from the readings `daemonSyncState` answers from. Called on
 * every new reading, and once more when the last one ages past the stale bound: a
 * daemon that has gone quiet is no longer known to be synced, and no reading
 * arrives to say so.
 */
function publishDaemonSynced() {
  const handle = capabilities.claim('daemonSynced', 'daemonStatus');
  // eslint-disable-next-line no-use-before-define
  const { synced } = daemonSyncState();
  if (synced) handle.raise(`at ${currentDaemonHeight} of ${currentDaemonHeader}`);
  else handle.lower(`at ${currentDaemonHeight} of ${currentDaemonHeader}, or no recent reading`);
  if (staleTimer) clearTimeout(staleTimer);
  staleTimer = null;
  if (lastChainUpdateAt !== null) {
    staleTimer = setTimeout(publishDaemonSynced, CHAIN_STALE_AFTER_MS + 1);
    staleTimer.unref?.();
  }
}

/**
 * Publish `daemonReachable`.
 * @param {boolean} reachable Whether the daemon's RPC just answered.
 */
function publishDaemonReachable(reachable) {
  const handle = capabilities.claim('daemonReachable', 'daemonStatus');
  if (reachable) handle.raise('RPC answered'); else handle.lower('RPC did not answer');
}

/**
 * Records a new chain tip seen on the push socket.
 *
 * Height only. `headers` is what the chain claims to be, and a daemon that is past
 * initial download but still catching up publishes a block per connection — so
 * inferring headers from a pushed height would call it synced while it is behind.
 * The authoritative pair still comes from RPC, just far less often.
 *
 * @param {number} height Height of the block just connected.
 * @returns {void}
 */
function recordChainTip(height) {
  if (!Number.isInteger(height)) return;

  currentDaemonHeight = height;
  // A reorg genuinely shortens the chain, so the tip is allowed to move down.
  if (height > currentDaemonHeader) currentDaemonHeader = height;
  lastChainUpdateAt = process.hrtime.bigint();
  notifyHeight(height);
  publishDaemonSynced();
}

/**
 * Whether fluxd keeps the insight explorer's indexes. False only before fluxd
 * first reports them; from boot on (waitForFluxd), fluxd's latest answer.
 * @returns {boolean}
 */
function isInsightExplorer() {
  return daemonServiceUtils.insightIndexes() === true;
}

// == NON Daemon ==
/**
 * The daemon's chain as this node last read it, and whether it is synced: within
 * five blocks of the headers, and read recently. With no recent reading it is
 * not synced, whatever the heights say.
 * @returns {{header: number, height: number, synced: boolean}}
 */
function daemonSyncState() {
  const elapsed = elapsedSinceChainUpdateMs();
  const recent = elapsed !== null && elapsed <= CHAIN_STALE_AFTER_MS;
  return {
    header: currentDaemonHeader,
    height: currentDaemonHeight,
    synced: recent && currentDaemonHeight > currentDaemonHeader - 5,
  };
}

/**
 * To show flux daemon blockchain sync status in logs.
 */
async function fluxDaemonBlockchainInfo() {
  try {
    const daemonBlockChainInfo = await daemonServiceUtils.executeCall('getBlockchainInfo', []);
    if (daemonBlockChainInfo.status !== 'success') {
      log.error(daemonBlockChainInfo.data.message || daemonBlockChainInfo.data);
      return false;
    }
    currentDaemonHeight = daemonBlockChainInfo.data.blocks;
    // Authoritative in both directions. A reorg lowers both, and clamping the header
    // to its high water mark would leave the node reading as unsynced against a
    // height that no longer exists.
    currentDaemonHeader = daemonBlockChainInfo.data.headers;
    lastChainUpdateAt = process.hrtime.bigint();
    publishDaemonReachable(true);
    publishDaemonSynced();
    fluxEventBus.publish('daemon:polled', { height: currentDaemonHeight, headers: currentDaemonHeader });
    notifyHeight(currentDaemonHeight);
    log.info(`Daemon Sync status: ${currentDaemonHeight}/${currentDaemonHeader}`);
    return true;
  } catch (error) {
    log.warn(error);
    return false;
  }
}

/**
 * To call the flux daemon blockchain info function at set intervals.
 */
async function daemonBlockchainInfoService() {
  let reachable = null;
  async function pollAndEmit() {
    const succeeded = await fluxDaemonBlockchainInfo();
    if (reachable !== succeeded) {
      reachable = succeeded;
      publishDaemonReachable(succeeded);
      fluxEventBus.publish(succeeded ? 'daemon:recovered' : 'daemon:unreachable', {});
    }
  }
  await pollAndEmit();
  function scheduleNext() {
    setTimeout(async () => {
      await pollAndEmit();
      scheduleNext();
    }, config.get('fluxapps.daemonInfoIntervalMs'));
  }
  scheduleNext();
}

/**
 * Calls `listener` with the daemon's height after each poll that reads it.
 * @param {function(number): (void|Promise<void>)} listener
 * @returns {function(): void} Stops the calls.
 */
function onDaemonHeight(listener) {
  heightListeners.add(listener);
  return () => { heightListeners.delete(listener); };
}

/**
 * Why this node cannot run on the daemon it reached, or null when it can: the
 * daemon must run the chain this node reads every height on.
 *
 * @param {{chain: string}} daemonInfo - the daemon's getblockchaininfo answer
 * @returns {?string}
 */
function daemonChainMismatch(daemonInfo) {
  const expected = nodeChain().name;
  if (daemonInfo.chain === expected) return null;
  return `The daemon runs chain "${daemonInfo.chain}" and this node is configured for "${expected}" (daemon.chain). Shutting down.`;
}

function setCurrentDaemonHeight(newValue) {
  currentDaemonHeight = newValue;
}

function setCurrentDaemonHeader(newValue) {
  currentDaemonHeader = newValue;
}

function getCurrentDaemonHeight() {
  return currentDaemonHeight;
}

function getCurrentDaemonHeader() {
  return currentDaemonHeader;
}

function getElapsedSinceChainUpdateMs() {
  return elapsedSinceChainUpdateMs();
}

/**
 * Places the last chain update a given age in the past. Tests express staleness as an
 * age because the clock behind it is monotonic and has no wall-clock equivalent.
 * @param {number|null} ageMs Age in milliseconds, or null for "never updated".
 * @returns {void}
 */
function setLastChainUpdateAgeMs(ageMs) {
  if (ageMs === null) {
    lastChainUpdateAt = null;
    return;
  }

  lastChainUpdateAt = process.hrtime.bigint() - BigInt(Math.round(ageMs * 1_000_000));
}

/** Test seam: forgets the last chain reading and cancels its staleness check. */
function resetForTests() {
  if (staleTimer) clearTimeout(staleTimer);
  staleTimer = null;
  lastChainUpdateAt = null;
}

// A chain fact since the PON fork.
const BLOCK_MS = 30 * 1000;

/**
 * The chain's height now: while the daemon is synced to the chain's tip, the
 * height it last reported and a block for every BLOCK_MS since it reported it;
 * 0 - unknown - otherwise. The daemon is still taken as synced for a while after
 * its last answer, and the chain moves on meanwhile. A daemon behind the tip,
 * catching up or re-syncing, reports a height below the heights recorded while
 * it was synced, and would read every one of them as recent.
 * @returns {number}
 */
function chainHeight() {
  const { synced, height } = daemonSyncState();
  if (!synced || !(height > 0)) return 0;
  return height + Math.max(0, Math.floor((elapsedSinceChainUpdateMs() ?? 0) / BLOCK_MS));
}

module.exports = {
  isInsightExplorer,
  // == NON Daemon ==
  chainHeight,
  daemonSyncState,
  daemonBlockchainInfoService,
  onDaemonHeight,
  recordChainTip,
  daemonChainMismatch,

  // exports for testing purposes
  fluxDaemonBlockchainInfo,
  setCurrentDaemonHeight,
  setCurrentDaemonHeader,
  getCurrentDaemonHeight,
  getCurrentDaemonHeader,
  getElapsedSinceChainUpdateMs,
  setLastChainUpdateAgeMs,
  resetForTests,
};
