'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');

const ADDRESS = '10.0.0.1:16127';

describe('keptRemovals', () => {
  let keptRemovals;
  let ownAddressStub;
  let findStub;
  let updateOneStub;
  let removeStub;
  let broadcastStub;
  let canSendMessagesStub;
  let knownAddressStub;
  let hostedKeysStub;
  let logStub;

  beforeEach(() => {
    ownAddressStub = sinon.stub().resolves({ socketAddress: ADDRESS, movedFrom: null });
    findStub = sinon.stub().resolves([]);
    updateOneStub = sinon.stub().resolves();
    removeStub = sinon.stub().resolves();
    broadcastStub = sinon.stub().resolves();
    canSendMessagesStub = sinon.stub().returns(true);
    knownAddressStub = sinon.stub().returns(ADDRESS);
    hostedKeysStub = sinon.stub().resolves([]);
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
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
      '../fluxNetworkHelper': { getKnownLocalSocketAddress: knownAddressStub },
      '../appDatabase/appRecords': { hostedInstances: () => ({ keys: hostedKeysStub }) },
      '../appDatabase/ownAddressRepository': { read: ownAddressStub },
      '../appMessaging/messageStore': { APP_STATE_EVENT_TYPES: { APPRUNNING: 'apprunning' } },
      '../utils/appConstants': { globalAppStateEvents: 'appstateevents' },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // this node's own rows of the app, as the location store answers them
  const ownRows = (rows) => findStub.callsFake(async (database, collection) => (collection === 'appstateevents' ? rows : []));
  const keeps = () => updateOneStub.getCalls().filter((call) => call.args[1] === 'unannouncedRemovals').map((call) => call.args.slice(2));

  describe('sendRemoval', () => {
    it('sends the replica it names, and none for the loose instance', async () => {
      await keptRemovals.sendRemoval('app', 's1', ADDRESS);
      await keptRemovals.sendRemoval('app', null, ADDRESS);

      expect(broadcastStub.firstCall.args[0]).to.include({ type: 'fluxappremoved', version: 1, appName: 'app', ip: ADDRESS, replica: 's1' });
      expect(broadcastStub.secondCall.args[0]).to.include({ type: 'fluxappremoved', appName: 'app', ip: ADDRESS });
      expect(broadcastStub.secondCall.args[0]).to.not.have.property('replica');
    });
  });

  describe('keepRemoval', () => {
    it('is kept until this node\'s own row of the app expires', async () => {
      const expireAt = new Date(Date.now() + 600_000);
      ownRows([{ expireAt }]);

      await keptRemovals.keepRemoval('App', 's1', ADDRESS);

      sinon.assert.calledOnceWithMatch(findStub, { name: 'globalapps' }, 'appstateevents', { ip: { $in: [ADDRESS] }, type: 'apprunning', appNames: 'app' });
      expect(keeps()).to.deep.equal([[
        { appName: 'App', replica: 's1' },
        { $set: { appName: 'App', replica: 's1' }, $max: { expireAt } },
        { upsert: true },
      ]]);
    });

    it('finds its rows at the address a move took it from, and keeps the latest expiry', async () => {
      const MOVED_TO = '10.0.0.9:16127';
      const later = new Date(Date.now() + 900_000);
      ownAddressStub.resolves({ socketAddress: MOVED_TO, movedFrom: ADDRESS });
      knownAddressStub.returns(MOVED_TO);
      ownRows([{ expireAt: new Date(Date.now() + 600_000) }, { expireAt: later }]);

      await keptRemovals.keepRemoval('app', null, MOVED_TO);

      sinon.assert.calledOnceWithMatch(findStub, sinon.match.any, 'appstateevents', { ip: { $in: [MOVED_TO, ADDRESS] } });
      expect(keeps().map(([, update]) => update.$max.expireAt)).to.deep.equal([later]);
    });

    it('reads the rows at the address this node adopted, when it has none now', async () => {
      knownAddressStub.returns(null);
      ownRows([{ expireAt: new Date(Date.now() + 600_000) }]);

      await keptRemovals.keepRemoval('app', null, null);

      sinon.assert.calledWithMatch(findStub, sinon.match.any, 'appstateevents', { ip: { $in: [ADDRESS] } });
      expect(keeps()).to.have.length(1);
    });

    it('is not kept when no unexpired row of the app is left on this node to cancel', async () => {
      ownRows([{ expireAt: new Date(Date.now() - 1000) }]);

      await keptRemovals.keepRemoval('app', null, ADDRESS);

      // the canary: the rows of the app on this node were read
      sinon.assert.calledOnce(findStub);
      expect(keeps()).to.have.length(0);
    });

    it('is not kept when this node knows no address of its own', async () => {
      knownAddressStub.returns(null);
      ownAddressStub.resolves(null);

      await keptRemovals.keepRemoval('app', null, null);

      sinon.assert.notCalled(findStub);
      expect(keeps()).to.have.length(0);
    });

    it('logs a store it cannot write, and does not throw', async () => {
      ownRows([{ expireAt: new Date(Date.now() + 600_000) }]);
      updateOneStub.rejects(new Error('db down'));

      await keptRemovals.keepRemoval('app', null, ADDRESS);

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
        { appName: 'gone', replica: null },
        { appName: 'lapsed', replica: null },
        { appName: 'back', replica: 's1' },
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

    it('keeps the rest when one cannot be sent', async () => {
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
