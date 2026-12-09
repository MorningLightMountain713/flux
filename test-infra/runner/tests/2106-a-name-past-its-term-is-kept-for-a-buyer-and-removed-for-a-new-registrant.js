// fleet: 5
/*
 * A node still holding an app whose installed term has ended keeps it when the name reached
 * another owner by a sale, and removes it with its data, telling the network, when another owner
 * registered the name afresh.
 *
 * The app registry decides (specReconciler): an install the registry lists under the same
 * registration is kept and adopts the registry's spec; one it does not list, or lists under
 * another registration, is removed. Each decision is counted (specReconciler:installedApp).
 *
 * Alice registers two apps with a 24-block term, each installed on a holder of its own with a file
 * of hers in its volume. One is sold to Bob two blocks before the term ends and updated by Bob in
 * the block it ends at: its registration carries on under Bob, so its holder keeps the install
 * and rebuilds it at Bob's spec with Alice's files. The other ends with its term: its holder
 * decides to remove it, and that removal is held at removalQueue:beforeRemoval, so Alice's files
 * stay while Bob registers the name afresh.
 *
 * For 30 days after a term ends only the app's last owner may take its name again
 * (NAME_HOLD_SECONDS, judged at block time), so the fleet runs on the harness clock and the case
 * moves it past that hold before Bob registers the expired name.
 *
 * A node with a name installed refuses another owner's registration of it at its door, relayed or
 * requested; a node behind catches up in batches from its peers, which stores the message log as
 * the network holds it. So the other app's holder has its hash sync held (hashSync:beforeSelect)
 * while Bob registers the expired name again and every other node stores the registration; it is
 * then put behind - the payment records of the mainnet message slice, the messages held by its
 * peers - and released, and its next sync fetches them in batches with Bob's registration among
 * them. It then decides its install is under another registration's name, and the held removal,
 * released, removes Alice's install and tells the network.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { NAME_HOLD_SECONDS } from '@runonflux/flux-spec-backend';
import { createTestEnv } from '../framework/test-env.js';
import { advanceHarnessClock } from '../framework/harness-clock.js';
import { appOwnerKey, otherOwnerKeys, nodeKey, fluxTeamKey } from '../framework/keys.js';
import { authenticate } from '../auth.js';
import { buildAppSpec, registerApp } from '../framework/app-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import {
  waitFor, waitForAppRemoved, waitForInstallSettled,
} from '../framework/wait.js';
import { getState, queueAppTx, stopTicker } from '../framework/daemon-control.js';
import {
  driveFleetUntil, mineFleetBlock, relayedToFleet, liveIndices,
} from '../framework/fleet-chain.js';
import { loadMessageSlice } from '../framework/message-slice.js';
import { dbClient } from '../framework/db-client.js';
import {
  seedVolumeTree, volumeRoot, contentOf, exists,
} from '../framework/volume-fixture.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();

// Five nodes: 5 dialers, 2 peers each way, the floor a submission needs. Nothing is submitted
// through index 0 or asserted on it alone.
const OBSERVER = 1; // reads the holders' removals from the network
const SUBMITTER = 2; // takes every submission
const SOLD_HOLDER = 3; // holds the app that is sold
const TAKEN_HOLDER = 4; // holds the app whose name is registered again

const CHECKPOINT = 'removalQueue:beforeRemoval';
const BEFORE_HASH_SELECT = 'hashSync:beforeSelect';
const DECISION = 'specReconciler:installedApp';
const TERM = 24;
const RENEWED_TERM = 88000;

describe('a name past its installed term is kept for a buyer and removed for a new registrant', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const slice = loadMessageSlice();
  const alice = appOwnerKey();
  const [bob] = otherOwnerKeys();
  const stamp = Date.now();
  const soldName = `e2eSoldPast${stamp}`;
  const takenName = `e2eTakenPast${stamp}`;
  const aliceFile = 'appdata/alice.txt';

  const appSpec = (name, ownerKey, expire) => buildAppSpec({
    name,
    ownerKey,
    instances: 1,
    expire,
    compose: [{
      name,
      description: 'name tenure test container',
      repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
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
  const soldSpec = appSpec(soldName, alice, TERM);
  const takenSpec = appSpec(takenName, alice, TERM);

  let soldHolder;
  let takenHolder;
  let termEnd;
  let beforeTermEnd;
  let bobUpdate;

  const height = async () => (await getState()).currentHeight;
  const globalHashes = (name) => Promise.all(liveIndices(env).map(async (i) => (await dbClient(i + 1).globalAppSpec(name))?.hash ?? null));
  const onEveryNode = (name, hash, label) => waitFor(
    async () => (await globalHashes(name)).every((h) => h === hash),
    { timeout: 60000, interval: 1000, label },
  );
  // Signed by the key given, relayed to the nodes named (every node by default); paid in the next
  // block this suite mines.
  const submit = async (spec, type, ownerKey, { indices = liveIndices(env) } = {}) => {
    const result = await registerApp(env.clients[SUBMITTER].url, nodeKey(1), spec, type, { signerKey: ownerKey });
    expect(result.status, `${type} of ${spec.name}: ${JSON.stringify(result.data)}`).to.equal('success');
    await waitFor(() => relayedToFleet(env, result.data, { indices }), { timeout: 30000, interval: 2000, label: `${spec.name} ${type} relayed to nodes ${indices}` });
    return result.data;
  };
  // A holder's installed record, past the route's 30-second cache.
  const installedRecord = async (holder, name) => {
    const res = await holder.get(`/apps/installedapps?_=${Date.now()}`);
    return (res.data ?? []).find((app) => app.name === name) ?? null;
  };
  // Where Alice's file is on its holder: the volume is named from the app's identity,
  // read off the container while it runs, so the path outlives the app's removal.
  const alicePaths = new Map();
  const aliceFilePath = (name) => alicePaths.get(name);
  const installWithAlicesFile = async (holder, name) => {
    const auth = await authenticate(holder.url, fluxTeamKey());
    const mark = holder.getLastEventId();
    await holder.installAppLocally(name, auth.zelidauth);
    await waitForInstallSettled(holder, name, 120000, { afterId: mark });
    expect(await installedRecord(holder, name), `${name} installed`).to.include({ owner: alice.zelid });
    await seedVolumeTree(holder.container, name, { [aliceFile]: 'alice' });
    alicePaths.set(name, `${await volumeRoot(holder.container, name)}/${aliceFile}`);
  };

  before(async function () {
    this.timeout(1200000);
    // The chain starts above the slice, so its payments are in every node's past.
    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      harnessClock: true,
      initialHeight: slice.manifest.scannedHeight + 1,
      // A sold app adopts its buyer's spec inside the test's window.
      configOverrides: { fluxapps: { adoptionStaggerStepMs: 15000, adoptionStaggerWindowMs: 15000 } },
    });
    await bootAndPeer(env);
    await stopTicker();
    soldHolder = env.clients[SOLD_HOLDER];
    takenHolder = env.clients[TAKEN_HOLDER];

    // Every node but the taken app's holder holds the slice, messages and payments alike.
    await Promise.all(liveIndices(env).filter((i) => i !== TAKEN_HOLDER).map(async (i) => {
      await dbClient(i + 1).seedPermanentMessages(slice.messages);
      await dbClient(i + 1).seedAppHashes(slice.records.map((record) => ({ ...record, message: true, messageNotFound: false })));
    }));

    const soldRegistration = await submit(soldSpec, 'fluxappregister', alice);
    const takenRegistration = await submit(takenSpec, 'fluxappregister', alice);
    await queueAppTx(soldRegistration);
    await queueAppTx(takenRegistration);
    await mineFleetBlock(env, { label: 'both registrations' });
    termEnd = (await height()) + TERM;
    await onEveryNode(soldName, soldRegistration, `${soldName} registered on every node`);
    await onEveryNode(takenName, takenRegistration, `${takenName} registered on every node`);

    await installWithAlicesFile(soldHolder, soldName);
    await installWithAlicesFile(takenHolder, takenName);
    await takenHolder.holdCheckpoint(CHECKPOINT, takenName);

    await driveFleetUntil(env, async () => (await height()) === termEnd - 3, {
      blocks: TERM, label: 'three blocks before the terms end',
    });
    // Alice's update naming Bob, inside her term, paid in block E - 2.
    const sale = await submit({ ...soldSpec, owner: bob.zelid, expire: RENEWED_TERM }, 'fluxappupdate', alice);
    await queueAppTx(sale);
    await mineFleetBlock(env, { label: 'the sale' });
    await onEveryNode(soldName, sale, `${soldName} sold to Bob on every node`);
    await mineFleetBlock(env, { label: 'the block before the terms end' });
    // Bob's own update, paid in block E, the first block past Alice's term.
    bobUpdate = await submit({
      ...soldSpec, owner: bob.zelid, expire: RENEWED_TERM, description: `${soldSpec.description}, updated by its buyer`,
    }, 'fluxappupdate', bob);
    await queueAppTx(bobUpdate);
    beforeTermEnd = takenHolder.getLastEventId();
    await mineFleetBlock(env, { label: 'the block the terms end at' });
    expect(await height(), 'the block the terms end at').to.equal(termEnd);
    await onEveryNode(soldName, bobUpdate, `${soldName} at Bob's update on every node`);
  });

  afterTeardown(async function () {
    await env?.clients[TAKEN_HOLDER]?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('keeps the sold app at the end of its term, and removes the expired one', async function () {
    this.timeout(120000);
    await waitFor(async () => await soldHolder.getDecisionCount(DECISION, soldName, 'adoption-scheduled') >= 1, {
      timeout: 60000, interval: 1000, label: `${soldName} kept, its buyer's spec adopted`,
    });
    expect(await soldHolder.getDecisionCount(DECISION, soldName, 'removed'), `${soldName} removed`).to.equal(0);
    await takenHolder.waitForEvent('checkpoint:held', (d) => d.name === CHECKPOINT && d.key === takenName, 60000, { afterId: beforeTermEnd });
    expect(await takenHolder.getDecisionCount(DECISION, takenName, 'notInRegistry'), `${takenName} removed with its term`).to.be.at.least(1);
  });

  it('rebuilds the sold app at Bob\'s spec, with Alice\'s files', async function () {
    this.timeout(1500000);
    await driveFleetUntil(env, async () => (await installedRecord(soldHolder, soldName))?.hash === bobUpdate, {
      timeoutMs: 300000, label: `the holder runs ${soldName} at Bob's update`,
    });
    expect(await installedRecord(soldHolder, soldName)).to.include({ owner: bob.zelid });
    expect(await contentOf(soldHolder.container, aliceFilePath(soldName))).to.equal('alice');
  });

  it('removes the app whose name Bob registered again, with Alice\'s files, and tells the network', async function () {
    this.timeout(1500000);
    // Canary: Alice's file is on the holder until the removal.
    expect(await exists(takenHolder.container, aliceFilePath(takenName)), 'Alice\'s file before the registration').to.equal(true);

    // Past the hold on Alice's name.
    await advanceHarnessClock(NAME_HOLD_SECONDS + 60);
    // The holder's hash sync waits until its peers have stored Bob's registration.
    await takenHolder.holdCheckpoint(BEFORE_HASH_SELECT);
    // Refused by the holder at its door, with the name installed there.
    const everyNodeButTheHolder = liveIndices(env).filter((i) => i !== TAKEN_HOLDER);
    const marks = env.clients.map((client) => client?.getLastEventId());
    const registration = await submit(appSpec(takenName, bob, RENEWED_TERM), 'fluxappregister', bob, { indices: everyNodeButTheHolder });
    await queueAppTx(registration);
    await mineFleetBlock(env, { label: 'the block that pays Bob\'s registration' });
    await Promise.all(everyNodeButTheHolder.map((i) => env.clients[i].waitForEvent(
      'app:specStored', (d) => d.hash === registration, 300000, { afterId: marks[i] },
    )));

    // Payments whose messages the holder lacks: its next hash sync fetches them in batches.
    await dbClient(TAKEN_HOLDER + 1).seedAppHashes(slice.records.map((record) => ({ ...record, message: false, messageNotFound: false })));
    const mark = takenHolder.getLastEventId();
    const bulk = takenHolder.waitForEvent('hashSync:batchFetched', (d) => d.stored > 0, 1200000, { afterId: mark });
    let removed = false;
    const removal = waitForAppRemoved(takenHolder, takenName, 1500000, { afterId: mark }).then(() => { removed = true; });
    await takenHolder.releaseCheckpoint(BEFORE_HASH_SELECT);
    // Hash sync runs on a timer, so the budget is time; the drive keeps the chain moving.
    await driveFleetUntil(env, async () => await takenHolder.getDecisionCount(DECISION, takenName, 'anotherApp') >= 1, {
      timeoutMs: 1200000, label: `the holder takes ${takenName}'s registration in bulk and finds Alice's install under Bob's name`,
    });
    await takenHolder.releaseCheckpoint(CHECKPOINT, takenName);
    await driveFleetUntil(env, async () => removed, {
      timeoutMs: 300000, label: `the holder removes Alice's install of ${takenName}`,
    });
    await removal;
    await bulk;

    expect(await exists(takenHolder.container, aliceFilePath(takenName)), 'Alice\'s file after the removal').to.equal(false);
    const ipOf = (address) => String(address).split(':')[0];
    await waitFor(async () => {
      const removals = await dbClient(OBSERVER + 1).appStateEvents({ type: 'appremoved', 'data.appName': takenName });
      return removals.some((e) => ipOf(e.ip) === subnet.nodeIp(TAKEN_HOLDER + 1));
    }, { timeout: 30000, interval: 1000, label: `node ${OBSERVER} hears the holder's removal of ${takenName}` });
  });
});
