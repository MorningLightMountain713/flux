// fleet: 3
// weight: heavy
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { moveNodeAddress } from '../framework/container.js';
import {
  clearNodeAddress, clearRpcFailures, failRpc, setNodeAddress,
} from '../framework/daemon-control.js';
import {
  assertNoEvent, waitFor, waitForAppInstalled, waitForAppRemoved,
} from '../framework/wait.js';
import { bootAndPeer, seedSpawnerApp, pinnedTo } from '../framework/reconciler-suite.js';
import { buildSeedableTestApp } from '../framework/seed-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A node held out of service for its IP changes removes its apps at once, and
// tells the network of each removal once its peers accept its messages.
//
// Two moves in a row take the node over its IP-change limit while the chain still
// lists it at the address it started from, so its peers accept no message from it:
// the removal is made with the node unable to be heard, and kept. The daemon refuses
// the node's confirmation until the suite lets it through, which keeps the chain
// behind both moves. Then the chain lists the node where it is and it reconnects to
// its peers. The kept removal is then told, and a peer drops the app's row. The app was the node's only one, so no
// announcement of what it runs would ever take the row back.
//
// Node 1 is the subject; three nodes give it the two peers it fetches the
// network policy from, which it needs to install. Node 0 is the peer that hears
// the removal.

const SUBJECT = 1;
const PEER = 0;
const API_PORT = 16127;
const IP_CHANGES = 'IP changes over the limit allowed, one in 20 hours';
const DETECTION_MS = 6 * 60 * 1000;
// The node status monitor's pass at production's interval, so the app can only
// leave through the hold's own removal.
const NODE_MONITOR_INTERVAL_MS = 20 * 60 * 1000;
const INSTALLED_MS = 240000;
// How long a removal message takes to reach a peer that is connected.
const TOLD_MS = 30000;
// Long enough for a removal sent while the node cannot be heard to reach a peer.
const UNHEARD_MS = 30000;
const CONFIRM = 'createconfirmationtransaction';
const REFUSED_CONFIRMATIONS = 1000;

describe('a node held for its IP changes tells the network of a removal once it can be heard', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let listed;
  // Before the second move: the node's connections and its standing change after it.
  let movedAt;
  let peerFrom;
  // The addresses the subject moves through, the one it ends at last.
  let addresses = [];
  const appName = `e2eheardremoved${Date.now()}`;
  const client = (i) => env.clients[i];
  const subject = () => client(SUBJECT);
  const peer = () => client(PEER);
  const socketOf = (ip) => `${ip}:${API_PORT}`;
  const record = () => dbClient(SUBJECT + 1).ownAddressRecord();
  const held = async () => {
    const { data } = await subject().getDOSState();
    return (data?.dosState ?? 0) >= 100 && data?.dosMessage === IP_CHANGES;
  };

  // Moves the subject's address as a router's change does, and has benchmark
  // report the new one while the chain still lists the old. The stub knows the
  // node by the address it is listed at and answers 127.0.0.1 to an address it
  // does not know, so it is told before the address moves.
  async function move(to) {
    const from = subject().ip;
    await setNodeAddress(listed, to, { scope: 'benchmark' });
    await moveNodeAddress(subject().container, to, from);
    await subject().followTo(to);
    await waitFor(async () => (await record())?.socketAddress === socketOf(to), {
      timeout: DETECTION_MS, interval: 5000, label: `the move to ${to} recorded`,
    });
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: { fluxapps: { nodeMonitorIntervalMs: NODE_MONITOR_INTERVAL_MS } },
    });
    await bootAndPeer(env);
    listed = subject().ip;
    await pushTestApp(appName);

    const from = subject().getLastEventId();
    await seedSpawnerApp(env, await buildSeedableTestApp({ name: appName, instances: 1, nodes: pinnedTo([SUBJECT]) }), [SUBJECT]);
    await waitForAppInstalled(subject(), appName, INSTALLED_MS, { afterId: from });
    await waitFor(async () => (await peer().appLocationRows(appName)).length === 1, {
      timeout: 120000, interval: 2000, label: 'the peer lists the app on the subject',
    });
  });

  afterTeardown(async function () {
    await Promise.all(addresses.map((ip) => clearRpcFailures(ip).catch(() => {})));
    if (listed) await clearNodeAddress(listed).catch(() => {});
    await env?.teardown();
  });

  it('removes the app at once while it cannot be heard, and tells no peer', async function () {
    this.timeout(2 * DETECTION_MS + 120000);
    const base = subject().ip.replace(/\.\d+$/, '');
    addresses = [listed, `${base}.240`, `${base}.241`];
    await Promise.all(addresses.map((ip) => failRpc(ip, CONFIRM, { times: REFUSED_CONFIRMATIONS })));
    const start = subject().getLastEventId();
    peerFrom = peer().getLastEventId();
    await move(addresses[1]);
    const lost = await subject().waitForEvent('messageCapability:changed', (d) => d.capable === false, 60000, { afterId: start });
    movedAt = subject().getLastEventId();
    await move(addresses[2]);
    await waitFor(held, { timeout: 60000, interval: 2000, label: 'out of service for the second IP change' });
    await waitForAppRemoved(subject(), appName, 120000, { afterId: start });
    // the fixture: removed while the chain still lists the node where it was
    await assertNoEvent(subject(), 'messageCapability:changed', (d) => d.capable === true, 1, { afterId: lost.id });
    await assertNoEvent(peer(), 'network:appremoved', (d) => d.name === appName, UNHEARD_MS, { afterId: peerFrom });
    expect(await peer().appLocationRows(appName), 'the peer still lists the app').to.have.length(1);
  });

  it('tells the network of the removal once the chain lists the node where it is, and the peer drops the row', async function () {
    this.timeout(TOLD_MS + 600000);
    await Promise.all(addresses.map((ip) => clearRpcFailures(ip)));
    await setNodeAddress(listed, addresses[2], { scope: 'all' });
    await subject().waitForEvent('messageCapability:changed', (d) => d.capable === true, 300000, { afterId: movedAt });
    await peer().waitForEvent('network:appremoved', (d) => d.name === appName, 240000, { afterId: peerFrom });
    await waitFor(async () => (await peer().appLocationRows(appName)).length === 0, {
      timeout: TOLD_MS, interval: 1000, label: 'the peer dropped the removed app\'s row',
    });
    expect(await held(), 'the node is still held').to.equal(true);
  });
});
