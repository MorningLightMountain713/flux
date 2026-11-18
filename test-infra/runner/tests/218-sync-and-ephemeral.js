// fleet: 16
import { describe, it, before, after } from 'mocha';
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
import { buildAppSpec, registerAndConfirm } from '../framework/app-helper.js';
import { nodeKey } from '../framework/keys.js';
import {
  waitForDaemonReady, waitForNodeStatus, waitForBlockProcessed,
  waitForAppInstalled, waitForOrchestratorState, waitFor,
} from '../framework/wait.js';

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

  after(async function () {
    this.timeout(30000);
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

  after(async function () {
    this.timeout(30000);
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

// A node cut off while an app registered asks, over temporary connections, nodes
// it holds no connection to for the message, and between Arcane nodes they answer.
// Every node here is Arcane and real: a stub offers no link, so the case above
// passes whether or not an Arcane node takes a question on a temporary connection.
//
// While SUBJECT is partitioned it sees the payment and has no peer to ask, so its
// scan leaves the message to hash sync. A hash sync asks every peer a node holds
// first, so the nodes SUBJECT is connected to hold the payment without the
// message, as peers that missed it too do, and their own hash sync is held until
// SUBJECT has asked. hashSyncMaxRounds 0 leaves SUBJECT's hash sync on rejoining
// its peers, then temporary connections. Each node dials the four after it on the
// ring and is dialled by the four before it, so of twelve nodes SUBJECT is
// connected to eight and the temporary round has the other three to ask.
describe('a node cut off while an app registered resolves its message over temporary connections to Arcane nodes', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const SUBJECT = 5;
  // Dials the four after it, none of them SUBJECT, so the partition leaves its
  // outbound floor whole and its door takes the registration.
  const REGISTRAR = 8;
  const BEFORE_HASH_SYNC = 'hashSync:beforeRun';
  let rest;
  let peers;
  let appHash;
  let marks;
  let round;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 12,
      tickerAutostart: false,
      configOverrides: { fluxapps: { hashSyncMaxRounds: 0 } },
    });
    await bootAndPeerFleet(env);
    rest = env.clients.map((c, i) => i).filter((i) => i !== SUBJECT);
    const { outbound, inbound } = await env.clients[SUBJECT].getTestState('peers');
    const peerIps = new Set([...outbound, ...inbound].map((peer) => peer.ip));
    peers = rest.filter((i) => peerIps.has(env.clients[i].ip));
    expect(peers, 'fixture: SUBJECT holds peers and some node is not one').to.not.be.empty
      .and.to.have.length.below(rest.length);
    await env.partitionGroups([SUBJECT], rest);

    const spec = buildAppSpec({ name: `e2eephemarc${Date.now()}`, instances: 3 });
    const registered = await registerAndConfirm(
      env.clients[REGISTRAR].url, nodeKey(REGISTRAR + 1), spec, rest.map((i) => env.clients[i]),
    );
    expect(registered.status, JSON.stringify(registered)).to.equal('success');
    ({ appHash } = registered);

    const subjectDb = dbClient(SUBJECT + 1);
    await waitFor(async () => (await subjectDb.appHashRecord(appHash))?.message === false,
      { timeout: 120000, interval: 2000, label: `node ${SUBJECT} records the payment without its message` });
    await Promise.all(rest.map((i) => waitFor(
      async () => (await dbClient(i + 1).permanentMessages({ hash: appHash })).length === 1,
      { timeout: 60000, interval: 2000, label: `node ${i} stores the message` },
    )));
    await Promise.all(peers.map(async (i) => {
      await env.clients[i].holdCheckpoint(BEFORE_HASH_SYNC);
      await dbClient(i + 1).deletePermanentMessage(appHash);
      expect((await dbClient(i + 1).appHashRecord(appHash))?.message, `fixture: node ${i} holds the payment without the message`).to.equal(false);
    }));
    expect(await subjectDb.pendingMessage(appHash), `fixture: node ${SUBJECT} holds no unpromoted copy`).to.equal(null);

    marks = env.clients.map((c) => c.getLastEventId());
    await env.healPartition([SUBJECT], rest);
    // The round's outcome: the nodes it asked and what they resolved.
    round = (await env.clients[SUBJECT].waitForEvent('hashSync:ephemeralRound', (d) => Array.isArray(d.asked), 180000,
      { afterId: marks[SUBJECT] })).data;
  });

  after(async function () {
    this.timeout(30000);
    await Promise.all((peers ?? []).map((i) => env.clients[i].releaseAllCheckpoints().catch(() => {})));
    await env?.teardown();
  });

  it('asks nodes it holds no connection to', () => {
    expect(round.asked, 'the round opened no connection').to.not.be.empty;
    const peerIps = peers.map((i) => env.clients[i].ip);
    expect(round.asked.map((key) => key.split(':')[0]).filter((ip) => peerIps.includes(ip)), 'asked a node it holds a connection to').to.be.empty;
  });

  it('is answered by a node it asked', () => {
    const subjectIp = env.clients[SUBJECT].ip;
    const askedIps = round.asked.map((key) => key.split(':')[0]);
    const answered = env.clients.filter((c, i) => i !== SUBJECT && askedIps.includes(c.ip) && c.getEventBuffer()
      .some((e) => e.id > marks[i] && e.event === 'hashRequest:responded'
        && e.data.peer.split(':')[0] === subjectIp && e.data.found === 1));
    expect(answered.map((c) => c.ip), `asked: ${round.asked.join(', ')}`).to.not.be.empty;
  });

  it('resolves the message in that round and holds it', async () => {
    expect(round).to.include({ requested: 1, unresolved: 0 });
    expect((await dbClient(SUBJECT + 1).permanentMessages({ hash: appHash })).map((m) => m.hash)).to.deep.equal([appHash]);
  });
});
