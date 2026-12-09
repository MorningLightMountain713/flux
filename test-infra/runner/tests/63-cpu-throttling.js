// fleet: 10
/*
 * CPU throttling, end to end.
 *
 * The throttler physically re-allocates container CPU: it counts how many of the
 * samples since its last decision sat at or above 92% of the app's allocation and,
 * if that is 80% of them, lowers the container's NanoCpus. Unit tests cover the
 * decision given a window of samples. They cannot cover the part that actually
 * breaks, because they hand it the window directly.
 *
 * The sampler and the throttler are separate functions on separate timers. If the
 * sampler stops filling the store — a wrong container-state string, a changed
 * field name, an exception swallowed in the interval — every unit test still
 * passes, no app is ever throttled again, and nothing says so. That is what this
 * suite exists to catch.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { nodeKey } from '../framework/keys.js';
import { buildAppSpec, registerAndConfirm } from '../framework/app-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { execInContainer, requireAppContainerName } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import {
  waitFor, waitForBlockProcessed,
  waitForAppInstalled, waitForAppSpecStored,
} from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// One spinner saturates one core, so BURN_SPINNERS must cover SPEC_CPU or the
// container never reaches the 92% of its allocation the throttler looks for.
const SPEC_CPU = 1.2;
const BURN_SPINNERS = 2;
// long enough for a decision (cpuCheckIntervalMs) over a full window
// (five samples at statsSampleIntervalMs), then the container goes idle in place
// so the restore path can be observed without stopping it
const BURN_FOR_S = 90;

function burningCompose(appName) {
  return [{
    name: appName,
    description: 'cpu burning test container',
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [''],
    // docker caps the container at its allocation, so the spin loop below costs
    // the host this app's share of a core and nothing more
    environmentParameters: [`BURN_CPU=${BURN_SPINNERS}`, `BURN_FOR_S=${BURN_FOR_S}`],
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: SPEC_CPU,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }];
}

// The container's docker name is minted from the app's identity, so it is
// looked up through the labels rather than derived from the component name.
async function nanoCpus(container, appName) {
  const name = await requireAppContainerName(container, appName, appName);
  const { stdout } = await execInContainer(
    container,
    `docker inspect --format '{{.HostConfig.NanoCpus}}' ${name}`,
  );
  return Number(stdout.trim());
}

describe('CPU throttling', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2ecpu${Date.now()}`;
  let node;
  // read as the container first starts: the throttler decides only once it holds
  // more than four samples of the running container, so nothing has acted on it yet
  let atStart;

  before(async function () {
    this.timeout(360000);

    env = await createTestEnv({ hookCtx: this, nodes: 10, tickerAutostart: false });
    await bootAndPeer(env);
    await pushTestApp(appName, 'v1');

    const spec = buildAppSpec({
      name: appName,
      compose: burningCompose(appName),
      // one is all this suite reads, and each instance burns SPEC_CPU of the
      // harness host for the length of the burn
      instances: 1,
    });
    const markers = env.clients.map((c) => c.getLastEventId());
    const regResult = await registerAndConfirm(
      env.clients[0].url, nodeKey(1), spec, env.clients,
    );
    expect(regResult.status).to.equal('success');

    await waitForBlockProcessed(
      env.clients[0], (d) => d.height >= regResult.targetHeight, 60000,
    );
    await waitForAppSpecStored(env.clients[0], appName);

    const started = await Promise.any(env.clients.map((c, i) => c.waitForEvent(
      'reconciler:actuated',
      (d) => d.action === 'firstStart' && d.identifier.startsWith(`${appName}_`),
      180000,
      { afterId: markers[i] },
    ).then(() => i)));
    node = env.clients[started];
    atStart = await nanoCpus(node.container, appName);
    await waitForAppInstalled(node, appName, 180000, { afterId: markers[started] });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should start the container at the allocation the spec asked for', async function () {
    expect(atStart, 'container started without a cpu limit').to.be.greaterThan(0);
    expect(atStart).to.equal(SPEC_CPU * 1e9);
  });

  // The whole chain: the sampler collects, the store keeps what it collected, the
  // throttler reads it through its watermark and acts. Any link broken and the
  // allocation never moves.
  it('should lower the allocation for a container pinned at its limit', async function () {
    // the throttler needs more than four samples since its last decision, at
    // statsSampleIntervalMs each, and decides every cpuCheckIntervalMs
    this.timeout(180000);

    await waitFor(
      async () => await nanoCpus(node.container, appName) < atStart,
      { timeout: 150000, interval: 5000, label: 'cpu allocation lowered' },
    );

    const after = await nanoCpus(node.container, appName);
    // an app over 1 cpu and at its full allocation is lowered to 90% of spec
    expect(after).to.equal(Math.round(SPEC_CPU * 1e9 * 0.9));
  });

  // Without this the suite passes just as well against a throttler that only ever
  // ratchets down, which would strangle every app on the node over time.
  it('should restore the allocation once the load stops', async function () {
    this.timeout(180000);

    const lowered = await nanoCpus(node.container, appName);
    expect(lowered).to.be.lessThan(SPEC_CPU * 1e9);

    // the container goes idle on its own after BURN_FOR_S, still running, so the
    // sampler keeps feeding the throttler a window that no longer looks busy
    await waitFor(
      async () => await nanoCpus(node.container, appName) > lowered,
      { timeout: 180000, interval: 5000, label: 'cpu allocation restored' },
    );

    expect(await nanoCpus(node.container, appName)).to.be.greaterThan(lowered);
  });
});
