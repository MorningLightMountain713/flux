// fleet: 16
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { dbClient } from '../framework/db-client.js';
import { deliverApp } from '../framework/app-delivery.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import {
  startTicker, advanceBlock, advanceBlocks, queueAppTx,
} from '../framework/daemon-control.js';
import { bootAndPeer as bootAndPeerFleet } from '../framework/reconciler-suite.js';
import {
  waitForDaemonReady, waitForNodeStatus, waitForBlockProcessed,
  waitForAppInstalled, waitForOrchestratorState, waitFor,
} from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';

async function bootAndPeer(env, nodeIndices) {
  const clients = nodeIndices.map((i) => env.clients[i]).filter(Boolean);
  for (const client of clients) await waitForDaemonReady(client);
  await Promise.all(clients.map(
    (c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000),
  ));
  await advanceBlock();
  for (const client of clients) {
    await waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000);
  }
  await env.startDiscovery(nodeIndices);
  await clients[0].waitForEvent('peers:added', (d) => d.total >= 6, 120000);
  await startTicker();
}

describe('Signed sync completes on late-joining node', function () {
  let env;
  const appName = `e2esync${Date.now()}`;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 11, deferredNodes: 1, tickerAutostart: false });
    const initial = Array.from({ length: 10 }, (_, i) => i);
    await bootAndPeer(env, initial);

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName, description: 'sync test',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [], domains: [''], environmentParameters: [], commands: [],
        containerPorts: [80], containerData: '/tmp',
        cpu: 0.1, ram: 100, hdd: 1, repoauth: '',
      }],
    });
    await deliverApp(env, app, Array.from({ length: 10 }, (_, i) => i));
    await queueAppTx(app.hash);
    await advanceBlock();
    await Promise.any(
      env.clients.slice(0, 10).map((c) => waitForAppInstalled(c, appName, 120000)),
    );
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should sync app locations via signed 0x21 request', async function () {
    this.timeout(180000);
    const client = await env.startNode(10);
    await waitForDaemonReady(client);
    await waitForNodeStatus(client, (d) => d.confirmed === true, 30000);
    await waitForOrchestratorState(client, 'READY', 120000);

    const res = await client.getAppLocations(appName);
    expect(res.status).to.equal('success');
    expect(res.data).to.be.an('array').with.length.greaterThan(0);
  });
});

describe('Ephemeral connections resolve hashes via stub peers', function () {
  let env;
  const appName = `e2eephem${Date.now()}`;
  const stubIndices = [5, 7, 9, 11, 13];
  const realIndices = [0, 1, 2, 3, 4, 6, 8, 10, 12, 14, 15];

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this,
      nodes: 16,
      stubPeers: stubIndices,
      // NOBODY IS A STANDING PEER OF THESE STUBS, which is the whole subject:
      // the hash is resolved over an EPHEMERAL connection opened to reach a
      // peer this node does not hold. A stub the fleet is already peered with
      // is reached without opening one, so the mechanism under test never runs
      // and the suite passes on the ordinary path instead.
      stubPeeredWith: Object.fromEntries(stubIndices.map((index) => [index, []])),
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          hashSyncFallbackRecheckBlocks: 2,
          hashSyncMaxRounds: 1,
          // Every node this node does not hold, so the one ephemeral round the
          // budget allows reaches the stubs whatever the shuffle.
          hashSyncEphemeralPeers: 16,
        },
      },
    });
    await bootAndPeer(env, realIndices);
    await waitForOrchestratorState(env.clients[0], 'READY', 120000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should resolve hash via ephemeral connection to stub peer', async function () {
    this.timeout(180000);

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName, description: 'ephemeral test',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [], domains: [''], environmentParameters: [], commands: [],
        containerPorts: [80], containerData: '/tmp',
        cpu: 0.1, ram: 100, hdd: 1, repoauth: '',
      }],
    });

    // The stub peers hold the message; the chain then carries its payment, and
    // a node that records it has to fetch the message it is missing.
    for (const [, stub] of env.stubPeerClients) {
      await stub.loadMessage(app.permanentMessage);
    }
    const dc0 = dbClient(1);
    const before = await dc0.hashCounts();
    await queueAppTx(app.hash);

    await advanceBlocks(3);

    // The payment has to be on node 0's record before "nothing missing" can
    // mean anything: a node that has not seen the block has nothing missing.
    await waitFor(async () => (await dc0.hashCounts()).total > before.total,
      { timeout: 120000, interval: 3000, label: 'the payment recorded on node 0' });
    await waitFor(async () => {
      const counts = await dc0.hashCounts();
      return counts.missing === 0;
    }, { timeout: 120000, interval: 3000, label: 'hash resolved via ephemeral connection' });

    // Nobody is a standing peer of a stub, so the message leaves a stub over an
    // ephemeral connection and nothing else; whichever real node opened it
    // serves the rest on ordinary rounds.
    expect(
      realIndices.some((i) => env.clients[i].getEventBuffer().some((e) => e.event === 'hashSync:ephemeralRound')),
      'a real node opened an ephemeral round',
    ).to.be.true;

    // The stubs served the message, and they refused the standing peerings
    // the ring offered them: nobody's duty dial to a stub became a peer.
    let totalServed = 0;
    let totalRefused = 0;
    for (const [, stub] of env.stubPeerClients) {
      const stats = await stub.getStats();
      totalServed += stats.messagesServed;
      totalRefused += stats.peeringsRefused;
    }
    expect(totalServed).to.be.greaterThan(0);
    expect(totalRefused, 'a stub refused a standing peering it was not declared for').to.be.greaterThan(0);
  });
});

// An Arcane node answers a question for a message that arrives over a temporary
// connection, from a node it holds no connection to. The stub asks as a node
// asks in its temporary round: X-Flux-Ephemeral, no link protocol, a signed
// fluxapprequest. Nobody is a standing peer of the stub. The asking side of the
// round is the case above; this is the answering side, between real nodes'
// rules.
describe('an Arcane node answers a question for a message over a temporary connection', function () {
  let env;
  let stub;
  let app;
  dumpLogsOnFailure(() => env);
  const NODES = 4;
  const ANSWERER = 0;
  const STUB = 3;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      stubPeers: [STUB],
      stubPeeredWith: { [STUB]: [] },
    });
    await bootAndPeerFleet(env);
    stub = env.stubPeerClients.get(STUB);

    app = await buildSeedableApp({ env, name: `e2eephemanswer${Date.now()}`, instances: 1 });
    await deliverApp(env, app, [ANSWERER]);
    await waitFor(async () => (await dbClient(ANSWERER + 1).permanentMessages({ hash: app.hash })).length === 1,
      { timeout: 120000, interval: 2000, label: `node ${ANSWERER} holds the message` });
    expect((await stub.getStats()).connectionsOpen, 'fixture: the stub holds no connection').to.equal(0);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('answers with the message', async function () {
    this.timeout(120000);
    const answerer = env.clients[ANSWERER];
    const mark = answerer.getLastEventId();
    await stub.askOverTemporaryConnection(`${answerer.ip}:16127`, [app.hash]);

    const { data } = await answerer.waitForEvent('hashRequest:responded',
      (d) => d.peer.split(':')[0] === stub.ip, 60000, { afterId: mark });
    expect(data, JSON.stringify(data)).to.include({ requested: 1, found: 1 });
    await waitFor(async () => (await stub.appMessagesReceived()).some((m) => m.hash === app.hash),
      { timeout: 30000, interval: 1000, label: 'the stub received the message' });
  });
});
