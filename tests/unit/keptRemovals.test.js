'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');

const ADDRESS = '10.0.0.1:16127';
const OWN_KEY = '04own';

describe('keptRemovals', () => {
  let keptRemovals;
  let holdersStub;
  let ownKeyStub;
  let findStub;
  let updateOneStub;
  let removeStub;
  let broadcastStub;
  let canSendMessagesStub;
  let hostedKeysStub;
  let logStub;
  let storeStub;
  let signStub;
  let severalStub;

  beforeEach(() => {
    holdersStub = sinon.stub().resolves([]);
    ownKeyStub = sinon.stub().resolves(OWN_KEY);
    findStub = sinon.stub().resolves([]);
    updateOneStub = sinon.stub().resolves();
    removeStub = sinon.stub().resolves();
    broadcastStub = sinon.stub().resolves();
    canSendMessagesStub = sinon.stub().returns(true);
    hostedKeysStub = sinon.stub().resolves([]);
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    storeStub = sinon.stub().resolves({});
    severalStub = sinon.stub().returns(false);
    signStub = sinon.stub().callsFake(async (data) => JSON.stringify({
      version: 1, timestamp: 1, pubKey: OWN_KEY, signature: 'sig', data,
    }));
    keptRemovals = proxyquire('../../ZelBack/src/services/appLifecycle/keptRemovals', {
      config: asConfig({
        database: {
          local: { database: 'local', collections: { unannouncedRemovals: 'unannouncedRemovals' } },
          appsglobal: { database: 'globalapps' },
        },
      }),
      '../dbHelper': {
        databaseConnection: () => ({ db: (name) => ({ name }) }),
        findInDatabase: findStub,
        updateOneInDatabase: updateOneStub,
        removeDocumentsFromCollection: removeStub,
      },
      '../../lib/log': logStub,
      '../nodeConfirmationService': { canSendMessages: canSendMessagesStub },
      '../fluxCommunicationMessagesSender': { broadcastMessageToAll: broadcastStub },
      '../fluxNetworkHelper': { getFluxNodePublicKey: ownKeyStub },
      '../appDatabase/appRecords': { hostedInstances: () => ({ keys: hostedKeysStub }) },
      '../appDatabase/registryManager': { signedHoldersOf: holdersStub },
      '../appMessaging/messageStore': { storeAppStateEvent: storeStub, APP_STATE_EVENT_TYPES: { APPREMOVED: 'appremoved' } },
      '../utils/fluxBroadcastHelper': { serialiseAndSignFluxBroadcast: signStub },
      '../utils/appRemovedMessage': { namesSeveralApps: severalStub },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // the holders of the app by their signed word, this node among them when it announced it
  const holders = (list) => holdersStub.resolves(list);
  const keeps = () => updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals').map((call) => call.args.slice(2));

  describe('sendRemoval', () => {
    it('sends the replica it names, and none for the loose instance', async () => {
      await keptRemovals.sendRemoval('app', 's1', ADDRESS);
      await keptRemovals.sendRemoval('app', null, ADDRESS);

      expect(broadcastStub.firstCall.args[0]).to.include({ type: 'fluxappremoved', version: 1, appName: 'app', ip: ADDRESS, replica: 's1' });
      expect(broadcastStub.secondCall.args[0]).to.include({ type: 'fluxappremoved', appName: 'app', ip: ADDRESS });
      expect(broadcastStub.secondCall.args[0]).to.not.have.property('replica');
    });

    // As a peer records it on receipt: from then this node counts itself as not
    // running the app.
    it('records here the signed removal it sends', async () => {
      broadcastStub.callsFake(async (data) => ({
        version: 1, timestamp: 2, pubKey: OWN_KEY, signature: 'sig', data,
      }));

      await keptRemovals.sendRemoval('app', null, ADDRESS);

      sinon.assert.calledOnce(storeStub);
      const [type, { message, envelope }] = storeStub.firstCall.args;
      expect(type).to.equal('appremoved');
      expect(message).to.include({ type: 'fluxappremoved', appName: 'app', ip: ADDRESS });
      expect(envelope).to.deep.equal({
        version: 1, timestamp: 2, pubKey: OWN_KEY, signature: 'sig',
      });
    });

    it('records nothing when it could not sign the removal', async () => {
      broadcastStub.resolves(null);

      await keptRemovals.sendRemoval('app', null, ADDRESS);

      sinon.assert.notCalled(storeStub);
    });

    // Removals asked while one is being sent wait for it and go out together.
    function askWhileSending() {
      let finishFirst;
      broadcastStub.onFirstCall().returns(new Promise((resolve) => { finishFirst = resolve; }));
      const sent = [keptRemovals.sendRemoval('first', null, ADDRESS)];
      sent.push(
        keptRemovals.sendRemoval('second', null, ADDRESS),
        keptRemovals.sendRemoval('third', null, ADDRESS),
        keptRemovals.sendRemoval('pinned', 's1', ADDRESS),
      );
      finishFirst();
      return Promise.all(sent);
    }

    it('sends the loose removals asked together in one message once the network reads several', async () => {
      severalStub.returns(true);

      await askWhileSending();

      expect(broadcastStub.getCalls().map((call) => call.args[0])).to.deep.equal([
        {
          type: 'fluxappremoved', version: 2, apps: ['first'], ip: ADDRESS, broadcastedAt: broadcastStub.firstCall.args[0].broadcastedAt,
        },
        {
          type: 'fluxappremoved', version: 2, apps: ['second', 'third'], ip: ADDRESS, broadcastedAt: broadcastStub.secondCall.args[0].broadcastedAt,
        },
        {
          type: 'fluxappremoved', version: 1, appName: 'pinned', replica: 's1', ip: ADDRESS, broadcastedAt: broadcastStub.thirdCall.args[0].broadcastedAt,
        },
      ]);
    });

    it('sends one message each until the network reads several', async () => {
      await askWhileSending();

      expect(broadcastStub.getCalls().map((call) => [call.args[0].version, call.args[0].appName])).to.deep.equal([
        [1, 'first'], [1, 'second'], [1, 'third'], [1, 'pinned'],
      ]);
    });

    it('tells every removal of a turn whose send failed', async () => {
      broadcastStub.rejects(new Error('no peers'));

      const outcomes = await Promise.allSettled([
        keptRemovals.sendRemoval('first', null, ADDRESS),
        keptRemovals.sendRemoval('second', null, ADDRESS),
      ]);

      expect(outcomes.map((outcome) => outcome.status)).to.deep.equal(['rejected', 'rejected']);
    });
  });

  describe('recordUnannouncedRemoval', () => {
    it('records here, signed from this node\'s address, a removal it cannot send', async () => {
      await keptRemovals.recordUnannouncedRemoval('app', 's1', ADDRESS);

      sinon.assert.notCalled(broadcastStub);
      const [type, { message, envelope }] = storeStub.firstCall.args;
      expect(type).to.equal('appremoved');
      expect(message).to.include({ type: 'fluxappremoved', appName: 'app', ip: ADDRESS, replica: 's1' });
      expect(envelope).to.include({ pubKey: OWN_KEY, signature: 'sig' });
    });

    it('logs a removal it cannot record, and does not throw', async () => {
      storeStub.rejects(new Error('test: store refused'));

      await keptRemovals.recordUnannouncedRemoval('app', null, ADDRESS);

      sinon.assert.calledOnce(logStub.error);
    });
  });

  describe('keepRemoval', () => {
    it('is kept until this node\'s own row of the app expires', async () => {
      const expireAt = new Date(Date.now() + 600_000);
      holders([{ key: '04other', ip: '10.0.0.7:16127', expireAt: new Date(Date.now() + 900_000) }, { key: OWN_KEY, ip: ADDRESS, expireAt }]);

      await keptRemovals.keepRemoval('App', 's1');

      sinon.assert.calledOnceWithMatch(holdersStub, 'App', sinon.match.number);
      expect(keeps()).to.deep.equal([[
        { appName: 'App', replica: 's1' },
        { $set: { appName: 'App', replica: 's1' }, $max: { expireAt } },
        { upsert: true },
      ]]);
    });

    it('finds its row at whichever address it announced from', async () => {
      const expireAt = new Date(Date.now() + 600_000);
      holders([{ key: OWN_KEY, ip: '10.0.0.200:16127', expireAt }]);

      await keptRemovals.keepRemoval('app', null);

      expect(keeps().map(([, update]) => update.$max.expireAt)).to.deep.equal([expireAt]);
    });

    it('is not kept when no unexpired row of the app is left on this node to cancel', async () => {
      holders([{ key: OWN_KEY, ip: ADDRESS, expireAt: new Date(Date.now() - 1000) }]);

      await keptRemovals.keepRemoval('app', null);

      // the canary: the app's holders were read
      sinon.assert.calledOnce(holdersStub);
      expect(keeps()).to.have.length(0);
    });

    it('is not kept when only another node holds the app', async () => {
      holders([{ key: '04other', ip: ADDRESS, expireAt: new Date(Date.now() + 600_000) }]);

      await keptRemovals.keepRemoval('app', null);

      expect(keeps()).to.have.length(0);
    });

    it('is not kept when this node cannot read its own key', async () => {
      ownKeyStub.resolves(null);

      await keptRemovals.keepRemoval('app', null);

      sinon.assert.notCalled(holdersStub);
      expect(keeps()).to.have.length(0);
    });

    it('logs a store it cannot write, and does not throw', async () => {
      holders([{ key: OWN_KEY, ip: ADDRESS, expireAt: new Date(Date.now() + 600_000) }]);
      updateOneStub.rejects(new Error('db down'));

      await keptRemovals.keepRemoval('app', null);

      sinon.assert.calledOnce(logStub.error);
    });
  });

  describe('announceKeptRemovals', () => {
    const future = () => new Date(Date.now() + 600_000);

    it('sends each from this node\'s address now, and forgets every one, the expired and the hosted again unsent', async () => {
      findStub.resolves([
        { appName: 'gone', replica: null, expireAt: future() },
        { appName: 'lapsed', replica: null, expireAt: new Date(Date.now() - 1000) },
        { appName: 'back', replica: 's1', expireAt: future() },
        { appName: 'sibling', replica: 's1', expireAt: future() },
      ]);
      hostedKeysStub.callsFake(async (name) => ({
        back: [{ name, replica: 's1' }],
        sibling: [{ name, replica: 's2' }],
      }[name] ?? []));

      await keptRemovals.announceKeptRemovals(ADDRESS);

      expect(broadcastStub.getCalls().map((call) => [call.args[0].appName, call.args[0].replica ?? null, call.args[0].ip]))
        .to.deep.equal([['gone', null, ADDRESS], ['sibling', 's1', ADDRESS]]);
      expect(removeStub.getCalls().map((call) => call.args[2])).to.deep.equal([
        { appName: 'lapsed', replica: null },
        { appName: 'back', replica: 's1' },
        { appName: 'gone', replica: null },
        { appName: 'sibling', replica: 's1' },
      ]);
    });

    it('forgets the loose instance\'s removal unsent while any instance of the app is hosted again', async () => {
      findStub.resolves([{ appName: 'app', replica: null, expireAt: future() }]);
      hostedKeysStub.resolves([{ name: 'app', replica: 's2' }]);

      await keptRemovals.announceKeptRemovals(ADDRESS);

      sinon.assert.notCalled(broadcastStub);
      sinon.assert.calledOnce(removeStub);
    });

    it('sends and forgets nothing while peers would not accept this node\'s messages', async () => {
      findStub.resolves([{ appName: 'gone', replica: null, expireAt: future() }]);
      canSendMessagesStub.returns(false);

      await keptRemovals.announceKeptRemovals(ADDRESS);

      sinon.assert.notCalled(findStub);
      sinon.assert.notCalled(broadcastStub);
      sinon.assert.notCalled(removeStub);
    });

    it('sends and forgets nothing without an address', async () => {
      findStub.resolves([{ appName: 'gone', replica: null, expireAt: future() }]);

      await keptRemovals.announceKeptRemovals(null);

      sinon.assert.notCalled(broadcastStub);
      sinon.assert.notCalled(removeStub);
    });

    it('keeps every one when the send fails', async () => {
      findStub.resolves([
        { appName: 'first', replica: null, expireAt: future() },
        { appName: 'second', replica: null, expireAt: future() },
      ]);
      broadcastStub.rejects(new Error('no peers'));

      const outcome = await keptRemovals.announceKeptRemovals(ADDRESS).then(() => null, (error) => error);

      expect(outcome?.message).to.equal('no peers');
      sinon.assert.notCalled(removeStub);
    });
  });
});
