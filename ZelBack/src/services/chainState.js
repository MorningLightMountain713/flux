'use strict';

const config = require('config');

const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const capabilities = require('./utils/capabilities');
const fluxEventBus = require('./utils/fluxEventBus');
const entitlementsState = require('./entitlementsState');
const priceOracleState = require('./pricing/priceOracleState');
const unclaimedPayments = require('./appDecisions/unclaimedPayments');
const appRecords = require('./appDatabase/appRecords');
const fluxnodeAddressRecord = require('./fluxnodeAddressRecord');

/**
 * Chain-derived state: the scan cursor, the app payment records and soft-fork
 * rows the scan writes, and the in-memory histories built from those rows.
 *
 * Every rewind goes through `rewind`, and the scan writes each block through
 * `exclusive`, so a rewind never runs while a block is being written and a
 * block never lands in the middle of a rewind.
 *
 * Owns `chainStateConsistent`: up while the histories hold exactly the stored
 * soft-fork rows. A rewind lowers it, deletes every row above its height,
 * builds the histories from what remains beside the live ones, installs them
 * whole and raises it again. A rewind that throws leaves it down; the next
 * rewind (the scan's error recovery, or the boot restore) completes the work.
 */

const scannedHeightCollection = config.get('database.daemon.collections.scannedHeight');
const chainParamsMessagesCollection = config.get('database.chainparams.collections.chainMessages');
const softForkCollections = [
  config.get('database.chainparams.collections.policyGroupMessages'),
  config.get('database.chainparams.collections.priceMessages'),
  config.get('database.chainparams.collections.rateMessages'),
  config.get('database.chainparams.collections.priceModifierMessages'),
  config.get('database.chainparams.collections.oracleKeyMessages'),
  config.get('database.chainparams.collections.unclaimedPaymentMessages'),
];

let lockTail = Promise.resolve();
let rewinds = 0;
const rewindListeners = [];
const scannedListeners = [];

function daemonDatabase() {
  return dbHelper.databaseConnection().db(config.get('database.daemon.database'));
}

/**
 * Runs `fn` holding the chain-state lock: after every earlier holder has
 * finished, and before any later one starts. Not reentrant: `fn` must not call
 * `rewind` or `exclusive`.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>} what `fn` returns, or its rejection
 */
function exclusive(fn) {
  const run = lockTail.then(() => fn());
  lockTail = run.catch(() => {});
  return run;
}

/**
 * How many rewinds have started in this process. A holder of the lock that
 * read the cursor before releasing it compares this to know whether a rewind
 * has moved the cursor since.
 * @returns {number}
 */
function rewindCount() {
  return rewinds;
}

/**
 * Registers `fn(height)`, called under the lock by every rewind after its rows
 * are deleted: for state outside the database that describes blocks above the
 * height.
 * @param {(height: number) => void} fn
 * @returns {() => void} unsubscribe
 */
function onRewind(fn) {
  rewindListeners.push(fn);
  return () => {
    const index = rewindListeners.indexOf(fn);
    if (index !== -1) rewindListeners.splice(index, 1);
  };
}

/**
 * Registers `fn({height, time})`, called under the lock each time the scan
 * moves the durable cursor forward, with the block the cursor now names and
 * that block's time.
 * @param {(block: {height: number, time: number}) => Promise<void>} fn
 * @returns {() => void} unsubscribe
 */
function onBlockScanned(fn) {
  scannedListeners.push(fn);
  return () => {
    const index = scannedListeners.indexOf(fn);
    if (index !== -1) scannedListeners.splice(index, 1);
  };
}

/**
 * Tells the `onBlockScanned` listeners the cursor moved to a block. The scan
 * calls it holding the lock. A listener's failure is logged and never fails the
 * block.
 * @param {{height: number, time: number}} block
 */
async function blockScanned(block) {
  for (const fn of scannedListeners) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await fn(block);
    } catch (error) {
      log.error(`Chain state - a block-scanned listener failed at ${block.height}: ${error.message}`);
    }
  }
}

/**
 * The durable scan cursor: the last block whose rows are all written.
 * @param {object} [database] The daemon database handle.
 * @returns {Promise<number>}
 */
async function getScannedHeight(database = daemonDatabase()) {
  const query = { generalScannedHeight: { $gte: 0 } };
  const projection = { projection: { _id: 0, generalScannedHeight: 1 } };
  const current = await dbHelper.findOneInDatabase(database, scannedHeightCollection, query, projection);
  return current?.generalScannedHeight ?? 0;
}

/**
 * The durable scan cursor with the hash of the block it names, when known.
 * @param {object} [database] The daemon database handle.
 * @returns {Promise<{height: number, hash: string|null}>}
 */
async function getScannedBlock(database = daemonDatabase()) {
  const query = { generalScannedHeight: { $gte: 0 } };
  const projection = { projection: { _id: 0, generalScannedHeight: 1, generalScannedHash: 1 } };
  const current = await dbHelper.findOneInDatabase(database, scannedHeightCollection, query, projection);
  return { height: current?.generalScannedHeight ?? 0, hash: current?.generalScannedHash ?? null };
}

/**
 * Moves the durable scan cursor. `hash` names the block at that height; without
 * it the stored hash is removed, and the block after it is processed without a
 * parent check.
 * @param {object} database The daemon database handle.
 * @param {number} height Height to set the cursor to.
 * @param {string|null} [hash] The hash of the block at that height.
 * @returns {Promise<void>} Resolves once written.
 */
async function setScannedHeight(database, height, hash = null) {
  const query = { generalScannedHeight: { $gte: 0 } };
  const update = hash
    ? { $set: { generalScannedHeight: height, generalScannedHash: hash } }
    : { $set: { generalScannedHeight: height }, $unset: { generalScannedHash: '' } };
  const options = { upsert: true };

  await dbHelper.updateOneInDatabase(database, scannedHeightCollection, query, update, options);
}

/**
 * Deletes every chain-derived row above a height but the app payments: the
 * decisions of the messages they paid for, the fluxnode address record's blocks,
 * and the legacy and v9 soft-fork rows. Each app payment above it is marked
 * replaced at the tip the rewind leaves, and stands until a block pays its hash
 * again or its transaction will not be mined (replacedPayments), so the full pass
 * after the rewind decides its name as before. The registry follows the decisions
 * at that pass. The soft-fork deletes take whole collections: they run on the
 * maintenance client.
 * @param {number} height
 * @param {number} tip the scan cursor the rewind leaves
 */
async function deleteAbove(height, tip) {
  const dbopen = dbHelper.databaseConnection();
  const databaseUpdates = dbHelper.onMaintenanceClient(dbopen.db(config.get('database.chainparams.database')));
  const query = { height: { $gt: height } };

  await appRecords.messages().replacePaymentsAbove(height, tip);
  await appRecords.decisions().undecideAbove(height);
  await fluxnodeAddressRecord.restoreToHeight(height, dbHelper.onMaintenanceClient(daemonDatabase()));
  await dbHelper.removeDocumentsFromCollection(databaseUpdates, chainParamsMessagesCollection, query);
  for (const collection of softForkCollections) {
    // eslint-disable-next-line no-await-in-loop
    await dbHelper.removeDocumentsFromCollection(databaseUpdates, collection, query);
  }
}

/**
 * Builds every history from the stored rows, then installs them together in
 * one synchronous step: a reader sees the old set or the new one, never an
 * empty, partial or mixed one.
 */
async function buildHistories() {
  const policyGroups = await entitlementsState.buildPolicyGroupState();
  const prices = await priceOracleState.buildPriceOracleState();
  const voids = await unclaimedPayments.buildUnclaimedPaymentState();
  entitlementsState.installPolicyGroupState(policyGroups);
  priceOracleState.installPriceOracleState(prices);
  unclaimedPayments.installUnclaimedPaymentState(voids);
}

/**
 * Rewinds chain-derived state to a height, holding the lock.
 *
 * `target` is a height, a block `{height, hash}`, or a function of the durable
 * cursor answering one of those or null for nothing to do; it is evaluated
 * under the lock, so it sees a cursor no scan can move meanwhile. The height is
 * never above the cursor: blocks above it may have rows written and payment
 * records still buffered, and scanning them again is what makes both whole.
 * A target block sets the cursor's hash when the rewind reaches its height: its
 * hash, or none for `hash: null`. Otherwise a cursor the rewind leaves where it
 * is keeps its hash, and one it moves holds none.
 *
 * In order: lowers `chainStateConsistent`; writes the cursor (before any
 * deletion, so a crash leaves the cursor low and the blocks are scanned again,
 * never skipped); deletes the rows above the height; calls the `onRewind`
 * listeners and waits for them; builds and installs the histories; raises
 * `chainStateConsistent`.
 *
 * @param {string} reason Why, for the capability and the log.
 * @param {number|{height: number, hash: string}|((state: {cursor: number}) => (number|{height: number, hash: string}|null))} target
 * @returns {Promise<number|null>} the height rewound to, or null when there was
 *   nothing to do
 */
function rewind(reason, target) {
  return exclusive(async () => {
    const database = daemonDatabase();
    const cursor = await getScannedHeight(database);
    const wanted = typeof target === 'function' ? target({ cursor }) : target;
    if (wanted === null || wanted === undefined) return null;
    const block = typeof wanted === 'object' ? wanted : { height: wanted, hash: null };
    if (!Number.isInteger(block.height) || block.height < 0) {
      throw new Error(`chainState: '${block.height}' is not a height to rewind to (${reason})`);
    }
    const height = Math.min(block.height, cursor);
    const reached = typeof wanted === 'object' && height === block.height;
    const hash = reached ? block.hash ?? null : null;

    rewinds += 1;
    const handle = capabilities.claim('chainStateConsistent', 'chainState');
    handle.lower(`rewinding to ${height}: ${reason}`);
    log.info(`Chain state - rewinding from ${cursor} to ${height}: ${reason}`);

    if (height !== cursor || reached) await setScannedHeight(database, height, hash);
    await deleteAbove(height, cursor);
    await Promise.all(rewindListeners.map((fn) => fn(height)));
    await buildHistories();
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.CHAINSTATE_BEFORE_CONSISTENT);

    handle.raise(`histories built, scan cursor at ${height}`);
    return height;
  });
}

module.exports = {
  blockScanned,
  exclusive,
  getScannedBlock,
  getScannedHeight,
  onBlockScanned,
  onRewind,
  rewind,
  rewindCount,
  setScannedHeight,
};
