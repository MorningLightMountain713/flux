const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');

chai.use(chaiAsPromised);
const { expect } = chai;
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const appRecords = require('../../ZelBack/src/services/appDatabase/appRecords');
const { requireMongo } = require('./dbTestHelper');
const { loadSpecLibrary } = require('./fixtures/fluxSpec');
const { MongoNetworkTimeoutError } = require('mongodb');

const until = async (condition) => {
  for (let i = 0; i < 400; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await condition()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error('condition never held');
};

describe('tempMessageHold', () => {
  const message = (hash, extra = {}) => ({ hash, type: 'fluxappregister', ...extra });
  const payment = (hash) => ({
    hash, txid: `tx-${hash}`, height: 100, txIndex: 1, value: 1_000_000_000, blockTime: 1_751_628_800,
  });
  const messageRecords = () => dbHelper.databaseConnection().db(config.database.appsglobal.database)
    .collection(config.database.appsglobal.collections.appMessages);
  const frameOf = (data, signature = 's', networkPath = []) => ({
    version: 1, timestamp: 1, pubKey: 'key', signature, data, networkPath,
  });
  let store;
  let admit;
  let hold;
  let rows;
  let relay;

  const loadHold = () => proxyquire('../../ZelBack/src/services/appMessaging/tempMessageHold', {
    './messageStore': { storeAppTemporaryMessage: (...args) => store(...args) },
    './unpaidAdmission': { admitUnpaid: (...args) => admit(...args) },
  });

  before(async function () {
    await requireMongo.call(this);
    await loadSpecLibrary();
    hold = loadHold();
  });

  beforeEach(async () => {
    const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    rows = database.collection(config.database.appsglobal.collections.appsHeldMessages);
    await rows.deleteMany({});
    await rows.createIndex({ key: 1 }, { unique: true });
    capabilities.setForTests('appRegistryConsistent', false);
    store = sinon.stub().resolves(true);
    // an unpaid message is taken, untagged, unless a case says
    admit = sinon.stub().resolves({ fields: {} });
    relay = sinon.stub();
    await hold.start(relay);
  });

  afterEach(async () => {
    await hold.stop();
    capabilities.setForTests('appRegistryConsistent', false);
    sinon.restore();
  });

  it('checks nothing before the registry is ready', async () => {
    await hold.hold([{ message: message('a') }]);
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    sinon.assert.notCalled(store);
    expect(await rows.countDocuments({})).to.equal(1);
  });

  it('checks what it holds once the registry is ready, and removes it', async () => {
    await hold.hold([{ message: message('a') }, { message: message('b') }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(async () => await rows.countDocuments({}) === 0);
    expect(store.args.map(([m]) => m.hash).sort()).to.deep.equal(['a', 'b']);
  });

  it('keeps one row for every copy, so six peers sending one batch cost one check', async () => {
    const batch = ['a', 'b', 'c'].map((h) => ({ message: message(h) }));
    await Promise.all([1, 2, 3, 4, 5, 6].map(() => hold.hold(batch)));
    expect(await rows.countDocuments({})).to.equal(3);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(async () => await rows.countDocuments({}) === 0);
    sinon.assert.callCount(store, 3);
  });

  it('a forged copy arriving first does not stand in the way of the genuine one', async () => {
    await hold.hold([{ message: message('a', { signature: 'forged' }) }, { message: message('a', { signature: 'real' }) }]);
    expect(await rows.countDocuments({})).to.equal(2);
  });

  it('checks a message by the route it arrived on, with its frame', async () => {
    const frame = frameOf(message('a'));
    await hold.hold([{ message: frame.data, authenticated: true, relay: { message: frame, from: 'p' } }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(() => store.called);
    expect(store.firstCall.args[1]).to.deep.include({ furtherVerification: true, authenticated: true, frame });
  });

  it('hands over the frame around the message it checks, as a live frame carries it', async () => {
    const frame = frameOf(message('a'));
    await hold.hold([{ message: frame.data, relay: { message: frame, from: 'p' } }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(() => store.called);
    expect(store.firstCall.args[1].frame.data).to.equal(store.firstCall.args[0]);
  });

  it('gives the message back in the text it was signed over', async () => {
    const data = message('a', { zeta: 1, alpha: { yankee: [2, { beta: 3 }], bravo: null }, epoch: 1_793_960_000_000 });
    const frame = frameOf(JSON.parse(JSON.stringify(data)));
    await hold.hold([{ message: frame.data, relay: { message: frame, from: 'p' } }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(() => store.called);
    expect(JSON.stringify(store.firstCall.args[1].frame.data)).to.equal(JSON.stringify(data));
  });

  it('holds the message once', async () => {
    const frame = frameOf(message('a'));
    await hold.hold([{ message: frame.data, relay: { message: frame, from: 'p' } }]);
    const row = await rows.findOne({});
    expect(row.envelope).to.deep.equal({
      version: 1, timestamp: 1, pubKey: 'key', signature: 's',
    });
    expect(row).to.not.have.property('relay');
  });

  it('keeps nothing of a frame but what is signed and its path', async () => {
    const hop = [5, `${'a'.repeat(87)}=`];
    const frame = { ...frameOf(message('a'), 's', [hop]), padding: 'x'.repeat(1000) };
    await hold.hold([{ message: frame.data, relay: { message: frame, from: 'p' } }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(() => relay.called);
    const passedOn = relay.firstCall.args[0].message;
    expect(passedOn).to.not.have.property('padding');
    expect(passedOn.networkPath).to.deep.equal([hop]);
  });

  it('keeps no path that is not one', async () => {
    const frame = frameOf(message('a'), 's', [['not a hop']]);
    await hold.hold([{ message: frame.data, relay: { message: frame, from: 'p' } }]);
    expect((await rows.findOne({})).networkPath).to.deep.equal([]);
  });

  it('keeps the authenticated copy of a message an unauthenticated link sent first', async () => {
    const first = { message: frameOf(message('a'), 'first'), from: 'a' };
    const second = { message: frameOf(message('a'), 'second'), from: 'b' };
    await hold.hold([{ message: message('a'), authenticated: false, relay: first }]);
    await hold.hold([{ message: message('a'), authenticated: true, relay: second }]);
    expect(await rows.countDocuments({})).to.equal(1);
    const row = await rows.findOne({});
    expect(row.authenticated).to.equal(true);
    expect(row.envelope.signature).to.equal('second');
    expect(row.from).to.equal('b');
  });

  it('keeps what relays a message when an authenticated sync answer holds it too', async () => {
    const gossip = { message: frameOf(message('a'), 'gossip'), from: 'a' };
    await hold.hold([{ message: message('a'), authenticated: false, relay: gossip }]);
    await hold.hold([{ message: message('a'), authenticated: true }]);
    const row = await rows.findOne({});
    expect(row.authenticated).to.equal(true);
    expect(row.envelope.signature).to.equal('gossip');
    expect(row.from).to.equal('a');
  });

  it('does not lose the route of an authenticated copy to a later unauthenticated one', async () => {
    await hold.hold([{ message: message('a'), authenticated: true }]);
    await hold.hold([{ message: message('a'), authenticated: false }]);
    expect((await rows.findOne({})).authenticated).to.equal(true);
  });

  it('survives a restart of the module', async () => {
    await hold.hold([{ message: message('a') }]);
    const restarted = loadHold();
    await restarted.start(relay);
    expect(restarted.isEmpty()).to.equal(false);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(() => store.called);
  });

  it('is empty on a start with nothing held', () => {
    expect(hold.isEmpty()).to.equal(true);
  });

  it('tells every check\'s outcome, with the broadcast a gossiped copy arrived in and none for a synced one', async () => {
    store.withArgs(sinon.match({ hash: 'refused' })).rejects(new Error('Flux App already registered'));
    await hold.hold([
      { message: message('good'), relay: { message: frameOf(message('good')), from: 'p' } },
      { message: message('fromsync') },
      { message: message('refused'), relay: { message: frameOf(message('refused')), from: 'p' } },
    ]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(async () => await rows.countDocuments({}) === 0);
    sinon.assert.calledWith(relay, { message: frameOf(message('good')), from: 'p' }, true);
    sinon.assert.calledWith(relay, { message: frameOf(message('refused')), from: 'p' }, sinon.match.instanceOf(Error));
    sinon.assert.calledWith(relay, { message: null, from: null }, true);
    sinon.assert.calledThrice(relay);
  });

  it('relays nothing the store did not take as new', async () => {
    store.resolves(false);
    await hold.hold([{ message: message('known'), relay: { message: frameOf(message('known')), from: 'p' } }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(async () => await rows.countDocuments({}) === 0);
    sinon.assert.calledOnceWithExactly(relay, { message: frameOf(message('known')), from: 'p' }, false);
  });

  it('stops while the registry is rebuilt, and carries on when it opens', async () => {
    capabilities.setForTests('appRegistryConsistent', true);
    store.callsFake(async () => { capabilities.setForTests('appRegistryConsistent', false); return true; });
    await hold.hold([1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ message: message(`m${i}`) })));
    await until(() => store.callCount >= 1);
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    const whileClosed = store.callCount;
    expect(await rows.countDocuments({}), 'the drain ran on past the registry closing').to.be.above(0);
    store.resolves(true);
    store.callsFake(async () => true);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(async () => await rows.countDocuments({}) === 0);
    expect(store.callCount).to.be.above(whileClosed - 1);
  });

  it('resolves drained for what was held by then, whatever arrives after', async () => {
    let release;
    const stalled = new Promise((resolve) => { release = resolve; });
    store.callsFake(({ hash }) => (hash === 'last' ? stalled : Promise.resolve(true)));
    await hold.hold([{ message: message('first') }]);
    const waited = hold.drained();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    await hold.hold(['a', 'b', 'c', 'd', 'last'].map((h) => ({ message: message(h) })));
    capabilities.setForTests('appRegistryConsistent', true);
    await waited;
    expect(await rows.countDocuments({ 'message.hash': 'last' })).to.equal(1);
    release(true);
    await until(async () => await rows.countDocuments({}) === 0);
  });

  it('resolves drained with nothing held, registry or not', async () => {
    await hold.drained();
  });

  it('skips what is not a message', async () => {
    expect(await hold.hold([{ message: null }, { message: 'x' }, { message: {} }])).to.equal(0);
  });

  it('says a paid message with none stored cannot wait', async () => {
    await messageRecords().deleteMany({ hash: { $in: ['paid', 'stored'] } });
    await appRecords.messages().recordPayments([payment('paid'), payment('stored')]);
    await appRecords.messages().storeContents({
      hash: 'stored', type: 'fluxappregister', version: 1, appSpecifications: { name: 'Stored' }, timestamp: 1, signature: 's',
    });
    try {
      expect(await hold.isPaidAndMissing('paid')).to.equal(true);
      expect(await hold.isPaidAndMissing('stored')).to.equal(false);
      expect(await hold.isPaidAndMissing('unpaid')).to.equal(false);
    } finally {
      await messageRecords().deleteMany({ hash: { $in: ['paid', 'stored'] } });
    }
  });

  // Last: its retry timer outlives the test.
  it('keeps a row the database could not check, and removes one that failed its checks', async () => {
    store.withArgs(sinon.match({ hash: 'down' })).rejects(new MongoNetworkTimeoutError('timed out'));
    store.withArgs(sinon.match({ hash: 'bad' })).rejects(new Error('Invalid'));
    await hold.hold([{ message: message('down') }, { message: message('bad') }]);
    capabilities.setForTests('appRegistryConsistent', true);
    await until(async () => await rows.countDocuments({}) === 1);
    expect((await rows.findOne({})).message.hash).to.equal('down');
  });
  describe('admission as a message arrives', () => {
    const fresh = (hash, extra = {}) => message(hash, { timestamp: Date.now(), ...extra });
    const fields = { clientTag: 't'.repeat(64), originKey: '04entry', origin: { pubKey: '04entry' } };

    it('holds a taken message with the admission it was taken with, which its check uses', async () => {
      admit.resolves({ fields });

      await hold.hold([{ message: fresh('a'), authenticated: true }]);

      expect((await rows.findOne({})).admission).to.deep.equal(fields);
      capabilities.setForTests('appRegistryConsistent', true);
      await until(() => store.called);
      expect(store.firstCall.args[1].admitted).to.deep.equal(fields);
    });

    it('holds nothing of a message refused as it arrives', async () => {
      admit.resolves({ refused: 'its admitting operator already has 5 unpaid app messages pending' });

      expect(await hold.hold([{ message: fresh('a'), authenticated: true }])).to.equal(0);

      expect(await rows.countDocuments({})).to.equal(0);
    });

    it('lets a taken message\'s place go once its row is written, and not before', async () => {
      let heldWhenReleased = null;
      const release = sinon.stub().callsFake(async () => { heldWhenReleased = await rows.countDocuments({}); });
      admit.resolves({ fields, release });

      await hold.hold([{ message: fresh('a'), authenticated: true }]);
      await until(() => heldWhenReleased !== null);

      sinon.assert.calledOnce(release);
      expect(heldWhenReleased, 'rows when the place was let go').to.equal(1);
    });

    it('lets a taken message\'s place go when its row is not written', async () => {
      const release = sinon.stub();
      admit.resolves({ fields, release });
      sinon.stub(rows.constructor.prototype, 'bulkWrite').rejects(new MongoNetworkTimeoutError('timed out'));

      await expect(hold.hold([{ message: fresh('a'), authenticated: true }])).to.be.rejected;

      sinon.assert.calledOnce(release);
    });

    it('holds a paid message without admitting it', async () => {
      await appRecords.messages().recordPayment(payment('paidhash'));
      try {
        await hold.hold([{ message: fresh('paidhash'), authenticated: true }]);

        sinon.assert.notCalled(admit);
        expect((await rows.findOne({})).admission).to.equal(undefined);
      } finally {
        await messageRecords().deleteOne({ hash: 'paidhash' });
      }
    });

    it('holds nothing of an unpaid message past its hour, and does not admit it', async () => {
      expect(await hold.hold([{ message: message('a', { timestamp: Date.now() - 2 * 60 * 60 * 1000 }) }])).to.equal(0);

      sinon.assert.notCalled(admit);
      expect(await rows.countDocuments({})).to.equal(0);
    });

    it('admits each of a batch after the ones before it, so a batch is held to the allowance', async () => {
      let taken = 0;
      admit.callsFake(async () => {
        await new Promise((resolve) => { setImmediate(resolve); });
        taken += 1;
        return taken <= 2 ? { fields } : { refused: 'its admitting operator already has 2 unpaid app messages pending' };
      });

      await hold.hold(['a', 'b', 'c', 'd'].map((h) => ({ message: fresh(h), authenticated: true })));

      expect(await rows.countDocuments({})).to.equal(2);
    });

    describe('on an Arcane node', () => {
      let arcaneHold;

      before(() => {
        process.env.FLUXOS_PATH = '/dat/usr/lib/fluxos';
        arcaneHold = loadHold();
        delete process.env.FLUXOS_PATH;
      });

      it('holds nothing of a tagged message from an unauthenticated link, and does not admit it', async () => {
        await arcaneHold.start(relay);

        expect(await arcaneHold.hold([{ message: fresh('a', { clientTag: 't'.repeat(64) }), authenticated: false }])).to.equal(0);

        sinon.assert.notCalled(admit);
        expect(await rows.countDocuments({})).to.equal(0);
      });

      it('admits an untagged message from an unauthenticated link', async () => {
        await arcaneHold.start(relay);

        expect(await arcaneHold.hold([{ message: fresh('a'), authenticated: false }])).to.equal(1);

        sinon.assert.calledOnce(admit);
      });
    });
  });
});
