// fleet: 2
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { setNodeStatus, clearNodeStatus } from '../framework/daemon-control.js';
import { waitFor, waitForDaemonReady, waitForNodeStatus } from '../framework/wait.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const subnet = getSubnetConfig();

describe('Confirmation state: confirmed boot', function () {
  let env;

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, nodes: 1, tickerAutostart: false, discoveryAutostart: true });
    await waitForDaemonReady(env.clients[0]);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should report confirmed on first monitor cycle', async function () {
    this.timeout(30000);
    const event = await waitForNodeStatus(env.clients[0], (d) => d.confirmed === true, 20000);
    expect(event.data.confirmed).to.equal(true);
  });

  it('should start peer discovery', async function () {
    this.timeout(15000);
    await env.clients[0].waitForEvent('discovery:started', () => true, 10000);
  });
});

describe('Confirmation state: unconfirmed boot', function () {
  let env;

  before(async function () {
    this.timeout(120000);
    // a confirmed second node: someone the unconfirmed one could dial, and who dials it
    env = await createTestEnv({ hookCtx: this,
      nodes: 2,
      tickerAutostart: false,
      discoveryAutostart: true,
      nodeStatusOverrides: { [subnet.nodeIp(1)]: 'EXPIRED' },
    });
    await waitForNodeStatus(env.clients[0], (d) => d.confirmed === false, 60000);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('should report not confirmed on first monitor cycle', async function () {
    this.timeout(30000);
    const event = await waitForNodeStatus(env.clients[0], (d) => d.confirmed === false, 20000);
    expect(event.data.confirmed).to.equal(false);
  });

  it('starts discovery as every boot does, and dials none of its duties', async function () {
    this.timeout(90000);
    await env.clients[0].waitForEvent('discovery:started', () => true, 30000);
    // the ring reconciler's dials, each refused before a socket opens
    let counters = {};
    await waitFor(async () => {
      counters = (await env.clients[0].getTestCounters()) ?? {};
      return (counters['dial:noDial']?.unconfirmed ?? 0) > 0;
    }, { timeout: 60000, interval: 2000, label: 'a dial refused as unconfirmed' })
      .catch((error) => {
        throw new Error(`${error.message}\n    dial counters: ${JSON.stringify(counters['dial:noDial'] ?? {})}`);
      });
  });

  it('never holds a peer: its dials are refused, and the confirmed node is refused at its door', async function () {
    this.timeout(30000);
    await env.clients[1].waitForEvent('discovery:started', () => true, 20000);
    // every peering since boot, not the count now: a link the node opened and
    // trimmed has come and gone by the time a count is read
    const peeringsAdded = (index) => env.clients[index].getEventBuffer().filter((e) => e.event === 'peers:added');
    expect(peeringsAdded(0), 'peerings on the unconfirmed node').to.deep.equal([]);
    expect(peeringsAdded(1).filter((e) => e.data.ip === subnet.nodeIp(1)), 'peerings with it on the confirmed node').to.deep.equal([]);
    expect((await env.clients[0].getPeers()).data).to.have.length(0);
  });
});

describe('Confirmation state: runtime loss', function () {
  let env;

  before(async function () {
    this.timeout(120000);
    env = await createTestEnv({ hookCtx: this, nodes: 1, tickerAutostart: false });
    await waitForDaemonReady(env.clients[0]);
    await waitForNodeStatus(env.clients[0], (d) => d.confirmed === true, 30000);
  });

  afterTeardown(async function () {
    await clearNodeStatus(subnet.nodeIp(1));
    await env?.teardown();
  });

  it('should detect confirmation loss after status override', async function () {
    this.timeout(30000);
    await setNodeStatus(subnet.nodeIp(1), 'EXPIRED');
    const event = await waitForNodeStatus(env.clients[0], (d) => d.confirmed === false, 20000);
    expect(event.data.confirmed).to.equal(false);
  });
});
