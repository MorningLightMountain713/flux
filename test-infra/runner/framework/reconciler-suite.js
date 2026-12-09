// Shared bootstrap for the reconciler integration suites. bootAndPeer brings a
// fleet to the peered/ticking state. Two deployment interfaces are available and
// shared by all suites:
//   - SPAWNER path: seedAndInstall / seedAndInstallMany / seedSimpleApp — give the
//     fleet the app and let the spawner self-select nodes (exercises real placement).
//   - TARGETED path: installOnNodes — install on specific chosen nodes via the
//     node's installapplocally endpoint (deterministic, fast, you pick the nodes).
import { pushImage, pushTestApp } from './registry-helper.js';
import {
  startTicker, stopTicker, advanceBlock, driveUntil, getState,
} from './daemon-control.js';
import { dbClient } from './db-client.js';
import {
  deliverApp, deliverAppByBlock, deliverToFleet, onlineNodes,
} from './app-delivery.js';
import {
  buildSeedableApp, buildSeedableSyncthingApp, buildSeedableTestApp, buildSeedableUpdate,
} from './seed-helper.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from './keys.js';
import {
  waitForDaemonReady, waitForNodeStatus, waitForBlockProcessed, waitForAppInstalled,
  waitFor, waitForInstallSettled, waitForReconcileActuated, waitForBootSettled,
  waitForDeltaApplied, waitForHashSyncComplete, waitForFolderTakenOn,
} from './wait.js';
import { throwIfInfraDead, sleepUnlessInfraDead } from './infra-death.js';
import { REGISTRY_REPO_HOST, getSubnetConfig } from './subnet-config.js';
import { IMAGE_TAG } from './flux-spec-vendor.js';
import { dialerCount, expectedPeerTotal, ringPeerFloors } from './peer-topology.js';
import { setSynced, setSyncState, setNoPeerData } from './syncthing-control.js';
import {
  appDataRoot,
  appSyncthingFolderId,
  componentIdentifier,
  execInContainer,
  restartFluxos,
  folderIdOf,
  isHostContainerPaused,
} from './container.js';
import { bootstrapPricing } from './price-helper.js';
import { waitForCapabilityState } from './capability-state.js';
import { partition, healPartition } from './partition.js';

// A folder the suite pins "synced" (setSynced reports a non-zero global index)
// must also HOLD data on disk, like any really-synced folder. Seeded apps write
// nothing themselves, and an index that claims bytes over an empty disk is the
// phantom-index state the mount-safety guard refuses to promote (and demotes) -
// the stub never rescans, so the disagreement never converges and the app never
// (re)starts. Call once the sync layer has taken the folder on
// (waitForFolderTakenOn); the appdata directory is created here when the
// component has not started yet. seedSyncthingApp runs this ordering itself;
// only suites installing through another path need to call it directly.
export async function seedSyncScopedData(env, name, index) {
  const appDataDir = `${await appDataRoot(env.clients[index].container, name)}/appdata`;
  const dataFile = `${appDataDir}/seed-data`;
  const r = await execInContainer(env.clients[index].container, `sh -c 'mkdir -p ${appDataDir} && echo seeded > ${dataFile}'`);
  if (r.exitCode !== 0) {
    throw new Error(`seedSyncScopedData: could not write ${dataFile} on node ${index}: ${r.output}`);
  }
  // Tell the stub what was just written. Against the control-plane stub this is the
  // only way the bytes on the volume can reach the decision: the stub runs in its own
  // container and the appdata is a loop-mounted image in the node's namespace, so it
  // can never read them. Declared HERE rather than left to each suite, because a suite
  // that seeds data and forgets to say so describes a folder syncthing cannot produce -
  // real bytes on disk with the local-change list denying them - and the node then
  // decides as though the volume were empty. That is what let the cold-start suites
  // pass against a data-holder that could not seed.
  //
  // Harmless on a `syncthing: 'real'` fleet, where the daemon has already scanned the
  // file and the control surface is not in the path.
  const folder = await dbClient(index + 1).appFolderId(name, name);
  if (!folder) throw new Error(`seedSyncScopedData: node ${index} holds no row for ${name}`);
  await setSyncState({
    ip: getSubnetConfig().nodeIp(index + 1),
    folder,
    state: 'idle',
    globalBytes: 0,
    inSyncBytes: 0,
    localChanged: [
      { name: 'appdata', type: 'FILE_INFO_TYPE_DIRECTORY', size: 128, deleted: false, modified: new Date().toISOString() },
      { name: 'appdata/seed-data', type: 'FILE_INFO_TYPE_FILE', size: 7, deleted: false, modified: new Date().toISOString() },
    ],
  }).catch(() => {});
}

// expireGlobalApplications runs every 2 blocks x the post-PON speed multiplier
// (explorerService).
const EXPIRY_PERIOD_BLOCKS = 2 * 4;
// The term a retiring app's last update gives it, from the block it lands in.
const RETIRE_TERM_BLOCKS = 4 * EXPIRY_PERIOD_BLOCKS;

/**
 * Take an app off the whole fleet the way an app leaves the network: its
 * owner's specification runs out. An update with a term of a few expiry passes
 * is paid for in the next block, which every node scans whatever its state, then
 * the chain is driven until each node's expiry job has deleted the specification
 * and uninstalled the app, and nothing places it again. Drives the chain with the
 * ticker stopped, and leaves the ticker running.
 * @param {object} env
 * @param {object} app The app as seeded (buildSeedableApp or buildSeedableUpdate).
 * @param {object} [opts]
 * @param {number} [opts.timeout] How long every node has to uninstall it once
 *   its specification is gone.
 * @returns {Promise<void>} Once no node holds its specification or runs it.
 */
export async function retireApp(env, app, { timeout = 120000 } = {}) {
  const { name } = app.spec;
  const ending = await buildSeedableUpdate(app, (spec) => { spec.expire = RETIRE_TERM_BLOCKS; });
  await stopTicker();
  try {
    const { handOver } = await deliverAppByBlock(env, ending, onlineNodes(env));
    await advanceBlock();
    await handOver();
    await driveUntil(env.clients[1], async () => (await Promise.all(env.clients
      .map((_unused, i) => dbClient(i + 1).globalAppSpec(name)))).every((row) => row === null), {
      // the update's term, then two expiry passes
      blocks: RETIRE_TERM_BLOCKS + (2 * EXPIRY_PERIOD_BLOCKS), label: `every node expires ${name}`,
    });
  } finally {
    await startTicker();
  }
  await waitFor(async () => (await Promise.all(env.clients.map((client) => client.get(`/apps/installedapps?_=${Date.now()}`))))
    .every((res) => !res.data.map((a) => a.name).includes(name)), {
    timeout, interval: 2000, label: `every node uninstalls ${name}`,
  });
}

// Give the named nodes a pre-built app the way the network does: each holds the
// owner's message and then its payment (deliverApp), and stores the app as it
// does any app the network has.
export async function seedGlobalSpec(env, app, indices) {
  await deliverApp(env, app, indices);
}

// The chain now carries a newer specification for an app these nodes already
// hold, delivered the same way, and each applies it over the app's row. The
// periodic reinstall pass compares the hash installed with the hash the row now
// carries and acts.
export async function seedSpecUpdate(env, updated, indices) {
  await deliverApp(env, updated, indices);
}

// env -> app name -> the nodes whose spawner a hold of this module holds off it.
const spawnerHolds = new WeakMap();
function heldNodes(env, appName) {
  if (!spawnerHolds.has(env)) spawnerHolds.set(env, new Map());
  const byApp = spawnerHolds.get(env);
  if (!byApp.has(appName)) byApp.set(appName, new Set());
  return byApp.get(appName);
}

/**
 * Hold every running node's spawner at its attempt on this app, except the nodes
 * named: a held node chooses the app and then waits, so the nodes left free place
 * it. Release with releaseSpawnerHolds. A paused node, or one whose FluxOS refuses
 * the connection, runs no spawner and is passed over. Holds nest: the nodes
 * returned are those no hold held before this call, so an inner caller that
 * releases exactly them leaves an outer caller's holds in place.
 * @returns {Promise<number[]>} the nodes this call newly held
 */
export async function holdSpawnerExcept(env, appName, indices) {
  const free = new Set(indices);
  const candidates = [];
  await Promise.all(spawnerNodes(env).filter((i) => !free.has(i)).map(async (i) => {
    if (!await isHostContainerPaused(env.clients[i].container)) candidates.push(i);
  }));
  const already = heldNodes(env, appName);
  const held = [];
  await Promise.all(candidates.map((i) => env.clients[i].holdCheckpoint('spawner:beforeAttempt', appName)
    .then(() => { if (!already.has(i)) held.push(i); }, (error) => {
      if (!/ECONNREFUSED/.test(error.message)) throw error;
    })));
  held.forEach((i) => already.add(i));
  return held.sort((a, b) => a - b);
}

/**
 * Release the spawners of the nodes named (every node by default) for this app; a
 * released node judges the app afresh. A node no hold can reach is passed over.
 */
export async function releaseSpawnerHolds(env, appName, indices = spawnerNodes(env)) {
  const holdable = new Set(spawnerNodes(env));
  const held = heldNodes(env, appName);
  indices.forEach((i) => held.delete(i));
  // A hold lives in the FluxOS process, so a node whose FluxOS refuses the
  // connection holds nothing, and starts without it.
  await Promise.all(indices.filter((i) => holdable.has(i))
    .map((i) => env.clients[i].releaseCheckpoint('spawner:beforeAttempt', appName).catch((error) => {
      if (!/ECONNREFUSED/.test(error.message)) throw error;
    })));
}

// The nodes whose spawner a suite can hold: those with a client (a stub peer or a
// node not yet booted has none) running this tree's build. A node on another build
// (a release a suite upgrades from) has no checkpoints, and its spawner places by
// that release's rules.
function spawnerNodes(env) {
  return env.clients.map((client, i) => (client && env.nodeImageTag(i) === IMAGE_TAG ? i : -1)).filter((i) => i >= 0);
}

/**
 * Places an app on the nodes in `order`, one after another, whatever build each
 * runs: each installs it only once every node before it has. The app's message is
 * handed to the nodes on this tree's build; a node on another build (a release a
 * suite upgrades from) learns it from its peers. A node on this build waits its
 * turn at its spawner checkpoint; one on another build has none, and waits its
 * turn cut off from every other node (its chain feed left on), so it has not
 * heard of the app until its turn. The app is unpinned: a release refuses a new
 * pin from an owner outside the enterprise owners.
 * @param {object} env
 * @param {object} app A built, unpinned app whose instances are `order.length`.
 * @param {number[]} order Node indices, in the order they install the app.
 * @param {object} [options]
 * @param {number} [options.timeout] Each node's install budget.
 * @param {function(number): Promise<void>} [options.afterEach] Awaited once each
 *   node has installed the app, before the next one's turn.
 * @returns {Promise<void>}
 */
export async function placeInOrder(env, app, order, { timeout = 300000, afterEach = async () => {} } = {}) {
  if (app.spec.pinTargets?.length) {
    throw new Error(`placeInOrder needs an unpinned app: ${app.spec.name} is pinned`);
  }
  const name = app.spec.name;
  const current = spawnerNodes(env);
  const onThisBuild = new Set(current);
  const elsewhere = order.filter((i) => !onThisBuild.has(i));
  await holdSpawnerExcept(env, name, []);
  // One pocket each: a release node waiting its turn reaches no other node,
  // another waiting release node included.
  for (const i of elsewhere) {
    // eslint-disable-next-line no-await-in-loop
    await partition(env, [i], { cutChain: false });
  }
  try {
    await Promise.all(current.map((i) => waitForHashSyncComplete(env.clients[i])));
    await seedGlobalSpec(env, app, current);
    for (const i of order) {
      const client = env.clients[i];
      const mark = client.getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      if (onThisBuild.has(i)) await releaseSpawnerHolds(env, name, [i]);
      // eslint-disable-next-line no-await-in-loop
      else await healPartition(env, [i]);
      // eslint-disable-next-line no-await-in-loop
      await waitForAppInstalled(client, name, timeout, { afterId: mark });
      // eslint-disable-next-line no-await-in-loop
      await afterEach(i);
    }
  } finally {
    await healPartition(env, elsewhere);
    await releaseSpawnerHolds(env, name);
  }
}

/**
 * Place an app on the nodes named, and nowhere else, while every running node
 * knows it: every other node's spawner is held at its attempt while the app is
 * delivered to the fleet and installed, and released once it lists the app at
 * every named node, so it judges the instance count filled. A node announces an
 * app only once its first run is proven, so a spawner released at the install
 * still counts it missing. The app stays free to be placed anywhere later. With `release: false` the holds stay until the suite calls
 * releaseSpawnerHolds, so an instance still owed is left for a node that boots
 * later, which holds none.
 */
export async function placeOnNodes(env, app, indices, { timeout = 120000, release = true } = {}) {
  await holdSpawnerExcept(env, app.spec.name, indices);
  try {
    const online = onlineNodes(env);
    await Promise.all(online.map((i) => waitForHashSyncComplete(env.clients[i])));
    await deliverApp(env, app, online);
    const teamKey = fluxTeamKey();
    await Promise.all(indices.map(async (i) => {
      const client = env.clients[i];
      await waitForBootSettled(client);
      const auth = await authenticate(client.url, teamKey);
      const mark = client.getLastEventId();
      const body = await client.installAppLocally(app.spec.name, auth.zelidauth);
      try {
        await waitForInstallSettled(client, app.spec.name, timeout, { afterId: mark });
      } catch (error) {
        throw new Error(`node ${i} does not hold ${app.spec.name}: ${error.message} :: ${body.slice(-400)}`);
      }
    }));
    if (release) await waitForListedAt(env, app.spec.name, indices, online);
  } catch (error) {
    if (!release) await releaseSpawnerHolds(env, app.spec.name);
    throw error;
  } finally {
    if (release) await releaseSpawnerHolds(env, app.spec.name);
  }
  return indices;
}

// Until every held node lists the app at each of the nodes named.
async function waitForListedAt(env, appName, indices, online) {
  const named = new Set(indices);
  const addresses = indices.map((i) => env.clients[i].ip);
  await Promise.all(online.filter((j) => !named.has(j)).map((j) => waitFor(async () => {
    const rows = await env.clients[j].appLocationRows(appName);
    const listed = new Set(rows.map((row) => String(row.ip).replace(/:16127$/, '')));
    return addresses.every((address) => listed.has(address));
  }, { timeout: 180000, interval: 2000, label: `node ${j} lists ${appName} at nodes ${indices.join(', ')}` })));
}

/**
 * Holds every node's spawner off an app a suite places itself, one node at a time.
 * Every node is handed the app, and while it is short of instances a node outside
 * the suite's choice can fill a seat; the next placement is then a surplus. Call
 * before the first placement and the returned release after the last.
 * @param {object} env
 * @param {object} app A built app.
 * @returns {Promise<() => Promise<void>>} the release
 */
export async function holdPlacement(env, app) {
  await holdSpawnerExcept(env, app.spec.name, []);
  return async () => {
    await releaseSpawnerHolds(env, app.spec.name);
  };
}

// TARGETED deployment: install a pre-built app on exactly the given node indices
// via each node's installapplocally endpoint (real install: pull + create + start
// + syncthing config). Deterministic and fast — no spawner-placement timing. Auth
// as the flux team (adminandfluxteam). Returns the indices it installed on.
export async function installOnNodes(env, app, indices, { timeout = 120000 } = {}) {
  // A delivered app and a direct install both need the global app table to be
  // past its boot rebuild, which drops the table and reinserts it from stored
  // messages. hashSync:complete is published when that rebuild is done;
  // boot:settled says nothing about it.
  await Promise.all(indices.map((i) => waitForHashSyncComplete(env.clients[i])));
  // Every node is handed the app, and until the nodes named hold it the app is
  // short of instances: every other node's spawner is held off it meanwhile, so
  // none fills a seat meant for them. The fleet places any instances left after.
  const held = await holdSpawnerExcept(env, app.spec.name, indices);
  try {
    await deliverApp(env, app, indices);
    return await installSeededOnNodes(env, app, indices, { timeout });
  } finally {
    if (held.length) await releaseSpawnerHolds(env, app.spec.name, held);
  }
}

// installOnNodes for an app whose chain records the nodes already hold: an app
// uninstalled from a node and installed on it again, say. A local uninstall
// leaves those records, and seeding them a second time is refused. `noRetrier` settles
// a deferral as not held, for a caller that asks again itself.
export async function installSeededOnNodes(env, app, indices, { timeout = 120000, noRetrier = false } = {}) {
  const teamKey = fluxTeamKey();
  await Promise.all(indices.map(async (i) => {
    const client = env.clients[i];
    // The install endpoint refuses with a 503 until boot reconciliation has
    // decided which apps this node is keeping. Waiting for the node to say it
    // has settled, rather than for its API to answer: the API is up long before
    // that decision, and an app installed in between has no location record for
    // reconciliation to keep it by, so it is removed as one that moved away.
    await waitForBootSettled(client);
    const auth = await authenticate(client.url, teamKey);
    // WHAT THIS PROMISES IS THAT THE NODE HOLDS THE APP, not that this call is what put it
    // there, so the app:installed event decides and the response body never does. A node's
    // own spawner goes after any app short of instances - which is every app a suite delivers
    // and then installs - so it can be installing this one already and refuse the explicit
    // call, or have finished and answer "already installed". Both keep the promise by the
    // other route.
    //
    // The body is carried only as evidence for the failure message. Reading it to decide
    // would put this helper's control flow on the wording of a message, which is what it
    // did: "already installed" was a failure here, and a spawner that got there first
    // failed a suite whose fixture had in fact worked.
    //
    // An attempt that will not install says so on the bus, so this settles as soon as
    // either answer arrives rather than spending the whole budget on a refusal.
    const mark = client.getLastEventId();
    const body = await client.installAppLocally(app.spec.name, auth.zelidauth);
    try {
      await waitForInstallSettled(client, app.spec.name, timeout, { afterId: mark, noRetrier });
    } catch (error) {
      throw new Error(`node ${i} does not hold ${app.spec.name}: ${error.message} :: ${body.slice(-400)}`);
    }
  }));
  return indices;
}

// The election's own comparator (masterSlaveApps): runningSince ascending, holders
// carrying none first, ip as the final tiebreak. Exported so a suite can assert the
// order it arranged rather than assume it.
export function electionOrder(locations) {
  return [...locations].sort((a, b) => {
    if (!a.runningSince && b.runningSince) return -1;
    if (a.runningSince && !b.runningSince) return 1;
    if (a.runningSince < b.runningSince) return -1;
    if (a.runningSince > b.runningSince) return 1;
    if (a.ip < b.ip) return -1;
    if (a.ip > b.ip) return 1;
    return 0;
  });
}

// Place a g: app on holders ONE AT A TIME so their runningSince values are distinct
// and follow `placementOrder`. Two orderings decide who runs a g: app: the syncthing
// seed is the LOWEST IP among the holders, while the masterSlave election index is
// runningSince ascending — and runningSince is broadcast on placement, so it records
// the order the holders were placed. Installing them in parallel (installOnNodes over
// several indices) collapses that distinction: every holder's placement lands in the
// same instant, the sort falls through to its ip tiebreak, and the lowest-IP seed is
// always ALSO index 0. Every rule reading `index > 0` is dead under that fixture.
//
// Pass a placementOrder that puts the seed in the MIDDLE to get the divergent shape:
// the seed sits at index > 0 with a peer ABOVE it. `coldStart` pins every holder to a
// true cold start first (empty global, no connected peer holding the data), which must
// happen BEFORE install so the first election evaluation sees it.
export async function placeGAppInOrder(env, app, {
  placementOrder, coldStart = true, gapMs = 3000,
}) {
  const identifier = componentIdentifier(app);
  const folder = folderIdOf(app);
  if (coldStart) {
    await Promise.all(placementOrder.map((i) => Promise.all([
      setSyncState({
        ip: getSubnetConfig().nodeIp(i + 1), folder, state: 'idle', globalBytes: 0, inSyncBytes: 0,
        // 0 is a claim about this node's disk, and it holds only while the app declares
        // no f:/m:/ml: mount - a real daemon counts the scaffolding those leave behind.
        receiveOnlyChangedFiles: 0,
      }),
      setNoPeerData({ ip: getSubnetConfig().nodeIp(i + 1), folder }),
    ])));
  }

  // EVERY HOLDER IS READY BEFORE THE FIRST PLACEMENT, because the stamp this
  // loop orders on is written when a container starts and a node still syncing
  // defers that start until its own sync completes. The masterSlave primary is
  // the most SENIOR holder - the one placed first - so the deferred start lands
  // after the later placements and re-stamps it as the NEWEST, handing "the
  // newest copy" to whoever the caller deliberately placed there. Waited for
  // rather than slept past: it is read from the event buffer, so a node that
  // reached READY during bootAndPeer satisfies it at once.
  await Promise.all(placementOrder.map((i) => waitFor(
    () => env.clients[i].getEventBuffer().some(
      (e) => e.event === 'orchestrator:stateChanged' && e.data?.to === 'READY',
    ),
    {
      timeout: 300000,
      interval: 1000,
      label: `holder ${i} reached READY before any placement`,
    },
  )));

  // THE ORDER IS HELD, NOT RACED: every holder's spawner waits at its attempt on
  // this app until its turn, so the runningSince stamps follow placementOrder
  // whatever the fleet's own spawners would have done.
  await holdSpawnerExcept(env, app.spec.name, []);
  try {
    for (const i of placementOrder) {
      const installAfter = env.clients[i].getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await releaseSpawnerHolds(env, app.spec.name, [i]);
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, app, [i]);
      // Every holder enters the election empty, as a newborn app's holders do, and the
      // sync layer has taken its folder on before the next holder is placed. A folder a
      // suite pins synced later gets its bytes from the synced-data keeper.
      // eslint-disable-next-line no-await-in-loop
      await waitForFolderTakenOn(env.clients[i], identifier, 60000, { afterId: installAfter });

      // WAITED FOR, not slept past. The ordering these placements exist to create
      // is the runningSince stamps, and a fixed gap produces it only while every
      // install finishes inside the gap. Under a parallel gate they do not: suite
      // 96 lost a run to a holder that registered after the next one had already
      // been placed, so "the newest copy" named a different node than the fixture
      // had arranged and the suite refused on its own precondition.
      //
      // THE STAMP is the fact the order is ranked on, not the record carrying it.
      // A location present without a runningSince sorts as the MOST SENIOR holder
      // - electionOrder puts holders carrying none first - so a holder waited for
      // on presence alone can be placed last and still rank oldest, handing "the
      // newest copy" to whoever was placed before it. Observed exactly that: the
      // three containers started 11:32:55, 11:33:44, 11:34:39 in the order asked
      // for, and the suite still refused on its own precondition because the last
      // one's record had arrived without its stamp.
      //
      // Waiting for the stamp makes the order what the caller asked for at any
      // speed. The gap below stays: it separates two stamps that would otherwise
      // land in the same millisecond and fall through to the ip tiebreak.
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => {
        const res = await env.clients[i].getAppLocations(app.spec.name);
        if (res?.status !== 'success' || !Array.isArray(res.data)) return false;
        const mine = getSubnetConfig().nodeIp(i + 1);
        return res.data.some(
          (location) => location.ip.split(':')[0] === mine && location.runningSince,
        );
      }, {
        timeout: 120000,
        interval: 1000,
        label: `holder ${i} registered WITH a runningSince before the next is placed`,
      });

      // eslint-disable-next-line no-await-in-loop
      await sleepUnlessInfraDead(gapMs);
    }
  } finally {
    await releaseSpawnerHolds(env, app.spec.name);
  }
  return placementOrder;
}

// Resolve a holder's position in the election order, from the location list the
// election itself reads. Returns -1 when the holder has not been broadcast yet.
export async function electionIndexOf(env, appName, holderIndex, { timeout = 90000 } = {}) {
  const targetIp = getSubnetConfig().nodeIp(holderIndex + 1);
  let position = -1;
  await waitFor(async () => {
    const res = await env.clients[holderIndex].getAppLocations(appName);
    if (res.status !== 'success' || !res.data?.length) return false;
    position = electionOrder(res.data).findIndex((entry) => entry.ip.split(':')[0] === targetIp);
    return position > -1;
  }, { timeout, interval: 3000, label: `node ${holderIndex} present in ${appName}'s election order` });
  return position;
}

// pricing: true bootstraps default v9 on-chain pricing once the fleet is ticking
// (any suite confirming a v9 app through the real chain path needs it — a fresh
// harness chain quotes no price and registrations are fail-closed rejected). Pass
// an object to forward bootstrapPricing overrides ({ priceFields, fluxUsdPriceE4,
// timestamp }) for suites exercising specific policy values; suites needing full
// control of the message sequence leave it off and drive price-helper directly.
// registryBuilt: false for a fleet whose nodes never reach their peer threshold, so
// never build their app registry; boot then waits for no registry.
export async function bootAndPeer(env, {
  minOutbound, minInbound, pricing = false, registryBuilt = true,
} = {}) {
  // A stub peer holds an index with no client behind it. It is something for the
  // fleet to talk to, never a node this boots, confirms or reads a height from -
  // so the waits run over the real nodes while the peering ceiling below still
  // counts every index, because a stub IS a peer.
  const nodes = env.clients.filter(Boolean);
  for (const client of nodes) await waitForDaemonReady(client);
  await Promise.all(nodes.map(
    (c) => waitForNodeStatus(c, (d) => d.confirmed === true, 30000),
  ));
  await advanceBlock();
  // Both events prove the same thing here - this node has moved past the seed
  // height - and which one a node emits depends on the network-state path it
  // is running. Under polling every node processes the block and announces
  // block:processed. Under ZMQ the same block can arrive as a node-list delta,
  // and that node announces deltaApplied and never block:processed, so waiting
  // on one specific event hangs on whichever node took the other path (a race:
  // nodes of the same fleet split across the two). Nothing weaker is accepted
  // by the polling suites, which still satisfy the first arm exactly as before,
  // and no app message exists this early for the distinction to matter.
  for (const client of nodes) {
    await Promise.any([
      waitForBlockProcessed(client, (d) => d.height > env.initialHeight, 50000),
      waitForDeltaApplied(client, (d) => d.toHeight > env.initialHeight, 50000),
    ]).catch(() => {
      throw new Error(
        `bootAndPeer: node never moved past the seed height ${env.initialHeight} - neither `
        + `block:processed nor deltaApplied arrived within 50000ms`,
      );
    });
  }
  await env.startDiscovery();
  // Direction-agnostic: duty pairs are reciprocal and the outbound label is
  // a dial-race outcome — the first-booted node can legitimately hold every
  // pair inbound-labelled. What "peered" means is enough distinct peers HELD.
  // Peering is a property of the fleet, not a literal. The ring's two halves are
  // disjoint only when dialers >= 2k+1 (peer-topology.js), and the fleet's own
  // config is derived to satisfy that, so outbound and inbound both settle at k.
  // A suite may still ask for its own numbers; they are capped by what a fleet of
  // this size can hold rather than waiting out a timeout on an impossible one.
  // Stubs are excluded: a stub holds a ring slot but supplies no connection. So
  // does a DEFERRED node that has not been started - it is in the deterministic
  // list, the ring routes through its index, and it neither dials nor answers an
  // addoutgoingpeer request. Counting it as a dialer asks each node for a peer
  // that cannot exist, and the wait then times out on arithmetic rather than on
  // anything the fleet did. env.clients carries a hole for both, which is what
  // the filter above removes, so the difference IS the absent count.
  const absent = env.clients.length - nodes.length;
  const dialers = dialerCount(env.clients.length, absent);
  const ceiling = Math.max(dialers - 1, 1);
  const outboundTarget = minOutbound ?? Math.min(4, ceiling);
  const inboundTarget = minInbound ?? Math.min(2, ceiling);
  // Waited as a TOTAL. With the arcs disjoint the split is the ring's to decide,
  // but a suite that overrides the arc into an overlapping shape hands the split
  // to whichever half reaches the shared peer first - a race. The sum survives
  // both, and is the same demand either way.
  const totalTarget = expectedPeerTotal(outboundTarget, inboundTarget, dialers, absent);
  // Every real node, not nodes[0]. One node's counts are not the fleet's, and
  // node 0 is the least representative of them: it is the index every other
  // node's backward arc wraps onto, so it is where an overlapping ring strands
  // its connections first.
  //
  // Polled, not awaited on a peers:added event. That event is edge-triggered:
  // a small fleet finishes peering in a handful of events, so if the counts are
  // already satisfied when the listener attaches, nothing further is ever
  // published and the wait burns its full timeout on a condition that is
  // already true. The REST counts are the state itself.
  await waitFor(
    async () => {
      const totals = await Promise.all(nodes.map(async (n) => {
        const [outgoing, incoming] = await Promise.all([n.getPeers(), n.getIncomingPeers()]);
        return (outgoing.data?.length ?? 0) + (incoming.data?.length ?? 0);
      }));
      return totals.every((t) => t >= totalTarget);
    },
    { timeout: 120000, interval: 2000, label: `>=${totalTarget} peers on each of ${nodes.length} nodes` },
  );

  // Between two Arcane nodes a connection joins the peer set only once its link
  // handshake settles, so a node can meet the total above with some of its
  // connections still handshaking, which its door does not count. Settled, every
  // connection it holds is a peer.
  await waitFor(
    async () => {
      const states = await Promise.all(nodes.map((n) => n.getTestState('peers')));
      return states.every(({ outbound, inbound }) => ![...outbound, ...inbound].some((peer) => peer.handshaking));
    },
    { timeout: 60000, interval: 500, label: 'no connection on any node still handshaking' },
  );

  // The door takes a node holding as many peers as its two floors together
  // (appSubmission.holdsEnoughPeersToSubmit): which end of a duty pair dials is a
  // race, so a well-connected node can hold every pair in one direction. Each
  // node's floors are its share of the ring; a node not listed at its own address
  // holds no place on it, and a slot env.cutOff has cut a node off from answers
  // it nothing.
  const unlistedNodes = env.unlistedNodes ?? [];
  const stubs = [...env.stubPeerClients.keys()];
  const ring = env.clients.map((_client, index) => index).filter((index) => !unlistedNodes.includes(index));
  const unanswered = ring.filter((index) => !env.clients[index] && !stubs.includes(index));
  const ringed = env.nodeConfigs
    .filter((cfg) => env.clients[cfg.index] && ring.includes(cfg.index))
    .map(({ index, minOutgoing, minIncoming }) => ({
      index,
      floors: ringPeerFloors(index, ring, {
        minOutgoing, minIncoming, absent: [...unanswered, ...(env.peerCuts.get(index) ?? [])], stubs,
      }),
    }));
  await waitFor(
    async () => {
      const short = await Promise.all(ringed.map(async ({ index, floors }) => {
        const { outbound, inbound } = await env.clients[index].getTestState('peers');
        const held = [...outbound, ...inbound].filter((peer) => !peer.handshaking).length;
        const needed = floors.outbound + floors.inbound;
        return held >= needed ? null : `node ${index} holds ${held}/${needed} peers`;
      }));
      if (short.some(Boolean)) throw new Error(short.filter(Boolean).join('; '));
      return true;
    },
    { timeout: 60000, interval: 500, label: `the door's peer floors on ${ringed.length} nodes` },
  );

  // An Arcane node admits an app message by quorum only once it holds
  // admissionQuorum authenticated links on distinct IPs, which follows peering by
  // a handshake per link. Waited here so a suite registering an app straight
  // after boot meets a door that admits by quorum. A node can link to no more
  // than the fleet's other Arcane nodes and its Arcane stubs listed at their own
  // address, so one whose quorum is more than that never reaches it and is not
  // waited for, nor is a node not listed at its own address or on a release with
  // no links, which links with nothing.
  const unlisted = new Set([...(env.unlistedNodes ?? []), ...(env.releaseImageNodes ?? [])]);
  const linkedStubs = (env.arcaneStubPeers ?? []).filter((index) => !unlisted.has(index));
  const arcaneNodes = env.nodeConfigs.filter((cfg) => cfg.arcane && env.clients[cfg.index] && !unlisted.has(cfg.index));
  const linkable = arcaneNodes.length - 1 + linkedStubs.length;
  const admitting = arcaneNodes.filter((cfg) => cfg.admissionQuorum > 0 && cfg.admissionQuorum <= linkable);
  await waitFor(
    async () => {
      const counts = await Promise.all(admitting.map(async (cfg) => {
        const { outbound, inbound } = await env.clients[cfg.index].getTestState('peers');
        return new Set([...outbound, ...inbound].filter((peer) => peer.authenticated).map((peer) => peer.ip)).size;
      }));
      return counts.every((count, i) => count >= admitting[i].admissionQuorum);
    },
    { timeout: 60000, interval: 1000, label: `authenticated links for the admission quorum on ${admitting.length} Arcane nodes` },
  );
  // A stub that speaks as an Arcane node relays as one only over a link it has
  // authenticated, so a suite sending through it waits until every link it holds
  // with a node that speaks the protocol has. A stub not listed at its own
  // address authenticates none, and is not waited for.
  await waitFor(
    async () => {
      const stats = await Promise.all(linkedStubs.map((index) => env.stubPeerClients.get(index).getStats()));
      return stats.every((s) => s.linksOpen > 0 && s.linksAuthenticatedOpen === s.linksOpen);
    },
    { timeout: 60000, interval: 1000, label: 'every link of every Arcane stub peer authenticated' },
  );

  await startTicker();
  // A peer the admission quorum asks refuses an app message while its registry is
  // not built (appRegistryConsistent down), so a suite registering an app straight
  // after boot waits for every node's. Waited with blocks flowing, which a registry
  // may need to finish. A node on a release image is not waited for.
  const releaseImage = new Set(env.releaseImageNodes ?? []);
  await Promise.all(env.clients
    .map((client, index) => ({ client, index }))
    .filter(({ client, index }) => registryBuilt && client && !releaseImage.has(index))
    .map(({ client }) => waitForCapabilityState(client, 'appRegistryConsistent', 'up', { timeout: 180000 })));
  if (pricing) {
    await bootstrapPricing(pricing === true ? {} : pricing);
    // The bootstrap mines two soft-fork gaps of blocks at once, and a node whose
    // scan is behind the daemon by that much lowers explorerSynced, and with it
    // appRegistryConsistent, until it has caught up; the routes that price and
    // take a registration refuse while it is down. Waited per node to its scan
    // at the height the bootstrap left the chain at and its registry up, so the
    // first registration a suite submits meets a node that can take it.
    const { currentHeight } = await getState();
    for (const [index, client] of env.clients.entries()) {
      if (!client) continue;
      await waitForBlockProcessed(client, (d) => d.height >= currentHeight, 120000).catch(() => {
        throw new Error(`bootAndPeer: node never scanned the pricing bootstrap's blocks to ${currentHeight} within 120000ms`);
      });
      if (!releaseImage.has(index)) await waitForCapabilityState(client, 'appRegistryConsistent', 'up', { timeout: 120000 });
    }
  }
  // "Chain is up" is not "node is up": boot recovery is still deciding which
  // installed apps this node keeps, and an install landing while it deliberates
  // gets judged by it - the app's own location row does not exist yet, which
  // reads as "reassigned elsewhere" and removes the app underneath the suite.
  // boot:settled is the node's own end-of-boot signal (published even when
  // recovery errors), and waitForEvent replays it from the buffer, so a node
  // that settled before this line is a hit, not a hang.
  for (const client of nodes) {
    await client.waitForEvent('boot:settled', () => true, 120000);
  }
}

// The location table never gates boot: the fetch starts at DB-ready and a
// real-scale artifact takes seconds to ingest and swap, so a request racing
// the boot lands on the designed degrade posture (/16 domains, geo answers
// 503). A suite that asserts table-backed answers waits for the swap to land
// first. domains: the organisation count the published artifact splits the
// fleet into - reaching it proves every node resolved (an unresolved node
// falls to its /16 rung and inflates the count).
export async function waitForLocationTable(node, { domains, timeout = 90000 } = {}) {
  await waitFor(async () => {
    // the placement geography, which is what this is actually waiting for -
    // asking the advice endpoint would be putting a question to a node to find
    // out whether its data has loaded, and that endpoint wants a Flux ID
    const response = await node.get('/apps/placementlocations');
    return response.status === 'success'
      && response.data.tableAvailable === true
      && (domains === undefined || response.data.total.domains === domains);
  }, { timeout, interval: 2000, label: `location table live${domains === undefined ? '' : ` with ${domains} domains`}` });
}

// bootAndPeer's restart twin: cycle FluxOS on every node and hold the fleet to
// the same contract a first boot ends with — settled, discovering, and peered
// back to the floor. Discovery never autostarts in-harness, so peering after a
// restart is the suite's move exactly as on first boot. settleIndexes names the
// nodes the contract can still be expected of (a delisted node reboots into a
// world that may refuse its dials); the floor is read from the first of them,
// as bootAndPeer reads it from its first client. Returns the pre-restart event
// markers, one per client, for afterId-disciplined waits on what follows.
export async function restartAndPeer(env, settleIndexes, { minOutbound = 1, minInbound = 1 } = {}) {
  const markers = env.clients.map((c) => c.getLastEventId());
  await Promise.all(env.clients.map((c) => restartFluxos(c.container)));
  await Promise.all(settleIndexes.map(
    (i) => env.clients[i].waitForEvent('boot:settled', () => true, 180000, { afterId: markers[i] }),
  ));
  await env.startDiscovery(settleIndexes);
  const [gate] = settleIndexes;
  await env.clients[gate].waitForEvent('peers:added', (d) => d.total >= minOutbound + minInbound, 120000, { afterId: markers[gate] });
  return markers;
}

// The single-node restore: after a suite cycles one node's FluxOS on its own
// terms (a referee under test, a master mid-watch), hold that node to the
// same settled-discovering-peered contract restartAndPeer holds a fleet to.
// markers are pre-restart event ids, env.clients-indexed.
export async function redialAndPeer(env, indices, markers, { minPeers = 1 } = {}) {
  await Promise.all(indices.map(
    (i) => env.clients[i].waitForEvent('boot:settled', () => true, 180000, { afterId: markers[i] }),
  ));
  await env.startDiscovery(indices);
  // Direction-agnostic, like bootAndPeer above: the outbound label is a
  // dial-race outcome, and a returned node whose pairs were all established
  // by the survivors' dials holds everything inbound-labelled while being
  // perfectly peered — its reconciler rightly never redials a held duty, so
  // an outbound-labelled wait here can never be satisfied.
  await Promise.all(indices.map((i) => env.clients[i].waitForEvent(
    'peers:added', (d) => d.total >= minPeers, 120000, { afterId: markers[i] },
  )));
}

// Give every node a pre-built app (buildSeedableApp / buildSeedableSyncthingApp)
// and wait until it installs on some node; resolves that node index.
export async function seedAndInstall(env, app, { timeout = 120000 } = {}) {
  await deliverToFleet(env, app);
  return Promise.any(env.clients.map(async (c, i) => {
    await waitForAppInstalled(c, app.spec.name, timeout);
    return i;
  }));
}

// Give every node a pre-built app and wait until at least `minCount` nodes
// install it; resolves the sorted list of those node indices. Used by the
// multi-node gates (g: election needs >= 2 holders).
export async function seedAndInstallMany(env, app, minCount, { timeout = 150000 } = {}) {
  await deliverToFleet(env, app);
  const installed = [];
  await Promise.all(env.clients.map(async (c, i) => {
    try {
      await waitForAppInstalled(c, app.spec.name, timeout);
      installed.push(i);
    } catch { /* this node didn't install within the window */ }
  }));
  installed.sort((a, b) => a - b);
  if (installed.length < minCount) {
    throw new Error(`app ${app.spec.name} installed on ${installed.length} nodes (${installed.join(',')}), needed >= ${minCount}`);
  }
  return installed;
}

// The socket addresses that pin an app to these node indices: buildSeedableApp's
// `nodes`, which is signed with the spec and so is set when the app is built.
// Given the fleet, each is the address the node's client is at now; without it,
// the node's IP at the default api port.
export function pinnedTo(indices, env = null) {
  const subnet = getSubnetConfig();
  return indices.map((i) => {
    const url = env?.clients[i]?.url;
    return url ? new URL(url).host : `${subnet.nodeIp(i + 1)}:16127`;
  });
}

// SPAWNER path: deliver an app to every running node (deliverToFleet) so each node's
// spawner sees it as missing instances and self-selects. No running or installing
// location exists, so `actual` starts at 0 and the spawner drives real placement and
// collision resolution. The app image must be pushed first.
//
// An app for `indices` only is delivered to them and must be pinned to exactly them
// (pinnedTo): a stored spec wakes every node's spawner and reaches every node by
// gossip and sync within a second, so the order of delivery places nothing.
export async function seedSpawnerApp(env, app, indices = null) {
  if (!indices) {
    await deliverToFleet(env, app);
    return;
  }
  const pinned = new Set(app.spec.nodes ?? []);
  const wanted = pinnedTo(indices, env);
  if (pinned.size !== wanted.length || !wanted.every((address) => pinned.has(address))) {
    throw new Error(`seedSpawnerApp: ${app.spec.name} is for nodes ${indices.join(',')} and must be built pinned to them (nodes: pinnedTo([${indices.join(', ')}])), not to [${[...pinned].join(', ')}]`);
  }
  await deliverApp(env, app, indices);
}

// Ground-truth count of where an app is actually installed across the fleet
// (queries each node's installedapps endpoint). Returns sorted node indices.
export async function installedInstanceIndices(env, appName) {
  const idx = [];
  await Promise.all(env.clients.map(async (c, i) => {
    try {
      const res = await c.getInstalledApps();
      if (res.status === 'success' && res.data.find((a) => a.name === appName)) idx.push(i);
    } catch { /* node unreachable this tick */ }
  }));
  return idx.sort((a, b) => a - b);
}

// What each node believes about who is installing an app, as an array indexed by
// node. A claim only matters where OTHER nodes can see it - it is their view
// that decides whether they stand down - so a suite asserting a claim was
// retracted has to ask every node, not the one that sent it.
// A node that cannot answer contributes null rather than an empty list, so
// "unreachable" is never mistaken for "holds no claims".
export async function installingClaimIpsByNode(env, appName) {
  return Promise.all(env.clients.map(async (client) => {
    try {
      const res = await client.get('/apps/installinglocations');
      if (res?.status !== 'success') return null;
      return res.data.filter((entry) => entry.name === appName).map((entry) => entry.ip);
    } catch {
      return null;
    }
  }));
}

// The installing ERRORS each node holds for an app, indexed by node. An error
// means an install was attempted and failed; nothing else may appear here.
export async function installingErrorsByNode(env, appName) {
  return Promise.all(env.clients.map(async (client) => {
    try {
      const res = await client.get('/apps/installingerrorslocations');
      if (res?.status !== 'success') return null;
      return res.data.filter((entry) => entry.name === appName);
    } catch {
      return null;
    }
  }));
}

// Wait until exactly `target` nodes have the app installed, then confirm the count
// HOLDS at exactly `target` for `stableMs` (so a late overshoot is caught, not
// missed by checking once). Returns the final sorted node indices.
// exact:false holds the window against `>= target` instead of `=== target`, for
// the callers whose subject is that the count is REACHED. Enforcing the ceiling
// as well only belongs to a caller whose subject is the ceiling - otherwise a
// suite proving one thing fails for the other, and the failure reads as the
// thing it was written to prove.
export async function waitForInstanceCount(env, appName, target, {
  timeout = 120000, stableMs = 12000, interval = 3000, exact = true,
} = {}) {
  await waitFor(
    async () => (await installedInstanceIndices(env, appName)).length >= target,
    { timeout, interval, label: `>=${target} instances of ${appName}` },
  );
  const deadline = Date.now() + stableMs;
  let last = await installedInstanceIndices(env, appName);
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleepUnlessInfraDead(interval);
    // eslint-disable-next-line no-await-in-loop
    const now = await installedInstanceIndices(env, appName);
    if (exact ? now.length !== target : now.length < target) {
      throw new Error(`${appName} instance count = ${now.length} [${now.join(',')}], expected ${exact ? 'exactly' : 'at least'} ${target}`);
    }
    last = now;
  }
  // A count that "held" over an env that died during the window must not read
  // as a pass - nodes keep answering from memory over a dead env.
  throwIfInfraDead();
  return last;
}

// Deploy a syncthing (sync, syncFirst or activeStandby) app on a chosen node
// (targeted install) and wait for it to install. The syncthing folder id the
// deciders query is the one the registration fixed, `flux${name}_${name}` for the
// v8 spec seeded here — returned as `folder` for driving syncthing-control.
//
// forceNonLeader: make the installed node a follower rather than the syncthing
// leader (a leader starts immediately; only a follower waits for sync). Done the
// honest way — actually run the app on a real peer node first. That peer becomes
// the leader, starts, and advertises its running location via the normal gossip
// path (checkAndNotifyPeersOfRunningApps, carrying runningSince). We wait until the
// subject node has received that location, so when it installs it sees a genuine
// running peer and takes the sync-gated follower path. No fabricated DB rows — the
// alternative (seeding a location) is negated by every node's own derivation unless
// it names a listed node, and even then misrepresents an instance that isn't running.
//
// The peer's stub must report a genuinely synced source (setSynced) so it PROMOTES
// to sendreceive and keeps running for the whole test. On stub defaults the peer
// reports an empty global (globalBytes 0) plus a phantom connected synced peer:
// once an empty global is correctly no longer treated as synced, that node sits as
// an un-synced follower with a "connected synced peer" and the stall ladder removes
// it (broadcasting fluxappremoved) ~40s in — which collapses the SUBJECT's running-
// peer list to itself and makes the subject win a spurious single-peer election and
// cold-start. Pinning the peer synced keeps it the stable running source the subject
// must defer to.
//
// Every install here waits for the sync layer to take the folder on and then
// writes sync-scoped disk data, so a folder any test later pins synced already
// holds the data its index claims (see seedSyncScopedData). Whether/when to pin the
// SUBJECT synced stays the caller's choice.
// `pinned` holds the app to the nodes this call installs it on (the subject, and
// the leader before it under forceNonLeader), one instance each: no spawner places
// it anywhere else, so a node holds only the apps a suite put there.
export async function seedSyncthingApp(env, {
  name, syncMode = 'syncFirst', forceNonLeader = false, index = 0, extraMounts = [], hdd = 1, pinned = false, ...rest
}) {
  const unknown = Object.keys(rest);
  if (unknown.length) {
    throw new Error(`seedSyncthingApp: unknown option(s) ${unknown.join(', ')}; a sync mode is syncMode`);
  }
  await pushImage(name, 'v1');
  const peerIndex = forceNonLeader ? (index === 0 ? env.clients.length - 1 : 0) : null;
  const holders = forceNonLeader ? [peerIndex, index] : [index];
  const app = await buildSeedableSyncthingApp({
    name, syncMode, extraMounts, hdd, ...(pinned ? { instances: holders.length, nodes: pinnedTo(holders, env) } : {}),
  });
  const identifier = componentIdentifier(app);
  // The install-settled signal is mode-dependent: a decider mode (activeStandby/
  // syncFirst) has settled once the sync layer has taken its folder on, while a
  // plain-sync component has no decider and simply starts.
  const settled = (client, afterId) => (syncMode === 'sync'
    ? waitForReconcileActuated(client, identifier, 'firstStart', 60000, { afterId })
    : waitForFolderTakenOn(client, identifier, 60000, { afterId }));

  if (forceNonLeader) {
    // run the app on a real peer first: it becomes the syncthing leader, starts, and
    // gossips its running location. Wait until the subject node receives that
    // broadcast (surfaced as network:apprunning) before installing it, so its first
    // leader-election sees a running peer and takes the sync-gated follower path.
    const afterId = env.clients[index].getLastEventId();
    const peerInstallAfter = env.clients[peerIndex].getLastEventId();
    await installOnNodes(env, app, [peerIndex]);
    await settled(env.clients[peerIndex], peerInstallAfter);
    await seedSyncScopedData(env, name, peerIndex);
    await setSynced({
      ip: getSubnetConfig().nodeIp(peerIndex + 1),
      folder: await appSyncthingFolderId(env.clients[peerIndex], name, name),
    });
    await env.clients[index].waitForEvent(
      'network:apprunning', (d) => d.apps?.some((a) => a.name === name), 60000, { afterId },
    );
  }

  const installAfter = env.clients[index].getLastEventId();
  await installOnNodes(env, app, [index]);
  await settled(env.clients[index], installAfter);
  await seedSyncScopedData(env, name, index);
  const folder = await appSyncthingFolderId(env.clients[index], name, name);
  return {
    app, index, peerIndex, folder, identifier,
  };
}

// Convenience for a plain single-component app (the suite-28 shape) via the
// SPAWNER path: push an image, build the spec, seed + install. Returns { app, index }.

// Seed the configurable test-app (controllable exit code / timed exit) and wait
// for it to install. Returns { app, index, identifier }. Requires the test-app
// binary to be built (bash test-infra/test-app/build.sh).
export async function seedTestApp(env, {
  name, exitCode = 0, exitAfterS = null, logEveryMs = null,
} = {}) {
  await pushTestApp(name);
  const app = await buildSeedableTestApp({
    name, exitCode, exitAfterS, logEveryMs,
  });
  const index = await seedAndInstall(env, app);
  return { app, index, identifier: componentIdentifier(app) };
}

export async function seedSimpleApp(env, appName) {
  await pushImage(appName, 'v1');
  const app = await buildSeedableApp({
    name: appName,
    compose: [{
      name: appName,
      description: 'test container',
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
  const index = await seedAndInstall(env, app);
  return { app, index, identifier: componentIdentifier(app) };
}
