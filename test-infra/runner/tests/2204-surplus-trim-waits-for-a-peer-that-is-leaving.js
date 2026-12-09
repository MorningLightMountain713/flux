// fleet: 3
// mastership: each
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  componentIdentifier, crashFluxos, execInContainer, isAppContainerRunning, releaseFluxos, requireAppContainerName, shutdownFluxosGracefully,
} from '../framework/container.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  advanceBlock, driveUntil, startTicker, stopTicker,
} from '../framework/daemon-control.js';
import { loadSharedConfig, PON_SPEED_MULTIPLIER } from '../framework/coupled-knobs.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import {
  getFolderConfig, isDaemonUp, isFolderSynced, stopDaemon, startDaemon,
} from '../framework/syncthing-real.js';
import { dbClient } from '../framework/db-client.js';
import { socketAddr } from '../framework/state-events.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A surplus copy is removed only when a connected peer holds all of its data -
// and never on the strength of a peer that is shutting down.
//
// A node in a system shutdown stops its FluxOS first and its syncthing last, so
// for a while its syncthing is still connected and still reports every folder
// complete while the machine is going away. A copy given up to it then is given
// up to nobody. Until its jurors certify it, at the end of the shutdown's grace,
// the network has no fact that it is leaving; the trim relies only on a full
// peer whose FluxOS answers a juror's probe, and with no other full peer it
// waits for a later pass.
//
// Two holders of an app that wants one, so the junior copy is surplus and its
// only full peer is the primary. The trim pass runs on blocks, which this suite
// drives itself, so it runs only when the fixture is ready for it.

const APP_UID = 1000;
// The shutdown's grace, inside which no certificate stands: the trim pass driven
// after the shutdown lands inside it, and the primary is back before it ends.
// The location lifetime is widened above it so the ordering holds.
const NODE_DOWN_GRACE_MS = loadSharedConfig().fluxapps.nodeDownGraceS * 1000;
const LOCATION_TTL_S = 600;
// A system shutdown that has drained its folders and not yet paused them.
const SHUTDOWN_BEFORE_PAUSE = 'shutdown:beforePause';
// A give-up pass, holding the pass lock, before it reads anything.
const GIVEUP_BEFORE_PASS = 'giveUp:beforePass';
// The trim pass runs on the heights divisible by this (explorerService).
const TRIM_PERIOD = loadSharedConfig().fluxapps.removeFluxAppsPeriod * PON_SPEED_MULTIPLIER;

describe('a surplus trim waits for a peer that is leaving', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eswtrim${Date.now()}`;
  let identifier;
  const folder = `flux${appName}_${appName}`;
  // The surplus holder's last event before the primary shut down.
  let shutdownFrom;
  let shutdownAt;
  const PRIMARY = 0;
  const SURPLUS = 1;
  const client = (i) => env.clients[i];

  // A node trims a surplus copy in a give-up pass, which runs on the blocks it
  // processes (the spec reconciler's convergence and the give-up pass alike).
  // Every node's pass is held at its start from the setup on, and released
  // only for the pass a test asks for.
  const holdPasses = (indices) => Promise.all(indices.map((i) => client(i).holdCheckpoint(GIVEUP_BEFORE_PASS)));

  // One block at a time until `holder`'s give-up pass reports its safety verdict
  // on the app after `afterId`, which it does only when it wants to give the app
  // up. A held pass is released for it and held again after. `beforeBlock` runs
  // before every block driven.
  const nextSafetyVerdict = async (holder, { beforeBlock = async () => {}, afterId = client(holder).getLastEventId() } = {}) => {
    let verdict = null;
    await client(holder).releaseCheckpoint(GIVEUP_BEFORE_PASS);
    try {
      await driveUntil(client(holder), async () => {
        const event = client(holder).getEventBuffer().find((e) => e.id > afterId
          && e.event === 'giveUp:safety' && e.data?.appName === appName);
        verdict = event?.data ?? null;
        if (verdict !== null) return true;
        await beforeBlock();
        return false;
      }, { blocks: 2 * TRIM_PERIOD, label: `node ${holder}'s give-up pass reports its safety verdict` });
    } finally {
      await client(holder).holdCheckpoint(GIVEUP_BEFORE_PASS);
    }
    return verdict;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'real',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: {
          minOutgoing: 1, minIncoming: 1, locationTtlS: LOCATION_TTL_S,
        },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    // Blocks move only when a test drives them, so no trim pass runs early.
    await stopTicker();
    const seenBefore = env.clients.map((c) => c.getLastEventId());
    const { currentHeight } = await advanceBlock();
    await Promise.all(env.clients.map((c, i) => c.waitForEvent(
      'block:processed', (d) => d.height >= currentHeight, 120000, { afterId: seenBefore[i] },
    )));
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushTestApp(appName, 'v1', 'swtrim', { user: APP_UID });
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'single-writer surplus',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: ['WRITE_FILE=/appdata/placed.txt', 'WRITE_CONTENT=placed'],
        commands: [],
        containerPorts: [80],
        containerData: 'g:/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    identifier = componentIdentifier(app);

    await holdPasses(env.clients.map((_, i) => i));
    await installOnNodes(env, app, [PRIMARY]);
    await waitForUp(client(PRIMARY), appName, 'the primary runs the app', { timeout: 300000, interval: 3000 });
    await installOnNodes(env, app, [SURPLUS]);
    await waitFor(() => isFolderSynced(client(SURPLUS), folder), {
      timeout: 300000, interval: 3000, label: 'the surplus copy holds the primary\'s data',
    });
    await waitFor(async () => (await client(SURPLUS).getAppLocations(appName)).data?.length === 2, {
      timeout: 120000, interval: 2000, label: 'both holders announced, so the app is over its count',
    });
  });

  afterTeardown(async function () {
    await startTicker().catch(() => {});
    await env?.teardown();
  });

  it('keeps the surplus copy while its only full peer is shutting down', async function () {
    this.timeout(300000);
    // The pass runs inside the shutdown's grace, and the primary is back before
    // its location rows lapse.
    shutdownFrom = client(SURPLUS).getLastEventId();
    shutdownAt = Date.now();
    // The shutdown is held once it has drained its folders and before it pauses
    // them: its peer connections are closed, its syncthing connected and
    // complete - the state a trim pass meets on a peer that is going away.
    const parkedFrom = client(PRIMARY).getLastEventId();
    await client(PRIMARY).holdCheckpoint(SHUTDOWN_BEFORE_PAUSE);
    const shutdown = shutdownFluxosGracefully(client(PRIMARY).container, { hold: true, exitTimeoutMs: 600000 });
    await client(PRIMARY).waitForEvent('checkpoint:held', (d) => d.name === SHUTDOWN_BEFORE_PAUSE, 120000, { afterId: parkedFrom });
    expect(await isDaemonUp(client(PRIMARY)), 'fixture: the primary\'s syncthing still runs').to.equal(true);
    expect((await getFolderConfig(client(PRIMARY), folder))?.paused, 'fixture: the primary\'s folder is not paused').to.equal(false);

    const verdict = await nextSafetyVerdict(SURPLUS);
    expect(Date.now() - shutdownAt, 'fixture: the pass ran after the shutdown\'s grace, when a certificate may stand')
      .to.be.below(NODE_DOWN_GRACE_MS);
    await client(PRIMARY).releaseCheckpoint(SHUTDOWN_BEFORE_PAUSE);
    await shutdown;
    expect(verdict.safe, `the surplus copy was given up to a peer that is leaving: ${JSON.stringify(verdict)}`).to.equal(false);
    expect(await client(SURPLUS).getInstalledApps().then((r) => r.data.map((a) => a.name)), 'the surplus copy')
      .to.include(appName);
  });

  it('trims the returning copy once no holder is leaving, and never stops the writer', async function () {
    this.timeout(900000);
    // Back inside its grace, the primary keeps the app: the surplus holder never
    // took it over.
    await releaseFluxos(client(PRIMARY).container);
    await waitFor(async () => {
      const events = await dbClient(SURPLUS + 1).getAppStateEvents({ ip: socketAddr(PRIMARY + 1) });
      const running = events.find((e) => e.type === 'apprunning');
      return running && running.broadcastedAt.getTime() > shutdownAt;
    }, { timeout: 180000, interval: 2000, label: 'the returning node reported the app after its shutdown' });
    await waitForUp(client(PRIMARY), appName, 'the primary runs the app again', { timeout: 180000, interval: 2000 });
    expect(client(SURPLUS).getEventBuffer().filter((e) => e.event === 'primaryRole:changed' && e.id > shutdownFrom
      && e.data?.identifier === identifier && e.data?.to === 'primary'), 'fixture: the surplus holder took over from a rebooting primary')
      .to.deep.equal([]);

    // A crash, with no announcement, hands the writer to the surplus holder. The
    // node returns inside its location lifetime still holding its copy, now the
    // one over the count, and its full peer is the new writer, which is not
    // leaving, so its pass may trim.
    const crashFrom = client(SURPLUS).getLastEventId();
    await crashFluxos(client(PRIMARY).container, { hold: true });
    await execInContainer(client(PRIMARY).container, `docker kill ${await requireAppContainerName(client(PRIMARY).container, appName)}`);
    await stopDaemon(client(PRIMARY));
    await client(SURPLUS).waitForEvent('primaryRole:changed',
      (d) => d.identifier === identifier && d.to === 'primary', 300000, { afterId: crashFrom });
    await waitForUp(client(SURPLUS), appName, 'the surplus holder runs the app', { timeout: 180000, interval: 2000 });
    const crashedAt = Date.now();
    // A returning node syncs its state once it has processed a block. Its FluxOS
    // is a new process, which holds no pass: the verdict asked for below is its
    // first after its return, whichever block ran it.
    await startDaemon(client(PRIMARY), { paused: true });
    const returned = client(PRIMARY).getLastEventId();
    await releaseFluxos(client(PRIMARY).container);
    await waitFor(async () => {
      if (client(PRIMARY).getEventBuffer().some((e) => e.id > returned && e.event === 'hashSync:complete')) return true;
      await advanceBlock();
      return false;
    }, { timeout: 120000, interval: 2000, label: 'the returned node syncs its state' });
    await waitFor(async () => {
      const events = await dbClient(SURPLUS + 1).getAppStateEvents({ ip: socketAddr(PRIMARY + 1) });
      const running = events.find((e) => e.type === 'apprunning');
      return running && running.broadcastedAt.getTime() > crashedAt;
    }, { timeout: 180000, interval: 2000, label: 'the crashed node reported the app on its return' });
    expect(await isAppContainerRunning(client(SURPLUS).container, appName), 'fixture: the writer moved to the surplus holder')
      .to.equal(true);
    expect(await isAppContainerRunning(client(PRIMARY).container, appName), 'fixture: the returning node runs nothing')
      .to.equal(false);

    const writerRuns = async () => {
      expect(await isAppContainerRunning(client(SURPLUS).container, appName), 'the writer stopped during the trim')
        .to.equal(true);
    };
    // Until its syncthing holds the writer's copy the returned node's passes
    // refuse, rightly; it trims once the writer, which is not leaving, is a full
    // peer, and the writer runs throughout.
    const removed = async () => !(await client(PRIMARY).getInstalledApps()).data.some((a) => a.name === appName);
    await driveUntil(client(PRIMARY), async () => {
      if (await removed()) return true;
      await writerRuns();
      return false;
    }, { blocks: 4 * TRIM_PERIOD, label: 'the returned node trims its copy' });
    const verdicts = client(PRIMARY).getEventBuffer().filter((e) => e.id > returned
      && e.event === 'giveUp:safety' && e.data?.appName === appName).map((e) => e.data);
    expect(verdicts.at(-1)?.safe, `the trim that removed the copy was judged safe: ${JSON.stringify(verdicts)}`).to.equal(true);
    await writerRuns();
    expect(await client(SURPLUS).getInstalledApps().then((r) => r.data.map((a) => a.name)), 'the one copy left')
      .to.include(appName);
  });
});
