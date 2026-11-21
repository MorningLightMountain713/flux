'use strict';

const { expect } = require('chai');
const sinon = require('sinon');

const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const nodeConfirmationService = require('../../ZelBack/src/services/nodeConfirmationService');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const grantClient = require('../../ZelBack/src/services/quorumGrant/grantClient');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const grantPeerController = require('../../ZelBack/src/services/quorumGrant/grantPeerController');
const routeTable = require('../../ZelBack/src/routeTableV1');
const mastershipGrantGate = require('../../ZelBack/src/services/appLifecycle/mastershipGrantGate');

// The witness and relay gauntlets. What they answer is grantClient's and has
// its own suite; what gets THROUGH to them is this one's.

const CALLER_HOST = '10.2.0.1';
const SELF_TXHASH = 'a'.repeat(64);
const SELF_HOST = '203.0.113.5';

function fixtureFleet() {
  return [
    {
      txhash: '1'.repeat(64), outidx: 0, pubkey: 'owner-1', ip: `${CALLER_HOST}:16127`,
    },
    {
      txhash: SELF_TXHASH, outidx: 0, pubkey: 'owner-self', ip: `${SELF_HOST}:16127`,
    },
  ];
}

function fakeReq(body, host = CALLER_HOST) {
  return { inputs: { body }, socket: { remoteAddress: `::ffff:${host}` } };
}

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.body = payload;
    return res;
  };
  return res;
}

describe('quorumGrant grantPeerController', () => {
  beforeEach(() => {
    grantPeerController.reset();
    sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').resolves(fixtureFleet());
    sinon.stub(nodeConfirmationService, 'ownCollateral').resolves({
      txhash: SELF_TXHASH, txindex: 0,
    });
    sinon.stub(registryManager, 'appLocationOf').resolves([{ ip: `${SELF_HOST}:16127` }]);
    sinon.stub(grantClient, 'witnessAnswer').resolves({
      holding: false, acquiring: false, quorumReachable: true,
    });
    sinon.stub(grantClient, 'carryAsk').resolves({ replies: [{ member: 'x:0', reply: { ok: true } }] });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('witness', () => {
    it('answers a listed caller from the live client state', async () => {
      const res = fakeRes();
      await grantPeerController.witness(fakeReq({ key: 'myapp/master' }), res);
      expect(res.statusCode).to.equal(200);
      expect(res.body.data.quorumReachable).to.equal(true);
      expect(grantClient.witnessAnswer.calledOnceWith('myapp/master')).to.equal(true);
    });

    it('carries how long until this node may pursue the key, as its own gate decides it', async () => {
      sinon.stub(mastershipGrantGate, 'pursuitWaitMs').resolves(7000);
      const res = fakeRes();
      await grantPeerController.witness(fakeReq({ key: 'myapp/master' }), res);
      expect(res.body.data.pursueInMs).to.equal(7000);
      expect(mastershipGrantGate.pursuitWaitMs.calledOnceWith('myapp/master')).to.equal(true);
    });

    it('refuses malformed keys and unlisted callers', async () => {
      const badKey = fakeRes();
      await grantPeerController.witness(fakeReq({ key: 'nope' }), badKey);
      expect(badKey.statusCode).to.equal(400);

      const stranger = fakeRes();
      await grantPeerController.witness(fakeReq({ key: 'myapp/master' }, '198.51.100.9'), stranger);
      expect(stranger.statusCode).to.equal(403);
      expect(grantClient.witnessAnswer.called).to.equal(false);
    });
  });

  describe('relay', () => {
    function relayBody(overrides = {}) {
      return {
        type: 'renew',
        ask: { key: 'myapp/master', mode: 'held', epoch: 2 },
        signature: 'c2ln',
        ...overrides,
      };
    }

    it('carries a well-formed ask for an app this node holds', async () => {
      const res = fakeRes();
      await grantPeerController.relay(fakeReq(relayBody()), res);
      expect(res.statusCode).to.equal(200);
      expect(res.body.data.replies).to.have.length(1);
      expect(grantClient.carryAsk.calledOnce).to.equal(true);
      const [type, ask, signature] = grantClient.carryAsk.firstCall.args;
      expect(type).to.equal('renew');
      expect(ask.key).to.equal('myapp/master');
      expect(signature).to.equal('c2ln');
    });

    it('is routed with type, the ask object and signature required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'quorumGrant/grantPeerController#relay');
      expect(route.body).to.deep.equal({ type: 'string', ask: 'object', signature: 'string' });
    });

    it('refuses unknown types and malformed keys', async () => {
      const cases = [
        relayBody({ type: 'forward' }),
        relayBody({ ask: { key: 'no-role' } }),
      ];
      const codes = await Promise.all(cases.map(async (body) => {
        const res = fakeRes();
        await grantPeerController.relay(fakeReq(body), res);
        return res.statusCode;
      }));
      expect(codes).to.deep.equal([400, 400]);
      expect(grantClient.carryAsk.called).to.equal(false);
    });

    it('refuses to carry for an app this node does not hold — no open proxy', async () => {
      registryManager.appLocationOf.resolves([{ ip: '10.50.0.1:16127' }]);
      const res = fakeRes();
      await grantPeerController.relay(fakeReq(relayBody()), res);
      expect(res.statusCode).to.equal(403);
      expect(res.body.data.message).to.contain('holder');
      expect(grantClient.carryAsk.called).to.equal(false);
    });

    it('refuses unlisted callers before touching anything', async () => {
      const res = fakeRes();
      await grantPeerController.relay(fakeReq(relayBody(), '198.51.100.9'), res);
      expect(res.statusCode).to.equal(403);
    });
  });

  describe('teach - the courier\'s delivery of a re-roll record', () => {
    const RECORD = {
      type: 'fluxgrantgeneration',
      version: 1,
      ip: '10.1.0.1:16127',
      identity: 'myapp',
      role: 'master',
      generation: 2,
      height: 90,
      at: 1_750_000_000_000,
      ownedFrom: 10,
      signature: 'ownersig',
      broadcastedAt: 1_750_000_000_500,
    };

    beforeEach(() => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'getGrantGenerationRecord').resolves({ data: { generation: 2 } });
    });

    it('stores a well-formed record on the broadcast path and answers the generation now held, and that it was news', async () => {
      messageStore.getGrantGenerationRecord.onFirstCall().resolves(null);
      const res = fakeRes();
      await grantPeerController.teach(fakeReq({ record: RECORD }), res);
      expect(res.statusCode).to.equal(200);
      expect(res.body.data).to.deep.equal({
        identity: 'myapp', role: 'master', generation: 2, learned: true,
      });
      expect(messageStore.storeAppStateEvent.calledOnce).to.equal(true);
      expect(messageStore.storeAppStateEvent.firstCall.args).to.deep.equal([
        messageStore.APP_STATE_EVENT_TYPES.GRANTGENERATION, { message: RECORD, envelope: null },
      ]);
    });

    it('a record the node already held is stored again and answered as not news', async () => {
      const res = fakeRes();
      await grantPeerController.teach(fakeReq({ record: RECORD }), res);
      expect(res.statusCode).to.equal(200);
      expect(res.body.data).to.deep.equal({
        identity: 'myapp', role: 'master', generation: 2, learned: false,
      });
      expect(messageStore.storeAppStateEvent.calledOnce).to.equal(true);
    });

    it('a record the store dropped answers the generation that still stands - the courier reads that as undelivered', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: { generation: 1 } });
      const res = fakeRes();
      await grantPeerController.teach(fakeReq({ record: RECORD }), res);
      expect(res.statusCode).to.equal(200);
      expect(res.body.data.generation).to.equal(1);
      expect(res.body.data.learned).to.equal(false);
    });

    it('is routed with the record object required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'quorumGrant/grantPeerController#teach');
      expect(route.body).to.deep.equal({ record: 'object' });
    });

    it('refuses a malformed record before touching the store', async () => {
      const cases = [
        { record: { ...RECORD, signature: undefined } },
        { record: { ...RECORD, generation: 0 } },
        { record: { ...RECORD, broadcastedAt: 'now' } },
      ];
      const codes = await Promise.all(cases.map(async (body) => {
        const res = fakeRes();
        await grantPeerController.teach(fakeReq(body), res);
        return res.statusCode;
      }));
      expect(codes).to.deep.equal([400, 400, 400]);
      expect(messageStore.storeAppStateEvent.called).to.equal(false);
    });

    it('refuses an unlisted caller before touching the store', async () => {
      const res = fakeRes();
      await grantPeerController.teach(fakeReq({ record: RECORD }, '198.51.100.9'), res);
      expect(res.statusCode).to.equal(403);
      expect(messageStore.storeAppStateEvent.called).to.equal(false);
    });
  });

  describe('the peer ceiling', () => {
    it('cuts a flooding peer off within the window', async () => {
      const malformed = { key: 'nope' };
      const burst = Array.from({ length: 600 }, () => grantPeerController.witness(fakeReq(malformed), fakeRes()));
      await Promise.all(burst);
      const overflow = fakeRes();
      await grantPeerController.witness(fakeReq(malformed), overflow);
      expect(overflow.statusCode).to.equal(429);
    });
  });
});
