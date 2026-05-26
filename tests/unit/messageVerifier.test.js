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
  let messageVerifier;
  let dbHelperStub;
  let serviceHelperStub;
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
      },
    };

    dbHelperStub = {
      databaseConnection: sinon.stub(),
      findOneInDatabase: sinon.stub(),
      findInDatabase: sinon.stub(),
    };

    serviceHelperStub = {
      ensureNumber: sinon.stub().returnsArg(0),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
      debug: sinon.stub(),
    };

    messageVerifier = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', {
      config: {
        ...configStub,
        database: {
          ...configStub.database,
          url: 'mongodb://localhost:27017',
        },
      },
      '../dbHelper': dbHelperStub,
      '../serviceHelper': serviceHelperStub,
      '../../lib/log': logStub,
      '../utils/appConstants': {
        globalAppsMessages: 'appsMessages',
        globalAppsTempMessages: 'appsTempMessages',
      },
      'bitcoinjs-message': {
        verify: sinon.stub().returns(true),
      },
      '../daemonService/daemonServiceControlRpcs': {
        validateAddress: sinon.stub().resolves({ data: { isvalid: true } }),
      },
      './messageStore': {
        storeAppTemporaryMessage: sinon.stub().resolves(),
      },
      '../messageHelper': {
        createDataMessage: sinon.stub(),
        createErrorMessage: sinon.stub(),
      },
      '../verificationHelper': {
        verifyPrivilege: sinon.stub().resolves(true),
      },
      '../generalService': {
        getApplicationGlobalSpecifications: sinon.stub().resolves({}),
      },
      '../signatureVerifier': {
        verifySignature: sinon.stub().returns(true),
      },
      '../fluxCommunicationMessagesSender': {
        broadcastMessageToOutgoing: sinon.stub().resolves(),
        broadcastMessageToIncoming: sinon.stub().resolves(),
      },
      '../daemonService/daemonServiceMiscRpcs': {
        getBlock: sinon.stub().resolves({}),
      },
      '../utils/appUtilities': {
        appPricePerMonth: sinon.stub().returns(1000),
      },
      '../utils/chainUtilities': {
        getChainParamsPriceUpdates: sinon.stub().returns([]),
        getChainTeamSupportAddressUpdates: sinon.stub().returns([]),
      },
      '../appDatabase/registryManager': {
        updateAppSpecifications: sinon.stub().resolves(),
      },
      '../fluxNetworkHelper': {
        getNumberOfPeers: sinon.stub().returns(10),
      },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('checkAppMessageExistence', () => {
    it('should return false if message not found', async () => {
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);

      const result = await messageVerifier.checkAppMessageExistence('hash123');

      expect(result).to.be.false;
      expect(dbHelperStub.findOneInDatabase.calledOnce).to.be.true;
    });

    it('should return message if found', async () => {
      const mockMessage = { hash: 'hash123', appSpecifications: {} };
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(mockMessage);

      const result = await messageVerifier.checkAppMessageExistence('hash123');

      expect(result).to.equal(mockMessage);
    });
  });

  describe('checkAppTemporaryMessageExistence', () => {
    it('should return false if temporary message not found', async () => {
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(null);

      const result = await messageVerifier.checkAppTemporaryMessageExistence('hash123');

      expect(result).to.be.false;
    });

    it('should return temporary message if found', async () => {
      const mockMessage = { hash: 'hash123', appSpecifications: {} };
      const mockDb = { db: sinon.stub().returns('database') };
      dbHelperStub.databaseConnection.returns(mockDb);
      dbHelperStub.findOneInDatabase.resolves(mockMessage);

      const result = await messageVerifier.checkAppTemporaryMessageExistence('hash123');

      expect(result).to.equal(mockMessage);
    });
  });

  describe('checkAndRequestApp', () => {
    let getPreviousAppSpecsStub;
    let signatureVerifierStub;
    let storeAppPermanentMessageStub;
    let isDaemonSyncedStub;
    let updateAppSpecificationsStub;
    let updateOneInDatabaseStub;
    let verifierWithStubs;

    beforeEach(() => {
      getPreviousAppSpecsStub = sinon.stub();
      signatureVerifierStub = { verifySignature: sinon.stub().returns(true) };
      storeAppPermanentMessageStub = sinon.stub().resolves();
      updateOneInDatabaseStub = sinon.stub().resolves();
      isDaemonSyncedStub = sinon.stub().returns({ data: { height: 2000000, synced: true } });
      updateAppSpecificationsStub = sinon.stub().resolves();

      const mockDb = { db: sinon.stub().returns('database') };

      const fullServiceHelperStub = {
        ensureNumber: sinon.stub().returnsArg(0),
        ensureString: sinon.stub().returnsArg(0),
        delay: sinon.stub().resolves(),
        axiosGet: sinon.stub().resolves(),
      };

      verifierWithStubs = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', {
        config: {
          ...configStub,
          database: {
            ...configStub.database,
            url: 'mongodb://localhost:27017',
            daemon: { database: 'daemondb' },
          },
          fluxapps: {
            epochstart: 694000,
            daemonPONFork: 2020000,
          },
        },
        '../dbHelper': {
          ...dbHelperStub,
          databaseConnection: sinon.stub().returns(mockDb),
          findOneInDatabase: sinon.stub()
            .onFirstCall().resolves(null) // checkAppMessageExistence — not in permanent
            .onSecondCall().resolves({ // checkAppTemporaryMessageExistence — found in temp
              type: 'fluxappupdate',
              version: 1,
              appSpecifications: { name: 'testapp', version: 8, owner: 'newOwner' },
              hash: 'hash123',
              timestamp: Date.now(),
              signature: 'sig123',
            }),
          findInDatabase: sinon.stub().resolves([]),
          updateOneInDatabase: updateOneInDatabaseStub,
          insertOneToDatabase: sinon.stub().resolves(),
        },
        '../serviceHelper': fullServiceHelperStub,
        '../../lib/log': logStub,
        '../utils/appConstants': {
          globalAppsMessages: 'appsMessages',
          globalAppsTempMessages: 'appsTempMessages',
          globalAppsLocations: 'appsLocations',
          globalAppsInstallingLocations: 'appsInstallingLocations',
          appsHashesCollection: 'appsHashes',
          scannedHeightCollection: 'scannedHeight',
          globalAppsInformation: 'appsInformation',
        },
        '../signatureVerifier': signatureVerifierStub,
        '../daemonService/daemonServiceMiscRpcs': {
          isDaemonSynced: isDaemonSyncedStub,
          getBlock: sinon.stub().resolves({}),
        },
        '../appLifecycle/advancedWorkflows': {
          getPreviousAppSpecifications: getPreviousAppSpecsStub,
        },
        '../appDatabase/registryManager': {
          updateAppSpecifications: updateAppSpecificationsStub,
        },
        './messageStore': {
          storeAppPermanentMessage: storeAppPermanentMessageStub,
          storeAppTemporaryMessage: sinon.stub().resolves(),
        },
        '../utils/appUtilities': {
          appPricePerMonth: sinon.stub().returns(1000),
        },
        '../utils/chainUtilities': {
          getChainParamsPriceUpdates: sinon.stub().resolves([{ height: 0, minPrice: 1 }]),
          getChainTeamSupportAddressUpdates: sinon.stub().returns([]),
        },
        '../utils/enterpriseHelper': {
          checkAndDecryptAppSpecs: sinon.stub().returnsArg(0),
        },
        '../messageHelper': {
          createDataMessage: sinon.stub(),
          createErrorMessage: sinon.stub(),
        },
        '../verificationHelper': {
          verifyPrivilege: sinon.stub().resolves(true),
        },
        '../generalService': {
          getApplicationGlobalSpecifications: sinon.stub().resolves({}),
        },
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(10),
        },
        'bitcoinjs-message': {
          verify: sinon.stub().returns(true),
        },
        '../daemonService/daemonServiceControlRpcs': {
          validateAddress: sinon.stub().resolves({ data: { isvalid: true } }),
        },
      });
    });

    it('should refuse promotion when signature re-verification fails (ownership change race)', async () => {
      // getPreviousAppSpecifications returns the NEW owner (after a prior ownership change was promoted)
      getPreviousAppSpecsStub.resolves({ owner: 'newOwner', version: 8 });
      // Signature verification will fail — message was signed by old owner
      signatureVerifierStub.verifySignature.returns(false);

      const result = await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 200000000);

      expect(result).to.be.false;
      expect(storeAppPermanentMessageStub.called).to.be.false;
      expect(logStub.warn.calledOnce).to.be.true;
      expect(logStub.warn.firstCall.args[0]).to.include('Promotion re-verification failed');
    });

    it('should promote when signature re-verification passes', async () => {
      // getPreviousAppSpecifications returns the owner — signature matches
      getPreviousAppSpecsStub.resolves({ owner: 'correctOwner', version: 8 });
      signatureVerifierStub.verifySignature.returns(true);

      await verifierWithStubs.checkAndRequestApp('hash123', 'txid123', 2000000, 200000000);

      expect(storeAppPermanentMessageStub.called).to.be.true;
    });
  });

  describe('exported functions', () => {
    it('should export verification functions', () => {
      expect(messageVerifier.checkAppMessageExistence).to.be.a('function');
      expect(messageVerifier.checkAppTemporaryMessageExistence).to.be.a('function');
      expect(messageVerifier.verifyAppHash).to.be.a('function');
      expect(messageVerifier.verifyAppMessageSignature).to.be.a('function');
    });

    it('should export isExpireOnlyUpdate', () => {
      expect(messageVerifier.isExpireOnlyUpdate).to.be.a('function');
    });
  });

  describe('isExpireOnlyUpdate', () => {
    it('should return true when specs differ only in enterprise and expire', () => {
      const specA = {
        version: 8,
        name: 'testapp',
        owner: 'owner1',
        description: 'desc',
        compose: [{ name: 'comp1', repotag: 'repo/tag:latest' }],
        expire: 100000,
        enterprise: 'encryptedBlobA',
      };
      const specB = {
        version: 8,
        name: 'testapp',
        owner: 'owner1',
        description: 'desc',
        compose: [{ name: 'comp1', repotag: 'repo/tag:latest' }],
        expire: 200000,
        enterprise: 'encryptedBlobB',
      };

      const result = messageVerifier.isExpireOnlyUpdate(specA, specB);
      expect(result).to.be.true;
    });

    it('should return false when specs differ in fields other than expire/enterprise/height/hash', () => {
      const specA = {
        version: 8,
        name: 'testapp',
        owner: 'owner1',
        description: 'desc',
        compose: [{ name: 'comp1', repotag: 'repo/tag:latest' }],
        expire: 100000,
        enterprise: 'encryptedBlobA',
      };
      const specB = {
        version: 8,
        name: 'testapp',
        owner: 'owner2',
        description: 'desc',
        compose: [{ name: 'comp1', repotag: 'repo/tag:latest' }],
        expire: 200000,
        enterprise: 'encryptedBlobB',
      };

      const result = messageVerifier.isExpireOnlyUpdate(specA, specB);
      expect(result).to.be.false;
    });

    it('should return false when existingSpec is null', () => {
      const specA = { version: 8, name: 'testapp', expire: 100000 };
      const result = messageVerifier.isExpireOnlyUpdate(specA, null);
      expect(result).to.be.false;
    });

    it('should return false when newSpec is null', () => {
      const specB = { version: 8, name: 'testapp', expire: 100000 };
      const result = messageVerifier.isExpireOnlyUpdate(null, specB);
      expect(result).to.be.false;
    });
  });

  describe('verifyAppMessageUpdateSignature', () => {
    let signatureVerifierStub;
    let chainUtilitiesStub;
    let fluxServiceStub;
    let enterpriseHelperStub;
    let appUtilitiesStub;
    let verifierModule;

    beforeEach(() => {
      signatureVerifierStub = { verifySignature: sinon.stub().returns(false) };
      chainUtilitiesStub = {
        getChainParamsPriceUpdates: sinon.stub().returns([]),
        getChainTeamSupportAddressUpdates: sinon.stub().returns([
          { height: 1000000, address: '1FluxTeamAddr' },
        ]),
      };
      fluxServiceStub = { isSystemSecure: sinon.stub().resolves(false) };
      enterpriseHelperStub = { checkAndDecryptAppSpecs: sinon.stub().returnsArg(0) };
      appUtilitiesStub = {
        appPricePerMonth: sinon.stub().returns(1000),
        specificationFormatter: sinon.stub().returnsArg(0),
      };

      verifierModule = proxyquire('../../ZelBack/src/services/appMessaging/messageVerifier', {
        config: {
          ...configStub,
          fluxapps: {
            usersToExtend: ['1UserToExtendAddr'],
          },
        },
        '../dbHelper': dbHelperStub,
        '../serviceHelper': serviceHelperStub,
        '../../lib/log': logStub,
        '../utils/appConstants': {
          globalAppsMessages: 'appsMessages',
          globalAppsTempMessages: 'appsTempMessages',
        },
        'bitcoinjs-message': { verify: sinon.stub().returns(true) },
        '../daemonService/daemonServiceControlRpcs': {
          validateAddress: sinon.stub().resolves({ data: { isvalid: true } }),
        },
        './messageStore': { storeAppTemporaryMessage: sinon.stub().resolves() },
        '../messageHelper': {
          createDataMessage: sinon.stub(),
          createErrorMessage: sinon.stub(),
        },
        '../verificationHelper': {
          verifyPrivilege: sinon.stub().resolves(true),
          verifyMessage: sinon.stub().returns(false),
        },
        '../generalService': {
          getApplicationGlobalSpecifications: sinon.stub().resolves({}),
          messageHash: sinon.stub().resolves('hash'),
        },
        '../signatureVerifier': signatureVerifierStub,
        '../fluxCommunicationMessagesSender': {
          broadcastMessageToOutgoing: sinon.stub().resolves(),
          broadcastMessageToIncoming: sinon.stub().resolves(),
          broadcastMessageToAll: sinon.stub().resolves(),
        },
        '../daemonService/daemonServiceMiscRpcs': {
          getBlock: sinon.stub().resolves({}),
        },
        '../utils/appUtilities': appUtilitiesStub,
        '../utils/chainUtilities': chainUtilitiesStub,
        '../appDatabase/registryManager': {
          updateAppSpecifications: sinon.stub().resolves(),
        },
        '../fluxNetworkHelper': {
          getNumberOfPeers: sinon.stub().returns(10),
        },
        '../utils/enterpriseHelper': enterpriseHelperStub,
        '../fluxService': fluxServiceStub,
        '../utils/globalState': {},
        '../appLifecycle/advancedWorkflows': {
          getPreviousAppSpecifications: sinon.stub().resolves(null),
        },
      });
    });

    it('should verify v7 marketplace app signature against fluxSupportTeamFluxID (secrets/repoauth swap)', async () => {
      // First call: owner verification fails
      // Second call: fluxSupportTeamFluxID verification with original order fails
      // Third call: owner verification with swapped order fails
      // Fourth call: fluxSupportTeamFluxID with swapped order succeeds
      signatureVerifierStub.verifySignature
        .onCall(0).returns(false) // owner, original order
        .onCall(1).returns(false) // team support, original order (marketplace)
        .onCall(2).returns(false) // owner, swapped order
        .onCall(3).returns(true); // team support, swapped order (marketplace)

      const appSpec = {
        version: 7,
        name: 'MarketplaceApp1700000000000',
        owner: 'ownerAddr',
        compose: [
          { name: 'comp1', repotag: 'repo/tag', repoauth: 'auth', secrets: 'sec' },
        ],
      };

      const result = await verifierModule.verifyAppMessageUpdateSignature(
        'fluxappupdate', 7, appSpec, Date.now(), 'someSig', 'ownerAddr', 2000000, null,
      );
      expect(result).to.be.true;
      // The 4th call should use fluxSupportTeamFluxID
      expect(signatureVerifierStub.verifySignature.getCall(3).args[1]).to.equal('1FluxTeamAddr');
    });

    it('should skip isExpireOnlyUpdate and accept signature when isSystemSecure is false for enterprise v8', async () => {
      // Owner and team support fail — only userToExtend matches
      signatureVerifierStub.verifySignature
        .returns(false)
        .withArgs(sinon.match.string, '1UserToExtendAddr', sinon.match.string).returns(true);

      fluxServiceStub.isSystemSecure.resolves(false);

      const appSpec = {
        version: 8,
        name: 'enterpriseApp',
        owner: 'ownerAddr',
        enterprise: 'encryptedBlob',
      };
      const previousAppSpec = {
        version: 8,
        name: 'enterpriseApp',
        owner: 'ownerAddr',
        enterprise: 'encryptedBlobOld',
      };

      // When isSystemSecure is false, canCompareSpecs is false, so the function
      // accepts the signature without requiring isExpireOnlyUpdate to return true
      const result = await verifierModule.verifyAppMessageUpdateSignature(
        'fluxappupdate', 8, appSpec, Date.now(), 'someSig', 'ownerAddr', 2000000, previousAppSpec,
      );
      expect(result).to.be.true;
      // checkAndDecryptAppSpecs should NOT have been called since isSystemSecure returned false
      expect(enterpriseHelperStub.checkAndDecryptAppSpecs.called).to.be.false;
    });

    it('should call isExpireOnlyUpdate when isSystemSecure is true for enterprise v8 usersToExtend', async () => {
      // Owner and team support fail — only userToExtend matches
      signatureVerifierStub.verifySignature
        .returns(false)
        .withArgs(sinon.match.string, '1UserToExtendAddr', sinon.match.string).returns(true);

      fluxServiceStub.isSystemSecure.resolves(true);
      // The decrypted spec should be identical to the previous one (expire-only change)
      const decryptedSpec = {
        version: 8,
        name: 'enterpriseApp',
        owner: 'ownerAddr',
        expire: 300000,
      };
      enterpriseHelperStub.checkAndDecryptAppSpecs.resolves(decryptedSpec);
      appUtilitiesStub.specificationFormatter.returnsArg(0);

      const appSpec = {
        version: 8,
        name: 'enterpriseApp',
        owner: 'ownerAddr',
        enterprise: 'encryptedBlob',
        expire: 300000,
      };
      const previousAppSpec = {
        version: 8,
        name: 'enterpriseApp',
        owner: 'ownerAddr',
        expire: 200000,
      };

      const result = await verifierModule.verifyAppMessageUpdateSignature(
        'fluxappupdate', 8, appSpec, Date.now(), 'someSig', 'ownerAddr', 2000000, previousAppSpec,
      );
      expect(result).to.be.true;
      expect(enterpriseHelperStub.checkAndDecryptAppSpecs.calledOnce).to.be.true;
      expect(appUtilitiesStub.specificationFormatter.calledOnce).to.be.true;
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
