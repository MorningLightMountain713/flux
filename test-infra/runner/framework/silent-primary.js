import { createTestEnv } from './test-env.js';
import { ALL_ZMQ_TOPICS } from './fluxd-conf.js';
import { pushImage } from './registry-helper.js';
import { buildSeedableSyncthingApp } from './seed-helper.js';
import { getAppContainerStatus, componentIdentifier } from './container.js';
import { electMaster, resetFdm } from './fdm-control.js';
import { waitFor, waitForUp, waitForElectionDecisions, waitForFolderTakenOn } from './wait.js';
import {
  bootAndPeer, installOnNodes, seedSyncScopedData, holdSpawnerExcept, releaseSpawnerHolds,
} from './reconciler-suite.js';
import { isDaemonUp, listFolderFiles } from './syncthing-real.js';
import { PRODUCTION_LOCATION_EXPIRIES } from './coupled-knobs.js';

// A single-writer (g:) app on two holders of a three-node fleet, for the suites
// that take its primary away and watch what the standby does: B runs it, A holds
// a synced copy and has read B off FDM, C holds nothing and keeps the discovery
// ring closed.
//
// Locations outlive every wait a suite makes, so they do not release the standby
// in place of what the suite is about.

export const A = 0;
export const B = 1;
export const C = 2;

export const LOCATION_TTL_S = 30 * 60;

async function isUp(client, appName) {
  const status = await getAppContainerStatus(client.container, appName);
  return !!(status && status.status.startsWith('Up'));
}

/**
 * Boots the fleet and places the app: B the primary, A the standby holding its
 * data. Samples, from then until `stop`, every moment more than one node runs it.
 * @param {object} opts
 * @param {object} opts.hookCtx The suite's `before` context
 * @param {string} opts.appName
 * @param {number} opts.sigtermExpiryS The fleet's shutdown window, and the grace
 *   a restarted syncthing waits out
 * @param {object} [opts.peers] The fleet's peer liveness, both halves, when the
 *   suite needs other than the shared fleet's
 * @param {object} [opts.system] The fleet's system settings, when the suite needs
 *   other than the shared fleet's
 * @param {boolean} [opts.thirdHolder] The spec names C too, for a suite that places
 *   a holder there later; its two instances keep the spawner from doing so.
 * @param {boolean} [opts.productionExpiries] A location outlives the suite's own
 *   steps, for a suite whose primary stays listed after it is certified down.
 * @param {object} [opts.env] More fleet: nodes beyond the three, deferred ones,
 *   collateral shared between machines - as createTestEnv takes them
 * @returns {Promise<object>}
 */
export async function placeSilentPrimaryApp({
  hookCtx, appName, sigtermExpiryS, peers, system, env: moreFleet = {}, thirdHolder = false, productionExpiries = false,
}) {
  const env = await createTestEnv({
    hookCtx,
    nodes: 3,
    // A verdict names the anchored membership it was made on, and the polling path
    // has none: without these the fleet certifies nobody down.
    zmqTopics: ALL_ZMQ_TOPICS,
    ...moreFleet,
    syncthing: 'real',
    tickerAutostart: false,
    configOverrides: {
      fluxapps: {
        minOutgoing: 1,
        minIncoming: 1,
        sigtermExpiryS,
        locationTtlS: LOCATION_TTL_S,
        ...(productionExpiries ? PRODUCTION_LOCATION_EXPIRIES : {}),
      },
      ...(peers ? { peers } : {}),
      ...(system ? { system } : {}),
    },
  });
  const client = (i) => env.clients[i];
  await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
  await Promise.all(env.clients.map((c, i) => c && waitFor(() => isDaemonUp(c), {
    timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
  })));

  await resetFdm();
  await pushImage(appName, 'v1');
  // Two instances: the holders the suites place. Wanting more, the spawner would
  // place a third on C, which would then judge and take over beside them.
  const app = await buildSeedableSyncthingApp({
    name: appName,
    syncMode: 'activeStandby',
    instances: 2,
    ...(thirdHolder ? { nodes: [A, B, C].map((i) => `${client(i).ip}:16127`) } : {}),
  });
  const identifier = componentIdentifier(app);
  const root = `/mnt/appdata/flux-apps/${identifier}`;

  // The two holders are placed one after the other. Until both run, every
  // node's spawner sees one instance of two and would place one too, A's
  // included while B waits for its election; each is held at its attempt until
  // it sees both. C's stays held: a holder the suites take down leaves the app
  // an instance short, and C holds nothing unless a suite installs it there.
  const others = env.clients.map((c, i) => (c && i !== A && i !== B ? i : -1)).filter((i) => i >= 0);
  await holdSpawnerExcept(env, appName, []);

  await electMaster(appName, client(B).ip);
  const primaryAfter = client(B).getLastEventId();
  await installOnNodes(env, app, [B]);
  await waitForFolderTakenOn(client(B), identifier, 120000, { afterId: primaryAfter });
  await seedSyncScopedData(env, appName, B);
  await waitForUp(client(B), appName, 'the primary is running', { timeout: 180000, interval: 3000 });

  const standbyAfter = client(A).getLastEventId();
  await installOnNodes(env, app, [A]);
  await waitForFolderTakenOn(client(A), identifier, 120000, { afterId: standbyAfter });
  await waitFor(async () => (await listFolderFiles(client(A), `${root}/appdata`)).split(' ').includes('seed-data'), {
    timeout: 240000, interval: 5000, label: 'the primary\'s data reached the standby',
  });
  // Once FDM goes quiet the standby asks the primary it read off FDM.
  await waitForElectionDecisions(client(A), identifier, 'primaryObserved', 1, { timeout: 60000 });

  const runningAt = async (i) => ((await client(i).getAppLocations(appName))?.data ?? []).length;
  await Promise.all(others.map((i) => waitFor(async () => (await runningAt(i)) >= 2, {
    timeout: 120000, interval: 3000, label: `node ${i} sees both holders run the app`,
  })));
  await releaseSpawnerHolds(env, appName, [A, B]);

  const twoRan = [];
  const sampler = setInterval(() => {
    // every node the fleet has started, a deferred one included once it has
    Promise.all(env.clients.filter(Boolean).map((c) => isUp(c, appName)))
      .then((up) => { if (up.filter(Boolean).length > 1) twoRan.push(Date.now()); })
      .catch(() => {});
  }, 2000);

  return {
    env,
    app,
    identifier,
    // The app's directory on a holder.
    root,
    // When more than one node ran the component.
    twoRan,
    stop: () => clearInterval(sampler),
    isUp: (i) => isUp(client(i), appName),
    // How many times node i's election judged a silent peer with this verdict.
    verdicts: (i, verdict) => client(i).getDecisionCount('peer:silenceVerdict', identifier, verdict),
    // Node i's changes of role to primary after `afterId`.
    becamePrimary: (i, afterId) => client(i).getEventBuffer()
      .filter((e) => e.event === 'primaryRole:changed' && e.id > afterId
        && e.data?.identifier === identifier && e.data?.to === 'primary'),
  };
}
