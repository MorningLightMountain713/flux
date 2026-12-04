import { advanceBlock } from './daemon-control.js';

// Update convergence runs at every block processed AT THE TIP - a block processed
// during catch-up carries 2+ confirmations and skips the convergence pass. So each
// round advances ONE block and waits for every node to process THAT height.
// Anchoring on the height matters: a wait satisfied by "any new block event"
// resolves on the previous height's event whenever the explorer runs a block
// behind, locking alternate heights into catch-up. Waiting for the advanced height
// drains any lag each round, so every height lands at tip.
//
// A round lasts at least ROUND_MIN_MS. What a round waits on - an install, a
// removal, a staggered adoption - takes wall-clock time whatever the height, and
// on a quiet box a block is processed in milliseconds: a budget of rounds is a
// budget of time only once a round has a floor.
const ROUND_MIN_MS = 1000;

/**
 * Advances one block at a time until `check` answers true, at most `rounds` times.
 * @param {object} env
 * @param {function(): Promise<boolean>} check
 * @param {object} [opts]
 * @param {number} [opts.rounds]
 * @param {string} [opts.label] Names what was waited for in the failure.
 * @param {boolean} [opts.everyNode] Whether every node must process each height; a
 *   suite that stops nodes waits on whichever answer.
 * @returns {Promise<void>}
 */
export async function untilWithBlocks(env, check, { rounds = 45, label, everyNode = true } = {}) {
  for (let i = 0; i < rounds; i += 1) {
    const roundStarted = Date.now();
    // eslint-disable-next-line no-await-in-loop
    const { currentHeight } = await advanceBlock();
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(env.clients.map((c) => {
      const processed = c.waitForEvent('block:processed', (d) => d.height >= currentHeight, 60000);
      return everyNode ? processed : processed.catch(() => {});
    }));
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return;
    const left = ROUND_MIN_MS - (Date.now() - roundStarted);
    // eslint-disable-next-line no-await-in-loop
    if (left > 0) await new Promise((resolve) => { setTimeout(resolve, left); });
  }
  throw new Error(`${label} not reached within ${rounds} block-advancing rounds`);
}
