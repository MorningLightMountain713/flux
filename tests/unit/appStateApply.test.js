'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('appStateApply', () => {
  let appStateApply;
  let store;
  let logStub;

  const envelope = {
    version: 1, timestamp: 2, pubKey: '04node', signature: 'sig',
  };
  const signed = (data) => ({ ...envelope, data });

  beforeEach(() => {
    store = {
      APP_STATE_EVENT_TYPES: { APPRUNNING: 'apprunning', APPREMOVED: 'appremoved', IPCHANGED: 'ipchanged' },
      storeAppStateEvent: sinon.stub().resolves({ isNewer: true }),
      releaseInstallingClaims: sinon.stub().resolves(),
      storeAppInstallingMessage: sinon.stub().resolves(true),
      storeSignedAppInstallingBroadcast: sinon.stub().resolves(),
      storeAppInstallingErrorMessage: sinon.stub().resolves(true),
      storeSignedAppInstallingErrorBroadcast: sinon.stub().resolves(),
      storeIPChangedMessage: sinon.stub().resolves(true),
      storeAppRemovedMessage: sinon.stub().resolves(true),
    };
    logStub = { warn: sinon.stub() };
    appStateApply = proxyquire('../../ZelBack/src/services/appMessaging/appStateApply', {
      './messageStore': store,
      '../../lib/log': logStub,
    });
  });

  it('records a running announcement on the event log, by its announcer, and releases its sender\'s claims', async () => {
    const message = signed({ type: 'fluxapprunning', version: 2, ip: '10.0.0.2:16127', apps: [] });

    expect(await appStateApply.apply(message, { announcer: '10.0.0.3:16127' })).to.deep.equal({ isNewer: true });

    sinon.assert.calledOnceWithExactly(store.storeAppStateEvent, 'apprunning', { signedBroadcast: message, announcer: '10.0.0.3:16127' });
    sinon.assert.calledOnceWithExactly(store.releaseInstallingClaims, message.data);
  });

  it('says so, and goes on, when the claims cannot be released', async () => {
    store.releaseInstallingClaims.resolves(new Error('store down'));

    expect(await appStateApply.apply(signed({ type: 'fluxapprunning', version: 2, ip: '10.0.0.2:16127', apps: [] }))).to.deep.equal({ isNewer: true });

    sinon.assert.calledOnce(logStub.warn);
  });

  it('stores an installing claim and the signed claim served to syncing peers', async () => {
    const message = signed({ type: 'fluxappinstalling', version: 2, name: 'app' });

    expect(await appStateApply.apply(message)).to.equal(true);

    sinon.assert.calledOnceWithExactly(store.storeAppInstallingMessage, message.data);
    sinon.assert.calledOnceWithExactly(store.storeSignedAppInstallingBroadcast, message);
  });

  it('stores an install error and its signed copy', async () => {
    const message = signed({ type: 'fluxappinstallingerror', version: 1, name: 'app' });

    expect(await appStateApply.apply(message)).to.equal(true);

    sinon.assert.calledOnceWithExactly(store.storeAppInstallingErrorMessage, message.data);
    sinon.assert.calledOnceWithExactly(store.storeSignedAppInstallingErrorBroadcast, message);
  });

  ['fluxappremoved', 'fluxipchanged'].forEach((type) => {
    it(`records ${type} on the event log under its envelope and answers what the table made of it`, async () => {
      const table = type === 'fluxappremoved' ? store.storeAppRemovedMessage : store.storeIPChangedMessage;
      table.resolves(false);
      const message = signed({ type, version: 1 });

      expect(await appStateApply.apply(message)).to.equal(false);

      sinon.assert.calledOnceWithExactly(store.storeAppStateEvent, type === 'fluxappremoved' ? 'appremoved' : 'ipchanged', { message: message.data, envelope });
      sinon.assert.calledOnceWithExactly(table, message.data);
    });
  });

  it('changes nothing here for a type with no step', async () => {
    expect(await appStateApply.apply(signed({ type: 'fluxnodesigterm', version: 1 }))).to.equal(undefined);

    Object.values(store).filter((value) => typeof value === 'function').forEach((stub) => sinon.assert.notCalled(stub));
  });
});
