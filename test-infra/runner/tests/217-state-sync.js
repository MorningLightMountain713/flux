// fleet: 14
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { dbClient } from '../framework/db-client.js';
import { deliverApp } from '../framework/app-delivery.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { startTicker, advanceBlock, queueAppTx } from '../framework/daemon-control.js';
import {
  waitFor,
  waitForAppInstalled,
  waitForBlockProcessed,
  waitForDaemonReady,
  waitForNodeStatus,
  waitForOrchestratorState,
  waitForAppSpecStored,
} from '../framework/wait.js';
import { getSubnetConfig, REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { fluxTeamKey } from '../framework/keys.js';
import { authenticate } from '../auth.js';

const subnet = getSubnetConfig();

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

describe('State sync: app running state (0x21)', function () {
  let env;
  const appName = `e2esynrun${Date.now()}`;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 12, deferredNodes: 2, tickerAutostart: false });
    const initial = Array.from({ length: 10 }, (_, i) => i);
    await bootAndPeer(env, initial);

    // Seed global spec + permanent message + hash on all 10 nodes
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: 'sync test',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1, ram: 100, hdd: 1,
        repoauth: '',
      }],
    });
    await deliverApp(env, app, Array.from({ length: 10 }, (_, i) => i));

    // Put hash in a block so late-joiner's explorer finds it
    await queueAppTx(app.hash);
    await advanceBlock();

    // Wait for spawner to install on at least one node
    await Promise.any(
      env.clients.slice(0, 10).map((c) => waitForAppInstalled(c, appName, 120000)),
    );

    // Wait for running broadcast to propagate across network
    await Promise.any(
      env.clients.slice(0, 10).map((c) => c.waitForEvent('network:apprunning',
        (d) => d.apps?.some((a) => a.name === appName), 60000)),
    );
  });

  after(async function () {
    this.timeout(30000);
    await env?.teardown();
  });

  it('should sync app locations to late-joining node', async function () {
    this.timeout(180000);
    const client = await env.startNode(10);
    await waitForDaemonReady(client);
    // The late node dials its ring from here; the fleet's discovery began
    // before it existed.
    await env.startDiscovery([10]);
    await waitForNodeStatus(client, (d) => d.confirmed === true, 30000);
    await waitForOrchestratorState(client, 'READY', 120000);

    const res = await client.getAppLocations(appName);
    expect(res.status).to.equal('success');
    expect(res.data).to.be.an('array').with.length.greaterThan(0);
  });
});

describe('State sync: hash resolution', function () {
  let env;
  const appName = `e2esynhash${Date.now()}`;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 12, deferredNodes: 2, tickerAutostart: false });
    const initial = Array.from({ length: 10 }, (_, i) => i);
    await bootAndPeer(env, initial);
    await waitForOrchestratorState(env.clients[0], 'READY', 120000);

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: 'hash sync test',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1, ram: 100, hdd: 1,
        repoauth: '',
      }],
    });
    // The ten nodes hold the app, and a block carries its payment, where a late
    // joiner's explorer finds it and resolves the hash from its peers.
    await deliverApp(env, app, initial);
    await queueAppTx(app.hash);
    await advanceBlock();
  });

  after(async function () {
    this.timeout(30000);
    await env?.teardown();
  });

  it('should resolve hashes and create app spec on late-joining node', async function () {
    this.timeout(180000);
    const client = await env.startNode(10);
    await waitForDaemonReady(client);
    // The late node dials its ring from here; the fleet's discovery began
    // before it existed.
    await env.startDiscovery([10]);
    await waitForNodeStatus(client, (d) => d.confirmed === true, 30000);
    await waitForOrchestratorState(client, 'READY', 120000);
    // A hash still missing at READY is fetched and decided after it; the row
    // the route reads lands with the decision.
    await waitForAppSpecStored(client, appName, 60000);

    const dc = dbClient(11);
    const counts = await dc.hashCounts();
    expect(counts.resolved).to.be.greaterThan(0);
    expect(counts.missing).to.equal(0);

    const msgCount = await dc.permanentMessageCount();
    expect(msgCount).to.be.greaterThan(0);

    const res = await client.getAppSpecs(appName);
    expect(res.status).to.equal('success');
    expect(res.data).to.have.property('name', appName);
  });
});

describe('State sync: 3-peer ephemeral sync', function () {
  let env;
  const appName = `e2esyn3p${Date.now()}`;

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this,
      nodes: 11,
      deferredNodes: 1,
      tickerAutostart: false,
      nodeConfigOverrides: {
        10: { fluxapps: { appSyncMinCompletions: 3, appSyncPeerThreshold: 3 } },
      },
    });
    const initial = Array.from({ length: 10 }, (_, i) => i);
    await bootAndPeer(env, initial);

    // Seed app spec + hash + running locations on source nodes
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: '3-peer sync test',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1, ram: 100, hdd: 1,
        repoauth: '',
      }],
    });

    await deliverApp(env, app, Array.from({ length: 10 }, (_, i) => i));
    for (let i = 1; i <= 10; i++) {
      const dc = dbClient(i);
      // Seed running locations on each source node so they have ephemeral data to sync.
      // Distinct fake in-/24 app-location IPs (.100+ avoids gateway/.1, services/.2-.7,
      // and node IPs/.10+); must stay in the FluxOS-accepted base or sync drops them.
      await dc.seedAppLocation({
        name: appName,
        ip: `${subnet.base}.${100 + i}:16127`,
        hash: app.hash,
        broadcastedAt: Date.now(),
      });
    }

    await queueAppTx(app.hash);
    await advanceBlock();

    // A spawner places the app and announces it once its first run is proven: the
    // claim's contention window, the install and the proof each take their time.
    await Promise.any(
      env.clients.slice(0, 10).map((c) => c.waitForEvent('network:apprunning',
        (d) => d.apps?.some((a) => a.name === appName), 180000)),
    );

    await waitForOrchestratorState(env.clients[0], 'READY', 120000);
  });

  after(async function () {
    this.timeout(30000);
    await env?.teardown();
  });

  it('should request sync from 3 peers', async function () {
    this.timeout(180000);
    const client = await env.startNode(10);
    await waitForDaemonReady(client);
    // The late node dials its ring from here; the fleet's discovery began
    // before it existed.
    await env.startDiscovery([10]);
    await waitForNodeStatus(client, (d) => d.confirmed === true, 30000);

    const reqEvent = await client.waitForEvent(
      'ephemeralSync:requested',
      (d) => d.peerCount >= 3,
      120000,
    );
    expect(reqEvent.data.peerCount).to.be.gte(3);
  });

  // Every stream a request asks for is counted, so a peer is credited once all
  // four have ended. Asserted per stream: a tally that quietly dropped one would
  // still satisfy an assertion written only about the whole.
  ['apprunning', 'appinstalling', 'apperrors', 'apptemp'].forEach((syncType) => {
    it(`should complete ${syncType} sync from 3 peers`, async function () {
      this.timeout(120000);
      const client = env.clients[10];
      const event = await client.waitForEvent(
        'ephemeralSync:peerComplete',
        (d) => d.syncType === syncType && d.completions >= 3,
        90000,
      );
      expect(event.data.completions).to.be.gte(3);
    });
  });

  it('should complete all ephemeral syncs', async function () {
    this.timeout(120000);
    const client = env.clients[10];
    const event = await client.waitForEvent(
      'ephemeralSync:allComplete',
      () => true,
      90000,
    );
    expect(event.data.apprunning).to.be.gte(3);
    expect(event.data.appinstalling).to.be.gte(3);
    expect(event.data.apperrors).to.be.gte(3);
    expect(event.data.apptemp, 'the pending-registration stream was not counted').to.be.gte(3);
  });

  it('should have verified chunks via worker threads', async function () {
    this.timeout(10000);
    const client = env.clients[10];
    const chunkEvents = client.getEventBuffer()
      .filter((e) => e.event === 'sync:chunkVerified' && e.data.syncType === 'apprunning');
    expect(chunkEvents.length).to.be.greaterThan(0);
    const totalVerified = chunkEvents.reduce((sum, e) => sum + e.data.verified, 0);
    expect(totalVerified).to.be.greaterThan(0);
  });

  it('should have synced app locations to MongoDB', async function () {
    this.timeout(10000);
    const located = await env.clients[10].getAllAppLocations();
    expect(located.data.length).to.be.greaterThan(0);
  });

  it('should reach READY state', async function () {
    this.timeout(120000);
    await waitForOrchestratorState(env.clients[10], 'READY', 90000);
  });
});

describe('State sync: failed sync peer is replaced', function () {
  let env;
  const appName = `e2esynrep${Date.now()}`;
  // 4 sources and a late joiner that needs 4 peers and 4 completions: it must
  // ask every source, so the single poisoned source is deterministically in
  // the asked set. One poisoned node only, because failCommand is one global
  // failpoint on the shared mongod (see db-client.failpointFind).
  const SOURCES = [0, 1, 2, 3];
  const POISONED_DB = 4; // dbClient index of source node 3
  const JOINER = 4;
  const LATECOMER = 5;
  const joinerIp = () => `${subnet.base}.${10 + JOINER}`;
  let latecomer;

  // The latecomer is up before the joiner exists, and unreachable from it: both
  // directions are dropped on the latecomer's side, so the joiner's discovery
  // cannot dial it and it cannot dial the joiner. The test lifts the drop once
  // the deficit stands, which is what makes "a peer that connects while the
  // deficit stands" a fact the test produces rather than a boot it races.
  const dropJoiner = (action) => Promise.all([
    ['INPUT', '-s'], ['OUTPUT', '-d'],
  ].map(async ([chain, flag]) => {
    const res = await latecomer.container.exec(['sh', '-c', `iptables ${action} ${chain} ${flag} ${joinerIp()} -j DROP`]);
    if (res.exitCode !== 0) throw new Error(`iptables ${action} ${chain} on the latecomer failed (exit ${res.exitCode}): ${res.output}`);
  }));

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this,
      nodes: 6,
      deferredNodes: 2,
      tickerAutostart: false,
      nodeConfigOverrides: {
        4: { fluxapps: { appSyncMinCompletions: 4, appSyncPeerThreshold: 4 } },
      },
    });

    // bootAndPeer's connection thresholds assume a 10-node mesh; a 4-source
    // mesh tops out at 3 connections per node
    const clients = SOURCES.map((i) => env.clients[i]);
    for (const client of clients) await waitForDaemonReady(client);
    await Promise.all(clients.map(
      (c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000),
    ));
    await advanceBlock();
    for (const client of clients) {
      await waitForBlockProcessed(client, (d) => d.height > 2100000, 50000);
    }
    await env.startDiscovery(SOURCES);
    await clients[0].waitForEvent('peers:added', (d) => d.total >= 3, 120000);
    await startTicker();

    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      compose: [{
        name: appName,
        description: 'sync replacement test',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [31115],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1, ram: 100, hdd: 1,
        repoauth: '',
      }],
    });

    await deliverApp(env, app, SOURCES);
    for (const i of SOURCES) {
      const dc = dbClient(i + 1);
      await dc.seedAppLocation({
        name: appName,
        ip: `${subnet.base}.${101 + i}:16127`,
        hash: app.hash,
        broadcastedAt: Date.now(),
      });
    }

    await queueAppTx(app.hash);
    await advanceBlock();
    // A seeded location is a row in the source's event log, not a broadcast, so
    // each source is asked for the location it derives rather than listened to.
    await Promise.all(clients.map((c) => waitFor(async () => {
      const res = await c.getAppLocations(appName);
      return Array.isArray(res?.data) && res.data.length > 0;
    }, { timeout: 60000, interval: 2000, label: `${c.ip} derives the seeded location` })));
    await waitForOrchestratorState(clients[0], 'READY', 120000);

    latecomer = await env.startNode(LATECOMER);
    await waitForDaemonReady(latecomer);
    await waitForNodeStatus(latecomer, (d) => d.confirmed === true, 30000);
    await dropJoiner('-I');

    // Poison one source: ALL its appstateevents reads fail until cleared, so
    // it delivers appinstalling and apperrors but never the apprunning done
    // marker and misses the per-peer deadline. alwaysOn rather than a count
    // so internal reads of the same collection cannot drain the failpoint
    await dbClient(POISONED_DB).failpointFind('appstateevents', { always: true, db: 'appsGlobal' });
  });

  after(async function () {
    this.timeout(60000);
    try {
      await dbClient(POISONED_DB).failpointClear();
    } catch (err) { /* node may already be gone in teardown */ }
    await env?.teardown();
  });

  it('should replace a deadline-failed peer with a fresh one and complete sync', async function () {
    this.timeout(300000);
    const poisonedKey = `${subnet.base}.13:16127`;
    const client = await env.startNode(JOINER);
    await waitForDaemonReady(client);
    await waitForNodeStatus(client, (d) => d.confirmed === true, 30000);

    // Round 1: the joiner needs 4 completions from 4 peers, so every source
    // is asked, the poisoned one included
    const round1 = await client.waitForEvent(
      'ephemeralSync:requested',
      (d) => d.peerCount >= 4,
      120000,
    );
    expect(round1.data.peers).to.include(poisonedKey);

    // The poisoned source answers the other three types and then stops: it
    // is judged as stopped mid-answer
    const failed = await client.waitForEvent(
      'ephemeralSync:peerTimedOut',
      (d) => d.reason === 'stopped mid-answer' && d.peer === poisonedKey,
      120000,
    );
    expect(failed.data.peer).to.equal(poisonedKey);
    await dbClient(POISONED_DB).failpointClear();

    // No fresh peer is connected at failure time; the replacement is asked
    // when one connects. The latecomer has been up since the before(), out of
    // reach: lifting the drop and dialling it is the arrival.
    const latecomerKey = `${subnet.base}.${10 + LATECOMER}:16127`;
    await dropJoiner('-D');

    // Organic discovery between the two late joiners is too slow to assert
    // on; connect them explicitly so the test measures replacement behavior,
    // not discovery cadence
    const auth = await authenticate(client.url, fluxTeamKey());
    await client.getAuthed(`/flux/addpeer/${latecomerKey}`, auth.zelidauth);
    await client.waitForEvent('peers:added', (d) => d.ip === `${subnet.base}.15`, 60000);

    // One slot is open, so one peer is asked, for every stream
    const round2 = await client.waitForEvent(
      'ephemeralSync:requested',
      (d) => d.peers.includes(latecomerKey),
      120000,
    );
    expect(round2.data.peers).to.deep.equal([latecomerKey]);
    expect(round2.data.outstanding).to.be.at.most(4);

    const allComplete = await client.waitForEvent('ephemeralSync:allComplete', () => true, 120000);
    expect(allComplete.data.apprunning).to.be.gte(4);
    await waitForOrchestratorState(client, 'READY', 120000);
  });
});
