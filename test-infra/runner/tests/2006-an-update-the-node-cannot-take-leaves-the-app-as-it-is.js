// fleet: 5
// weight: heavy
/*
 * An update a node cannot take leaves the app as it is, on every pass that finds
 * it: its container, its data and its row.
 *
 * The update's adoption checks the node can hold the new specification before it
 * tears any component down. The node is sized so the update cannot fit at all: a cumulus
 * node with 25 GB left for apps (240 GB disk, 228 usable, 203 reserved), an app of
 * 10 GB, and an update asking for 30. The hdd change is the HARD path, which
 * deletes the component's volume, so a teardown before the check costs the app's
 * data, and the next adoption finds the update still undone and tears down again.
 *
 * Every block's convergence schedules the adoption again while the update is
 * undone. The suite drives the chain until the node has declined it more than
 * once, then reads the container, a file written into the app's volume before the
 * update, and the row.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, getAppContainerId, appDataRoot } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// Node 1 (client index 0): a cumulus node with 25 GB left for apps.
const ROOM_FOR_25_GB = { lockedSystemResources: { hdd: 0, extrahdd: 203 } };
const PASSES = 2;
// The spread of a loose instance's adoption over the fleet: short, so each
// adoption comes within seconds of the block that schedules it.
const ADOPTION_WINDOW_MS = 5000;

describe('an update the node cannot take leaves the app as it is', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eupdnofit${Date.now()}`;
  // In the app's volume, named from its identity: read off the container once it runs.
  let marker;
  let holder;
  let app;
  let containerBefore;

  async function localSpec(client) {
    const res = await client.get(`/apps/installedapps?_=${Date.now()}`);
    if (res.status !== 'success') return null;
    return (res.data ?? []).find((a) => a.name === appName) ?? null;
  }

  before(async function () {
    this.timeout(420000);

    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      nodeTiers: { 1: 'CUMULUS' },
      nodeConfigOverrides: { 0: ROOM_FOR_25_GB },
      configOverrides: { fluxapps: { adoptionStaggerWindowMs: ADOPTION_WINDOW_MS } },
    });
    await bootAndPeer(env);
    [holder] = env.clients;

    await pushImage(appName, 'v1');
    app = await buildSeedableApp({
      env,
      name: appName,
      instances: 1,
      compose: [{
        name: appName,
        description: 'update that does not fit',
        repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
        ports: [],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [80],
        containerData: '/tmp',
        cpu: 0.1,
        ram: 100,
        hdd: 10,
        repoauth: '',
      }],
    });

    await installOnNodes(env, app, [0]);
    await waitFor(async () => {
      containerBefore = await getAppContainerId(holder.container, appName, appName);
      return Boolean(containerBefore);
    }, { timeout: 180000, interval: 2000, label: 'the app is running before its spec changes' });
    marker = `${await appDataRoot(holder.container, appName)}/appdata/kept-through-the-update`;
    const wrote = await execInContainer(holder.container, `echo kept > ${marker} && test -s ${marker}`);
    expect(wrote.exitCode, `writing into the app's volume failed: ${wrote.output}`).to.equal(0);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('declines the update on every adoption, and the app keeps its container, data and row', async function () {
    this.timeout(600000);

    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0].hdd = 30;
    });
    await deliverApp(env, updated, [0]);
    await stopTicker();
    const stored = holder.getLastEventId();

    const after = (name) => holder.getEventBuffer().filter((e) => e.id > stored && e.event === name);
    const declines = () => after('app:updateDeclined').filter((e) => e.data?.name === appName);
    // Counted in time: an adoption comes a stagger delay after the block that schedules it.
    await driveUntil(holder, async () => declines().length >= PASSES, {
      timeoutMs: (PASSES + 1) * (ADOPTION_WINDOW_MS + 60000), label: `${PASSES} adoptions decline the update`,
    });

    const containerAfter = await getAppContainerId(holder.container, appName, appName);
    expect(containerAfter, 'the component was torn down').to.equal(containerBefore);
    const kept = await execInContainer(holder.container, `cat ${marker}`);
    expect(kept.stdout.trim(), 'the app\'s data was deleted').to.equal('kept');
    const installed = await localSpec(holder);
    expect(installed?.hash, 'the row left the specification the app runs').to.equal(app.hash);
    expect(installed.compose[0].hdd).to.equal(10);
    expect(declines().every((e) => e.data.hash === updated.hash), 'every decline names the update').to.equal(true);
  });
});
