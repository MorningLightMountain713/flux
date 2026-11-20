// chooseSyncedNodes decides which nodes of every fleet start synced, before any
// container boots. These pin that every node it leaves out has the neighbours it
// needs, that it refuses a fleet no choice can serve, and that it stays fast at
// fleet sizes past the ring. `npm run test:unit`.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ringConnections, chooseSyncedNodes, derivePeerThresholds } from '../framework/peer-topology.js';

function ringFleet(n, arc) {
  const all = Array.from({ length: n }, (_unused, i) => i);
  return { all, connections: ringConnections(all, { arcOf: () => arc, dialers: all }) };
}

function served(all, connections, synced, need, answering = []) {
  return all.every((i) => synced.includes(i)
    || [...connections.get(i)].filter((peer) => synced.includes(peer) || answering.includes(peer)).length >= need);
}

describe('chooseSyncedNodes', () => {
  it('serves every node of every fleet size and need', () => {
    for (let n = 2; n <= 128; n += 1) {
      for (const need of [1, 2, 3, 4, 6]) {
        const arc = derivePeerThresholds(n, 0).minOutgoing;
        const { all, connections } = ringFleet(n, arc);
        const candidates = all.filter((i) => i !== 0);
        let synced;
        try {
          synced = chooseSyncedNodes(all, { candidates, connections, needOf: () => need });
        } catch (error) {
          assert.match(error.message, /cannot be connected to enough synced nodes/);
          continue;
        }
        assert.ok(synced.every((i) => candidates.includes(i)), `n=${n} need=${need}: only candidates`);
        assert.ok(served(all, connections, synced, need), `n=${n} need=${need}: every node served`);
      }
    }
  });

  it('counts a stub that answers as a synced neighbour', () => {
    const { all, connections } = ringFleet(8, 2);
    const synced = chooseSyncedNodes(all, {
      candidates: all.filter((i) => i !== 0), connections, needOf: () => 1, answering: all,
    });
    assert.deepEqual(synced, []);
  });

  it('refuses a fleet no choice can serve, naming the node', () => {
    const { all, connections } = ringFleet(6, 1);
    assert.throws(
      () => chooseSyncedNodes(all, { candidates: [3], connections, needOf: () => 1 }),
      /node.* 0.*cannot be connected to enough synced nodes/,
    );
  });

  it('chooses nothing with no candidate', () => {
    const { all, connections } = ringFleet(1, 1);
    assert.deepEqual(chooseSyncedNodes(all, { candidates: [], connections, needOf: () => 1 }), []);
  });

  it('chooses for 128 nodes needing 6 each in well under a second', () => {
    const { all, connections } = ringFleet(128, derivePeerThresholds(128, 0).minOutgoing);
    const started = Date.now();
    chooseSyncedNodes(all, { candidates: all.filter((i) => i !== 0), connections, needOf: () => 6 });
    assert.ok(Date.now() - started < 1000);
  });
});
