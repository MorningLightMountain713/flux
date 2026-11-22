'use strict';

const log = require('../../lib/log');
const chainState = require('../chainState');
const appRecords = require('../appDatabase/appRecords');
const decider = require('../appDecisions/decider');
const daemonServiceUtils = require('../daemonService/daemonServiceUtils');
const fluxEventBus = require('../utils/fluxEventBus');

/**
 * The payments a reorganisation replaced. A rewind marks each payment above its
 * fork replaced (AppMessages.replacePaymentsAbove), and it stays a payment at
 * its position until a block pays its hash again, which the scan records at its
 * new position, or fluxd's mempool no longer holds its transaction once the chain
 * has moved past the tip it was replaced at. Then it is no payment, and the
 * decider decides its name again: its app leaves the registry, or its spec goes
 * back, only then.
 *
 * Asked for every block the scan moves to, under the chain-state lock. fluxd is
 * asked afresh each time; a block it does not answer for is followed by the next.
 *
 * @param {{height: number}} block
 * @returns {Promise<void>}
 */
async function blockScanned(block) {
  const replaced = await appRecords.messages().replacedPayments(block.height);
  if (!replaced.length) return;
  const mempool = await daemonServiceUtils.executeCall('getRawMemPool', [false]);
  if (mempool?.status !== 'success' || !Array.isArray(mempool.data)) {
    log.warn(`replacedPayments - fluxd did not answer for its mempool at ${block.height}; ${replaced.length} replaced payment(s) asked about again at the next block`);
    return;
  }
  const pending = new Set(mempool.data);
  const dropped = replaced.filter(({ txid }) => !pending.has(txid)).map(({ hash }) => hash);
  if (!dropped.length) return;
  await appRecords.messages().markAllNotOnChain(dropped);
  log.warn(`replacedPayments - ${dropped.length} app payment(s) a reorganisation replaced will not be mined: ${dropped.join(', ')}`);
  await decider.paymentsChanged(dropped);
  fluxEventBus.publish('explorer:paymentsDropped', { hashes: dropped });
}

let started = false;

/** Settles replaced payments as the scan moves. */
function start() {
  if (started) return;
  started = true;
  chainState.onBlockScanned(blockScanned);
}

module.exports = {
  blockScanned,
  start,
};
