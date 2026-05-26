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

describe('messageVerifier tests', () => {
  let logStub;
  let configStub;

  beforeEach(() => {
    configStub = {
      database: {
        url: 'mongodb://localhost:27017',
        appsglobal: {
          database: 'globalapps',
          collections: {
            appsMessages: 'appsMessages',
            appsTemporaryMessages: 'appsTempMessages',
          },
        },
        daemon: { database: 'daemondb' },
      },
      fluxapps: {
        epochstart: 694000,
        daemonPONFork: 2020000,
        blocksLasting: 22000,
      },
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('checkAndRequestApp', () => {
    let appsRepositoryStub;
    let storeAppPermanentMessageStub;
    let getPreviousAppSpecsStub;
    let isDaemonSyncedStub;
    let appEventVerifierStub;
    let updateOneInDatabaseStub;
    let verifierWithStubs;

    const mockTempMessage = {
      type: 'fluxappupdate',
      version: 1,
      appSpecifications: { name: 'testapp', version: 8, owner: 'newOwner' },
      hash: 'hash123',
      timestamp: Date.now(),
      signature: 'sig123',
    };

    const mockAppEventLegacy = {
      spec: { name: 'testapp', version: 8, owner: 'newOwner', expire: 22000 },
      isUpdate: true,
      isRegistration: false,
      hash: 'hash123',
      height: 2000000,
      timestamp: mockTempMessage.timestamp,
      toInstantiatedSpec() {
        return { spec: this.spec, hash: this.hash, height: this.height };
      },
      serialize() {
        return {
          type: 'fluxappupdate', version: 1,
          appSpecifications: this.spec,
          hash: this.hash, timestamp: this.timestamp,
          signature: 'sig123', txid: 'txid123',
          height: 2000000, valueSat: 200000000,
        };
      },
    };

    const mockInstantiatedSpec = {
      spec: mockAppEventLegacy.spec,
      name: 'testapp',
      height: 2000000,
      isExpired: sinon.stub().returns(false),
      serialize() {
        return { ...this.spec, hash: 'hash123', height: this.height };
      },
    };

    beforeEach(() => {
      getPreviousAppSpecsStub = sinon.stub();
      storeAppPermanentMessageStub = sinon.stub().resolves();
      updateOneInDatabaseStub = sinon.stub().resolves();
      isDaemonSyncedStub = sinon.stub().returns({ data: { height: 2000000, synced: true } });

      appEventVerifierStub = {
        authorize: sinon.stub().resolves({ valid: true, signer: 'correctOwner' }),
      };

      appsRepositoryStub = {
        getPermanentMessage: sinon.stub().resolves(null),
        getTempMessage: sinon.stub().resolves(mockTempMessage),
        storePermanentMessage: storeAppPermanentMessageStub,
        getGlobalAppInfo: sinon.stub().resolves(mockInstantiatedSpec),
        upsertIfNewer: sinon.stub().resolves(true),
        clearInstallingErrors: sinon.stub().resolves(),
        getPreviousPermanentMessage: sinon.stub().resolves({
          appSpecifications: { name: 'testapp', version: 8, owner: 'correctOwner', expire: 22000 },
          height: 1990000,
        }),
        getGlobalAppInfoRaw: sinon.stub().resolves(null),
        getInstalledAppRaw: sinon.stub().resolves(null),
        removeGlobalAppInfo: sinon.stub().resolves(),
      };

      const mockSpecBackend = {
        AppEventLegacy: {
          deserialize: sinon.stub().returns(mockAppEventLegacy),
        },
        ConfirmedAppEvent: {
          deserialize: sinon.stub().returns(mockAppEventLegacy),
        },
        InstantiatedSpec: {
          fromEvent: sinon.stub().returns(mockInstantiatedSpec),
        },
        deserializeSpec: sinon.stub().returns(mockAppEventLegacy.spec),
      };

      verifierWithStubs = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', {
        config: configStub,
        '../dbHelper': {
          databaseConnection: sinon.stub().returns({ db: sinon.stub().returns('database') }),
          findOneInDatabase: sinon.stub().resolves(null),
          findInDatabase: sinon.stub().resolves([]),
          updateOneInDatabase: updateOneInDatabaseStub,
          insertOneToDatabase: sinon.stub().resolves(),
        },
        '../serviceHelper': {
          ensureNumber: sinon.stub().returnsArg(0),
          ensureString: sinon.stub().returnsArg(0),
          delay: sinon.stub().resolves(),
        },
        '../../lib/log': logStub,
        '../utils/appConstants': {
          globalAppsMessages: 'appsMessages',
          globalAppsTempMessages: 'appsTempMessages',
          appsHashesCollection: 'appsHashes',
          scannedHeightCollection: 'scannedHeight',
        },
        '../daemonService/daemonServiceMiscRpcs': {
          isDaemonSynced: isDaemonSyncedStub,
        },
        '../appDatabase/appsRepository': appsRepositoryStub,
        '../appDatabase/appSpecHistory': {
          getPreviousAppSpecifications: getPreviousAppSpecsStub,
        },
        '../utils/specLibs': {
          getSpec: sinon.stub().resolves({}),
          getSpecBackend: sinon.stub().resolves(mockSpecBackend),
        },
        '../utils/appUtilities': {
          appPricePerMonth: sinon.stub().returns(1000),
        },
        '../utils/chainUtilities': {
          getChainParamsPriceUpdates: sinon.stub().resolves([{ height: 0, minPrice: 1 }]),
        },
        '../pricing/buildPricingEngine': {
          buildPricingEngine: sinon.stub().resolves(null),
        },
        '../messageHelper': {
          createDataMessage: sinon.stub(),
          createErrorMessage: sinon.stub(),
        },
        '../verificationHelper': {
          verifyPrivilege: sinon.stub().resolves(true),
        },
        '../generalService': {
          checkSynced: sinon.stub().resolves(true),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToAll: sinon.stub().resolves(),
          broadcastMessageToRandomIncoming: sinon.stub().resolves(),
          broadcastMessageToRandomOutgoing: sinon.stub().resolves(),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(20),
        },
        '../invalidMessages': {
          invalidMessages: [],
        },
        '../utils/globalState': {
          getPendingUpdates: sinon.stub().returns([]),
          clearPendingUpdates: sinon.stub(),
        },
        './appEventVerifier': appEventVerifierStub,
      });
    });

    it('returns false for blocks before epoch start', async () => {
      const result = await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 100, 200000000);
      expect(result).to.be.false;
    });

    it('returns true and skips processing if permanent message already exists', async () => {
      appsRepositoryStub.getPermanentMessage.resolves({ hash: 'hash123' });
      const result = await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 200000000);
      expect(result).to.be.true;
      expect(storeAppPermanentMessageStub.called).to.be.false;
    });

    it('refuses promotion when signature re-verification fails', async () => {
      getPreviousAppSpecsStub.resolves({ owner: 'newOwner', version: 8 });
      appEventVerifierStub.authorize.rejects(new Error('Received signature does not correspond'));

      const result = await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 200000000);

      expect(result).to.be.false;
      expect(storeAppPermanentMessageStub.called).to.be.false;
      expect(logStub.warn.called).to.be.false;
      expect(logStub.error.called).to.be.true;
    });

    it('promotes temp to permanent when verification passes', async () => {
      getPreviousAppSpecsStub.resolves({ owner: 'correctOwner', version: 8 });

      const result = await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 200000000);

      expect(result).to.be.true;
      expect(storeAppPermanentMessageStub.calledOnce).to.be.true;
    });

    it('stores via appsRepository.upsertIfNewer after fee check passes', async () => {
      getPreviousAppSpecsStub.resolves({ owner: 'correctOwner', version: 8 });

      await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 99999999999);

      expect(appsRepositoryStub.upsertIfNewer.called).to.be.true;
      expect(appsRepositoryStub.clearInstallingErrors.called).to.be.true;
    });

    it('uses appsRepository for message lookups, not raw dbHelper', async () => {
      await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 200000000);

      expect(appsRepositoryStub.getPermanentMessage.calledWith('hash123')).to.be.true;
      expect(appsRepositoryStub.getTempMessage.calledWith('hash123')).to.be.true;
    });
  });

  describe('exported functions', () => {
    it('exports the expected API surface', () => {
      const messageVerifier = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', {
        config: configStub,
        '../dbHelper': { databaseConnection: sinon.stub().returns({ db: sinon.stub() }), findOneInDatabase: sinon.stub(), findInDatabase: sinon.stub(), updateOneInDatabase: sinon.stub() },
        '../serviceHelper': { ensureNumber: sinon.stub(), ensureString: sinon.stub(), delay: sinon.stub() },
        '../../lib/log': logStub,
        '../utils/appConstants': { globalAppsMessages: 'a', globalAppsTempMessages: 'b', appsHashesCollection: 'c', scannedHeightCollection: 'd' },
        '../daemonService/daemonServiceMiscRpcs': { isDaemonSynced: sinon.stub() },
        '../appDatabase/appsRepository': { getPermanentMessage: sinon.stub(), getTempMessage: sinon.stub() },
        '../appDatabase/appSpecHistory': { getPreviousAppSpecifications: sinon.stub() },
        '../utils/specLibs': { getSpec: sinon.stub(), getSpecBackend: sinon.stub() },
        '../utils/appUtilities': { appPricePerMonth: sinon.stub() },
        '../utils/chainUtilities': { getChainParamsPriceUpdates: sinon.stub() },
        '../pricing/buildPricingEngine': { buildPricingEngine: sinon.stub() },
        '../messageHelper': { createDataMessage: sinon.stub(), createErrorMessage: sinon.stub() },
        '../verificationHelper': { verifyPrivilege: sinon.stub() },
        '../generalService': { checkSynced: sinon.stub() },
        '../fluxCommunicationMessagesSender': { broadcastMessageToAll: sinon.stub(), broadcastMessageToRandomIncoming: sinon.stub(), broadcastMessageToRandomOutgoing: sinon.stub() },
        '../fluxNetworkHelper': { getNumberOfPeers: sinon.stub() },
        '../invalidMessages': { invalidMessages: [] },
        '../utils/globalState': { getPendingUpdates: sinon.stub(), clearPendingUpdates: sinon.stub() },
        './appEventVerifier': { authorize: sinon.stub() },
      });

      expect(messageVerifier.requestAppMessage).to.be.a('function');
      expect(messageVerifier.checkAndRequestApp).to.be.a('function');
      expect(messageVerifier.appHashHasMessage).to.be.a('function');
      expect(messageVerifier.getAppsTemporaryMessages).to.be.a('function');
      expect(messageVerifier.getAppsPermanentMessages).to.be.a('function');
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
     * Serves the route with the given reader limit. The route's database read returns `messages`
     * when the test calls `readMessages`. `handled` resolves once the route has asked for the
     * messages, with its response (res.setTimeout and res.json spied), `done` (the route's
     * promise) and `closed` (the response's close). With `armIdleLimit` false, res.setTimeout is
     * recorded and not armed.
     */
    async function serveAnswer(readerIdleMs, { armIdleLimit = true, messages = answer } = {}) {
      let readMessages;
      const messagesRead = new Promise((resolve) => { readMessages = () => resolve(messages); });
      const findInDatabase = sinon.stub().returns(messagesRead);
      const verifier = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', {
        config: { ...configStub, fluxapps: { messageReaderIdleMs: readerIdleMs } },
        '../dbHelper': { databaseConnection: () => ({ db: () => ({}) }), findInDatabase },
        '../../lib/log': logStub,
      });
      let route;
      const handled = new Promise((resolve) => { route = resolve; });
      const app = express();
      app.get('/apps/permanentmessages', (req, res) => {
        if (armIdleLimit) sinon.spy(res, 'setTimeout');
        else sinon.stub(res, 'setTimeout').returns(res);
        sinon.spy(res, 'destroy');
        sinon.spy(res, 'json');
        const closed = once(res, 'close');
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
      this.timeout(10000);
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
      this.timeout(10000);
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
});
