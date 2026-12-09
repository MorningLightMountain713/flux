// upgrades-from: release
// fleet: 3
// mastership: each
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  bootAndPeer, installOnNodes, holdPlacement,
} from '../framework/reconciler-suite.js';
import { waitFor, waitHolding, waitForBootSettled } from '../framework/wait.js';
import { isDaemonUp, isFolderSynced, getFolderConfig } from '../framework/syncthing-real.js';
import { gComponent, watchGComponents } from '../framework/g-components.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { UNDER_GRANT_PLANE } from '../framework/mastership.js';

// An app with two single-writer (g:) components, held by two nodes on the release,
// upgraded to this tree one node at a time: the standby first, then the primary. Real
// syncthing daemons.
//
// The primary runs every g: component throughout. With the standby upgraded and the
// primary not, the upgraded standby stands aside for a primary that holds the app and
// starts nothing; with the primary upgraded too, the primary runs them all again and
// the standby still none. The primary's address sorts after the standby's, so the
// address order alone would name the standby. At no point does any g: component of
// the app run on two nodes.
//
// Node 2 runs this tree throughout and holds nothing: the third node of the ring.

const APP_UID = 1000;
const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('a rolling upgrade, standby first, keeps every g: component on the primary', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eroll${Date.now()}`;
  const COMPONENTS = ['db', 'web'];
  const STANDBY = 0;
  const PRIMARY = 1;
  const RING = 2;
  const HOLDERS = [STANDBY, PRIMARY];

  const client = (i) => env.clients[i];
  const { folderOf, oneHolderAtMost, holdsFor } = watchGComponents(() => env, {
    appName, components: COMPONENTS, holders: HOLDERS,
  });
  // A node upgraded from the release moves its apps onto their identities at boot,
  // recreating their containers, so what it runs is read once its boot has settled.
  const upgrade = async (i) => {
    const afterId = client(i).getLastEventId();
    await env.upgradeNode(i, { tag: env.nodeImageTag(RING) });
    await waitForBootSettled(client(i), 420000, { afterId });
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      nodeImageTags: { [STANDBY]: BASE_TAG, [PRIMARY]: BASE_TAG },
      syncthing: 'real',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1 },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    expect(`${client(STANDBY).ip}:16127` < `${client(PRIMARY).ip}:16127`, 'fixture: the standby sorts before the primary by address').to.equal(true);

    await pushTestApp(appName, 'v1', 'roll', { user: APP_UID });
    const app = await buildSeedableApp({
      env,
      name: appName,
      instances: HOLDERS.length,
      compose: COMPONENTS.map((name) => gComponent(appName, name)),
    });
    const releasePlacement = await holdPlacement(env, app);
    await installOnNodes(env, app, [PRIMARY]);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].length === COMPONENTS.length, {
      timeout: 300000, interval: 3000, label: 'the primary on the release runs db and web',
    });
    await installOnNodes(env, app, [STANDBY]);
    await releasePlacement();
    await waitHolding(async () => {
      expect((await oneHolderAtMost())[STANDBY], 'the standby on the release').to.deep.equal([]);
      const synced = await Promise.all(COMPONENTS.map((name) => isFolderSynced(client(STANDBY), folderOf(name))));
      return synced.every(Boolean);
    }, { timeout: 300000, interval: 3000, label: 'the standby has the primary\'s data of every component' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('starts nothing on the upgraded standby while the primary on the release holds the app', async function () {
    this.timeout(420000);
    await upgrade(STANDBY);
    await holdsFor(90000, { [STANDBY]: [], [PRIMARY]: COMPONENTS });
  });

  // Under each node's own election the upgraded primary takes its components back.
  // Under the grant plane the primary's upgrade takes it down, and the standby may be
  // granted the app meanwhile: whichever holder the grant seats runs them all.
  it('runs every activeStandby component on one holder once the primary is upgraded, and none on the other', async function () {
    this.timeout(600000);
    await upgrade(PRIMARY);
    let runner = PRIMARY;
    await waitHolding(async () => {
      const running = await oneHolderAtMost();
      if (UNDER_GRANT_PLANE) runner = HOLDERS.find((i) => running[i].length === COMPONENTS.length) ?? PRIMARY;
      return running[runner].length === COMPONENTS.length;
    }, { timeout: 420000, interval: 3000, label: 'one upgraded holder runs db and web' });
    const other = HOLDERS.find((i) => i !== runner);
    await holdsFor(60000, { [other]: [], [runner]: COMPONENTS });
    expect((await getFolderConfig(client(runner), folderOf('web')))?.type, 'the running holder\'s web folder').to.equal('sendreceive');
    expect((await getFolderConfig(client(other), folderOf('web')))?.type, 'the other holder\'s web folder').to.equal('receiveonly');
  });
});
