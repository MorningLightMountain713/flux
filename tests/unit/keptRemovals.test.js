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
  let recordStub;
  let severalStub;

  beforeEach(() => {
    holdersStub = sinon.stub().resolves([]);
    ownKeyStub = sinon.stub().resolves(OWN_KEY);
    findStub = sinon.stub().resolves([]);
    updateOneStub = sinon.stub().resolves();
    removeStub = sinon.stub().resolves();
    broadcastStub = sinon.stub().callsFake(async (message) => ({ ...message, signature: 'sig' }));
    canSendMessagesStub = sinon.stub().returns(true);
    hostedKeysStub = sinon.stub().resolves([]);
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    recordStub = sinon.stub().resolves({ message: {}, send: sinon.stub().resolves() });
    severalStub = sinon.stub().returns(false);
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
      // signs, records here as a peer records it, then sends
      '../appMessaging/ownMessages': { announce: broadcastStub, record: recordStub },
      '../fluxNetworkHelper': { getFluxNodePublicKey: ownKeyStub },
      '../appDatabase/appRecords': { hostedInstances: () => ({ keys: hostedKeysStub }) },
      '../appDatabase/registryManager': { signedHoldersOf: holdersStub },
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
    // Exactly version 1: every node reads a removal by the app's name.
    it('sends the removal of an app as exactly version 1', async () => {
      await keptRemovals.sendRemoval('app', ADDRESS);

      expect(broadcastStub.firstCall.args[0]).to.deep.equal({
        type: 'fluxappremoved', version: 1, appName: 'app', ip: ADDRESS, broadcastedAt: broadcastStub.firstCall.args[0].broadcastedAt,
      });
    });

    // Removals asked while one is being sent wait for it and go out together.
    function askWhileSending() {
      let finishFirst;
      broadcastStub.onFirstCall().returns(new Promise((resolve) => { finishFirst = resolve; }));
      const sent = [keptRemovals.sendRemoval('first', ADDRESS)];
      sent.push(
        keptRemovals.sendRemoval('second', ADDRESS),
        keptRemovals.sendRemoval('third', ADDRESS),
        keptRemovals.sendRemoval('pinned', ADDRESS),
      );
      finishFirst();
      return Promise.all(sent);
    }

    it('sends the removals asked together in one message once the network reads several', async () => {
      severalStub.returns(true);

      await askWhileSending();

      expect(broadcastStub.getCalls().map((call) => call.args[0])).to.deep.equal([
        {
          type: 'fluxappremoved', version: 2, apps: ['first'], ip: ADDRESS, broadcastedAt: broadcastStub.firstCall.args[0].broadcastedAt,
        },
        {
          type: 'fluxappremoved', version: 2, apps: ['second', 'third', 'pinned'], ip: ADDRESS, broadcastedAt: broadcastStub.secondCall.args[0].broadcastedAt,
        },
      ]);
    });

    it('sends one message each until the network reads several', async () => {
      await askWhileSending();

      expect(broadcastStub.getCalls().map((call) => [call.args[0].version, call.args[0].appName])).to.deep.equal([
        [1, 'first'], [1, 'second'], [1, 'third'], [1, 'pinned'],
      ]);
    });

    it('says whether the removal was sent', async () => {
      expect(await keptRemovals.sendRemoval('app', ADDRESS)).to.equal(true);

      // this node cannot sign as itself: nothing recorded, nothing sent
      broadcastStub.resolves(null);
      expect(await keptRemovals.sendRemoval('app', ADDRESS)).to.equal(false);
    });

    it('says a removal whose message failed was not sent, and still sends the others of its turn', async () => {
      broadcastStub.withArgs(sinon.match({ appName: 'first' })).rejects(new Error('no peers'));

      const sent = await Promise.all([
        keptRemovals.sendRemoval('first', ADDRESS),
        keptRemovals.sendRemoval('second', ADDRESS),
      ]);

      expect(sent).to.deep.equal([false, true]);
      expect(broadcastStub.getCalls().map((call) => call.args[0].appName)).to.deep.equal(['first', 'second']);
    });
  });

  describe('recordUnannouncedRemoval', () => {
    it('records here, signed from this node\'s address, a removal it cannot send', async () => {
      await keptRemovals.recordUnannouncedRemoval('app', ADDRESS);

      sinon.assert.notCalled(broadcastStub);
      sinon.assert.calledOnce(recordStub);
      expect(recordStub.firstCall.args[0]).to.include({ type: 'fluxappremoved', version: 1, appName: 'app', ip: ADDRESS });
    });

    it('logs a removal it cannot record, and does not throw', async () => {
      recordStub.rejects(new Error('test: store refused'));

      await keptRemovals.recordUnannouncedRemoval('app', ADDRESS);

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

      // a removal names the app; the replicas still hosted are named by the next announcement
      expect(broadcastStub.getCalls().map((call) => [call.args[0].appName, call.args[0].ip]))
        .to.deep.equal([['gone', ADDRESS], ['sibling', ADDRESS]]);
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

    it('keeps every one this node cannot sign', async () => {
      findStub.resolves([
        { appName: 'first', replica: null, expireAt: future() },
        { appName: 'second', replica: null, expireAt: future() },
      ]);
      broadcastStub.resolves(null);

      await keptRemovals.announceKeptRemovals(ADDRESS);

      sinon.assert.notCalled(removeStub);
    });

    it('keeps every one when the send fails', async () => {
      findStub.resolves([
        { appName: 'first', replica: null, expireAt: future() },
        { appName: 'second', replica: null, expireAt: future() },
      ]);
      broadcastStub.rejects(new Error('no peers'));

      await keptRemovals.announceKeptRemovals(ADDRESS);

      sinon.assert.notCalled(removeStub);
    });

    it('sends the rest when one cannot be sent, and keeps only that one', async () => {
      findStub.resolves([
        { appName: 'first', replica: null, expireAt: future() },
        { appName: 'second', replica: null, expireAt: future() },
        { appName: 'third', replica: null, expireAt: future() },
      ]);
      broadcastStub.withArgs(sinon.match({ appName: 'second' })).rejects(new Error('no peers'));

      await keptRemovals.announceKeptRemovals(ADDRESS);

      expect(broadcastStub.getCalls().map((call) => call.args[0].appName)).to.deep.equal(['first', 'second', 'third']);
      expect(removeStub.getCalls().map((call) => call.args[2])).to.deep.equal([
        { appName: 'first', replica: null },
        { appName: 'third', replica: null },
      ]);
    });
  });
});
