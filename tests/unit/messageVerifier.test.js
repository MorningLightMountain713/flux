'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { expect } = require('chai');
const express = require('express');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const domain = require('./fixtures/appDomain');
const { asConfig } = require('./fixtures/config');
const routeTable = require('../../ZelBack/src/routeTableV1');

// Shared stubs used by every proxyquire call
function makeBaseStubs(overrides = {}) {
  const dbStub = {
    databaseConnection: sinon.stub().returns({ db: sinon.stub().returns('database') }),
    findOneInDatabase: sinon.stub().resolves(null),
    findInDatabase: sinon.stub().resolves([]),
    updateOneInDatabase: sinon.stub().resolves(),
    insertOneToDatabase: sinon.stub().resolves(),
  };

  const logStub = {
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
    debug: sinon.stub(),
  };

  const messageHelperStub = {
    createDataMessage: (data) => ({ status: 'success', data }),
    createSuccessMessage: (msg) => ({ status: 'success', data: { message: msg } }),
    createErrorMessage: (msg) => ({ status: 'error', data: { message: msg } }),
    errUnauthorizedMessage: () => ({ status: 'error', data: { code: 401, message: 'Unauthorized. Access denied.' } }),
  };

  const broadcastStub = {
    broadcastMessageToAll: sinon.stub().resolves(),
    broadcastMessageToRandomPeer: sinon.stub().resolves(),
  };

  // The five questions every regime answers. A regime reaches the daemon, the
  // database and the network, so each generation's implementation is a double —
  // but which one answers is NOT. That dispatch is pure, it routes on the spec's
  // own declared pricingModel, and it refuses to fall back when a model has no
  // implementation. Stubbing regimeFor away would test none of it.
  const regimeSurface = () => ({
    onChainDisplayPrice: sinon.stub().resolves(1),
    fiatAndFluxDisplayPrice: sinon.stub().resolves({ usd: 1, flux: 1, fluxDiscount: 0 }),
    registrationFee: sinon.stub().resolves(100_000_000n),
    supersededMessage: sinon.stub().resolves(null),
    termCost: sinon.stub().resolves({ oldScaledPriceMicrodollars: 0, oldMetered: new Map() }),
    updateFee: sinon.stub().resolves(100_000_000n),
  });
  // chainFloor, the model a v8 spec declares
  const legacyRegime = regimeSurface();
  // unified, the model a v9 spec declares
  const v9Regime = regimeSurface();
  const pricingRegime = proxyquire('../../ZelBack/src/services/pricing/pricingRegime', {
    './legacyPricingRegime': legacyRegime,
    './v9PricingRegime': v9Regime,
  });

  const stubs = {
    config: asConfig({
      database: {
        url: 'mongodb://localhost:27017',
        daemon: { database: 'daemondb', collections: { appsHashes: 'appsHashes' } },
        appsglobal: {
          database: 'globalapps',
          collections: {
            appsMessages: 'appsMessages',
            appsTemporaryMessages: 'appsTempMessages',
          },
        },
      },
      fluxapps: {
        minHashSyncPeers: 12,
      },
    }),
    '../dbHelper': dbStub,
    '../../lib/log': logStub,
    '../messageHelper': messageHelperStub,
    '../verificationHelper': {
      verifyPrivilege: sinon.stub().resolves(true),
    },
    '../generalService': {
      checkSynced: sinon.stub().resolves(true),
    },
    '../fluxCommunicationMessagesSender': broadcastStub,
    '../serviceHelper': {
      delay: sinon.stub().resolves(),
    },
    '../daemonService/daemonStatus': {
      daemonSyncState: sinon.stub().returns({ height: 2_000_000, synced: true }),
    },
    '../daemonService/daemonServiceBlockchainRpcs': {
      getBlock: sinon.stub().resolves({ status: 'success', data: { time: 1_750_000_000 } }),
    },
    // The real dispatcher, over doubled regimes.
    '../pricing/pricingRegime': pricingRegime,
    // specLibs and specCutover are NOT stubbed. They are pure domain code — no
    // database, no network, no filesystem — so a double buys nothing and can
    // drift from the classes it stands in for. Sealed specs are the one part of
    // specCutover that reaches outside; a test covering those stubs it there.
    '../appDatabase/appsRepository': {
      getPermanentMessage: sinon.stub().resolves(null),
      getTempMessage: sinon.stub().resolves(null),
      storePermanentMessage: sinon.stub().resolves(),
      confirmIngressAttestations: sinon.stub().resolves(),
      getPreviousPermanentMessage: sinon.stub().resolves(null),
      listAppMessagesByName: sinon.stub().resolves([]),
    },
    './appEventVerifier': {
      authorize: sinon.stub().resolves(),
    },
    '../utils/appConstants': {
      scannedHeightCollection: 'scannedHeight',
    },
    '../invalidMessages': {
      invalidMessages: [],
    },
    '../fluxNetworkHelper': {
      getNumberOfPeers: sinon.stub().returns(20),
    },
  };

  // The real store, over a database where every hash asked about has this
  // payment record, writing through appsRepository.storePermanentMessage so a
  // test reads what reached storage there. Loaded per call, so it sees the
  // stubs a test changed after this function returned.
  const chain = {
    paid: true, txid: 'txid', height: 2_000_000, value: 200_000_000, blockTime: null,
  };
  // The app messages: the pool and the confirmed records a test seeds, each
  // answering the form the routes serve; every hash asked about is paid as
  // `chain` says, and contents stored go to the repository's sink.
  const messages = {
    pooled: [],
    confirmed: [],
    held: new Set(),
    pool: sinon.stub().callsFake(async () => messages.pooled),
    byHash: sinon.stub().callsFake(async (hash) => [...messages.pooled, ...messages.confirmed].find((r) => r.hash === hash) ?? null),
    confirmedFind: sinon.stub().callsFake(async () => messages.confirmed),
    byHashes: sinon.stub().callsFake(async (hashes) => hashes.filter((hash) => messages.held.has(hash)).map((hash) => ({ hash, isHeld: true }))),
    payments: sinon.stub().callsFake(async (hashes) => new Map(chain.paid ? hashes.map((hash) => [hash, { hash, ...chain }]) : [])),
    setBlockTime: sinon.stub().resolves(),
    storeContentsMany: sinon.stub().callsFake(async (list) => {
      for (const contents of list) {
        // eslint-disable-next-line no-await-in-loop
        await stubs['../appDatabase/appsRepository'].storePermanentMessage(contents);
        messages.held.add(contents.hash);
      }
      return { stored: list.map((contents) => contents.hash), alreadyStored: [] };
    }),
  };
  stubs['../appDatabase/appRecords'] = { messages: () => messages };
  const store = () => proxyquire('../../ZelBack/src/services/appMessaging/confirmedMessageStore', {
    config: stubs.config,
    '../../lib/log': logStub,
    '../serviceHelper': stubs['../serviceHelper'],
    '../daemonService/daemonServiceBlockchainRpcs': stubs['../daemonService/daemonServiceBlockchainRpcs'],
    './appEventVerifier': { verifyAttestation: async () => true },
    '../appDatabase/appRecords': { messages: () => messages },
  });
  stubs['./confirmedMessageStore'] = {
    storeConfirmedMessages: (...args) => store().storeConfirmedMessages(...args),
    confirmedEvent: (...args) => store().confirmedEvent(...args),
    notifyStored: sinon.stub(),
    // The payment record every hash has; a test sets the facts it depends on.
    chain,
  };

  // Apply overrides
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === 'object' && value !== null && !Array.isArray(value) && stubs[key]) {
      stubs[key] = { ...stubs[key], ...value };
    } else {
      stubs[key] = value;
    }
  }

  return {
    stubs, dbStub, logStub, messageHelperStub, broadcastStub, legacyRegime, v9Regime, chain, messages,
  };
}

// A pool record or a confirmed record as the routes read it.
const pooledRecord = (doc) => ({
  hash: doc.hash, isHeld: true, isPaid: false, temporaryForm: () => doc,
});
const confirmedRecord = (doc) => ({
  hash: doc.hash, isHeld: true, isPaid: true, permanentForm: () => doc,
});

describe('messageVerifier tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('requestAppMessage', () => {
    it('should broadcast a fluxapprequest message with the given hash', async () => {
      const { stubs, broadcastStub } = makeBaseStubs();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      await mv.requestAppMessage('abc123');

      expect(broadcastStub.broadcastMessageToAll.calledOnce).to.be.true;
      const msg = broadcastStub.broadcastMessageToAll.firstCall.args[0];
      expect(msg).to.deep.equal({ type: 'fluxapprequest', version: 1, hash: 'abc123' });
    });
  });

  describe('requestAppsMessage', () => {
    it('asks one random held peer, whichever direction label it carries', async () => {
      const { stubs, broadcastStub } = makeBaseStubs();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const apps = [{ hash: 'h1' }, { hash: 'h2' }];
      await mv.requestAppsMessage(apps);

      expect(broadcastStub.broadcastMessageToRandomPeer.calledOnce).to.be.true;
      const msg = broadcastStub.broadcastMessageToRandomPeer.firstCall.args[0];
      expect(msg.type).to.equal('fluxapprequest');
      expect(msg.version).to.equal(2);
      expect(msg.hashes).to.deep.equal(['h1', 'h2']);
    });
  });

  describe('requestAppMessageAPI', () => {
    it('should return unauthorized when privilege check fails', async () => {
      const { stubs } = makeBaseStubs({
        '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(false) },
      });
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const res = { json: sinon.stub() };
      await mv.requestAppMessageAPI({ inputs: {} }, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('error');
      expect(res.json.firstCall.args[0].data.code).to.equal(401);
    });

    it('is routed with hash required', () => {
      const route = routeTable.find((entry) => entry.handler === 'appMessaging/messageVerifier#requestAppMessageAPI');
      expect(route.inputs).to.deep.equal({ hash: 'string' });
    });

    it('should broadcast and return success when a hash is given', async () => {
      const { stubs, broadcastStub } = makeBaseStubs();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const res = { json: sinon.stub() };
      await mv.requestAppMessageAPI({ inputs: { hash: 'myhash' } }, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(broadcastStub.broadcastMessageToAll.calledOnce).to.be.true;
    });

  });

  describe('appHashHasMessage', () => {
  });

  describe('appHashHasMessageNotFound', () => {
  });

  describe('getAppsTemporaryMessages', () => {
    it('should return all temporary messages when no hash filter', async () => {
      const tempMsgs = [{ hash: 'h1' }, { hash: 'h2' }];
      const { stubs, messages } = makeBaseStubs();
      messages.pooled.push(...tempMsgs.map(pooledRecord));
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);
      const res = { json: sinon.stub() };
      await mv.getAppsTemporaryMessages({ inputs: {} }, res);
      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data).to.deep.equal(tempMsgs);
    });
    it('should filter by hash when one is given', async () => {
      const { stubs, messages } = makeBaseStubs();
      messages.pooled.push(pooledRecord({ hash: 'xyz' }), pooledRecord({ hash: 'other' }));
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);
      const res = { json: sinon.stub() };
      await mv.getAppsTemporaryMessages({ inputs: { hash: 'xyz' } }, res);
      expect(res.json.firstCall.args[0].data).to.deep.equal([{ hash: 'xyz' }]);
    });
    it('should return error on database failure', async () => {
      const { stubs, messages } = makeBaseStubs();
      messages.pool.rejects(new Error('DB error'));
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const res = { json: sinon.stub() };
      await mv.getAppsTemporaryMessages({ inputs: {} }, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });

  describe('getAppsPermanentMessages', () => {
    it('should return all permanent messages when no filters', async () => {
      const permMsgs = [{ hash: 'p1' }];
      const { stubs, messages } = makeBaseStubs();
      messages.confirmed.push(...permMsgs.map(confirmedRecord));
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);
      const res = { json: sinon.stub(), setTimeout: sinon.stub() };
      await mv.getAppsPermanentMessages({ inputs: {} }, res);
      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data).to.deep.equal(permMsgs);
    });
    it('should filter by hash, owner, and appname', async () => {
      const { stubs, messages } = makeBaseStubs();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);
      const res = { json: sinon.stub(), setTimeout: sinon.stub() };
      await mv.getAppsPermanentMessages({
        inputs: { hash: 'h1', owner: 'o1', appname: 'a1' },
      }, res);
      sinon.assert.calledOnceWithExactly(messages.confirmedFind, { hash: 'h1', owner: 'o1', name: 'a1' });
    });
    it('is routed with hash, owner and appname optional', () => {
      const route = routeTable.find((entry) => entry.handler === 'appMessaging/messageVerifier#getAppsPermanentMessages');
      expect(route.inputs).to.deep.equal({ hash: 'string?', owner: 'string?', appname: 'string?' });
    });

    it('should return error on database failure', async () => {
      const { stubs, messages } = makeBaseStubs();
      messages.confirmedFind.rejects(new Error('DB failure'));
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const res = { json: sinon.stub() };
      await mv.getAppsPermanentMessages({ inputs: {} }, res);

      expect(res.json.calledOnce).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });

  describe('getAppsPermanentMessages, to a reader that takes nothing', () => {
    // Served on a Unix socket: a stream socket there buffers what its sender's socket buffer
    // holds (net.core.wmem_default, 208 KiB unless a host raises it), whatever the host's TCP
    // tuning, so 40 MB of answer is more than it holds and a reader that stops reading leaves
    // the server waiting for it.
    const PADDING = 'x'.repeat(10 * 1024);
    const ANSWER_MESSAGES = 4000;
    const answer = Array.from({ length: ANSWER_MESSAGES }, (_, i) => ({ hash: `h${i}`, padding: PADDING }));
    let server;
    let socketPath;
    let served = 0;

    afterEach(async () => {
      if (!server) return;
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
      server = null;
      fs.rmSync(socketPath, { force: true });
    });

    /**
     * Serves the route with the given reader limit. The route's read of the confirmed messages
     * returns `messages` when the test calls `readMessages`. `handled` resolves once the route
     * has asked for the messages, with its response (res.setTimeout and res.json spied), `done`
     * (the route's promise) and `closed` (the response's close). With `armIdleLimit` false,
     * res.setTimeout is recorded and not armed.
     */
    async function serveAnswer(readerIdleMs, { armIdleLimit = true, messages = answer } = {}) {
      let readMessages;
      const messagesRead = new Promise((resolve) => { readMessages = () => resolve(messages.map(confirmedRecord)); });
      const base = makeBaseStubs();
      base.stubs.config.fluxapps.messageReaderIdleMs = readerIdleMs;
      base.messages.confirmedFind = sinon.stub().returns(messagesRead);
      const verifier = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', base.stubs);
      let route;
      const handled = new Promise((resolve) => { route = resolve; });
      const app = express();
      app.get('/apps/permanentmessages', (req, res) => {
        if (armIdleLimit) sinon.spy(res, 'setTimeout');
        else sinon.stub(res, 'setTimeout').returns(res);
        sinon.spy(res, 'destroy');
        sinon.spy(res, 'json');
        const closed = once(res, 'close');
        req.inputs = {};
        const done = verifier.getAppsPermanentMessages(req, res);
        route({ res, done, closed });
      });
      server = http.createServer(app);
      served += 1;
      socketPath = path.join(os.tmpdir(), `messageVerifier-${process.pid}-${served}.sock`);
      fs.rmSync(socketPath, { force: true });
      server.listen(socketPath);
      await once(server, 'listening');
      return { handled, readMessages };
    }

    async function readWhole() {
      const res = await new Promise((resolve, reject) => {
        http.get({ socketPath, path: '/apps/permanentmessages' }, resolve).on('error', reject);
      });
      const chunks = [];
      // eslint-disable-next-line no-restricted-syntax
      for await (const chunk of res) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString());
    }

    it('arms the reader limit only once the messages are read, and answers in full', async function () {
      this.timeout(10_000);
      // no limit is armed, so the answer need not outgrow the socket buffers
      const messages = answer.slice(0, 10);
      const { handled, readMessages } = await serveAnswer(200, { armIdleLimit: false, messages });
      const body = readWhole();
      body.catch(() => {});

      const { res, done } = await handled;
      expect(res.setTimeout.called, 'armed while this node was still reading the messages').to.equal(false);

      readMessages();
      await done;
      expect(res.setTimeout.calledOnceWith(200, sinon.match.func)).to.equal(true);
      expect(res.setTimeout.calledBefore(res.json), 'armed after the answer was written').to.equal(true);

      const { data } = await body;
      expect(data).to.have.lengthOf(messages.length);
    });

    it('closes the connection of a reader that takes nothing for messageReaderIdleMs', async function () {
      this.timeout(10_000);
      const { handled, readMessages } = await serveAnswer(200);

      const reader = net.connect(socketPath);
      reader.on('error', () => {});
      reader.write('GET /apps/permanentmessages HTTP/1.1\r\nHost: localhost\r\n\r\n');
      reader.pause();

      const { res, closed } = await handled;
      readMessages();
      await closed;
      expect(res.setTimeout.calledOnceWith(200)).to.equal(true);
      expect(res.destroy.calledOnce, 'closed by the reader limit').to.equal(true);

      // what the reader can still take is what the connection held when it was closed
      let taken = 0;
      reader.on('data', (chunk) => { taken += chunk.length; });
      reader.resume();
      await once(reader, 'close');
      expect(taken, 'bytes the reader could take, of the answer').to.be.below(JSON.stringify(answer).length);
    });
  });

  describe('getIngressAttestationsByApp', () => {
    it('returns the grouped attestations for an app to fluxteam', async () => {
      const { stubs } = makeBaseStubs();
      const groups = [{ hash: 'h1', type: 'fluxappregister', timestamp: 1, attestations: [{ hash: 'h1', sealed: {} }] }];
      stubs['../appDatabase/appsRepository'].listIngressAttestationsByApp = sinon.stub().resolves(groups);
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const res = { json: sinon.stub() };
      await mv.getIngressAttestationsByApp({ inputs: { name: 'myapp' } }, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data).to.deep.equal(groups);
      expect(stubs['../appDatabase/appsRepository'].listIngressAttestationsByApp.calledOnceWith('myapp')).to.be.true;
    });

    it('denies a non-fluxteam caller (401)', async () => {
      const { stubs } = makeBaseStubs();
      stubs['../verificationHelper'] = { verifyPrivilege: sinon.stub().resolves(false) };
      stubs['../appDatabase/appsRepository'].listIngressAttestationsByApp = sinon.stub().resolves([]);
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const res = { json: sinon.stub() };
      await mv.getIngressAttestationsByApp({ inputs: { name: 'myapp' } }, res);

      expect(res.json.firstCall.args[0].data.code).to.equal(401);
      expect(stubs['../appDatabase/appsRepository'].listIngressAttestationsByApp.called).to.be.false;
    });

    it('is routed with name required', () => {
      const route = routeTable.find((entry) => entry.handler === 'appMessaging/messageVerifier#getIngressAttestationsByApp');
      expect(route.inputs).to.deep.equal({ name: 'string' });
    });
  });

  describe('checkAndRequestApp', () => {
    it('does not store a message whose payment this node has not recorded', async () => {
      const storePermanentStub = sinon.stub().resolves();
      const { stubs } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getTempMessage = sinon.stub().resolves(await domain.paidTempMessage({ version: 1 }));
      stubs['../appDatabase/appsRepository'].storePermanentMessage = storePermanentStub;
      stubs['./confirmedMessageStore'].chain.paid = false;
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const result = await mv.checkAndRequestApp('hash', 2);
      expect(result).to.be.false;
      expect(storePermanentStub.called).to.be.false;
    });

    it('should return true immediately when permanent message already exists', async () => {
      const { stubs } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getPermanentMessage = sinon.stub().resolves({ hash: 'existing' });
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const result = await mv.checkAndRequestApp('existing');
      expect(result).to.be.true;
      // and wake the decider for it: a message met again after a rescan is decided again
      sinon.assert.calledOnceWithExactly(stubs['./confirmedMessageStore'].notifyStored, ['existing']);
    });

    it('persists the ingress attestations of a message confirmed when its payment met contents already held', async () => {
      const { stubs } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getPermanentMessage = sinon.stub().resolves({ hash: 'existing' });
      stubs['../appDatabase/appsRepository'].confirmIngressAttestations = sinon.stub().resolves();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      expect(await mv.checkAndRequestApp('existing')).to.equal(true);
      sinon.assert.calledOnceWithExactly(stubs['../appDatabase/appsRepository'].confirmIngressAttestations, 'existing');
    });

    it('should request from network and retry when temp message not found', async () => {
      const { stubs, broadcastStub } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getTempMessage = sinon.stub().resolves(null);
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      // Start at i=0, will broadcast and recurse up to i=2
      Object.assign(stubs['./confirmedMessageStore'].chain, {
        txid: 'txid', height: 2_000_000, value: 100_000_000, blockTime: null,
      });
      const result = await mv.checkAndRequestApp('hash', 0);
      expect(result).to.be.false;
      // Should have broadcast twice (i=0, i=1)
      expect(broadcastStub.broadcastMessageToAll.callCount).to.equal(2);
    });

    it('should return false when temp message has no specifications', async () => {
      const { stubs, logStub } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getTempMessage = sinon.stub().resolves({ hash: 'h', type: 'fluxappregister' });
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      Object.assign(stubs['./confirmedMessageStore'].chain, {
        txid: 'txid', height: 2_000_000, value: 100_000_000, blockTime: null,
      });
      const result = await mv.checkAndRequestApp('h', 2);
      expect(result).to.be.false;
      expect(logStub.error.called).to.be.true;
    });

    it('leaves the hash unresolved rather than storing a v9 app without a block time', async () => {
      const storePermanentStub = sinon.stub().resolves();
      const { stubs } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getTempMessage = sinon.stub().resolves(await domain.paidTempMessage({ version: 2 }));
      stubs['../appDatabase/appsRepository'].storePermanentMessage = storePermanentStub;
      stubs['../daemonService/daemonServiceBlockchainRpcs'].getBlock = sinon.stub().resolves({ status: 'error', data: { message: 'no block' } });
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      Object.assign(stubs['./confirmedMessageStore'].chain, {
        txid: 'txid', height: 2_000_000, value: 200_000_000, blockTime: null,
      });
      const result = await mv.checkAndRequestApp('v9reg', 2);

      expect(result).to.be.false;
      expect(storePermanentStub.called).to.be.false;
    });

    it('stores a paid message and prices nothing', async () => {
      const { stubs, legacyRegime, v9Regime } = makeBaseStubs();
      const message = await domain.paidTempMessage({ version: 1 });
      stubs['../appDatabase/appsRepository'].getTempMessage = sinon.stub().resolves(message);
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      expect(await mv.checkAndRequestApp(message.hash)).to.equal(true);

      for (const regime of [legacyRegime, v9Regime]) {
        sinon.assert.notCalled(regime.registrationFee);
        sinon.assert.notCalled(regime.updateFee);
      }
      sinon.assert.calledOnceWithExactly(stubs['../appDatabase/appsRepository'].confirmIngressAttestations, message.hash);
    });

    it('should return false and log error when an exception occurs', async () => {
      const { stubs, logStub } = makeBaseStubs();
      stubs['../appDatabase/appsRepository'].getPermanentMessage = sinon.stub().rejects(new Error('DB crash'));
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      const result = await mv.checkAndRequestApp('crashHash');
      expect(result).to.be.false;
      expect(logStub.error.called).to.be.true;
    });

    // A sealed spec's cleartext half carries every pricing input, so a node that
    // cannot open it prices it exactly as one that can. Opening is refused here,
    // and the refusal is also the canary: a path that tried would reach it.
  });

  describe('exported functions', () => {
    it('should export all remaining public functions', () => {
      const { stubs } = makeBaseStubs();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      expect(mv.requestAppMessage).to.be.a('function');
      expect(mv.requestAppsMessage).to.be.a('function');
      expect(mv.requestAppMessageAPI).to.be.a('function');
      expect(mv.getAppsTemporaryMessages).to.be.a('function');
      expect(mv.getAppsPermanentMessages).to.be.a('function');
      expect(mv.checkAndRequestApp).to.be.a('function');
      expect(mv.checkAndRequestMultipleApps).to.be.a('function');
    });

    it('should not export removed functions', () => {
      const { stubs } = makeBaseStubs();
      const mv = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', stubs);

      expect(mv.verifyAppHash).to.be.undefined;
      expect(mv.verifyAppMessageSignature).to.be.undefined;
      expect(mv.verifyAppMessageUpdateSignature).to.be.undefined;
      expect(mv.isExpireOnlyUpdate).to.be.undefined;
      expect(mv.checkAppMessageExistence).to.be.undefined;
      expect(mv.checkAppTemporaryMessageExistence).to.be.undefined;
    });
  });
});
