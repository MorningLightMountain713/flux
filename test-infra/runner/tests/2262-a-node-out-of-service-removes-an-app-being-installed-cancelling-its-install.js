// fleet: 3
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { listAppContainers } from '../framework/container.js';
import { setNodeStatus, clearNodeStatus } from '../framework/daemon-control.js';
<<<<<<<< HEAD:test-infra/runner/tests/2262-a-node-out-of-service-stops-an-install-and-removes-its-app.js
import {
  waitForAppInstalled, waitForAppRemoved,
} from '../framework/wait.js';
========
import { waitFor, waitForAppInstalled, waitForAppRemoved } from '../framework/wait.js';
>>>>>>>> 04f2b3c7a8 (test(harness): 2262 and 2263 hold v9's removals of a node out of service; 2265 goes):test-infra/runner/tests/2262-a-node-out-of-service-removes-an-app-being-installed-cancelling-its-install.js
import { bootAndPeer, seedSpawnerApp, pinnedTo } from '../framework/reconciler-suite.js';
import { buildSeedableTestApp } from '../framework/seed-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

<<<<<<<< HEAD:test-infra/runner/tests/2262-a-node-out-of-service-stops-an-install-and-removes-its-app.js
// A node that goes out of service while an install is running removes every
// app, and stops the install at its next step: the app being installed leaves
// with the others, with no record and none of its containers.
//
// The install is held at the point where it has the app's record and has
// created no container, which is where a removal under it would leave
// containers with no record. The node loses its confirmation there. The node
// status monitor's pass runs at production's interval, so the apps can only
// leave through the removal the lost confirmation starts.
========
// A node that goes out of service while an install is running removes every app,
// the one being installed included: that removal cancels the install, which then
// creates nothing.
//
// The install is held at the point where it has the app's record and has created
// no container. The node loses its confirmation there. The node status monitor's
// pass runs at production's interval, so the apps can only leave in time through
// the removal that losing confirmation starts.
>>>>>>>> 04f2b3c7a8 (test(harness): 2262 and 2263 hold v9's removals of a node out of service; 2265 goes):test-infra/runner/tests/2262-a-node-out-of-service-removes-an-app-being-installed-cancelling-its-install.js
//
// Node 1 is the subject; three nodes give it the two peers it fetches the
// network policy from, which it needs to install.

const SUBJECT = 1;
const BEFORE_CONTAINERS = 'install:beforeContainers';
const NODE_MONITOR_INTERVAL_MS = 20 * 60 * 1000;
const INSTALLED_MS = 180000;
const REMOVED_MS = 180000;

<<<<<<<< HEAD:test-infra/runner/tests/2262-a-node-out-of-service-stops-an-install-and-removes-its-app.js
describe('a node out of service stops an install and removes its app', function () {
========
describe('a node out of service removes an app being installed, cancelling its install', function () {
>>>>>>>> 04f2b3c7a8 (test(harness): 2262 and 2263 hold v9's removals of a node out of service; 2265 goes):test-infra/runner/tests/2262-a-node-out-of-service-removes-an-app-being-installed-cancelling-its-install.js
  let env;
  dumpLogsOnFailure(() => env);
  const running = `e2eoosrunning${Date.now()}`;
  const installing = `e2eoosinstalling${Date.now()}`;
  const client = () => env.clients[SUBJECT];
  const installedNames = async () => {
    const res = await client().get(`/apps/installedapps?_=${Date.now()}`);
    expect(res?.status, `installed apps: ${JSON.stringify(res)}`).to.equal('success');
    return res.data.map((app) => app.name);
  };
  const containersOf = async (name) => (await listAppContainers(client().container, { all: true }))
    .filter((c) => c.name.includes(name));

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: { fluxapps: { nodeMonitorIntervalMs: NODE_MONITOR_INTERVAL_MS } },
    });
    await bootAndPeer(env);
    await pushTestApp(running);
    await pushTestApp(installing);

    await seedSpawnerApp(env, await buildSeedableTestApp({ name: running, instances: 1, nodes: pinnedTo([SUBJECT]) }), [SUBJECT]);
    await waitForAppInstalled(client(), running, INSTALLED_MS);

    const from = client().getLastEventId();
    await client().holdCheckpoint(BEFORE_CONTAINERS, installing);
    await seedSpawnerApp(env, await buildSeedableTestApp({ name: installing, instances: 1, nodes: pinnedTo([SUBJECT]) }), [SUBJECT]);
    await client().waitForEvent(
      'checkpoint:held',
      (d) => d.name === BEFORE_CONTAINERS && d.key === installing,
      INSTALLED_MS,
      { afterId: from },
    );
    expect(await installedNames(), 'fixture: both apps have a record, one install held before its containers')
      .to.include.members([running, installing]);
  });

  afterTeardown(async function () {
    if (env) {
      await client().releaseCheckpoint(BEFORE_CONTAINERS, installing).catch(() => {});
      await clearNodeStatus(client().ip).catch(() => {});
    }
    await env?.teardown();
  });

<<<<<<<< HEAD:test-infra/runner/tests/2262-a-node-out-of-service-stops-an-install-and-removes-its-app.js
  it('removes every app, and stops the install of the app being installed at its next step', async function () {
    this.timeout(INSTALLED_MS + REMOVED_MS + 60000);
========
  it('removes every app, the one being installed included, while its install is held', async function () {
    this.timeout(REMOVED_MS + 120000);
>>>>>>>> 04f2b3c7a8 (test(harness): 2262 and 2263 hold v9's removals of a node out of service; 2265 goes):test-infra/runner/tests/2262-a-node-out-of-service-removes-an-app-being-installed-cancelling-its-install.js
    const mark = client().getLastEventId();
    await setNodeStatus(client().ip, 'EXPIRED');
    await client().waitForEvent('confirmation:changed', (d) => d.confirmed === false, 60000, { afterId: mark });

    await waitForAppRemoved(client(), running, REMOVED_MS, { afterId: mark });
<<<<<<<< HEAD:test-infra/runner/tests/2262-a-node-out-of-service-stops-an-install-and-removes-its-app.js
    await client().waitForEvent('app:operationPreempted', (d) => d.appName === installing && d.operation === 'install' && d.by === 'removal', REMOVED_MS, { afterId: mark });
    await client().releaseCheckpoint(BEFORE_CONTAINERS, installing);

    await waitForAppRemoved(client(), installing, REMOVED_MS, { afterId: mark });
    const names = await installedNames();
    expect(names, 'the record of the other app').to.not.include(running);
    expect(names, 'the record of the app that was being installed').to.not.include(installing);
    const left = (await listAppContainers(client().container, { all: true }))
      .filter((c) => c.name.includes(installing));
    expect(left, 'containers of the app being installed').to.deep.equal([]);
    const installed = client().getEventBuffer().filter((e) => e.id > mark && e.event === 'app:installed' && e.data?.name === installing);
    expect(installed, 'the install ran on to its end').to.have.lengthOf(0);
========
    await waitForAppRemoved(client(), installing, REMOVED_MS, { afterId: mark });
    const names = await installedNames();
    expect(names, 'the record of the running app').to.not.include(running);
    expect(names, 'the record of the app being installed').to.not.include(installing);
  });

  it('leaves nothing of the app once its cancelled install is let go', async function () {
    this.timeout(REMOVED_MS + 60000);
    const mark = client().getLastEventId();
    await client().releaseCheckpoint(BEFORE_CONTAINERS, installing);

    const outcome = await client().waitForEvent(
      'app:installOutcome',
      (d) => d.name === installing,
      REMOVED_MS,
      { afterId: mark },
    );
    expect(outcome.data.outcome, 'the cancelled install').to.not.equal('installed');
    await waitFor(async () => (await containersOf(installing)).length === 0, {
      timeout: 60000, interval: 2000, label: 'no container of the app that was being installed',
    });
    expect(await installedNames(), 'the record of the app that was being installed').to.not.include(installing);
>>>>>>>> 04f2b3c7a8 (test(harness): 2262 and 2263 hold v9's removals of a node out of service; 2265 goes):test-infra/runner/tests/2262-a-node-out-of-service-removes-an-app-being-installed-cancelling-its-install.js
  });
});
