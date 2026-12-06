// fleet: 7
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  appComponentIdentifiers, blockPeerAccess, moveNodeAddress, unblockPeerAccess,
} from '../framework/container.js';
import {
  clearNodeAddress, clearNodeStatus, clearRpcFailures, failRpc, getState, removeFromNodeList, restoreToNodeList, setNodeAddress, setNodeStatus,
} from '../framework/daemon-control.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { waitFor, waitForAppFullyGone } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { PRODUCTION } from '../framework/coupled-knobs.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// The node list and the chain's record of moves decide where a node's apps stand,
// and every peer reads the same two.
//
// A node the list dropped: its apps go once the off-list grace has run, whatever
// its own daemon says.
//
// A node the chain moved that has not told its move: its apps stand at the
// address it left, for the move, until it tells it or a certificate that it is
// down where the chain lists it ends the hold. A node nobody can reach is down
// wherever it went: past the node-down grace it gives its apps up when it
// returns, and its peers hold none of them.
//
// A node that moved and then left the list: nothing is left to wait for.
//
// A node that told its move and left the list before the chain listed it at the
// new address: its apps stood there on its word, and there is no word left.
//
// A node that tells of a move the chain never reaches: a node can sign a move to
// any address, so its peers carry its apps there for addressMoveWaitMs from its
// first move, then hold them where the chain lists it. Nothing answers there: it
// is certified down there, and once the grace has run its apps stand nowhere. The
// node itself goes on holding them where it is.
//
// The silent node is judged before the node whose move the chain never reaches
// is listed where nothing answers: a jury needs the fleet's live nodes.
//
// Nodes 1 and 2 watch. Node 0 never tells its move, node 3 moves and is dropped,
// node 4 is dropped, node 5 tells its move and is dropped before the chain lists
// it, node 6 tells a move the chain never reaches.
const SILENT = 0;
const MOVED_THEN_GONE = 3;
const DROPPED = 4;
const TOLD_THEN_GONE = 5;
const CHAIN_NEVER_REACHES = 6;
// How long a node's word carries its apps to an address the chain has not listed.
const ADDRESS_MOVE_WAIT_MS = 2 * 60 * 1000;
const OFF_LIST_GRACE_S = 20;
const WATCHERS = [1, 2];
const API_PORT = 16127;
const BEFORE_RECONCILE = 'ownAddress:beforeReconcile';
const DETECTION_MS = 6 * 60 * 1000;
// Two list refreshes, the most any two peers' passes are apart, and a poll of it.
const LIST_UPDATES_MS = 75 * 1000;
// A dropped address is negated once its grace has run on the list that dropped it.
const NEGATED_MS = OFF_LIST_GRACE_S * 1000 + LIST_UPDATES_MS;
// Production's location lifetime, so only the address rules move the apps.
const LOCATION_TTL_S = 30 * 60;
// Production's node-down grace: every move drops the node's old connections and
// certifies it down at the address it left, and the hold for its move stands
// only inside this grace.
const NODE_DOWN_GRACE_MS = PRODUCTION.nodeDownGraceS * 1000;

describe('a moved or departed node loses its rows on the chain\'s terms', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const moved = [];
  const held = [];
  // The links cut while a move is held: { container, ips }.
  const cuts = [];
  const dropped = [];
  const stamp = Date.now();
  const apps = {
    [SILENT]: `e2esilent${stamp}`,
    [MOVED_THEN_GONE]: `e2emovedgone${stamp}`,
    [DROPPED]: `e2edropped${stamp}`,
    [TOLD_THEN_GONE]: `e2etoldgone${stamp}`,
    [CHAIN_NEVER_REACHES]: `e2eneverreached${stamp}`,
  };
  const client = (i) => env.clients[i];
  const socketOf = (ip) => `${ip}:${API_PORT}`;
  const rowsAt = (j, socket, name) => client(j).getAppLocationsAt(name, socket);
  const awaitingMove = async (j, socket) => (await client(j).getTestCounters())['location:awaitingMove']?.[socket] ?? 0;
  // Kept for the move, or why not: the rows held and the node's judgements of the address so far.
  const keptForMove = async (j, socket, name) => {
    const rows = (await rowsAt(j, socket, name)).length;
    if (rows === 1 && await awaitingMove(j, socket) > 0) return true;
    const judged = (await client(j).getTestCounters())['location:offListJudged']?.[socket] ?? {};
    throw new Error(`node ${j} holds ${rows} row(s) at ${socket}, judged ${JSON.stringify(judged)}`);
  };
  const everyWatcher = (condition, label, timeout) => Promise.all(WATCHERS.map((j) => waitFor(() => condition(j), {
    timeout, interval: 1000, label: `node ${j} ${label}`,
  })));

  // Moves node `i`, holds it before it tells the move, and has the chain list it
  // at the new address. Returns the block the chain listed it there at.
  const moveAndHold = async (i, lastOctet) => {
    const node = client(i);
    const fromIp = node.ip;
    const toIp = fromIp.replace(/\.\d+$/, `.${lastOctet}`);
    const newSocket = socketOf(toIp);
    await node.holdCheckpoint(BEFORE_RECONCILE, newSocket);
    held.push([i, newSocket]);
    // A peer hears a move by its announcement, held here, or by a state sync from
    // a node that holds it, the moved node first. The node at its new address is
    // cut off from every other node, both ways, for as long as its move is held.
    const others = env.clients.map((_unused, j) => j).filter((j) => j !== i);
    const cut = [{ container: node.container, ips: await blockPeerAccess(node.container, others.map((j) => client(j).ip), API_PORT) }];
    await Promise.all(others.map(async (j) => {
      cut.push({ container: client(j).container, ips: await blockPeerAccess(client(j).container, [toIp], API_PORT) });
    }));
    cuts.push(...cut);
    const anchor = node.getLastEventId();
    await setNodeAddress(fromIp, toIp, { scope: 'benchmark' });
    moved.push(fromIp);
    await moveNodeAddress(node.container, toIp, fromIp);
    await node.followTo(toIp);
    await node.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_RECONCILE && d.key === newSocket, DETECTION_MS, { afterId: anchor });
    const { currentHeight: height } = await getState();
    await setNodeAddress(fromIp, toIp, { scope: 'all' });
    return {
      fromIp, oldSocket: socketOf(fromIp), newSocket, height, cut,
    };
  };

  // Moves node `i` with every confirmation refused, so the chain never lists it at
  // the new address; it tells its move. Returns where it was and where it is.
  const moveUnconfirmed = async (i, lastOctet) => {
    const node = client(i);
    const fromIp = node.ip;
    const toIp = fromIp.replace(/\.\d+$/, `.${lastOctet}`);
    await Promise.all([fromIp, toIp].map((ip) => failRpc(ip, 'createconfirmationtransaction', { times: 1000 })));
    await setNodeAddress(fromIp, toIp, { scope: 'benchmark' });
    moved.push(fromIp);
    await moveNodeAddress(node.container, toIp, fromIp);
    await node.followTo(toIp);
    return { fromIp, toIp, newSocket: socketOf(toIp) };
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 7,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1,
          minIncoming: 1,
          locationTtlS: LOCATION_TTL_S,
          addressMoveWaitMs: ADDRESS_MOVE_WAIT_MS,
          offListGraceS: OFF_LIST_GRACE_S,
          nodeDownGraceS: PRODUCTION.nodeDownGraceS,
        },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(Object.entries(apps).map(async ([index, name]) => {
      await pushImage(name, 'v1');
      const app = await buildSeedableApp({
        name,
        instances: 1,
        compose: [{
          name: 'alpha',
          description: 'loses its rows on the chain\'s terms',
          repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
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
      await installOnNodes(env, app, [Number(index)]);
      await everyWatcher(async (j) => (await rowsAt(j, socketOf(client(Number(index)).ip), name)).length > 0, `holds ${name}`, 180000);
    }));
  });

  afterTeardown(async function () {
    await Promise.all(cuts.map(({ container, ips }) => unblockPeerAccess(container, ips, API_PORT).catch(() => {})));
    await Promise.all(held.map(([i, socket]) => client(i).releaseCheckpoint(BEFORE_RECONCILE, socket).catch(() => {})));
    await Promise.all(dropped.map((ip) => Promise.all([restoreToNodeList(ip).catch(() => {}), clearNodeStatus(ip).catch(() => {})])));
    await Promise.all(moved.map((ip) => Promise.all([clearNodeAddress(ip).catch(() => {}), clearRpcFailures(ip).catch(() => {})])));
    await env?.teardown();
  });

  it('takes the apps of a node the list dropped once the grace has run, whatever its own daemon says', async function () {
    this.timeout(300000);
    const { ip } = client(DROPPED);
    const socket = socketOf(ip);
    await setNodeStatus(ip, 'CONFIRMED');
    dropped.push(ip);
    const droppedAt = Date.now();
    await removeFromNodeList(ip);

    await everyWatcher(async (j) => (await rowsAt(j, socket, apps[DROPPED])).length === 0, 'drops the dropped node\'s app', NEGATED_MS + 60000);
    expect(Date.now() - droppedAt, 'how long the watchers kept the app').to.be.at.least(OFF_LIST_GRACE_S * 1000);
  });

  it('takes the apps of a node that moved and left the list, without waiting for the move', async function () {
    this.timeout(DETECTION_MS + 300000);
    const { fromIp, oldSocket } = await moveAndHold(MOVED_THEN_GONE, 243);
    await everyWatcher((j) => keptForMove(j, oldSocket, apps[MOVED_THEN_GONE]), 'keeps the app where the node was, for its move', NEGATED_MS + 120000);

    dropped.push(fromIp);
    await removeFromNodeList(fromIp);

    await everyWatcher(async (j) => (await rowsAt(j, oldSocket, apps[MOVED_THEN_GONE])).length === 0, 'drops the app of the node that moved and left', LIST_UPDATES_MS);
  });

  it('takes the apps of a node that told its move and left the list before the chain listed it there', async function () {
    this.timeout(DETECTION_MS + 300000);
    const { fromIp, newSocket } = await moveUnconfirmed(TOLD_THEN_GONE, 245);
    await everyWatcher(async (j) => (await rowsAt(j, newSocket, apps[TOLD_THEN_GONE])).length === 1, 'carries the app to the new address on the node\'s word', DETECTION_MS);

    dropped.push(fromIp);
    await removeFromNodeList(fromIp);

    await everyWatcher(async (j) => (await rowsAt(j, newSocket, apps[TOLD_THEN_GONE])).length === 0, 'drops the app of the node that told its move and left', NEGATED_MS);
  });

  it('keeps the apps of a node the chain moved for its move until it is certified down where the chain lists it, and the node gives them up', async function () {
    this.timeout(DETECTION_MS + NODE_DOWN_GRACE_MS + 1500000);
    const name = apps[SILENT];
    const identifiers = await appComponentIdentifiers(client(SILENT).container, name);
    const { oldSocket, newSocket, cut } = await moveAndHold(SILENT, 244);
    // However this ends, the node gets its links back and is let go: the tests
    // after this one need every live node in their juries.
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await Promise.all(cut.map(({ container, ips }) => unblockPeerAccess(container, ips, API_PORT)));
      await client(SILENT).releaseCheckpoint(BEFORE_RECONCILE, newSocket);
    };
    try {
      await everyWatcher((j) => keptForMove(j, oldSocket, name), 'keeps the app where the node was, for its move', NEGATED_MS + 120000);

      // Cut off at its new address, it is certified down there: the hold ends.
      await everyWatcher(async (j) => (await rowsAt(j, oldSocket, name)).length === 0
        && ((await client(j).getTestCounters())['location:offListJudged']?.[oldSocket]?.certifiedDown ?? 0) > 0,
      'lets the app go once the node is certified down where the chain lists it', 600000);

      // It returns once the certificate at its new address has passed its grace.
      const certificates = await dbClient(WATCHERS[0] + 1).appStateEventsAt('nodedown', newSocket.split(':')[0]);
      expect(certificates, 'fixture: the node was certified down at its new address').to.not.be.empty;
      const pastGrace = Math.max(...certificates.map((row) => new Date(row.since).getTime())) + NODE_DOWN_GRACE_MS;
      await waitFor(async () => Date.now() > pastGrace, {
        timeout: NODE_DOWN_GRACE_MS + 60000, interval: 5000, label: 'the certificate at the new address passes its grace',
      });
      await release();
      // Back past the node-down grace, the node gives the app up; its peers hold it
      // at neither address.
      await waitForAppFullyGone(client(SILENT), name, { identifiers, timeout: 300000, interval: 3000 });
      await everyWatcher(async (j) => (await rowsAt(j, oldSocket, name)).length === 0 && (await rowsAt(j, newSocket, name)).length === 0,
        'holds the app at neither address', 120000);
    } finally {
      await release().catch(() => {});
    }
  });

  it('holds the apps where the chain lists a node once its word has run out, until it is certified down there, and the node keeps them where it is', async function () {
    this.timeout(DETECTION_MS + ADDRESS_MOVE_WAIT_MS + NODE_DOWN_GRACE_MS + 300000);
    // Its jurors are the fleet's live nodes, the silent node among them; each
    // watches over a connection it holds with the node when the node leaves.
    const jurorIps = [SILENT, ...WATCHERS].map((j) => client(j).ip);
    await waitFor(async () => {
      const { outbound, inbound } = await client(CHAIN_NEVER_REACHES).getTestState('peers');
      const held = new Set([...outbound, ...inbound].filter((peer) => !peer.handshaking).map((peer) => peer.ip));
      return jurorIps.every((ip) => held.has(ip));
    }, { timeout: 120000, interval: 1000, label: 'the node holds a connection with each of its jurors' });
    const { fromIp, newSocket } = await moveUnconfirmed(CHAIN_NEVER_REACHES, 246);
    const name = apps[CHAIN_NEVER_REACHES];
    await everyWatcher(async (j) => (await rowsAt(j, newSocket, name)).length === 1, 'carries the app to the new address on the node\'s word', DETECTION_MS);
    const { movedAt } = await dbClient(CHAIN_NEVER_REACHES + 1).ownAddressRecord();

    await everyWatcher(async (j) => (await rowsAt(j, newSocket, name)).length === 0 && (await rowsAt(j, socketOf(fromIp), name)).length === 1,
      'holds the app where the chain lists the node', ADDRESS_MOVE_WAIT_MS + LIST_UPDATES_MS + 60000);
    expect(Date.now() - movedAt, 'how long the watchers carried the app on the node\'s word').to.be.at.least(ADDRESS_MOVE_WAIT_MS);

    // Nothing answers where the chain lists it: certified down there, the app
    // stands nowhere once the grace has run.
    await everyWatcher(async (j) => (await rowsAt(j, socketOf(fromIp), name)).length === 0 && (await rowsAt(j, newSocket, name)).length === 0,
      'holds the app nowhere once the node is certified down where the chain lists it', NODE_DOWN_GRACE_MS + 120000);
    expect(await rowsAt(CHAIN_NEVER_REACHES, newSocket, name), 'the app the node holds of itself').to.have.length(1);
  });
});
