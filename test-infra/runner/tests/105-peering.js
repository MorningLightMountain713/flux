// fleet: 5
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { waitForDaemonReady, waitForNodeStatus } from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';

let env;

describe('Peering', function () {

  before(async function () {
    this.timeout(180000);
    env = await createTestEnv({ hookCtx: this, nodes: 5, tickerAutostart: false });
    await Promise.all(env.clients.map((c) => waitForDaemonReady(c)));
    await Promise.all(env.clients.map((c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000)));
    await env.startDiscovery();
    await Promise.all(env.clients.map((c) =>
      c.waitForEvent('peers:added', (d) => d.total >= 1, 120000)));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  describe('discovery', function () {
    it('should wait for daemon sync before discovering', async function () {
      expect(env.clients[0].getEventBuffer().some((e) => e.event === 'daemon:polled')).to.equal(true);
    });

    it('should find its own place on the node list', async function () {
      // The reconciler derives duties only for a node that resolved its own
      // outpoint on the list: a completed pass is the evidence.
      const passes = (await env.clients[0].getTestCounters())['ringReconciler:pass'] ?? {};
      expect(Object.values(passes).reduce((a, b) => a + b, 0)).to.be.greaterThan(0);
    });

    it('should hold peers on node 0', async function () {
      // Direction-agnostic: which end of a reciprocal duty pair wears the
      // outbound label is a dial-race outcome — a node that lost every race
      // is still fully peered, holding each pair inbound-labelled.
      const events = env.clients[0].getEventBuffer().filter((e) => e.event === 'peers:added');
      expect(events.length).to.be.greaterThan(0);
    });

    it('should have peers from deterministic list', async function () {
      const validIps = new Set(env.clients.map((c) => c.ip));
      const peerEvents = env.clients[0].getEventBuffer().filter((e) => e.event === 'peers:added');
      for (const event of peerEvents) {
        expect(validIps.has(event.data.ip), `peer ${event.data.ip} not in node list`).to.be.true;
      }
    });
  });

  describe('network-wide peer health', function () {
    it('should have peers on all nodes', async function () {
      for (const client of env.clients) {
        const lastPeerEvent = client.getEventBuffer().filter((e) => e.event === 'peers:added').pop();
        expect(lastPeerEvent, `node ${client.ip} has no peer events`).to.not.be.undefined;
        expect(lastPeerEvent.data.total, `node ${client.ip} has 0 total peers`).to.be.greaterThan(0);
      }
    });

    it('should not have any node peered with itself', async function () {
      for (const client of env.clients) {
        const peerEvents = client.getEventBuffer().filter((e) => e.event === 'peers:added');
        const selfPeer = peerEvents.find((e) => e.data.ip === client.ip);
        expect(selfPeer, `node ${client.ip} peered with itself`).to.be.undefined;
      }
    });
  });
});
