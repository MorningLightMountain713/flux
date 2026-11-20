// How many of a fleet's node containers may be starting at once. A node leaves
// the window when its start resolves, which is when its wait strategy passes, so
// the window bounds the heaviest part of a fleet boot without a timer: the box
// carries at most this many nodes' start-up whatever its speed.
//
// Every fleet a suite declares today is at or under the default, so those boot
// all at once; only larger fleets are spread.
export const BOOT_WINDOW = Math.max(1, Number(process.env.E2E_BOOT_WINDOW ?? 16));

// How many nodes of a fleet may be starting discovery at once; the same rule
// for a fleet's peering as BOOT_WINDOW is for its start-up.
export const PEER_WINDOW = Math.max(1, Number(process.env.E2E_PEER_WINDOW ?? 16));

/**
 * Runs start(item) for every item, at most `width` at a time, in order. Resolves
 * with the results in item order; on the first rejection starts nothing more and
 * rejects with it once the starts already in flight have settled.
 * @template T, R
 * @param {T[]} items
 * @param {number} width
 * @param {function(T): Promise<R>} start
 * @returns {Promise<R[]>}
 */
export async function startInWindow(items, width, start) {
  const results = new Array(items.length);
  let next = 0;
  let failure = null;
  const lane = async () => {
    while (failure === null && next < items.length) {
      const index = next;
      next += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        results[index] = await start(items[index]);
      } catch (error) {
        if (failure === null) failure = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, width), items.length) }, lane));
  if (failure !== null) throw failure.error;
  return results;
}
