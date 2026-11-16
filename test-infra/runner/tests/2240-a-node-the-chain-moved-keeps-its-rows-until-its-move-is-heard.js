// fleet: 4
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { moveNodeAddress } from '../framework/container.js';
import { clearNodeAddress, setNodeAddress } from '../framework/daemon-control.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A node that ran an app moves, and the chain lists it at the new address before
// its peers hear the move. Each peer finds the address it left off the node list,
// past the off-list grace, and the chain's record says its node moved rather than
// left, so the app stands there: on every peer, and on a peer that restarts and
// starts the address's grace again from its boot sweep. The move, heard late,
// carries the app to the new address, with the time the node took it.
//
// The node notices its new address first and the chain lists it there after, as
// on mainnet, where the chain lists a node only once it has confirmed there. It is
// held after it records the move and before it tells anyone.
//
// Node 1 moves; nodes 2 and 3 watch, and node 3 is the one restarted.
const MOVER = 1;
const PEERS = [2, 3];
const RESTARTED = 3;
const API_PORT = 16127;
const BEFORE_RECONCILE = 'ownAddress:beforeReconcile';
const DETECTION_MS = 6 * 60 * 1000;
// Production's location lifetime, so only the address rules decide where the app
// stands.
const LOCATION_TTL_S = 30 * 60;

describe('a node the chain moved keeps its rows until its move is heard', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let moved = null;
  const appName = `e2echainmovedfirst${Date.now()}`;
  const client = (i) => env.clients[i];
  const socketOf = (ip) => `${ip}:${API_PORT}`;
  const moveHeldBy = async (i, oldSocket, newSocket) => (await dbClient(i + 1).getAppStateEvents({ ip: oldSocket, type: 'ipchanged' }))
    .find((event) => event.data?.newIP === newSocket);
  const awaitingMove = async (i, socket) => (await client(i).getTestCounters())['location:awaitingMove']?.[socket] ?? 0;
  // Held for the move, or why not: the node's judgements of the address so far.
  const heldForMove = async (i, socket) => {
    const rows = (await rowsAt(i, socket)).length;
    if (rows === 1 && await awaitingMove(i, socket) > 0) return true;
    const judged = (await client(i).getTestCounters())['location:offListJudged']?.[socket] ?? {};
    throw new Error(`node ${i} holds ${rows} row(s) at ${socket}, judged ${JSON.stringify(judged)}`);
  };
  const rowsAt = (i, socket) => client(i).getAppLocationsAt(appName, socket);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 4,
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1, locationTtlS: LOCATION_TTL_S } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      name: appName,
      instances: 1,
      compose: [{
        name: 'alpha',
        description: 'keeps its rows until its move is heard',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [MOVER]);
    const at = socketOf(client(MOVER).ip);
    await waitFor(async () => (await Promise.all(PEERS.map(async (j) => (await rowsAt(j, at)).length > 0))).every(Boolean), {
      timeout: 180000, interval: 3000, label: 'every peer holds the app at the mover',
    });
  });

  afterTeardown(async function () {
    if (moved) await clearNodeAddress(moved).catch(() => {});
    await env?.teardown();
  });

  let node;
  let oldSocket;
  let newSocket;
  let recorded;
  let tookAt;

  it('stands at the address it left while the chain lists it elsewhere and the move is unheard', async function () {
    this.timeout(DETECTION_MS + 300000);
    node = client(MOVER);
    const fromIp = node.ip;
    const toIp = fromIp.replace(/\.\d+$/, '.240');
    oldSocket = socketOf(fromIp);
    newSocket = socketOf(toIp);
    [{ runningSince: tookAt }] = await rowsAt(PEERS[0], oldSocket);
    await node.holdCheckpoint(BEFORE_RECONCILE, newSocket);
    const heldAnchor = node.getLastEventId();

    // The stub is told first: it knows the node by its listed address.
    await setNodeAddress(fromIp, toIp, { scope: 'benchmark' });
    moved = fromIp;
    await moveNodeAddress(node.container, toIp, fromIp);
    await node.followTo(toIp);

    await node.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_RECONCILE && d.key === newSocket, DETECTION_MS, { afterId: heldAnchor });
    recorded = await dbClient(MOVER + 1).ownAddressRecord();
    expect([recorded?.movedFrom, recorded?.socketAddress], 'fixture: the node recorded its move').to.deep.equal([oldSocket, newSocket]);
    await setNodeAddress(fromIp, toIp, { scope: 'all' });

    // eslint-disable-next-line no-restricted-syntax
    for (const j of PEERS) {
      // The count is the canary: the peer judged the address off the list, past its
      // grace, and kept the app there for the move.
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => heldForMove(j, oldSocket), {
        timeout: 300000, interval: 3000, label: `node ${j} finds the address off the list and keeps the app there for the move`,
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await moveHeldBy(j, oldSocket, newSocket), `fixture: node ${j} heard the move before the node told it`).to.equal(undefined);
    }
  });

  it('stands on a peer that restarts and starts the address\'s grace again', async function () {
    this.timeout(300000);
    expect(await awaitingMove(RESTARTED, oldSocket), 'fixture: the node kept the app for the move before it restarted').to.be.above(0);
    await env.restartNode(RESTARTED);
    // A restart clears the counters, so any count is this boot's.
    await waitFor(() => heldForMove(RESTARTED, oldSocket), {
      timeout: 240000, interval: 3000, label: 'the restarted node judged the address and kept the app there for the move',
    });
    expect(await moveHeldBy(RESTARTED, oldSocket, newSocket), 'fixture: the restarted node heard the move').to.equal(undefined);
  });

  it('follows the node to its new address when the move is heard, with the time it recorded', async function () {
    this.timeout(420000);
    await node.releaseCheckpoint(BEFORE_RECONCILE, newSocket);
    let told;
    await waitFor(async () => { told = await moveHeldBy(MOVER, oldSocket, newSocket); return Boolean(told); }, {
      timeout: 120000, interval: 2000, label: 'the node records and tells its move',
    });
    expect(told.data.broadcastedAt, 'fixture: the move the node tells is the one it recorded').to.equal(recorded.movedAt);

    // eslint-disable-next-line no-restricted-syntax
    for (const j of PEERS) {
      let held;
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => { held = await moveHeldBy(j, oldSocket, newSocket); return Boolean(held); }, {
        timeout: 180000, interval: 3000, label: `node ${j} holds the move`,
      });
      expect(held.data.broadcastedAt, `the time node ${j} holds for the move`).to.equal(recorded.movedAt);
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => (await rowsAt(j, oldSocket)).length === 0 && (await rowsAt(j, newSocket)).length === 1, {
        timeout: 180000, interval: 3000, label: `node ${j} holds the app at the new address only`,
      });
      // eslint-disable-next-line no-await-in-loop
      const [row] = await rowsAt(j, newSocket);
      expect(new Date(row.runningSince).getTime(), `when node ${j} holds the node took the app`).to.equal(new Date(tookAt).getTime());
    }
  });
});
