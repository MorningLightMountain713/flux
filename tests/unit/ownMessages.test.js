'use strict';

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const hash = require('object-hash');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('ownMessages', () => {
  let ownMessages;
  let order;
  let signBroadcast;
  let sendToAll;
  let apply;
  let seen;

  const removal = {
    type: 'fluxappremoved', version: 1, appName: 'app', ip: '10.0.0.1:16127', broadcastedAt: 1,
  };
  const signedOf = (data) => ({
    version: 1, timestamp: 2, pubKey: '04own', signature: 'sig', data,
  });

  beforeEach(() => {
    order = [];
    seen = new Map();
    const announcementSeen = {
      set: (key, value) => { order.push('seen'); seen.set(key, value); },
      has: (key) => seen.has(key),
    };
    signBroadcast = sinon.stub().callsFake(async (data) => {
      order.push('sign');
      return { serialised: JSON.stringify(signedOf(data)), message: signedOf(data) };
    });
    sendToAll = sinon.stub().callsFake(async () => { order.push('send'); });
    apply = sinon.stub().callsFake(async () => { order.push('apply'); return true; });
    ownMessages = proxyquire('../../ZelBack/src/services/appMessaging/ownMessages', {
      '../fluxCommunicationMessagesSender': { signBroadcast, sendToAll },
      '../utils/cacheManager': { default: { announcementSeen } },
      './appStateApply': { apply },
    });
  });

  it('signs, marks the message seen, applies it here as a peer would, and only then sends it', async () => {
    const message = await ownMessages.announce(removal, { requireCapability: 'appInstallingClaims' });

    expect(order).to.deep.equal(['sign', 'seen', 'apply', 'send']);
    expect(message).to.deep.equal(signedOf(removal));
    sinon.assert.calledOnceWithExactly(apply, signedOf(removal));
    sinon.assert.calledOnceWithExactly(sendToAll, JSON.stringify(signedOf(removal)), { requireCapability: 'appInstallingClaims' });
    // the hash a peer announces it by, so the node never fetches it back
    expect(seen.has(hash(removal))).to.equal(true);
  });

  it('records and sends nothing when this node cannot sign as itself', async () => {
    signBroadcast.resolves(null);

    expect(await ownMessages.announce(removal)).to.equal(null);

    sinon.assert.notCalled(apply);
    sinon.assert.notCalled(sendToAll);
    expect(seen.size).to.equal(0);
  });

  it('sends nothing when it cannot apply the message here', async () => {
    apply.rejects(new Error('store down'));

    await expect(ownMessages.announce(removal)).to.be.rejectedWith('store down');

    sinon.assert.notCalled(sendToAll);
  });

  it('records a message for the caller to send when it chooses', async () => {
    const own = await ownMessages.record(removal);

    expect(order).to.deep.equal(['sign', 'seen', 'apply']);
    sinon.assert.notCalled(sendToAll);
    await own.send({ excludeCapability: 'appInstallingClaims' });
    sinon.assert.calledOnceWithExactly(sendToAll, JSON.stringify(signedOf(removal)), { excludeCapability: 'appInstallingClaims' });
  });

  it('keeps a message by the apply its caller names, marked seen before it is kept', async () => {
    const manifest = { type: 'fluxappcontentmanifest', appName: 'app', manifest: { version: 2 } };
    const keep = sinon.stub().callsFake(async () => { order.push('keep'); });

    const own = await ownMessages.record(manifest, { apply: keep });

    expect(order).to.deep.equal(['sign', 'seen', 'keep']);
    sinon.assert.calledOnceWithExactly(keep, signedOf(manifest));
    sinon.assert.notCalled(apply);
    expect(seen.has(hash(manifest))).to.equal(true);
    await own.send();
    sinon.assert.calledOnce(sendToAll);
  });
});
