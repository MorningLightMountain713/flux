// startInWindow is how a fleet's node containers are started. These pin that it
// never has more than its width in flight, starts every node in order, and fails
// the boot on the first failed start. `npm run test:unit`.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startInWindow } from '../framework/boot-window.js';

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

function recorder() {
  let inFlight = 0;
  const seen = { peak: 0, order: [] };
  const start = async (item) => {
    inFlight += 1;
    seen.peak = Math.max(seen.peak, inFlight);
    seen.order.push(item);
    for (let i = 0; i < (item % 3) + 1; i += 1) await tick();
    inFlight -= 1;
    return item * 10;
  };
  return { seen, start };
}

describe('startInWindow', () => {
  it('never has more than the width in flight and starts every item in order', async () => {
    const items = Array.from({ length: 64 }, (_unused, i) => i);
    for (const width of [1, 4, 16, 64, 100]) {
      const { seen, start } = recorder();
      const results = await startInWindow(items, width, start);
      assert.ok(seen.peak <= width, `width ${width}: peak ${seen.peak}`);
      assert.equal(seen.peak, Math.min(width, items.length));
      assert.deepEqual(seen.order, items);
      assert.deepEqual(results, items.map((i) => i * 10));
    }
  });

  it('starts nothing after a failed start and rejects with its error', async () => {
    const started = [];
    await assert.rejects(
      startInWindow([0, 1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item);
        await tick();
        if (item === 1) throw new Error('node 1 did not boot');
        return item;
      }),
      /node 1 did not boot/,
    );
    assert.ok(!started.includes(5), `started ${started}`);
  });

  it('resolves to an empty list with nothing to start', async () => {
    assert.deepEqual(await startInWindow([], 16, async () => { throw new Error('never'); }), []);
  });
});
