// upgrades-from: release
// fleet: 3
// weight: medium
import {
  describe, it, before,
} from 'mocha';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { dbClient } from '../framework/db-client.js';
import { execInContainer } from '../framework/container.js';
import { waitForBootSettled } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A legacy node upgraded from the release while it holds two apps prepares its
// database and keeps both.
//
// The release stores an installed app without the derived name key this build
// indexes uniquely, so every app it holds reads as the same key until the node
// gives each its own.

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));
const ARCANE = 0;
const LEGACY = 1;
const NODES = 3;

function appComponent(appName) {
  return {
    name: 'alpha',
    description: 'kept across the upgrade',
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
  };
}

describe('a node upgraded from the release keeps every app it holds', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const names = [`e2eupkepta${stamp}`, `e2eupkeptb${stamp}`];
  const legacy = () => env.clients[LEGACY];
  const containerNames = async () => {
    const listed = await execInContainer(legacy().container, 'docker ps -a --format "{{.Names}}"');
    if (listed.exitCode !== 0) throw new Error(`could not list the node's containers: ${listed.output}`);
    return listed.output;
  };

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: NODES,
      legacyNodes: [LEGACY],
      tickerAutostart: false,
      nodeImageTags: { [LEGACY]: BASE_TAG },
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    // eslint-disable-next-line no-restricted-syntax
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      await pushImage(name, 'v1');
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, await buildSeedableApp({ name, instances: 1, compose: [appComponent(name)] }), [LEGACY]);
    }
    const stored = await Promise.all(names.map((name) => dbClient(LEGACY + 1).localApp(name)));
    expect(stored.map((row) => row?.nameKey), 'fixture: the release stores its apps without the derived key').to.deep.equal([undefined, undefined]);

    const afterId = legacy().getLastEventId();
    await env.upgradeNode(LEGACY, { tag: env.nodeImageTag(ARCANE) });
    await waitForBootSettled(legacy(), 300000, { afterId });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('keeps both apps, each with its own derived key', async function () {
    const stored = await Promise.all(names.map((name) => dbClient(LEGACY + 1).localApp(name)));
    expect(stored.map((row) => row?.nameKey), 'the rows the node holds').to.deep.equal(names);
  });

  it('keeps both apps\' containers', async function () {
    const listed = await containerNames();
    names.forEach((name) => expect(listed, `${name}'s container was removed`).to.include(`_${name}`));
  });
});
