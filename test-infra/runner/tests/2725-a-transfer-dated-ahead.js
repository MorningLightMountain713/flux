// fleet: 6
/*
 * A transfer dated ahead of the network's clocks.
 *
 * One node's clock runs an hour ahead of the others'. The owner of a v9 app
 * with a content slot signs a sale at that node's time and submits it there.
 * The node proposes it to its peers for admission, and every node on the
 * network's clock refuses the proposal as dated ahead of its clock, so the
 * node ahead refuses the sale. A peer that took the proposal relays its
 * envelope into the fleet unchanged: each node finds it dated an hour ahead
 * and answers it stale, so none of them holds a transfer waiting for payment,
 * and the owner's content update through one of them applies on each of them.
 *
 * The relaying peer is a stub (index 5) on an authenticated link to every node;
 * it keeps what it is proposed and answers no proposal. Each node's stale
 * answer to its relay shows the relay reached it, so the sale's absence is a
 * refusal and not a silence.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { appOwnerKey } from '../framework/keys.js';
import { buyerKey, transferApp } from '../framework/transfer-helper.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { confirmOnChain } from '../framework/app-helper.js';
import {
  deployContentApp, manifestStanding, pushContentUpdate,
} from '../framework/content-helper.js';
import { pushBusybox } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { harnessNodeNow, setNodeClockSkew } from '../framework/harness-clock.js';
import { waitFor } from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const NODES = 6;
const STUB = 5;
const AHEAD = 4; // the node whose clock runs an hour ahead
const ON_TIME = [0, 1, 2, 3];
const REAL = [...ON_TIME, AHEAD];
const CONVERGE_MS = 300000;
const HOUR_S = 3600;
const SLOT = { name: 'conf', destination: '/etc/app.conf', onUpdate: { action: 'restart' } };

describe('a transfer dated ahead', function () {
  let env;
  let image;
  let stub;
  let sale;
  const seller = appOwnerKey();
  const buyer = buyerKey();
  const name = `datedahead${Date.now()}`;
  const v1 = Buffer.from(`conf ${name} registered with\n`);
  const v2 = Buffer.from(`conf the owner of ${name} pushed while the sale was refused\n`);
  const url = (i) => env.clients[i].url;
  const clients = () => REAL.map((i) => env.clients[i]);

  function components() {
    const mounts = {
      '/data': { source: 'data', destination: '/data' },
      [SLOT.destination]: {
        source: SLOT.name, destination: SLOT.destination, type: 'file', contentSlot: SLOT.name, onUpdate: SLOT.onUpdate,
      },
    };
    return {
      web: {
        name: 'web',
        description: 'a transfer dated ahead',
        image,
        cpu: 0.5,
        memory: 300,
        rootFsGb: 2,
        persistentStorage: { sizeGb: 1, mounts },
        ports: { http: { containerPort: 80, hostPort: 31256 } },
      },
    };
  }
  const shape = () => ({ instances: 1, components: components() });

  const holds = async (index, hash) => (await env.clients[index].getTempMessages(hash)).data?.length > 0;
  const standingVersions = (indices) => Promise.all(indices.map(async (i) => (await manifestStanding(url(i), name)).standing?.version));

  // The app message of `type` for `app` the stub was proposed or gossiped.
  async function receivedByStub(type, app, label) {
    let found = null;
    await waitFor(async () => {
      found = (await stub.appMessagesReceived()).find((m) => m.type === type && m.name === app);
      return Boolean(found);
    }, { timeout: 60000, interval: 1000, label });
    return found;
  }

  before(async function () {
    this.timeout(1200000);
    env = await createTestEnv({
      hookCtx: this, nodes: NODES, stubPeers: [STUB], arcaneStubPeers: [STUB], tickerAutostart: false, arcane: true, harnessClock: true,
    });
    await bootAndPeer(env, { pricing: true });
    stub = env.stubPeerClients.get(STUB);
    expect(buyer.zelid, 'the fixture names two owners').to.not.equal(seller.zelid);
    await pushBusybox(name);
    image = `${REGISTRY_REPO_HOST}/${name}:v1`;

    const registration = await deployContentApp(url(0), {
      name, ...shape(), ownerKey: seller, contentSlots: [{ ...SLOT, bytes: v1 }],
    });
    expect(registration.status, `the registration is accepted: ${JSON.stringify(registration).slice(0, 300)}`).to.equal('success');
    await confirmOnChain(registration.data, clients());
    await waitFor(async () => (await standingVersions(REAL)).every((v) => v === 1), {
      timeout: CONVERGE_MS, interval: 3000, label: 'every node stands on the registration\'s manifest',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('holds a sale signed an hour ahead on no node on the network\'s clock', async function () {
    this.timeout(CONVERGE_MS);
    await setNodeClockSkew(AHEAD, HOUR_S);
    const named = (await manifestStanding(url(AHEAD), name)).standing;
    const signedAt = harnessNodeNow(AHEAD);
    const submitted = await transferApp(url(AHEAD), seller, { spec: { name } }, clients(), {
      sellerKey: seller,
      buyerKey: buyer,
      standsOn: { manifest: named.hash },
      v9: { ...shape(), timestamp: signedAt },
      pay: false,
    });
    expect(submitted.status, `the node ahead refuses the sale: ${JSON.stringify(submitted).slice(0, 400)}`).to.equal('error');
    expect(submitted.data?.message, 'the network refused it as dated ahead').to.include('dated ahead of this node\'s clock');
    const proposed = await receivedByStub('fluxappupdate', name, 'the node ahead proposes the sale');
    sale = proposed.hash;
    expect(proposed.timestamp, 'the sale is signed at the node ahead\'s time').to.equal(signedAt);

    const relayedAt = Date.now();
    const relayed = await stub.relayAppMessage(sale);
    expect(relayed.sent, `the stub relays the sale: ${JSON.stringify(relayed)}`).to.be.at.least(ON_TIME.length);
    await waitFor(async () => {
      const stale = (await stub.naksReceived()).filter((nak) => nak.at >= relayedAt && nak.reason === 'STALE');
      return ON_TIME.every((i) => stale.some((nak) => nak.ip === env.clients[i].ip));
    }, { timeout: 60000, interval: 2000, label: 'every node on the network\'s clock answers the relayed sale stale' });
    for (const i of ON_TIME) {
      // eslint-disable-next-line no-await-in-loop -- one node at a time, named in the failure
      expect(await holds(i, sale), `node ${i} refused the sale dated an hour ahead of its clock`).to.equal(false);
    }
  });

  it('applies the owner\'s content update on every node on the network\'s clock', async function () {
    this.timeout(CONVERGE_MS);
    const update = await pushContentUpdate(url(0), { name, slots: [{ name: SLOT.name, bytes: v2 }], ownerKey: seller });
    expect(update.status, `the owner's content update is taken: ${JSON.stringify(update).slice(0, 300)}`).to.equal('success');
    await waitFor(async () => (await standingVersions(ON_TIME)).every((v) => v === 2), {
      timeout: CONVERGE_MS, interval: 3000, label: 'every node on the network\'s clock stands on the owner\'s update',
    });
  });
});
