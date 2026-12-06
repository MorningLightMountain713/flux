// fleet: 3
/*
 * A v8 app that names another in its description (networkWith:[...]) declares a link to that
 * app's private network, which the reconciler holds each container to on every pass: joined
 * when both apps have one owner, never otherwise. So the link is applied with the update that
 * adds it, a container taken off the network is put back, and a node booting onto stopped app
 * containers, as after a reboot, joins them.
 *
 * The two linking apps gain their link by a description-only update, one owned by the
 * network's owner and one by another, and are alike in everything else. The same owner's app
 * joining is the canary for each case.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  execInContainer, crashFluxos, releaseFluxos, stopAppContainer, requireAppContainerName,
} from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { appOwnerKey, otherOwnerKeys } from '../framework/keys.js';
import { PRODUCTION } from '../framework/coupled-knobs.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;

describe('a network link joins apps of one owner', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const alice = appOwnerKey();
  const [bob] = otherOwnerKeys();
  const stamp = Date.now();
  const networkApp = `e2enetx${stamp}`; // Alice's, whose network the others name
  const sameOwner = `e2enetz${stamp}`; // Alice's
  const otherOwner = `e2enetw${stamp}`; // Bob's
  // The network app's docker network, named from its identity once the app is built.
  let network;
  const token = `networkWith:[${networkApp}]`;

  let holder;

  const build = (name, ownerKey) => buildSeedableApp({
    env,
    name,
    ownerKey,
    instances: 1,
    compose: [{
      name,
      description: 'network link test container',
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
  const members = async () => {
    const r = await execInContainer(holder.container, `docker network inspect ${network} -f '{{range .Containers}}{{.Name}} {{end}}'`);
    expect(r.exitCode, `inspecting ${network}: ${r.output}`).to.equal(0);
    return r.stdout.trim().split(/\s+/).filter(Boolean);
  };
  // The docker name of an app's container, read off the container: it is named from the app's identity.
  const containerOf = (name) => requireAppContainerName(holder.container, name);
  const isMember = async (name) => (await members()).includes(await containerOf(name));
  // The holder's installed record, past the route's 30-second cache.
  const installedRecord = async (name) => {
    const res = await holder.get(`/apps/installedapps?_=${Date.now()}`);
    return (res.data ?? []).find((app) => app.name === name) ?? null;
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      // The boot test keeps FluxOS down while it stops the apps; the node's location records
      // outlive that at production's lifetime, as they outlive a reboot.
      configOverrides: {
        fluxapps: { sigtermExpiryS: PRODUCTION.sigtermExpiryS, locationTtlS: PRODUCTION.locationTtlS },
      },
    });
    await bootAndPeer(env);
    holder = env.clients[HOLDER];
    const everyNode = env.clients.map((_, i) => i);

    const apps = {};
    for (const [name, ownerKey] of [[networkApp, alice], [sameOwner, alice], [otherOwner, bob]]) {
      // eslint-disable-next-line no-await-in-loop
      await pushImage(name, 'v1');
      // eslint-disable-next-line no-await-in-loop
      apps[name] = await build(name, ownerKey);
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, apps[name], [HOLDER]);
    }
    network = `fluxDockerNetwork_${apps[networkApp].identity}`;

    // Each owner adds the link by changing its app's description, and nothing else.
    const linked = [[sameOwner, alice], [otherOwner, bob]];
    for (const [name, signer] of linked) {
      // eslint-disable-next-line no-await-in-loop
      const update = await buildSeedableUpdate(apps[name], (spec) => { spec.description = `${spec.description} ${token}`; }, { signer });
      // eslint-disable-next-line no-await-in-loop
      await deliverApp(env, update, everyNode);
    }
    await waitFor(async () => {
      const records = await Promise.all(linked.map(([name]) => installedRecord(name)));
      return records.every((record) => record?.description?.includes(token));
    }, { timeout: 300000, interval: 5000, label: 'the holder rewrites both records with the link' });
    await waitFor(() => isMember(sameOwner), {
      timeout: 60000, interval: 2000, label: `${sameOwner} joins ${network} with the update that links it`,
    });
    expect(await isMember(otherOwner), `${otherOwner} on ${network} after the update that links it`).to.equal(false);
  });

  // Takes both linking apps off the network. The reconciler puts a same-owner app
  // back at its next pass, so a disconnect is proven by its exit code, not read after.
  async function offTheNetwork() {
    // eslint-disable-next-line no-restricted-syntax
    for (const name of [sameOwner, otherOwner]) {
      // eslint-disable-next-line no-await-in-loop
      if (await isMember(name)) {
        // eslint-disable-next-line no-await-in-loop
        const left = await execInContainer(holder.container, `docker network disconnect ${network} ${await containerOf(name)}`);
        expect(left.exitCode, `disconnecting ${name}: ${left.output}`).to.equal(0);
      }
    }
  }

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('puts the same owner\'s app back on the network, and not another owner\'s, once taken off it', async function () {
    this.timeout(300000);
    const mark = holder.getLastEventId();
    await offTheNetwork();

    await holder.waitForEvent('reconciler:actuated', (d) => d.action === 'networkMembership' && d.connected?.includes(network), 120000, { afterId: mark });
    expect(await isMember(sameOwner), `${sameOwner} on ${network}`).to.equal(true);
    expect(await isMember(otherOwner), `${otherOwner} on ${network}`).to.equal(false);
  });

  it('joins the same owner\'s app, and not another owner\'s, when the node boots with its apps stopped', async function () {
    this.timeout(420000);
    // What a reboot leaves FluxOS to start on: every app container stopped, and
    // taken off the network while FluxOS is down, so only the boot can join it.
    await crashFluxos(holder.container, { hold: true });
    await offTheNetwork();
    for (const name of [networkApp, sameOwner, otherOwner]) {
      // eslint-disable-next-line no-await-in-loop
      const stopped = await stopAppContainer(holder.container, name);
      expect(stopped.exitCode, `stopping ${name}: ${stopped.output}`).to.equal(0);
    }
    await releaseFluxos(holder.container);

    await waitFor(() => isMember(sameOwner), {
      timeout: 180000, interval: 2000, label: `the boot rejoins ${sameOwner} to ${network}`,
    });
    expect(await isMember(otherOwner), `${otherOwner} on ${network}`).to.equal(false);
  });
});
