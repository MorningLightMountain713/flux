// fleet: 5
/*
 * An owner changes a running app's specification, and the node reinstalls it.
 *
 * How the change arrives: the update is delivered to the holder, which stores it
 * as the app's registry row. The node compares the hash it installed against the
 * hash the registry row now carries; that comparison is the whole trigger, and it
 * does not care how the row got there. The real submission path (/apps/appupdate,
 * signature, temp message, block confirmation) is covered by app-helper's
 * updateAndConfirm and is a different question - this suite is about what the
 * node does once it knows.
 *
 * The node adopts the update after its adoption delay, a wall-clock stagger of up
 * to adoptionStaggerWindowMs, held here to ten seconds.
 *
 * The component's hdd is untouched, so this is the SOFT path: the component is
 * replaced and the app's data volume survives. A change to hdd takes the hard
 * path and reformats it, which is a different suite.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { execInContainer, getAppContainerId } from '../framework/container.js';
import { waitFor, waitForComponentRedeployed } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('an app whose specification changed is reinstalled at the new specification', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2especupd${Date.now()}`;
  const SECOND_SPEC_ENV = 'SPEC_GENERATION=2';
  let holder;
  let app;
  let containerBefore;

  async function localSpec(client) {
    const res = await client.getInstalledApps();
    if (res.status !== 'success') return null;
    return (res.data ?? []).find((a) => a.name === appName) ?? null;
  }

  before(async function () {
    this.timeout(420000);

    env = await createTestEnv({
      hookCtx: this,
      nodes: 5,
      tickerAutostart: false,
      configOverrides: { fluxapps: { adoptionStaggerStepMs: 5000, adoptionStaggerWindowMs: 10000 } },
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
        description: 'spec update test container',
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

    await installOnNodes(env, app, [0]);
    // The container id recorded before the change is the only thing that
    // separates "reinstalled" from "left alone": the row's hash could be
    // rewritten by anything, the container being a different container could not.
    await waitFor(async () => {
      containerBefore = await getAppContainerId(holder.container, appName, appName);
      return Boolean(containerBefore);
    }, { timeout: 120000, interval: 2000, label: 'the app is running before its spec changes' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('notices the new specification and reinstalls the component at it', async function () {
    this.timeout(420000);

    const updated = await buildSeedableUpdate(app, (spec) => {
      // Not hdd: that takes the hard path, which reformats the data volume. An
      // environment parameter is carried by the container and touches nothing
      // else about the app; a field the container does not carry, such as a
      // component's description, replaces nothing.
      spec.compose[0].environmentParameters = [SECOND_SPEC_ENV];
    });
    expect(updated.hash, 'an update that hashes the same is not an update').to.not.equal(app.hash);

    const beforeUpdate = holder.getLastEventId();
    await deliverApp(env, updated, [0]);

    // The node records the new specification before it builds the replacement,
    // so the row is not the finish line. The announcement is: it is published
    // once every replaced component is back and the app restarted.
    await waitForComponentRedeployed(holder, appName, appName, false, 180000, { afterId: beforeUpdate });

    const installed = await localSpec(holder);
    expect(installed, 'the app is still installed').to.not.be.null;
    expect(installed.hash, 'the row is at the new specification').to.equal(updated.hash);
    expect(installed.compose[0].environmentParameters, 'the row carries the new specification, not just its hash')
      .to.deep.equal([SECOND_SPEC_ENV]);

    // A row rewritten without the container being replaced is the failure this
    // exists to catch: the node would report the new specification while running
    // the old one.
    const containerAfter = await getAppContainerId(holder.container, appName, appName);
    expect(containerAfter, 'the app is running after the reinstall').to.be.a('string');
    expect(containerAfter, 'the component was replaced, not just re-recorded').to.not.equal(containerBefore);
    const { stdout } = await execInContainer(holder.container, `docker inspect --format '{{json .Config.Env}}' ${containerAfter}`);
    expect(JSON.parse(stdout.trim()), 'the replacement runs the new specification').to.include(SECOND_SPEC_ENV);
  });
});
