'use strict';

/* eslint-disable no-underscore-dangle */
const sinon = require('sinon');
const { specHash } = require('./fixtures/specHash');
const objectHash = require('object-hash');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const WebSocket = require('ws');
const { expect } = require('chai');
const { MongoNetworkTimeoutError } = require('mongodb');
const log = require('../../ZelBack/src/lib/log');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const { FluxTTLCache, default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');
const fluxCommunication = require('../../ZelBack/src/services/fluxCommunication');
const routeTable = require('../../ZelBack/src/routeTableV1');
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { requireMongo } = require('./dbTestHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const nodeSignatures = require('../../ZelBack/src/services/utils/nodeSignatures');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const daemonStatus = require('../../ZelBack/src/services/daemonService/daemonStatus');
const nodeConfirmationService = require('../../ZelBack/src/services/nodeConfirmationService');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const tempMessageHold = require('../../ZelBack/src/services/appMessaging/tempMessageHold');

// The hold, settling each arrival at once as its drain does: the store's check of
// the message, then what that check came to.
const holdSettlesAtOnce = () => {
  sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
  return sinon.stub(tempMessageHold, 'hold').callsFake(async (arrivals) => {
    // eslint-disable-next-line no-restricted-syntax
    for (const { message, authenticated, relay } of arrivals) {
      // eslint-disable-next-line no-await-in-loop, no-use-before-define
      const outcome = await messageStore.storeAppTemporaryMessage(message, { furtherVerification: true, authenticated, frame: relay?.message });
      // eslint-disable-next-line no-use-before-define
      fluxCommunication.settleHeldAppMessage(relay ?? { message: null, from: null }, outcome);
    }
    return arrivals.length;
  });
};
const generalService = require('../../ZelBack/src/services/generalService');
const nodeStartupRepository = require('../../ZelBack/src/services/appDatabase/nodeStartupRepository');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const verifyPool = require('../../ZelBack/src/services/utils/verifyPool');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const { peerManager } = require('../../ZelBack/src/services/utils/peerState');
const { networkHealthMonitor } = require('../../ZelBack/src/services/utils/NetworkHealthMonitor');
const nodeDownService = require('../../ZelBack/src/services/nodeDownService');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('../../ZelBack/src/services/utils/appSyncEvents');
const messageBatchRequests = require('../../ZelBack/src/services/appMessaging/messageBatchRequests');
const { PEER_SOURCE, CLOSE_CODES } = require('../../ZelBack/src/services/utils/FluxPeerSocket');
const rateLimit = require('../../ZelBack/src/services/utils/rateLimit');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const contentManifestSyncService = require('../../ZelBack/src/services/appMessaging/contentManifestSyncService');
const ingressAttestationSyncService = require('../../ZelBack/src/services/appMessaging/ingressAttestationSyncService');
const policyStore = require('../../ZelBack/src/services/policyStore');
const admissionQuorum = require('../../ZelBack/src/services/appMessaging/admissionQuorum');

let localWsServer;
let localWsUrl;

const connectWs = () => new Promise((resolve, reject) => {
  const ws = new WebSocket(localWsUrl);
  ws.onopen = () => {
    resolve(ws);
  };
  ws.onerror = (err) => {
    reject(err);
  };
});

/**
 * Poll until predicate returns true, or timeout.
 * @param {Function} predicate - returns truthy when condition is met
 * @param {number} [timeout=3000]
 * @param {number} [interval=10]
 */
function waitFor(predicate, timeout = 3000, interval = 10) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error('waitFor timed out'));
      return setTimeout(check, interval);
    };
    check();
  });
}

// A running announcement exactly as version 2 carries it.
const wellFormedRunning = () => ({
  type: 'fluxapprunning',
  version: 2,
  ip: '1.2.3.4:16127',
  broadcastedAt: Date.now(),
  osUptime: 1000,
  staticIp: false,
  apps: [{ name: 'a', hash: specHash('a'), runningSince: '2026-11-01T00:00:00.000Z' }],
});

describe('fluxCommunication tests', () => {
  before((done) => {
    localWsServer = new WebSocket.Server({ port: 0 }, () => {
      const { port } = localWsServer.address();
      localWsUrl = `ws://127.0.0.1:${port}`;
      done();
    });
  });

  after((done) => {
    // Force-close any lingering client connections (tests override ws.close with a no-op)
    localWsServer.clients.forEach((client) => client.terminate());
    localWsServer.close(done);
  });

  after(() => {
    peerManager.reset();
    cacheManager.resetCaches();
  });

  describe('addOutgoingPeer tests', () => {
    const listed = { ip: '127.0.0.1:16127', pubkey: '02ownkey' };
    const ask = (ip) => {
      const res = { json: sinon.fake((body) => body) };
      return fluxCommunication.addOutgoingPeer({ inputs: { ip }, ip: '127.0.0.1' }, res).then(() => res.json.firstCall.args[0]);
    };

    beforeEach(() => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').resolves([listed]);
      // The dial names this node's own address to the far end.
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('44.192.51.11:16127');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('connects to a listed node at the address its own move leads to', async () => {
      sinon.stub(registryManager, 'listedNodeMovedTo').resolves(listed);

      const answer = await ask('127.0.0.1:1');

      expect(answer.status).to.equal('success');
      sinon.assert.calledWith(registryManager.listedNodeMovedTo, '127.0.0.1:1', [listed]);
    });

    it('refuses an address no listed node is at or moved to', async () => {
      sinon.stub(registryManager, 'listedNodeMovedTo').resolves(null);

      const answer = await ask('127.0.0.1:1');

      expect(answer.status).to.equal('error');
      expect(answer.data.message).to.contain('is not confirmed on the network');
    });
  });

  describe('initializeDiscovery tests', () => {
    // Being confirmed is not the same as being ready to peer. Every message an
    // inbound peer sends is checked against the node list, so a peer admitted
    // before the list arrives is refused however legitimate it is. Measured at
    // 1391ms on a live node holding 6091 nodes - short, but it is the whole of
    // the window the node was turning real peers away in.
    let onUp;
    let onDown;
    let onReady;
    let allowConnections;
    let disconnectAll;

    beforeEach(() => {
      onUp = sinon.stub(capabilities, 'onUp');
      onDown = sinon.stub(capabilities, 'onDown');
      onReady = sinon.stub(networkStateService, 'onReady');
      allowConnections = sinon.stub(peerManager, 'allowConnections');
      disconnectAll = sinon.stub(peerManager, 'disconnectAll');
      sinon.stub(log, 'info');
    });

    afterEach(() => {
      sinon.restore();
    });

    // Runs initializeDiscovery and hands back one callback for both edges of
    // nodeConfirmed it registered, which are the only way into this code.
    function confirmationHandler() {
      fluxCommunication.initializeDiscovery();

      expect(onUp.calledOnceWith('nodeConfirmed')).to.equal(true);
      expect(onDown.calledOnceWith('nodeConfirmed')).to.equal(true);

      return (confirmed) => (confirmed ? onUp.firstCall.args[1]() : onDown.firstCall.args[1]());
    }

    it('does not accept peers on confirmation alone', () => {
      const confirmed = confirmationHandler();

      confirmed(true);

      expect(onReady.calledOnce).to.equal(true);
      expect(allowConnections.called).to.equal(false);
    });

    it('accepts peers once the node list has arrived', () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);

      const confirmed = confirmationHandler();

      confirmed(true);
      onReady.firstCall.args[0]();

      expect(allowConnections.calledOnce).to.equal(true);
    });

    it('asks for a ring pass as the door opens, so the duties are dialled at once', () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      const requestPass = sinon.stub(nodeDownService, 'requestPass');

      const confirmed = confirmationHandler();
      confirmed(true);
      sinon.assert.notCalled(requestPass);
      onReady.firstCall.args[0]();

      sinon.assert.calledOnceWithExactly(requestPass, 'accepting');
      expect(allowConnections.calledBefore(requestPass)).to.equal(true);
    });

    it('does not re-open after confirmation is lost while waiting for the list', () => {
      // onReady fires whenever the list lands, which can be after a
      // disconnectAll. Without the re-check this hands the door straight back.
      const isConfirmed = sinon.stub(nodeConfirmationService, 'isConfirmed');
      const confirmed = confirmationHandler();

      confirmed(true);

      isConfirmed.returns(false);
      confirmed(false);

      onReady.firstCall.args[0]();

      expect(disconnectAll.calledOnce).to.equal(true);
      expect(allowConnections.called).to.equal(false);
    });

    it('waits for the list when the node is already confirmed as discovery starts', () => {
      sinon.stub(capabilities, 'isUp').callsFake((name) => name === 'nodeConfirmed');
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);

      fluxCommunication.initializeDiscovery();
      expect(onReady.calledOnce).to.equal(true);
      onReady.firstCall.args[0]();

      expect(allowConnections.calledOnce).to.equal(true);
    });

    it('disconnects every peer when confirmation is lost, without consulting the list', () => {
      const confirmed = confirmationHandler();

      confirmed(false);

      expect(disconnectAll.calledOnce).to.equal(true);
      expect(onReady.called).to.equal(false);
      expect(allowConnections.called).to.equal(false);
    });
  });

  describe('handleAppMessages tests', () => {
    const privateKey = 'KxA2iy4aVuVKXsK8pBnJGM9vNm4z6PLNRTzsPuSFBw6vWL5StbqD';
    const ownerAddress = '13ienDRfUwFEgfZxm5dk4drTQsmj5hDGwL';
    let announceSpy;

    before(requireMongo);

    beforeEach(async () => {
      peerManager.reset();
      await dbHelper.initiateDB();
      announceSpy = sinon.stub(peerManager, 'broadcastHash');
      holdSettlesAtOnce();
    });

    it('holds a message for checking, with what relays it afterwards', async () => {
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');
      tempMessageHold.hold.resetBehavior();
      tempMessageHold.hold.resolves(1);
      const message = { data: { type: 'fluxappregister', hash: 'h1' } };

      await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

      sinon.assert.calledOnceWithExactly(tempMessageHold.hold, [{ message: message.data, authenticated: false, relay: { message, from: '127.0.0.5:16127' } }]);
      sinon.assert.notCalled(store);
    });

    it('stores a message the chain has paid for straight away, as a hash sync waits on it', async () => {
      tempMessageHold.isPaidAndMissing.resolves(true);
      const store = sinon.stub(messageStore, 'storeAppTemporaryMessage').resolves(false);
      const message = { data: { type: 'fluxappregister', hash: 'h1' } };

      await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

      sinon.assert.calledOnceWithExactly(store, message.data, { frame: message, authenticated: false });
      sinon.assert.notCalled(tempMessageHold.hold);
    });

    it('releases the filter for a message it could not keep', async () => {
      tempMessageHold.hold.rejects(new Error('database gone'));
      const message = { data: { type: 'fluxappregister', hash: 'h2' } };
      cacheManager.announcementSeen.set(objectHash(message.data), true);

      await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

      expect(cacheManager.announcementSeen.has(objectHash(message.data))).to.equal(false);
    });

    it('relays nothing the store did not take as new', () => {
      fluxCommunication.settleHeldAppMessage({ message: { timestamp: Date.now(), data: { hash: 'h4' } }, from: 'p' }, false);
      sinon.assert.notCalled(announceSpy);
    });

    it('reports a held message that was refused', () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      fluxCommunication.settleHeldAppMessage({ message: { data: { hash: 'h5' } }, from: 'p' }, new Error('no'));
      sinon.assert.calledOnceWithExactly(publish, 'network:appmessageRefused', {
        hash: 'h5', type: undefined, name: undefined, reason: 'no',
      });
      sinon.assert.notCalled(announceSpy);
    });

    it('does not relay a broadcast too old for peers to take', () => {
      const message = { timestamp: Date.now() - 10 * 60 * 1000, data: { type: 'fluxappregister', hash: 'h3' } };

      fluxCommunication.settleHeldAppMessage({ message, from: '127.0.0.5:16127' }, { rebroadcast: true });

      sinon.assert.notCalled(announceSpy);
    });

    it('schedules the promotion of a paid message a sync delivered, with nothing to relay', async () => {
      const promote = sinon.stub(messageVerifier, 'checkAndRequestApp').resolves(true);

      fluxCommunication.settleHeldAppMessage({ message: null, from: null }, { rebroadcast: false, promotion: { hash: 'paidhash' } });
      await new Promise((resolve) => { setImmediate(resolve); });

      sinon.assert.calledOnceWithExactly(promote, 'paidhash', 2);
      sinon.assert.notCalled(announceSpy);
    });

    afterEach(() => {
      sinon.restore();
    });

    describe('a late message for a paid hash', () => {
      const data = { type: 'fluxappregister', version: 1, hash: 'latehash' };
      const message = { timestamp: Date.now(), data };

      beforeEach(() => {
        sinon.stub(messageStore, 'storeAppTemporaryMessage').resolves({ rebroadcast: false, promotion: { hash: 'latehash' } });
        sinon.stub(messageVerifier, 'checkAndRequestApp').resolves(true);
      });

      it('is relayed when this node fetched it after a peer announced it', async () => {
        const asked = { remoteCapabilities: new Set(), send: sinon.stub() };
        await fluxCommunication.handleCheckMessageHashPresent(objectHash(data), asked);
        sinon.assert.calledOnce(asked.send);

        await fluxCommunication.handleAppMessages(message, '127.0.0.5', '16127');

        sinon.assert.calledOnceWithExactly(announceSpy, objectHash(data), '127.0.0.5:16127', undefined);
      });

      it('is not relayed when it answers this node\'s own request for the hash', async () => {
        const answer = { data: { type: 'fluxappregister', version: 1, hash: 'requestedhash' } };

        await fluxCommunication.handleAppMessages(answer, '127.0.0.6', '16127');

        sinon.assert.notCalled(announceSpy);
      });
    });

    it('should announce a valid app message to peers', async () => {
      sinon.stub(messageStore, 'storeAppTemporaryMessage').resolves({ rebroadcast: true });
      const fromIp = '127.0.0.5';
      const port = '16127';
      const appSpecifications = {
        name: 'website',
        commands: [
          '--chain',
          'kusama',
        ],
        containerData: '/chaindata',
        cpu: 0.8,
        description: 'This is my test app',
        domains: [
          'testing.runonflux.io',
          'testing.runonflux.io',
          'testing.runonflux.io',
        ],
        enviromentParameters: [],
        hdd: 20,
        owner: ownerAddress,
        ram: 1800,
        repotag: 'yurinnick/folding-at-home:latest',
        tiered: false,
        containerPorts: [
          '30333',
          '9933',
          '9944',
        ],
        ports: [
          '31113',
          '31112',
          '31111',
        ],
        version: 2,
      };
      const type = 'fluxappregister';
      const version = 1;
      const timestamp = 1_592_988_806_887;
      const messageToSign = type + version + JSON.stringify(appSpecifications) + timestamp;
      const signature = verificationHelper.signMessage(messageToSign, privateKey);
      const messageToHash = type + version + JSON.stringify(appSpecifications) + timestamp + signature;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        timestamp: Date.now(),
        data:
        {
          type,
          version,
          appSpecifications,
          timestamp,
          signature,
          hash,
        },
      };

      const wsOutgoing = await connectWs();
      wsOutgoing.ip = '127.8.8.1';
      wsOutgoing.port = port;
      wsOutgoing._socket = {
        remoteAddress: '127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsOutgoing.on = sinon.stub();
      peerManager.add(wsOutgoing, wsOutgoing.ip, port, { source: PEER_SOURCE.RANDOM });

      const wsIncoming = await connectWs();
      wsIncoming.ip = '127.8.8.1';
      wsIncoming.port = port;
      wsIncoming._socket = {
        remoteAddress: '::ffff:127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsIncoming.on = sinon.stub();
      peerManager.add(wsIncoming, wsIncoming.ip, port, { source: PEER_SOURCE.INBOUND });

      await fluxCommunication.handleAppMessages(message, fromIp, port);

      sinon.assert.calledOnceWithExactly(announceSpy, objectHash(message.data), `${fromIp}:${port}`, undefined);
    }).timeout(10_000);

    it('should not send broadcast if signature is invalid', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const appSpecifications = {
        name: 'website',
        commands: [
          '--chain',
          'kusama',
        ],
        containerData: '/chaindata',
        cpu: 0.8,
        description: 'This is my test app',
        domains: [
          'testing.runonflux.io',
          'testing.runonflux.io',
          'testing.runonflux.io',
        ],
        enviromentParameters: [],
        hdd: 20,
        owner: ownerAddress,
        ram: 1800,
        repotag: 'yurinnick/folding-at-home:latest',
        tiered: false,
        containerPorts: [
          '30333',
          '9933',
          '9944',
        ],
        ports: [
          '31113',
          '31112',
          '31111',
        ],
        version: 2,
      };
      const type = 'fluxappregister';
      const version = 1;
      const timestamp = 1_592_988_806_887;
      const signature = 'testing1234invalidsignature';
      const messageToHash = type + version + JSON.stringify(appSpecifications) + timestamp + signature;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          version,
          appSpecifications,
          timestamp,
          signature,
          hash,
        },
      };

      await fluxCommunication.handleAppMessages(message, fromIp, port);

      sinon.assert.notCalled(announceSpy);
    });

    it('should not send broadcast if app data is invalid', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const appSpecifications = {
        name: 'website',
        randomProperty: 'testing1',
      };
      const type = 'fluxappregister';
      const version = 1;
      const timestamp = 1_592_988_806_887;
      const messageToSign = type + version + JSON.stringify(appSpecifications) + timestamp;
      const signature = verificationHelper.signMessage(messageToSign, privateKey);
      const messageToHash = type + version + JSON.stringify(appSpecifications) + timestamp + signature;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          version,
          appSpecifications,
          timestamp,
          signature,
          hash,
        },
      };

      await fluxCommunication.handleAppMessages(message, fromIp, port);

      sinon.assert.notCalled(announceSpy);
    });
  });

  describe('handleAppRunningMessage tests', () => {
    let announceSpy;

    before(requireMongo);

    beforeEach(async () => {
      peerManager.reset();
      await dbHelper.initiateDB();
      announceSpy = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should broadcast the app message if a proper data is given', async () => {
      // relay is gated on the event log saying the announcement was news
      sinon.stub(messageStore, 'releaseInstallingClaims').resolves({ released: 0 });
      sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      const fromIp = '127.0.0.5';
      const port = '16127';
      const type = 'fluxapprunning';
      const name = 'myApp';
      const version = 1;
      const timestamp = Date.now();
      const broadcastedAt = Date.now();
      const messageToHash = type + version + name + timestamp;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          name,
          broadcastedAt,
          version,
          hash,
          ip: fromIp,
        },
        timestamp,
      };

      await fluxCommunication.handleAppRunningMessage(message, fromIp, port);

      sinon.assert.calledOnceWithExactly(announceSpy, objectHash(message.data), `${fromIp}:${port}`, undefined);
    }).timeout(10_000);

    it('should not send broadcast if message is older than 3900 seconds', async () => {
      const fromIp = '127.0.0.5';
      const port = '16127';
      const type = 'fluxappregister';
      const name = 'myApp';
      const version = 1;
      const timestamp = 1_592_988_806_887;
      const broadcastedAt = Date.now() - (80 * 60 * 1000);
      const messageToHash = type + version + name + timestamp;
      const hash = await generalService.messageHash(messageToHash);
      const message = {
        data:
        {
          type,
          name,
          broadcastedAt,
          version,
          timestamp,
          hash,
          ip: fromIp,
        },
      };

      const wsOutgoing = await connectWs();
      wsOutgoing.ip = '127.8.8.1';
      wsOutgoing.port = port;
      wsOutgoing._socket = {
        remoteAddress: '127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsOutgoing.on = sinon.stub();
      peerManager.add(wsOutgoing, wsOutgoing.ip, port, { source: PEER_SOURCE.RANDOM });

      const wsIncoming = await connectWs();
      wsIncoming.ip = '127.8.8.1';
      wsIncoming.port = port;
      wsIncoming._socket = {
        remoteAddress: '::ffff:127.8.8.1',
        end: sinon.fake(() => true),
      };
      wsIncoming.on = sinon.stub();
      peerManager.add(wsIncoming, wsIncoming.ip, port, { source: PEER_SOURCE.INBOUND });

      await fluxCommunication.handleAppRunningMessage(message, fromIp, port);

      sinon.assert.notCalled(announceSpy);
    }).timeout(5000);

    const runningMessage = () => ({
      data: {
        type: 'fluxapprunning', version: 2, apps: [{ name: 'myApp', hash: 'myapphash' }], broadcastedAt: Date.now(), ip: '203.0.113.31:16127',
      },
      timestamp: Date.now(),
    });
    const apprunningPublished = (publish) => publish.getCalls().filter((call) => call.args[0] === 'network:apprunning');

    it('publishes and relays nothing for an announcement that is not news', async () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: false });
      sinon.stub(messageStore, 'releaseInstallingClaims').resolves({ released: 0 });
      const publish = sinon.stub(fluxEventBus, 'publish');

      await fluxCommunication.handleAppRunningMessage(runningMessage(), '127.0.0.5', '16127');

      expect(apprunningPublished(publish)).to.have.lengthOf(0);
      sinon.assert.notCalled(announceSpy);
    });

    it('publishes the apps an announcement that is news names, and relays it', async () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      sinon.stub(messageStore, 'releaseInstallingClaims').resolves({ released: 0 });
      const publish = sinon.stub(fluxEventBus, 'publish');
      const message = runningMessage();

      await fluxCommunication.handleAppRunningMessage(message, '127.0.0.5', '16127');

      const [call] = apprunningPublished(publish);
      expect(call.args[1]).to.deep.equal({ ip: '203.0.113.31:16127', apps: message.data.apps, cleared: false });
      sinon.assert.calledOnceWithExactly(announceSpy, objectHash(message.data), '127.0.0.5:16127', undefined);
    });
  });

  describe('the installing claim handlers', () => {
    // Each handler records the claim, stores the signed broadcast this node serves
    // to peers syncing from it, and relays the claim only once both are recorded.
    const handlers = [
      {
        name: 'handleAppInstallingMessage',
        type: 'fluxappinstalling',
        storeClaim: 'storeAppInstallingMessage',
        storeSigned: 'storeSignedAppInstallingBroadcast',
      },
      {
        name: 'handleAppInstallingErrorMessage',
        type: 'fluxappinstallingerror',
        storeClaim: 'storeAppInstallingErrorMessage',
        storeSigned: 'storeSignedAppInstallingErrorBroadcast',
      },
    ];
    const fromIp = '127.0.0.5';
    const port = '16127';
    const claim = (type) => ({
      timestamp: Date.now(),
      data: {
        type, version: 1, name: 'claimedapp', ip: '127.0.0.9:16127', broadcastedAt: Date.now(),
      },
    });
    let broadcastHash;

    beforeEach(() => {
      broadcastHash = sinon.stub(peerManager, 'broadcastHash');
      sinon.stub(log, 'error');
    });

    afterEach(() => {
      sinon.restore();
    });

    handlers.forEach(({
      name, type, storeClaim, storeSigned,
    }) => {
      describe(name, () => {
        beforeEach(() => {
          sinon.stub(messageStore, storeClaim).resolves(true);
        });

        it('a canary: relays a claim whose signed broadcast is stored', async () => {
          sinon.stub(messageStore, storeSigned).resolves();
          const message = claim(type);

          await fluxCommunication[name](message, fromIp, port);

          sinon.assert.calledOnceWithExactly(broadcastHash, objectHash(message.data), `${fromIp}:${port}`, undefined);
        });

        it('does not relay a claim whose signed broadcast could not be stored', async () => {
          const storeSignedStub = sinon.stub(messageStore, storeSigned).rejects(new MongoNetworkTimeoutError('connection timed out'));

          await fluxCommunication[name](claim(type), fromIp, port);

          sinon.assert.calledOnce(storeSignedStub);
          sinon.assert.notCalled(broadcastHash);
        });
      });
    });
  });


  describe('connectedPeers tests', () => {
    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.fake((param) => param);
      return res;
    };

    beforeEach(() => {
      peerManager.reset();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return connected peers\' ips', async () => {
      const port = '16127';
      const wsOutgoing1 = await connectWs();
      wsOutgoing1.ip = '127.8.8.1';
      wsOutgoing1.port = port;
      wsOutgoing1._socket = { remoteAddress: '127.8.8.1', end: sinon.fake(() => true) };
      wsOutgoing1.on = sinon.stub();
      peerManager.add(wsOutgoing1, wsOutgoing1.ip, port, { source: PEER_SOURCE.RANDOM });

      const wsOutgoing2 = await connectWs();
      wsOutgoing2.ip = '127.8.8.2';
      wsOutgoing2.port = port;
      wsOutgoing2._socket = { remoteAddress: '127.8.8.2', end: sinon.fake(() => true) };
      wsOutgoing2.on = sinon.stub();
      peerManager.add(wsOutgoing2, wsOutgoing2.ip, port, { source: PEER_SOURCE.RANDOM });

      const expectedResult = { status: 'success', data: ['127.8.8.1', '127.8.8.2'] };

      const res = generateResponse();

      await fluxCommunication.connectedPeers(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    }).timeout(5000);

    it('should empty list if no peers are connected', async () => {
      const res = generateResponse();
      const expectedResult = { status: 'success', data: [] };

      await fluxCommunication.connectedPeers(undefined, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('connectedPeersInfo tests', () => {
    const generateResponse = () => {
      const res = { test: 'testing' };
      res.status = sinon.stub().returns(res);
      res.json = sinon.fake((param) => param);
      return res;
    };

    beforeEach(() => {
      peerManager.reset();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return connected connected websockets', async () => {
      // peerManager.add creates FluxPeerSocket objects whose toPeerInfo() returns
      // { ip, port, latency: null, lastPingTime: null } for outbound peers
      const ws1 = await connectWs();
      ws1.ip = '127.0.3.1';
      ws1.port = '16127';
      ws1.on = sinon.stub();
      peerManager.add(ws1, '127.0.3.1', '16127', { source: PEER_SOURCE.RANDOM });

      const ws2 = await connectWs();
      ws2.ip = '192.168.0.0';
      ws2.port = '16127';
      ws2.on = sinon.stub();
      peerManager.add(ws2, '192.168.0.0', '16127', { source: PEER_SOURCE.RANDOM });

      const expectedResult = {
        status: 'success',
        data: [
          {
            ip: '127.0.3.1',
            port: '16127',
            latency: null,
            lastPingTime: null,
          },
          {
            ip: '192.168.0.0',
            port: '16127',
            latency: null,
            lastPingTime: null,
          },
        ],
      };

      const res = generateResponse();

      await fluxCommunication.connectedPeersInfoAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should empty list if no peers are connected', async () => {
      const res = generateResponse();
      const expectedResult = { status: 'success', data: [] };

      await fluxCommunication.connectedPeersInfoAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('removePeer tests', () => {
    let verificationHelperStub;

    beforeEach(async () => {
      peerManager.reset();

      // Add two outbound peers via peerManager
      const ws1 = await connectWs();
      ws1.ip = '127.0.3.1';
      ws1.port = '16127';
      ws1.close = () => true;
      ws1.on = sinon.stub();
      peerManager.add(ws1, '127.0.3.1', '16127', { source: PEER_SOURCE.RANDOM });

      const ws2 = await connectWs();
      ws2.ip = '192.168.0.0';
      ws2.port = '16137';
      ws2.close = () => true;
      ws2.on = sinon.stub();
      peerManager.add(ws2, '192.168.0.0', '16137', { source: PEER_SOURCE.RANDOM });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should close the connection with the ip given if it exists', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const expectedResult = {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'Outgoing connection to 127.0.3.1:16127 closed',
        },
      };
      const req = {
        inputs: {
          ip: '127.0.3.1',
          port: 16_127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    }).timeout(5000);

    it('should issue a warning if a connection does not exist', async () => {
      // Clear peers so none exist
      peerManager.reset();
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const expectedResult = {
        status: 'warning',
        data: {
          code: undefined,
          name: undefined,
          message: 'Connection to 127.0.3.1:16127 does not exists.',
        },
      };
      const req = {
        inputs: {
          ip: '127.0.3.1',
          port: 16_127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });

    it('is routed with ip required', () => {
      const route = routeTable.find((entry) => entry.handler === 'fluxCommunication#removePeer');
      expect(route.inputs).to.deep.equal({ ip: 'string' });
    });

    it('should issue an error message if user is unauthorized', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const expectedResult = {
        status: 'error',
        data: {
          code: 401,
          name: 'Unauthorized',
          message: 'Unauthorized. Access denied.',
        },
      };
      const req = {
        inputs: {
          ip: '127.0.3.1',
          port: 16_127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removePeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });
  });

  describe('removeIncomingPeer tests', () => {
    let verificationHelperStub;

    beforeEach(async () => {
      peerManager.reset();

      const port = '16127';

      const wsIncoming1 = await connectWs();
      wsIncoming1.ip = '127.0.3.1';
      wsIncoming1.port = port;
      wsIncoming1.close = () => true;
      wsIncoming1.on = sinon.stub();
      peerManager.add(wsIncoming1, '127.0.3.1', port, { source: PEER_SOURCE.INBOUND });

      const wsIncoming2 = await connectWs();
      wsIncoming2.ip = '192.168.0.0';
      wsIncoming2.port = port;
      wsIncoming2.close = () => true;
      wsIncoming2.on = sinon.stub();
      peerManager.add(wsIncoming2, '192.168.0.0', port, { source: PEER_SOURCE.INBOUND });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should close the connection with the ip given if it exists', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const expectedResult = {
        status: 'success',
        data: {
          code: undefined,
          name: undefined,
          message: 'Incoming connection to 127.0.3.1:16127 closed',
        },
      };
      const req = {
        inputs: {
          ip: '127.0.3.1',
          port: 16_127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    }).timeout(5000);

    it('should issue a warning if a connection does not exist', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const expectedResult = {
        status: 'warning',
        data: {
          code: undefined,
          name: undefined,
          message: 'Connection from 127.0.4.1:16127 does not exists.',
        },
      };
      const req = {
        inputs: {
          ip: '127.0.4.1',
          port: 16_127,
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });

    it('is routed with ip required', () => {
      const route = routeTable.find((entry) => entry.handler === 'fluxCommunication#removeIncomingPeer');
      expect(route.inputs).to.deep.equal({ ip: 'string' });
    });

    it('should issue an error message if user is unauthorized', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const expectedResult = {
        status: 'error',
        data: {
          code: 401,
          name: 'Unauthorized',
          message: 'Unauthorized. Access denied.',
        },
      };
      const req = {
        inputs: {
          ip: '127.0.3.1',
        },
      };

      const generateResponse = () => ({
        status: sinon.stub(),
        json: sinon.stub(),
      });

      const res = generateResponse();

      await fluxCommunication.removeIncomingPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });
  });

  describe('startDiscoveryApi', () => {
    afterEach(() => sinon.restore());

    it('starts discovery and records the operator\'s word for the node\'s next boots', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(nodeDownService, 'start');
      const marked = sinon.stub(nodeStartupRepository, 'markDiscoveryStarted').resolves();
      const res = { json: sinon.stub() };

      await fluxCommunication.startDiscoveryApi({ headers: {} }, res);

      sinon.assert.calledOnce(marked);
      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('records nothing for a caller without the privilege', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const marked = sinon.stub(nodeStartupRepository, 'markDiscoveryStarted').resolves();
      const res = { json: sinon.stub() };

      await fluxCommunication.startDiscoveryApi({ headers: {} }, res);

      sinon.assert.notCalled(marked);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });

  describe('initiateAndHandleConnection refuses this node itself', () => {
    // Dials are made only while this node accepts peers (it is confirmed).
    beforeEach(() => { peerManager.acceptingConnections = true; });
    afterEach(() => { peerManager.acceptingConnections = false; });

    let selfRefusalServer;

    beforeEach(() => {
      peerManager.reset();
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
    });

    afterEach(() => {
      if (selfRefusalServer) {
        selfRefusalServer.close();
        selfRefusalServer = null;
      }
      sinon.restore();
      peerManager.reset();
    });

    // Every outbound dial arrives here - manual, deterministic, reconnect and
    // random - and only one of those callers filtered its own address before
    // calling. The reconnect queue in particular re-dials whatever it holds
    // without asking whose address it is. A self-connection is not just a wasted
    // socket: it takes a peer slot, is offered back as a peer to gossip and to
    // sync from, and answers every question with what this node already knows.
    it('refuses to connect to this node\'s own address', async () => {
      peerManager.reset();

      await fluxCommunication.initiateAndHandleConnection('44.192.51.11:16127');

      expect(peerManager.outboundCount).to.equal(0);
      expect(peerManager.isPending('44.192.51.11:16127'), 'left itself marked pending').to.equal(false);
    });

    // The control: without it, "refuses its own address" passes just as well on
    // a node that refuses EVERY address.
    //
    // Against a server this process started, not a public one. It used to dial
    // 44.192.51.12:16127 - a real address on the internet - and then assert only
    // that this node had not marked ITSELF, which is true whether the dial
    // connected, was refused, or never happened. A local server makes the
    // control say what it means: the other node is actually connected to.
    it('still connects to a different node at the same port', async () => {
      peerManager.reset();
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: false, height: 0 });
      // An ephemeral port on 127.0.0.1, because 127.0.0.2 is not bound by
      // default on macOS. The guard allows any port THIS process is listening
      // on, which is the whole point of dialling our own server.
      selfRefusalServer = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
      await new Promise((resolve) => { selfRefusalServer.on('listening', resolve); });
      const target = `127.0.0.1:${selfRefusalServer.address().port}`;

      await fluxCommunication.initiateAndHandleConnection(target);
      await waitFor(() => peerManager.outboundCount === 1);

      expect(peerManager.has(target), 'a different node was refused too').to.equal(true);
      expect(peerManager.has('44.192.51.11:16127'), 'connected to itself after all').to.equal(false);
    });

  });

  // Where the dial gets that address from. Asking benchmark is an uncached RPC
  // and this runs on every attempt - discovery's deterministic loop, the
  // reconnect queue, the random draw, the manual add and /flux/addpeer - so it
  // asks the peer manager, which is told every refresh by the one place the node
  // learns what it is, and already answers this same question for the sync draw.
  describe('initiateAndHandleConnection asks the owner for this node\'s address', () => {
    // Dials are made only while this node accepts peers (it is confirmed).
    beforeEach(() => { peerManager.acceptingConnections = true; });
    afterEach(() => { peerManager.acceptingConnections = false; });

    let fetched;

    beforeEach(() => {
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
      fetched = sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('44.192.51.11:16127');
    });

    afterEach(() => {
      sinon.restore();
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
    });

    it('does not ask benchmark once the node has been told its own address', async () => {
      peerManager.setOwnSocketAddress('44.192.51.11:16127');

      await fluxCommunication.initiateAndHandleConnection('44.192.51.11:16127');

      sinon.assert.notCalled(fetched);
      expect(peerManager.outboundCount, 'dialled itself').to.equal(0);
    });

    // The value the owner holds is the one that decides, so a dial refuses
    // itself on it - not on whatever benchmark would have said.
    it('refuses this node on the address the owner holds', async () => {
      peerManager.setOwnSocketAddress('44.192.51.99:16127');

      await fluxCommunication.initiateAndHandleConnection('44.192.51.99:16127');

      sinon.assert.notCalled(fetched);
      expect(peerManager.isPending('44.192.51.99:16127'), 'left itself marked pending').to.equal(false);
    });

    // A dial can arrive before the first refresh has happened. Asking once then
    // is right; asking every time is what this replaces.
    it('asks once when the node has not been told yet', async () => {
      await fluxCommunication.initiateAndHandleConnection('44.192.51.11:16127');

      sinon.assert.calledOnce(fetched);
      expect(peerManager.outboundCount).to.equal(0);
    });
  });

  describe('the crossing-dial rule: the pair keeps the connection the lower address dialed', () => {
    // Dials are made only while this node accepts peers (it is confirmed).
    beforeEach(() => { peerManager.acceptingConnections = true; });
    afterEach(() => { peerManager.acceptingConnections = false; });

    let port;
    let key;
    let held;

    beforeEach(async () => {
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: false, height: 0 });
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
      ({ port } = localWsServer.address());
      key = `127.0.0.1:${port}`;
      // The pair's other connection, held as the far end's inbound dial.
      held = await connectWs();
      held.on = sinon.stub();
    });

    afterEach(() => {
      sinon.restore();
      peerManager.reset();
      peerManager.setOwnSocketAddress(null);
    });

    // The dial's own socket, as the server accepted it.
    const nextServerSocket = () => new Promise((resolve) => {
      localWsServer.once('connection', (ws) => resolve(ws));
    });

    // Both ends can dial the same pair at once, and each then holds the other's
    // dial when its own opens. Both ends keep the connection the lower address
    // dialed; until this node knows its own address it cannot order the pair,
    // and the held connection stays.
    it('a dial opening into a live held pair closes itself while this node cannot order the pair', async () => {
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      // Land the held connection while the dial is still handshaking.
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      expect(original, 'the held connection is in place before the dial opens').to.not.equal(undefined);

      await dial;
      const dialSocket = await dialAccepted;
      // Settled one way or the other: the dial closed itself, or it was held.
      await waitFor(() => dialSocket.readyState === WebSocket.CLOSED || peerManager.outboundCount > 0, 5000);

      expect(peerManager.get(key), 'the held connection is still the one held').to.equal(original);
      expect(peerManager.get(key).direction).to.equal('inbound');
      expect(held.readyState, 'the held connection was never closed').to.equal(WebSocket.OPEN);
      expect(dialSocket.readyState, 'the dial that lost the race is closed').to.equal(WebSocket.CLOSED);
      expect(peerManager.outboundCount).to.equal(0);
      expect(peerManager.inboundCount).to.equal(1);
    });

    it('a dial opening into a live held inbound replaces it when this node has the lower address', async () => {
      peerManager.setOwnSocketAddress('1.1.1.1:16127');
      const resolve = sinon.spy(peerManager, 'resolveCrossing');
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      const lost = [];
      const onLost = (lostKey, connectionId, how) => lost.push({ lostKey, connectionId, how });
      peerManager.on('peerDisconnected', onLost);

      await dial;
      await dialAccepted;
      await waitFor(() => peerManager.outboundCount === 1, 5000);

      expect(peerManager.get(key)).to.not.equal(original);
      expect(peerManager.get(key).direction).to.equal('outbound');
      expect(peerManager.inboundCount).to.equal(0);
      sinon.assert.calledOnceWithExactly(resolve, original, 'outbound');
      peerManager.removeListener('peerDisconnected', onLost);
      expect(lost, 'the closed half of a crossing is announced as one').to.deep.equal([
        { lostKey: key, connectionId: original.connectionId, how: { crossing: true } },
      ]);
      await waitFor(() => held.readyState === WebSocket.CLOSED, 5000);
    });

    it('the owner of a pair dials a peer it holds inbound and swaps its own connection in, though the peer has the lower address', async () => {
      peerManager.setOwnSocketAddress('200.1.1.1:16127');
      peerManager.setPairOwner(() => 'self');
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      const counts = [];
      const onAdded = () => counts.push(peerManager.getNumberOfPeers());
      peerManager.on('peerConnected', onAdded);
      try {
        const dialAccepted = nextServerSocket();
        const settled = [];
        await fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC, { replaceHeld: true, onSettle: (r) => settled.push(r) });
        await dialAccepted;
        await waitFor(() => peerManager.outboundCount === 1, 5000);

        expect(peerManager.get(key)).to.not.equal(original);
        expect(peerManager.get(key).direction).to.equal('outbound');
        expect(peerManager.inboundCount).to.equal(0);
        expect(counts, 'the pair is held throughout').to.deep.equal([1]);
        expect(settled).to.deep.equal([true]);
      } finally {
        peerManager.removeListener('peerConnected', onAdded);
        peerManager.setPairOwner(null);
      }
    });

    it('a dial to a peer held outbound is not made again, replaceHeld or not', async () => {
      const ws = await connectWs();
      ws.on = sinon.stub();
      peerManager.add(ws, '127.0.0.1', port, { source: PEER_SOURCE.DETERMINISTIC });
      expect(peerManager.get(key).direction).to.equal('outbound');
      const settled = [];
      await fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC, { replaceHeld: true, onSettle: (r) => settled.push(r) });
      expect(settled).to.deep.equal([true]);
      expect(peerManager.isPending(key)).to.equal(false);
      ws.close();
    });

    it('a dial opening into a live held inbound closes itself when the peer has the lower address', async () => {
      peerManager.setOwnSocketAddress('200.1.1.1:16127');
      const resolve = sinon.spy(peerManager, 'resolveCrossing');
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);

      await dial;
      const dialSocket = await dialAccepted;
      await waitFor(() => dialSocket.readyState === WebSocket.CLOSED || peerManager.outboundCount > 0, 5000);

      expect(peerManager.get(key)).to.equal(original);
      expect(peerManager.get(key).direction).to.equal('inbound');
      expect(held.readyState).to.equal(WebSocket.OPEN);
      expect(dialSocket.readyState).to.equal(WebSocket.CLOSED);
      sinon.assert.calledOnceWithExactly(resolve, original, 'outbound');
    });

    it('a dial completing into a dead held connection replaces it', async () => {
      const dialAccepted = nextServerSocket();
      const dial = fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC);
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      held.terminate();
      expect(original.isAlive, 'the held connection reads as dead').to.equal(false);
      const lost = [];
      const onLost = (lostKey, connectionId, how) => lost.push({ lostKey, connectionId, how });
      peerManager.on('peerDisconnected', onLost);

      await dial;
      await dialAccepted;
      await waitFor(() => peerManager.outboundCount === 1, 5000);

      expect(peerManager.get(key)).to.not.equal(original);
      expect(peerManager.get(key).direction).to.equal('outbound');
      expect(peerManager.inboundCount).to.equal(0);
      peerManager.removeListener('peerDisconnected', onLost);
      expect(lost.filter((l) => l.connectionId === original.connectionId).map((l) => l.how),
        'a dead connection replaced is no crossing').to.not.deep.include({ crossing: true });
    });
  });

  describe('initiateAndHandleConnection tests', () => {
    // Dials are made only while this node accepts peers (it is confirmed).
    beforeEach(() => { peerManager.acceptingConnections = true; });
    afterEach(() => { peerManager.acceptingConnections = false; });

    it('an unconfirmed node dials nobody, whoever asks: the dial settles as no dial before any socket is opened', async () => {
      peerManager.acceptingConnections = false;
      const onSettle = sinon.stub();
      await fluxCommunication.initiateAndHandleConnection('10.0.0.5:16127', 'deterministic', { onSettle });
      sinon.assert.calledOnceWithExactly(onSettle, null);
      expect(peerManager.isPending('10.0.0.5:16127')).to.equal(false);
      sinon.assert.notCalled(fluxNetworkHelper.getLocalSocketAddress);
    });

    it('a locked-out node dials nobody, whoever asks: the dial settles as no dial before any socket is opened', async () => {
      const locked = sinon.stub(nodeDownService, 'isLockedOut').returns(true);
      try {
        const onSettle = sinon.stub();
        await fluxCommunication.initiateAndHandleConnection('10.0.0.5:16127', 'deterministic', { onSettle });
        sinon.assert.calledOnceWithExactly(onSettle, null);
      } finally {
        locked.restore();
      }
    });

    before(function () { if (process.platform !== 'linux') this.skip(); });

    let wsserver;
    let logSpy;
    let lruRateLimitStub;
    let daemonStatusStub;

    beforeEach(() => {
      logSpy = sinon.spy(log, 'info');
      lruRateLimitStub = sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      peerManager.reset();
      daemonStatusStub = sinon.stub(daemonStatus, 'daemonSyncState');
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
      // Every routed type here is stored, and a stored type is skipped until the local database is prepared.
      capabilities.setForTests('localDbPrepared', true);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
      if (wsserver && typeof wsserver.close === 'function') {
        wsserver.close();
      }
    });

    it('Should add server to outgoing connections after connection have been established', async () => {
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', () => {
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
      daemonStatusStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });
      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);
      await waitFor(() => peerManager.outboundCount === 1);

      const peer = peerManager.get(`${ip}:16127`);
      expect(peer).to.not.be.undefined;
      expect(peer.ip).to.equal(ip);
    });

    it('should remove peer if server has closed', async () => {
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', (ws) => {
          // Close the websocket connection from server side
          setTimeout(() => {
            ws.close();
            wss.close();
          }, 100);
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
      daemonStatusStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });

      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);

      // Wait for the close event to be processed
      await new Promise((resolve) => {
        let giveUp = null;
        const checkInterval = setInterval(() => {
          if (peerManager.outboundCount === 0) {
            clearInterval(checkInterval);
            clearTimeout(giveUp);
            resolve();
          }
        }, 100);
        // Timeout after 3 seconds
        giveUp = setTimeout(() => {
          clearInterval(checkInterval);
          resolve();
        }, 3000);
      });

      expect(peerManager.outboundCount).to.equal(0);
      sinon.assert.calledWith(logSpy, 'Outgoing connection to 127.0.0.2:16127 closed with code 1005');
      sinon.assert.calledWith(logSpy, 'Connection 127.0.0.2:16127 removed from peerManager (outbound, code: 1005)');
    }).timeout(5000);

    it('should not react to the message if rate limit is exceeded', async () => {
      const message = JSON.stringify({
        timestamp: Date.now(),
        pubKey: '1234asd',
        data: {
          type: 'fluxapprunning',
        },
      });
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', (ws) => {
          ws.send(message);
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
      daemonStatusStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });
      lruRateLimitStub.returns(false);
      const checkObjectSpy = sinon.spy(fluxCommunicationUtils, 'verifyOriginalFluxBroadcast');
      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);
      await waitFor(() => peerManager.outboundCount === 1);

      sinon.assert.notCalled(checkObjectSpy);
    });

    it('should close the connection if peer is added to blockedList', async () => {
      const message = JSON.stringify({
        timestamp: Date.now(),
        pubKey: '1234asd',
        signature: 'blabla',
        version: 1,
        data: {
          type: 'fluxapprunning',
        },
      });
      const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
        wss.on('connection', (ws) => {
          ws.send(message);
          resolve();
        });
        // eslint-disable-next-line no-param-reassign
        wss.onerror = (err) => {
          reject(err);
        };
      });
      const ip = '127.0.0.2';
      wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
      daemonStatusStub.returns({
        data:
        {
          synced: false,
          height: 0,
        },
      });
      lruRateLimitStub.returns(true);
      const hasCacheStub = sinon.stub(FluxTTLCache.prototype, 'has');
      hasCacheStub.withArgs('1234asd').returns(true);
      const websocketCloseSpy = sinon.spy(WebSocket.prototype, 'close');

      await fluxCommunication.initiateAndHandleConnection(ip);

      await waitForWsConnected(wsserver);
      // Wait for the full close cycle: close() → onclose → remove()
      await waitFor(() => logSpy.calledWith('Connection 127.0.0.2:16127 removed from peerManager (outbound, code: 4006)'));

      sinon.assert.calledWithExactly(websocketCloseSpy, 4006, 'blocked list');
      sinon.assert.calledWith(logSpy, 'Closing outbound connection, peer is on blockedList');
      sinon.assert.calledWith(logSpy, 'Outgoing connection to 127.0.0.2:16127 closed with code 4006');
      sinon.assert.calledWith(logSpy, 'Connection 127.0.0.2:16127 removed from peerManager (outbound, code: 4006)');
    });

    const appRequestCommands = ['fluxapprequest'];
    // eslint-disable-next-line no-restricted-syntax
    for (const command of appRequestCommands) {
      // eslint-disable-next-line no-loop-func
      it(`should handle the ${command} message properly`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: {
            type: `${command}`,
          },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => {
            reject(err);
          };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        const verifyFluxBroadcastStub = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        const respondWithAppMessageStub = sinon.stub(fluxCommunicationMessagesSender, 'respondWithAppMessage').returns(true);
        daemonStatusStub.returns({
          data:
          {
            synced: false,
            height: 0,
          },
        });
        await fluxCommunication.initiateAndHandleConnection(ip);

        await waitForWsConnected(wsserver);
        await waitFor(() => respondWithAppMessageStub.called);

        sinon.assert.calledOnceWithExactly(verifyFluxBroadcastStub, JSON.parse(message), undefined, sinon.match.number);
        sinon.assert.calledWith(respondWithAppMessageStub, JSON.parse(message));
      });
    }

    const registerUpdateAppList = ['zelappregister', 'zelappupdate', 'fluxappregister', 'fluxappupdate'];
    // eslint-disable-next-line no-restricted-syntax
    for (const command of registerUpdateAppList) {
      // eslint-disable-next-line no-loop-func
      it(`should handle the ${command} message properly`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: {
            type: `${command}`, version: 1, appSpecifications: { name: 'app' }, hash: 'a'.repeat(64), timestamp: Date.now(), signature: 'ownersig',
          },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => {
            reject(err);
          };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        const verifyFluxBroadcast = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        sinon.stub(tempMessageHold, 'isPaidAndMissing').resolves(false);
        const holdStub = sinon.stub(tempMessageHold, 'hold').resolves(1);
        daemonStatusStub.returns({
          data:
          {
            synced: false,
            height: 0,
          },
        });
        await fluxCommunication.initiateAndHandleConnection(ip);

        await waitForWsConnected(wsserver);
        await waitFor(() => holdStub.called);

        sinon.assert.calledOnceWithExactly(verifyFluxBroadcast, JSON.parse(message), undefined, sinon.match.number);
        expect(holdStub.firstCall.args[0][0].message).to.deep.equal(JSON.parse(message).data);
      });
    }

    const appRunningMessageList = ['fluxapprunning'];
    // eslint-disable-next-line no-restricted-syntax
    for (const command of appRunningMessageList) {
      // eslint-disable-next-line no-loop-func
      it(`should handle the ${command} message properly`, async () => {
        const message = JSON.stringify({
          timestamp: Date.now(),
          pubKey: '1234asd',
          signature: 'blabla',
          version: 1,
          data: { ...wellFormedRunning(), type: `${command}`, ip: '127.0.0.2:16127' },
        });
        const waitForWsConnected = (wss) => new Promise((resolve, reject) => {
          wss.on('connection', (ws) => {
            ws.send(message);
            resolve();
          });
          // eslint-disable-next-line no-param-reassign
          wss.onerror = (err) => {
            reject(err);
          };
        });
        const ip = '127.0.0.2';
        wsserver = new WebSocket.Server({ host: '127.0.0.2', port: 16_127 });
        lruRateLimitStub.returns(true);
        sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
        const verifyFluxBroadcast = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').returns({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
        sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
        // the announcement is recorded on the event log (37376a976); the log's
        // answer is what gates the relay, and this one advances nothing
        const storeAppStateEventStub = sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: false });
        sinon.stub(messageStore, 'releaseInstallingClaims').resolves({ released: 0 });
        daemonStatusStub.returns({
          data:
          {
            synced: false,
            height: 0,
          },
        });
        await fluxCommunication.initiateAndHandleConnection(ip);

        await waitForWsConnected(wsserver);
        await waitFor(() => storeAppStateEventStub.called);

        sinon.assert.calledOnceWithExactly(verifyFluxBroadcast, JSON.parse(message), undefined, sinon.match.number);
        sinon.assert.calledOnceWithExactly(
          storeAppStateEventStub,
          messageStore.APP_STATE_EVENT_TYPES.APPRUNNING,
          { signedBroadcast: JSON.parse(message), announcer: null },
        );
      });
    }
  });

  describe('addPeer tests', () => {
    const generateResponse = () => ({
      status: sinon.stub(),
      json: sinon.stub(),
    });

    beforeEach(() => {
      peerManager.reset();
      // A queued connection resolves this node's address first, which
      // unstubbed is a real RPC to the benchmark daemon.
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('44.192.51.11:16127');
      // addPeer answers, then opens the socket from a setImmediate. It gates on
      // `has`, so marking peers pending leaves the response under test intact
      // while stopping the fixture IP from actually being dialled.
      sinon.stub(peerManager, 'isPending').returns(true);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is routed with ip required', () => {
      const route = routeTable.find((entry) => entry.handler === 'fluxCommunication#addPeer');
      expect(route.inputs).to.deep.equal({ ip: 'string' });
    });

    it('should return error message if peer is already added', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);

      const ip = '123.4.1.1';
      const port = '16127';

      const req = {
        inputs: {
          ip,
          port,
        },
      };

      const expectedResult = {
        status: 'error',
        data: {
          code: undefined,
          message: `Already connected to ${ip}:${port}`,
          name: undefined,
        },
      };

      // Add the peer via peerManager so addPeer sees it as already connected
      const socket = await connectWs();
      socket.ip = ip;
      socket.port = port;
      socket.on = sinon.stub();
      peerManager.add(socket, ip, port, { source: PEER_SOURCE.RANDOM });

      const res = generateResponse();

      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
    });

    it('should return error message if user is unauthorized', async () => {
      const ip = '123.4.1.1';
      const port = '16127';
      const req = {
        inputs: {
          ip,
          port,
        },
      };

      const res = generateResponse();

      const expectedMessage = {
        status: 'error',
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);

      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedMessage);
    });

    it('should return success message if connection can be initiated', async () => {
      const ip = '123.4.1.1';
      const port = '16127';
      const req = {
        inputs: {
          ip,
          port,
        },
      };

      const res = generateResponse();

      const expectedMessage = {
        status: 'success',
        data: {
          code: undefined,
          message: 'Outgoing connection to 123.4.1.1:16127 initiated',
          name: undefined,
        },
      };

      const verificationStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);

      await fluxCommunication.addPeer(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedMessage);
      sinon.assert.calledOnceWithExactly(verificationStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });
  });

  describe('initializeDiscovery', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('gives the peer manager the fleet size from the network state', () => {
      sinon.stub(capabilities, 'onUp');
      sinon.stub(capabilities, 'onDown');
      sinon.stub(networkStateService, 'nodeCount').returns(1234);

      fluxCommunication.initializeDiscovery();

      expect(peerManager.numberOfFluxNodes).to.equal(1234);
    });
  });

  // Completion is counted per peer, so a completion that does not say which
  // peer it came from cannot be counted at all. These handlers have had the key
  // in scope all along - they log it, and publish it on sync:chunkVerified two
  // lines earlier - and this is what makes them hand it on.
  // A synced state event is recorded under its own broadcast time, and the order it
  // arrives in says nothing about when it was sent: a restart replays every
  // unexpired event, so a node's old sigterm routinely lands after its newer
  // apprunning. What it changes belongs to messageStore; the handler has to hand
  // over the event as it was sent for that to work.
  describe('a synced state event is applied by its own broadcast time', () => {
    const PEER_SOCKET = { key: '10.0.0.9:16127', connectionId: 7 };
    const SENDER = '203.0.113.7:16127';
    const envelope = { version: 1, timestamp: 1, pubKey: 'PUB', signature: 'SIG' };
    beforeEach(() => {
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').resolves({ pubkey: 'PUB' });
      sinon.stub(verifyPool, 'verify').callsFake(async (items) => items.map(() => true));
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({ collection: () => ({}) }) });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('hands an appremoved to messageStore with the app and the time it was sent', async () => {
      const broadcastedAt = Date.now() - 30 * 60 * 1000;
      const data = { type: 'fluxappremoved', version: 1, appName: 'app', ip: SENDER, broadcastedAt };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'appremoved', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(messageStore.storeAppStateEvent, 'appremoved', { message: data, envelope, announcer: sinon.match.any });
    });

    it('records a synced move, as a move that arrives by gossip is', async () => {
      const NEW = '198.51.100.40:16127';
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: SENDER, newIP: NEW, broadcastedAt: Date.now() - 60_000,
      };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'ipchanged', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.calledOnceWithExactly(messageStore.storeAppStateEvent, 'ipchanged', { message: data, envelope, announcer: sinon.match.any });
      sinon.assert.calledOnceWithExactly(messageStore.storeIPChangedMessage, data);
      sinon.assert.callOrder(messageStore.storeAppStateEvent, messageStore.storeIPChangedMessage);
    });

    it('drops a synced move away from an address listed under another key, though the signer is listed at the new one', async () => {
      const NEW = '198.51.100.40:16127';
      networkStateService.getFluxnodeBySocketAddress.callsFake(async (address) => (address === NEW ? { pubkey: 'PUB' } : { pubkey: 'OTHER' }));
      const data = {
        type: 'fluxipchanged', version: 1, oldIP: SENDER, newIP: NEW, broadcastedAt: Date.now() - 60_000,
      };

      await fluxCommunication.handleAppRunningSyncResponse({
        data: { type: 'fluxapprunningsync', messages: [{ type: 'ipchanged', ip: SENDER, envelope, data }], done: true },
      }, PEER_SOCKET);

      sinon.assert.notCalled(messageStore.storeAppStateEvent);
      sinon.assert.notCalled(messageStore.storeIPChangedMessage);
    });
  });

  describe('a sync response says which peer completed it, and whether it declined', () => {
    const PEER = '198.51.100.7:16127';
    // The handlers are given the SOCKET, because a response is an answer to a
    // request written into one connection - not to whatever holds that address
    // next. `wanted` stands in for the orchestrator's request record.
    const PEER_SOCKET = { key: PEER, connectionId: 41 };
    let wanted;
    let completions;
    let refusals;
    let progress;
    let handler;
    let refusedHandler;
    let progressHandler;

    beforeEach(() => {
      completions = [];
      refusals = [];
      progress = [];
      handler = (syncType, peerKey) => completions.push({ syncType, peerKey });
      refusedHandler = (syncType, peerKey) => refusals.push({ syncType, peerKey });
      progressHandler = (peerKey) => progress.push(peerKey);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, handler);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, refusedHandler);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, progressHandler);
      capabilities.setForTests(['localDbPrepared', 'appRegistryConsistent'], true);
      wanted = (socket) => socket === PEER_SOCKET;
      sinon.stub(peerManager, 'isSyncResponseWanted').callsFake((socket) => wanted(socket));
      sinon.stub(peerManager, 'isSyncArrivalWanted').callsFake((socket) => wanted(socket));
      // The dispatcher verifies the envelope before it reaches a handler, and
      // these fixtures carry no signature. Stubbed so the chain under test is
      // arrival -> queue -> handler rather than the envelope check.
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
      // An empty final batch is the whole path here: processInSlices does nothing.
      // (The location prune that used to need a store here is gone: messageStore no
      // longer maintains the materialized cache.)
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({ collection: () => ({}) }) });
    });

    afterEach(() => {
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, handler);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, refusedHandler);
      appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, progressHandler);
      capabilities.resetForTests();
      sinon.restore();
    });

    // All four streams a request asks for. The peer is credited once every one
    // of them has ended, so each has to name the peer it came from and each has
    // to tell a refusal from an empty survey - the temp stream included, which
    // used to report neither and left the peer credited on three.
    const cases = [
      ['apprunning', 'fluxapprunningsync', 'handleAppRunningSyncResponse'],
      ['appinstalling', 'fluxappinstallingsync', 'handleAppInstallingSyncResponse'],
      ['apperrors', 'fluxappinstallingerrorssync', 'handleAppInstallingErrorsSyncResponse'],
      ['apptemp', 'fluxapptempsync', 'handleTempSyncResponse'],
    ];

    cases.forEach(([syncType, wireType, fn]) => {
      it(`names the peer on the ${syncType} completion`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([{ syncType, peerKey: PEER }]);
      });

      it(`says nothing until the ${syncType} response is done`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);

        expect(completions).to.deep.equal([]);
      });

      // Declining is an answer, and it is not a completion. Counting it was the
      // defect: three booting peers could tell a node the network was empty.
      it(`reports a declined ${syncType} response as a refusal, not a completion`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true, refused: true } }, PEER_SOCKET);

        expect(refusals).to.deep.equal([{ syncType, peerKey: PEER }]);
        expect(completions, 'a refusal was counted as a completed survey').to.deep.equal([]);
      });

      // A network with nothing running answers with an empty list, and that IS
      // a survey. If it read as a refusal such a fleet would never sync.
      it(`counts an empty ${syncType} response as a completion`, async () => {
        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([{ syncType, peerKey: PEER }]);
        expect(refusals).to.deep.equal([]);
      });

      // Progress is announced where a response ARRIVES, so a handler that has
      // not run yet - or is slow - cannot make a peer look silent. Asserted
      // through the dispatcher, because that is where arrival happens; calling
      // the handler directly skips the very step under test.
      it(`reports every ${syncType} arrival as progress, not only the last`, async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        await dispatch({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);
        await dispatch({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);
        await dispatch({ data: { type: wireType, messages: [], done: true } }, PEER_SOCKET);

        expect(progress).to.deep.equal([PEER, PEER, PEER]);
        expect(completions, 'a mid-answer batch was counted as a completion').to.deep.equal([{ syncType, peerKey: PEER }]);
      });

      it(`reports no ${syncType} progress for a refusal`, async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        await dispatch({ data: { type: wireType, messages: [], done: true, refused: true } }, PEER_SOCKET);

        expect(progress, 'a refusal kept its request alive as though it were working').to.deep.equal([]);
      });

      // THE DEADLINE EXISTS TO TAKE THE SLOT BACK. Credited on arrival alone,
      // unverifiable bytes renewed it: a peer sending rubbish inside every stall
      // window held one of the answers this node needs for the whole attempt
      // while never answering at all, and the deadline that would have offered
      // its slot to someone else could not fire.
      it(`credits no ${syncType} progress for a chunk that fails verification`, async () => {
        fluxCommunicationUtils.verifyFluxBroadcast
          .resolves(fluxCommunicationUtils.VerifyResult.MALFORMED);
        const dispatch = peerManager.syncResponseDispatcher;

        await dispatch({ data: { type: wireType, messages: [], done: false } }, PEER_SOCKET);

        expect(progress, 'unverifiable bytes renewed the deadline that reclaims the slot')
          .to.deep.equal([]);
        expect(completions, 'an unverifiable chunk was counted as an answer').to.deep.equal([]);
      });

      // ip:port names a node; the request was written into a connection. A peer
      // that dropped and dialled back in has not answered anything, and
      // crediting it would let a reconnect complete a survey it never made.
      it(`ignores a ${syncType} response arriving on a connection nobody asked`, async () => {
        const reconnected = { key: PEER, connectionId: PEER_SOCKET.connectionId + 1 };

        await fluxCommunication[fn]({ data: { type: wireType, messages: [], done: true } }, reconnected);

        expect(completions, 'an unasked connection completed a sync under an asked peer\'s name').to.deep.equal([]);
        expect(progress).to.deep.equal([]);
      });
    });

    // THE QUEUE IS THE ORDER. Chunks carry meaning by position - the sender
    // sorts by timestamp and an eviction carries none, so evictions arrive in
    // the FIRST chunk and clear a node's locations outright, and `done` means
    // "nothing after this". A chunk taking its place in the queue only once its
    // envelope check came back put the order in the hands of whichever check
    // finished first.
    // A response whose writes failed is not all recorded here: the peer has not
    // answered, so another is asked. Credited, the node goes authoritative on a
    // partial view and serves it to its own peers as complete.
    describe('a response whose writes failed', () => {
      const broadcast = () => ({
        version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig',
        data: { ip: '1.2.3.4:16127', name: 'a', broadcastedAt: Date.now() },
      });

      beforeEach(() => {
        sinon.stub(fluxCommunicationUtils, 'verifyBroadcasts')
          .callsFake(async (items) => items.map(() => ({ result: fluxCommunicationUtils.VerifyResult.OK })));
      });

      it('is not counted as a completed appinstalling survey', async () => {
        sinon.stub(messageStore, 'storeBatchAppInstallingMessages').resolves({ stored: 1, writeFailed: true });

        await fluxCommunication.handleAppInstallingSyncResponse({ data: { type: 'fluxappinstallingsync', messages: [broadcast()], done: true } }, PEER_SOCKET);

        expect(messageStore.storeBatchAppInstallingMessages.called, 'the fixture never reached the store').to.be.true;
        expect(completions).to.deep.equal([]);
      });

      it('is not counted as a completed apperrors survey', async () => {
        sinon.stub(messageStore, 'storeBatchAppInstallingErrorMessages').resolves({ stored: 1, writeFailed: true });

        await fluxCommunication.handleAppInstallingErrorsSyncResponse({ data: { type: 'fluxappinstallingerrorssync', messages: [broadcast()], done: true } }, PEER_SOCKET);

        expect(messageStore.storeBatchAppInstallingErrorMessages.called, 'the fixture never reached the store').to.be.true;
        expect(completions).to.deep.equal([]);
      });

      it('is not counted as a completed apprunning survey', async () => {
        sinon.stub(messageStore, 'storeBatchAppRunningEvents').resolves({ stored: 1, writeFailed: true });
        const event = {
          type: 'apprunning',
          envelope: { version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig' },
          data: wellFormedRunning(),
        };

        await fluxCommunication.handleAppRunningSyncResponse({ data: { type: 'fluxapprunningsync', messages: [event], done: true } }, PEER_SOCKET);

        expect(messageStore.storeBatchAppRunningEvents.called, 'the fixture never reached the store').to.be.true;
        expect(completions).to.deep.equal([]);
      });

      it('a canary: the same response written in full is counted', async () => {
        sinon.stub(messageStore, 'storeBatchAppInstallingMessages').resolves({ stored: 1, writeFailed: false });

        await fluxCommunication.handleAppInstallingSyncResponse({ data: { type: 'fluxappinstallingsync', messages: [broadcast()], done: true } }, PEER_SOCKET);

        expect(completions).to.deep.equal([{ syncType: 'appinstalling', peerKey: PEER }]);
      });

      // An answer comes as several messages and only the last says done, so the
      // request ends at the message whose writes failed, wherever it falls.
      describe('ends the peer\'s request at a message before its last', () => {
        let writeFailures;
        const onWriteFailed = (peerKey) => writeFailures.push(peerKey);
        const running = () => ({
          type: 'apprunning',
          envelope: { version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig' },
          data: wellFormedRunning(),
        });

        beforeEach(() => {
          writeFailures = [];
          appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
        });

        afterEach(() => {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
        });

        [
          ['appinstalling', 'storeBatchAppInstallingMessages', 'handleAppInstallingSyncResponse', 'fluxappinstallingsync', broadcast],
          ['apperrors', 'storeBatchAppInstallingErrorMessages', 'handleAppInstallingErrorsSyncResponse', 'fluxappinstallingerrorssync', broadcast],
          ['apprunning', 'storeBatchAppRunningEvents', 'handleAppRunningSyncResponse', 'fluxapprunningsync', running],
        ].forEach(([syncType, store, handler, type, event]) => {
          it(`for ${syncType}`, async () => {
            sinon.stub(messageStore, store).resolves({ stored: 1, writeFailed: true });

            await fluxCommunication[handler]({ data: { type, messages: [event()], done: false } }, PEER_SOCKET);

            expect(messageStore[store].called, 'the fixture never reached the store').to.be.true;
            expect(writeFailures).to.deep.equal([PEER]);
          });

          it(`a canary: a ${syncType} message written in full ends nothing`, async () => {
            sinon.stub(messageStore, store).resolves({ stored: 1, writeFailed: false });

            await fluxCommunication[handler]({ data: { type, messages: [event()], done: false } }, PEER_SOCKET);

            expect(messageStore[store].called, 'the fixture never reached the store').to.be.true;
            expect(writeFailures).to.deep.equal([]);
          });
        });
      });
    });

    // A call that throws part way through a message loses the rest of it, so the
    // answer is not all recorded: the peer's request ends and another is asked,
    // and the done that follows is not counted.
    describe('a response whose calls threw', () => {
      let writeFailures;
      let verdict;
      const onWriteFailed = (peerKey) => writeFailures.push(peerKey);
      const envelope = () => ({ version: 1, timestamp: Date.now(), pubKey: '04key', signature: 'sig' });
      const broadcast = () => ({ ...envelope(), data: { ip: '1.2.3.4:16127', name: 'a', broadcastedAt: Date.now() } });
      const running = () => ({
        type: 'apprunning', envelope: envelope(), data: wellFormedRunning(),
      });
      const removed = () => ({ type: 'appremoved', envelope: envelope(), data: { type: 'fluxappremoved', version: 1, ip: '1.2.3.4:16127', appName: 'a', broadcastedAt: Date.now() } });
      const respond = (handler, type, messages, done) => fluxCommunication[handler]({ data: { type, messages, done } }, PEER_SOCKET);

      beforeEach(() => {
        writeFailures = [];
        verdict = fluxCommunicationUtils.VerifyResult.OK;
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
        sinon.stub(fluxCommunicationUtils, 'verifyBroadcasts').callsFake(async (items) => items.map(() => ({ result: verdict })));
        sinon.stub(messageStore, 'storeBatchAppRunningEvents').resolves({ stored: 1, writeFailed: false });
        sinon.stub(messageStore, 'storeBatchAppInstallingMessages').resolves({ stored: 1, writeFailed: false });
        sinon.stub(messageStore, 'storeBatchAppInstallingErrorMessages').resolves({ stored: 1, writeFailed: false });
        sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      });

      afterEach(() => {
        appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, onWriteFailed);
      });

      [
        ['appinstalling', 'handleAppInstallingSyncResponse', 'fluxappinstallingsync', broadcast],
        ['apperrors', 'handleAppInstallingErrorsSyncResponse', 'fluxappinstallingerrorssync', broadcast],
        ['apprunning', 'handleAppRunningSyncResponse', 'fluxapprunningsync', running],
      ].forEach(([syncType, handler, type, event]) => {
        it(`ends the ${syncType} request when a broadcast it sent cannot be verified for want of the database`, async () => {
          verdict = fluxCommunicationUtils.VerifyResult.UNREADABLE;

          await respond(handler, type, [event()], true);

          expect(writeFailures, 'a response the node could not verify left the request open').to.deep.equal([PEER]);
          expect(completions, 'a response the node could not verify was counted').to.deep.equal([]);
        });

        it(`a canary: the same ${syncType} response verified and stored is counted`, async () => {
          await respond(handler, type, [event()], true);

          expect(writeFailures).to.deep.equal([]);
          expect(completions).to.deep.equal([{ syncType, peerKey: PEER }]);
        });
      });

      it('ends the appinstalling request when its store throws', async () => {
        messageStore.storeBatchAppInstallingMessages.rejects(new Error('operation exceeded time limit'));

        await respond('handleAppInstallingSyncResponse', 'fluxappinstallingsync', [broadcast()], true);

        expect(writeFailures).to.deep.equal([PEER]);
        expect(completions).to.deep.equal([]);
      });

      // Refused whole when not exactly its format: a running message with a field
      // the format does not have is not stored, whoever relays it.
      it('stores no apprunning a peer synced that is not exactly a running message', async () => {
        const padded = () => ({
          type: 'apprunning', envelope: envelope(), data: { ...wellFormedRunning(), unexpected: true },
        });

        await respond('handleAppRunningSyncResponse', 'fluxapprunningsync', [padded()], true);

        sinon.assert.notCalled(messageStore.storeBatchAppRunningEvents);
        sinon.assert.notCalled(messageStore.storeAppStateEvent);
      });

      it('ends the apprunning request when storing a state event throws', async () => {
        messageStore.storeAppStateEvent.rejects(new Error('operation exceeded time limit'));

        await respond('handleAppRunningSyncResponse', 'fluxapprunningsync', [running(), removed()], true);

        expect(messageStore.storeAppStateEvent.called, 'the fixture never reached the state event').to.be.true;
        expect(writeFailures).to.deep.equal([PEER]);
        expect(completions).to.deep.equal([]);
      });

      it('a canary: the same apprunning response with its state event stored is counted', async () => {
        await respond('handleAppRunningSyncResponse', 'fluxapprunningsync', [running(), removed()], true);

        expect(messageStore.storeAppStateEvent.called, 'the fixture never reached the state event').to.be.true;
        expect(writeFailures).to.deep.equal([]);
        expect(completions).to.deep.equal([{ syncType: 'apprunning', peerKey: PEER }]);
      });

      describe('a pending registration', () => {
        const temp = () => ({
          type: 'fluxappregister', version: 1, signature: 'sig', timestamp: Date.now(), hash: 'h1', appSpecifications: { name: 'a' },
        });

        it('that this node could not keep ends the apptemp request', async () => {
          sinon.stub(tempMessageHold, 'hold').rejects(new MongoNetworkTimeoutError('connection timed out'));

          await respond('handleTempSyncResponse', 'fluxapptempsync', [temp(), temp()], true);

          expect(writeFailures, 'a response the node could not keep left the request open').to.deep.equal([PEER]);
          expect(completions, 'a response the node could not keep was counted').to.deep.equal([]);
        });

        it('counts as answered once it is kept, before any of it is checked', async () => {
          const store = sinon.stub(messageStore, 'storeAppTemporaryMessage');
          const hold = sinon.stub(tempMessageHold, 'hold').resolves(2);

          await respond('handleTempSyncResponse', 'fluxapptempsync', [temp(), temp()], true);

          expect(writeFailures).to.deep.equal([]);
          expect(completions).to.deep.equal([{ syncType: 'apptemp', peerKey: PEER }]);
          expect(hold.firstCall.args[0]).to.have.length(2);
          expect(hold.firstCall.args[0][0].authenticated).to.equal(false);
          sinon.assert.notCalled(store);
        });
      });

      // The request this answer belonged to ended while it was being stored - the
      // peer reconnected and was asked again - so a failure here ends nothing.
      it('ends nothing when the request it answered has already ended', async () => {
        messageStore.storeBatchAppInstallingMessages.callsFake(async () => {
          wanted = () => false;
          throw new Error('operation exceeded time limit');
        });

        await respond('handleAppInstallingSyncResponse', 'fluxappinstallingsync', [broadcast()], true);

        expect(messageStore.storeBatchAppInstallingMessages.called, 'the fixture never reached the store').to.be.true;
        expect(writeFailures, 'a failure ended a request it did not belong to').to.deep.equal([]);
      });
    });

    describe('a chunk takes its place in the queue when it arrives', () => {
      const chunkFor = (marker) => ({
        data: { type: 'fluxapprunningsync', messages: [{ marker }], done: false },
      });

      let processed;

      beforeEach(() => {
        processed = [];
        sinon.stub(serviceHelper, 'processInSlices').callsFake(async (messages) => {
          processed.push(messages[0].marker);
        });
      });

      it('processes chunks in arrival order when a later check finishes first', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        let admitFirst;
        fluxCommunicationUtils.verifyFluxBroadcast
          .onFirstCall().returns(new Promise((resolve) => { admitFirst = resolve; }));

        const first = dispatch(chunkFor('a'), PEER_SOCKET);
        await dispatch(chunkFor('b'), PEER_SOCKET);

        expect(processed, 'a chunk was processed while an earlier one was still being checked')
          .to.deep.equal([]);

        admitFirst({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
        await first;

        expect(processed, 'the second chunk overtook the first because its check finished first')
          .to.deep.equal(['a', 'b']);
      });

      // A HOLE IS NOT A SURVEY. Stepping over the chunk left the node counting a
      // peer as having surveyed the network out of an answer it knows part of is
      // missing - and it cannot say which part, because the chunk it could not
      // attribute is the one it cannot read.
      it('ends the request on a chunk it cannot verify, and processes no more of the stream', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const unverified = [];
        const onUnverified = (peerKey) => unverified.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        let admitFirst;
        fluxCommunicationUtils.verifyFluxBroadcast
          .onFirstCall().returns(new Promise((resolve) => { admitFirst = resolve; }));
        fluxCommunicationUtils.verifyFluxBroadcast
          .onSecondCall().resolves({ result: fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE, announcer: null });

        try {
          const first = dispatch(chunkFor('a'), PEER_SOCKET);
          await dispatch(chunkFor('b'), PEER_SOCKET);
          admitFirst({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
          await first;
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        }

        expect(processed, 'the stream carried on past a chunk that could not be verified')
          .to.deep.equal(['a']);
        expect(unverified, 'a stream with a hole in it did not end the request').to.deep.equal([PEER]);
      });

      // A drain serves ONE connection. A backlog left behind by a connection
      // that has since been replaced still runs, and a failure in it says
      // nothing about the peer that dialled back in - which by then holds a
      // request of its own, or none at all.
      it('reports no failure for a connection it is no longer serving', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const reconnected = { key: PEER, connectionId: PEER_SOCKET.connectionId + 1 };
        const unverified = [];
        const onUnverified = (peerKey) => unverified.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        let admitFirst;
        fluxCommunicationUtils.verifyFluxBroadcast
          .onFirstCall().returns(new Promise((resolve) => { admitFirst = resolve; }));
        fluxCommunicationUtils.verifyFluxBroadcast
          .onSecondCall().resolves({ result: fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE, announcer: null });

        try {
          const stale = dispatch(chunkFor('a'), PEER_SOCKET);
          await dispatch(chunkFor('bad'), PEER_SOCKET);
          wanted = (socket) => socket === reconnected;
          admitFirst({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
          await stale;
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        }

        expect(unverified, 'a dead connection\'s bad chunk was reported against the peer at that address')
          .to.deep.equal([]);
      });

      it('credits no progress and ends the request when the first chunk cannot be verified', async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const unverified = [];
        const onUnverified = (peerKey) => unverified.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        fluxCommunicationUtils.verifyFluxBroadcast
          .resolves(fluxCommunicationUtils.VerifyResult.MALFORMED);

        try {
          await dispatch(chunkFor('a'), PEER_SOCKET);
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        }

        expect(processed).to.deep.equal([]);
        expect(progress, 'unverifiable bytes renewed the deadline that reclaims the slot').to.deep.equal([]);
        expect(unverified).to.deep.equal([PEER]);
      });
    });

    // THE DEADLINE IS A STATEMENT ABOUT THE PEER, and processing time is a
    // statement about us. Everything one peer sends goes through a single
    // queue, one chunk at a time, and the temp-message stream re-verifies every
    // pending registration it is given. A peer that answered all four requests
    // at once went unheard for as long as WE took on the first of them, was
    // recorded as having said nothing, and had the answers already queued
    // behind it thrown away with the record.
    //
    // Driven per stream because the first slow step is a different call in
    // each: the three surveys hand a batch to processInSlices, the temp stream
    // stores one message at a time. The boundary is the same either way -
    // whether the peer SIGNED this is about the peer and is settled at arrival,
    // storing what it sent is about us - and anything below it is on our clock.
    const arrivalCases = [
      ['apprunning', 'fluxapprunningsync', [], () => [serviceHelper, 'processInSlices']],
      ['appinstalling', 'fluxappinstallingsync', [], () => [serviceHelper, 'processInSlices']],
      ['apperrors', 'fluxappinstallingerrorssync', [], () => [serviceHelper, 'processInSlices']],
      ['apptemp', 'fluxapptempsync', [{ hash: 'abc' }], () => [tempMessageHold, 'hold']],
    ];

    arrivalCases.forEach(([syncType, wireType, messages, slowStep]) => {
      it(`runs no clock against a peer while its ${syncType} chunks are worked through`, async () => {
        const dispatch = peerManager.syncResponseDispatcher;
        const busy = [];
        const onBusy = (peerKey) => busy.push(peerKey);
        appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_BUSY, onBusy);
        let busyAtWork = null;
        let progressAtWork = null;
        const [owner, method] = slowStep();
        sinon.stub(owner, method).callsFake(async () => {
          busyAtWork = [...busy];
          progressAtWork = [...progress];
          return true;
        });

        try {
          await dispatch({ data: { type: wireType, messages, done: false } }, PEER_SOCKET);
        } finally {
          appSyncEvents.removeListener(SYNC_EVENTS.EPHEMERAL_SYNC_BUSY, onBusy);
        }

        expect(busyAtWork, 'the clock ran while this node did the work').to.deep.equal([PEER]);
        expect(progressAtWork, 'the clock restarted before the work ended').to.deep.equal([]);
        expect(progress, 'the clock never restarted').to.deep.equal([PEER]);
      });
    });
  });
  describe('sync chunk where every broadcast fails node lookup', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('still completes the sync round', async () => {
      // A peer sending events for nodes this node does not have in its list yet
      // - normal while the network view is still loading - leaves nothing to
      // verify. That path used to hand callers a bare array instead of the
      // { verified, announcers } pair, so reading `verified.length` threw, the
      // handler's catch swallowed it, and everything below was skipped:
      // the state events went unstored and the round was never marked done.
      // The handlers gate on isSyncResponseWanted(socket), not on the ephemeral
      // isSyncRequested(key) this test was written against - see the REBASE-ADAPTER
      // note in serviceManager, which is the only place the two are bridged.
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves({ result: fluxCommunicationUtils.VerifyResult.OK });
      // no node is listed at any address the chunk names
      sinon.stub(networkStateService, 'getFluxnodeBySocketAddress').resolves(null);

      const peerKey = '10.20.30.40:16127';
      const msgObj = {
        data: {
          type: 'fluxapprunningsync',
          done: true,
          messages: [{
            type: 'apprunning',
            envelope: {
              version: 1, pubKey: 'unknownnodepubkey', timestamp: 1_700_000_000_000, signature: 'sig',
            },
            data: { type: 'fluxapprunning', name: 'someapp', ip: '1.2.3.4' },
          }],
        },
      };

      const completed = [];
      const onComplete = (...args) => completed.push(args);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      try {
        // The handler directly, as the block above does: syncResponseDispatcher is
        // null until the peer manager is wired at boot, so driving through it here
        // would test nothing at all.
        await fluxCommunication.handleAppRunningSyncResponse(msgObj, { key: peerKey });
      } finally {
        appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      }

      expect(completed).to.deep.equal([['apprunning', peerKey, undefined]]);
    });
  });

  describe('a sync response is admitted on the verdict of its envelope check', () => {
    beforeEach(() => {
      capabilities.resetForTests();
      capabilities.setForTests('localDbPrepared', true);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    function recordSyncEvents() {
      const seen = { progress: [], unverified: [], completed: [] };
      const onProgress = (key) => seen.progress.push(key);
      const onUnverified = (key) => seen.unverified.push(key);
      const onComplete = (...args) => seen.completed.push(args);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, onProgress);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      const stop = () => {
        appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, onProgress);
        appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
        appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      };
      return { seen, stop };
    }

    // Nobody asked for it: no request to this connection is open, so it is dropped
    // before it is queued, and the drop is said rather than silent.
    it('drops a response nobody asked for, and says so', async () => {
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(false);
      const verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast');
      const warn = sinon.stub(log, 'warn');
      const chunk = { data: { type: 'fluxapprunningsync', done: true, messages: [] } };
      const { seen, stop } = recordSyncEvents();
      try {
        await fluxCommunication.dispatchSyncResponse(chunk, { key: '10.20.30.43:16127', direction: 'inbound' });
      } finally {
        stop();
      }
      sinon.assert.notCalled(verify);
      expect(seen.progress, 'an unasked answer counted as progress').to.deep.equal([]);
      sinon.assert.calledWithMatch(warn, /Unsolicited fluxapprunningsync from inbound peer 10\.20\.30\.43:16127/);
    });

    it('a chunk whose envelope verifies is progress, and its stream is handled', async () => {
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(peerManager, 'isSyncArrivalWanted').returns(true);
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
      const peerKey = '10.20.30.42:16127';
      const chunk = { data: { type: 'fluxapptempsync', done: true, messages: [] } };
      const { seen, stop } = recordSyncEvents();
      try {
        await fluxCommunication.dispatchSyncResponse(chunk, { key: peerKey });
      } finally {
        stop();
      }
      expect(seen.progress).to.deep.equal([peerKey]);
      expect(seen.unverified).to.deep.equal([]);
      expect(seen.completed).to.deep.equal([['apptemp', peerKey, undefined]]);
    });

    it('a chunk whose envelope does not verify ends the request, and its stream is not handled', async () => {
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(peerManager, 'isSyncArrivalWanted').returns(true);
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves({ result: fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE, announcer: null });
      const peerKey = '10.20.30.43:16127';
      const chunk = { data: { type: 'fluxapptempsync', done: true, messages: [] } };
      const { seen, stop } = recordSyncEvents();
      try {
        await fluxCommunication.dispatchSyncResponse(chunk, { key: peerKey });
      } finally {
        stop();
      }
      expect(seen.progress).to.deep.equal([]);
      expect(seen.unverified).to.deep.equal([peerKey]);
      expect(seen.completed).to.deep.equal([]);
    });
  });

  describe('recordOwnAddressMove tests', () => {
    const OLD = '72.89.45.236:16137';
    const NEW = '108.6.236.4:16137';
    let storeEvent;
    let storeMove;

    // The node signs its own move as it signs any message about itself.
    const signsAs = (timestamp) => sinon.stub(fluxCommunicationMessagesSender, 'signBroadcast').callsFake(async (data) => {
      const message = {
        version: 1, timestamp, pubKey: '04own', signature: 'sig', data,
      };
      return { serialised: JSON.stringify(message), message };
    });

    beforeEach(() => {
      storeEvent = sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      storeMove = sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
    });
    afterEach(() => {
      sinon.restore();
    });

    it('stores its own move as the signed ipchanged event its peers store, and carries its rows to the new address', async () => {
      signsAs(1_791_698_455_000);

      await fluxCommunication.recordOwnAddressMove(OLD, NEW, 1_791_698_450_000);

      sinon.assert.calledOnce(storeEvent);
      const [type, { message, envelope }] = storeEvent.firstCall.args;
      expect(type).to.equal(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED);
      expect(message).to.deep.equal({
        type: 'fluxipchanged', version: 1, oldIP: OLD, newIP: NEW, broadcastedAt: 1_791_698_450_000,
      });
      expect(envelope).to.deep.equal({
        version: 1, timestamp: 1_791_698_455_000, pubKey: '04own', signature: 'sig',
      });
      sinon.assert.calledOnceWithExactly(storeMove, message);
      // so a peer announcing it back is not asked for it
      expect(cacheManager.announcementSeen.has(objectHash(message)), 'its own move is marked seen').to.equal(true);
    });

    describe('handleOwnAddressMove', () => {
      const AT = 1_791_698_450_000;
      let drop;

      beforeEach(() => {
        signsAs(AT);
        sinon.stub(fluxCommunicationMessagesSender, 'serialiseAndSignFluxBroadcast').callsFake(async (data) => JSON.stringify({
          version: 1, timestamp: AT, pubKey: '04own', signature: 'sig', data,
        }));
        drop = sinon.stub(peerManager, 'dropAllConnections').returns(0);
      });

      afterEach(() => {
        peerManager.listeners('peerConnected').forEach((listener) => {
          if (listener.name === 'sendOwnMovesTo') peerManager.off('peerConnected', listener);
        });
        fluxCommunication.noteOwnMoveHeardBack(objectHash({
          type: 'fluxipchanged', version: 1, oldIP: OLD, newIP: NEW, broadcastedAt: AT,
        }));
      });

      it('records and announces a move it has not recorded', async () => {
        sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map());

        await fluxCommunication.handleOwnAddressMove(OLD, NEW, AT);

        sinon.assert.calledOnce(storeEvent);
        sinon.assert.calledOnce(drop);
      });

      it('leaves a move it has already recorded at that time as it is: no second record, no connections dropped again', async () => {
        sinon.stub(registryManager, 'addressMovesFrom').resolves(new Map([[OLD, { to: NEW, at: AT, signer: '04own' }]]));

        await fluxCommunication.handleOwnAddressMove(OLD, NEW, AT);

        sinon.assert.notCalled(storeEvent);
        sinon.assert.notCalled(storeMove);
        sinon.assert.notCalled(drop);
      });
    });

    it('records nothing when this node cannot sign as itself', async () => {
      sinon.stub(fluxCommunicationMessagesSender, 'signBroadcast').resolves(null);

      await fluxCommunication.recordOwnAddressMove(OLD, NEW, Date.now());

      sinon.assert.notCalled(storeEvent);
      sinon.assert.notCalled(storeMove);
    });
  });

  describe('handleIPChangedMessage tests', () => {
    const message = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04peer',
      signature: 'sig',
      data: {
        type: 'fluxipchanged', version: 1, oldIP: '72.89.45.236:16137', newIP: '108.6.236.4:16137', broadcastedAt: Date.now(),
      },
    };
    let relayed;

    beforeEach(() => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('passes on a move it applied', async () => {
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);

      await fluxCommunication.handleIPChangedMessage(message, '10.0.0.9', '16127');

      sinon.assert.calledOnce(relayed);
    });

    it('does not pass on a move it refused', async () => {
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(new Error('Invalid Flux IP Changed message for storing version 2 not supported'));

      await fluxCommunication.handleIPChangedMessage(message, '10.0.0.9', '16127');

      sinon.assert.notCalled(relayed);
    });
  });

  describe('handleAppRemovedMessage tests', () => {
    const message = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04peer',
      signature: 'sig',
      data: {
        type: 'fluxappremoved', version: 1, appName: 'someapp', ip: '72.89.45.236:16137', broadcastedAt: Date.now(),
      },
    };
    let relayed;

    beforeEach(() => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('passes on a removal it applied', async () => {
      sinon.stub(messageStore, 'storeAppRemovedMessage').resolves(true);

      await fluxCommunication.handleAppRemovedMessage(message, '10.0.0.9', '16127');

      sinon.assert.calledOnce(relayed);
    });

    it('does not pass on a removal it refused', async () => {
      sinon.stub(messageStore, 'storeAppRemovedMessage').resolves(new Error('Invalid Flux App Removed message appName cannot be empty'));

      await fluxCommunication.handleAppRemovedMessage(message, '10.0.0.9', '16127');

      sinon.assert.notCalled(relayed);
    });
  });

  describe('announcing this node\'s own move', () => {
    const OLD = '72.89.45.236:16137';
    const NEW = '108.6.236.4:16137';
    let drop;
    let peers;
    let clock;

    // A peer that has just connected, and what it was sent.
    const connect = async (key) => {
      peers[key] = { send: sinon.stub().returns(true) };
      peerManager.emit('peerConnected', key, 1);
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      return peers[key].send.getCalls().map((call) => JSON.parse(call.args[0]).data)
        .filter((data) => data.type === 'fluxipchanged')
        .map(({ oldIP: oldIp, newIP: newIp }) => `${oldIp}>${newIp}`);
    };
    const sentData = (key) => JSON.parse(peers[key].send.firstCall.args[0]).data;

    beforeEach(() => {
      peers = {};
      clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      sinon.stub(fluxCommunicationMessagesSender, 'serialiseAndSignFluxBroadcast').callsFake(async (data) => JSON.stringify({
        version: 1, timestamp: Date.now(), pubKey: '04own', signature: 'sig', data,
      }));
      drop = sinon.stub(peerManager, 'dropAllConnections').returns(0);
      sinon.stub(peerManager, 'get').callsFake((key) => peers[key]);
      sinon.stub(registryManager, 'addressMovesTo').resolves(new Map());
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(NEW);
      sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves('04own');
    });

    afterEach(() => {
      // a move left pending by a test would go on listening into the next one
      peerManager.listeners('peerConnected').forEach((listener) => {
        if (listener.name === 'sendOwnMovesTo') peerManager.off('peerConnected', listener);
      });
      sinon.restore();
    });

    const heardBack = (key) => fluxCommunication.noteOwnMoveHeardBack(objectHash(sentData(key)));

    it('drops every connection at once and sends the move to each peer as it connects', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());

      sinon.assert.calledOnce(drop);
      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      heardBack('10.0.0.1:16127');
    });

    it('stops once a peer announces the move back', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await connect('10.0.0.1:16127');

      expect(heardBack('10.0.0.1:16127')).to.equal(true);

      expect(await connect('10.0.0.2:16127')).to.deep.equal([]);
    });

    it('stops once a peer relays the move itself back', async () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
      sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(false);
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await connect('10.0.0.1:16127');

      await fluxCommunication.handleIPChangedMessage({
        version: 1, timestamp: Date.now(), pubKey: '04own', signature: 'sig', data: sentData('10.0.0.1:16127'),
      }, '10.0.0.9', '16127');

      expect(await connect('10.0.0.2:16127')).to.deep.equal([]);
    });

    it('stops once a peer announces the move\'s hash, the way gossip relays it', async () => {
      sinon.stub(peerManager, 'sendHashRequest');
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await connect('10.0.0.1:16127');
      const relayer = {
        ip: '10.0.0.9', port: '16127', key: '10.0.0.9:16127', direction: 'outgoing', msgMap: new Map([['newHash', 0]]), close: () => {},
      };

      await peerManager.messageDispatcher({ messageHashPresent: objectHash(sentData('10.0.0.1:16127')) }, relayer);
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(await connect('10.0.0.2:16127')).to.deep.equal([]);
    });

    it('signs the move afresh once half the relay window has passed, keeping the time it was made', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      await connect('10.0.0.1:16127');
      clock.tick(121 * 1000);
      await connect('10.0.0.2:16127');

      const envelope = (key) => JSON.parse(peers[key].send.firstCall.args[0]);
      expect(envelope('10.0.0.2:16127').timestamp).to.be.above(envelope('10.0.0.1:16127').timestamp);
      expect(sentData('10.0.0.2:16127')).to.deep.equal(sentData('10.0.0.1:16127'));
      expect(heardBack('10.0.0.2:16127')).to.equal(true);
      expect(await connect('10.0.0.3:16127')).to.deep.equal([]);
    });

    it('stops sending a move once it is too old to be applied', async () => {
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());
      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      clock.tick(messageStore.IP_CHANGED_VALIDITY_MS);

      expect(await connect('10.0.0.2:16127')).to.deep.equal([]);
      expect(peerManager.listeners('peerConnected').some((listener) => listener.name === 'sendOwnMovesTo')).to.equal(false);
    });

    it('sends each of two moves, and stops each on its own echo', async () => {
      fluxCommunication.announceOwnAddressMove('10.0.0.1:16127', '10.0.0.2:16127', Date.now());
      fluxCommunication.announceOwnAddressMove('10.0.0.2:16127', '10.0.0.3:16127', Date.now());

      expect(await connect('10.9.0.1:16127')).to.deep.equal(['10.0.0.1:16127>10.0.0.2:16127', '10.0.0.2:16127>10.0.0.3:16127']);
      fluxCommunication.noteOwnMoveHeardBack(objectHash(JSON.parse(peers['10.9.0.1:16127'].send.firstCall.args[0]).data));

      expect(await connect('10.9.0.2:16127')).to.deep.equal(['10.0.0.2:16127>10.0.0.3:16127']);
      fluxCommunication.noteOwnMoveHeardBack(objectHash(JSON.parse(peers['10.9.0.2:16127'].send.firstCall.args[0]).data));
    });

    it('sends a port-only move like any other', async () => {
      fluxCommunication.announceOwnAddressMove('198.51.100.40:16127', '198.51.100.40:16157', Date.now());

      expect(await connect('10.0.0.1:16127')).to.deep.equal(['198.51.100.40:16127>198.51.100.40:16157']);
      heardBack('10.0.0.1:16127');
    });

    it('at startup, sends the moves it signed to the address it holds now, as they were made, and no others', async () => {
      const at = Date.now() - 60_000;
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([
        [OLD, { to: NEW, at, signer: '04own' }],
        ['72.89.45.237:16137', { to: NEW, at: at - 1000, signer: '04previous' }],
      ]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      expect(sentData('10.0.0.1:16127').broadcastedAt).to.equal(at);
      heardBack('10.0.0.1:16127');
    });

    it('at startup, sends a move that is both recorded and pending once', async () => {
      registryManager.addressMovesTo.withArgs(NEW).resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60_000, signer: '04own' }]]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();
      fluxCommunication.announceOwnAddressMove(OLD, NEW, Date.now());

      expect(await connect('10.0.0.1:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      heardBack('10.0.0.1:16127');
    });

    it('at startup, reads the recorded moves again on the next connection when the read fails', async () => {
      registryManager.addressMovesTo.withArgs(NEW).onFirstCall().rejects(new Error('connection timed out'));
      registryManager.addressMovesTo.withArgs(NEW).onSecondCall().resolves(new Map([[OLD, { to: NEW, at: Date.now() - 60_000, signer: '04own' }]]));

      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connect('10.0.0.1:16127')).to.deep.equal([]);
      expect(peerManager.listeners('peerConnected').some((listener) => listener.name === 'sendOwnMovesTo')).to.equal(true);
      expect(await connect('10.0.0.2:16127')).to.deep.equal([`${OLD}>${NEW}`]);
      heardBack('10.0.0.2:16127');
    });

    it('at startup with nothing recorded, stops listening after the first connection', async () => {
      fluxCommunication.announceRecordedOwnMovesWhenConnected();

      expect(await connect('10.0.0.1:16127')).to.deep.equal([]);
      expect(peerManager.listeners('peerConnected').some((listener) => listener.name === 'sendOwnMovesTo')).to.equal(false);
    });
  });

  describe('the crossing-dial rule: the connection the lower address dialed survives', () => {
    // Dials are made only while this node accepts peers (it is confirmed).
    beforeEach(() => { peerManager.acceptingConnections = true; });
    afterEach(() => { peerManager.acceptingConnections = false; });

    afterEach(() => {
      peerManager.setOwnSocketAddress(null);
      peerManager.reset();
      sinon.restore();
    });

    it('a dial completing into a pair the lower address already dialed is refused, and its duty is met', async () => {
      // Reciprocal duties make both ends dial the same pair at once. Both ends
      // keep the connection the lower address dialed (peerManager.resolveCrossing),
      // so they agree however the race went. Here the peer is the lower address,
      // so its inbound connection survives and this node's dial loses - settled
      // HELD, because the survivor carries the duty it was dialed for.
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: false, height: 0 });
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
      peerManager.reset();
      peerManager.setOwnSocketAddress('200.1.1.1:16127');

      const { port } = localWsServer.address();
      const key = `127.0.0.1:${port}`;

      // Start the dial, then land the pair's other connection mid-handshake.
      const settled = [];
      fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC, {
        onSettle: (v) => settled.push(v),
      });
      const held = await connectWs();
      held.ip = '127.0.0.1';
      held.port = String(port);
      held.on = sinon.stub();
      peerManager.add(held, '127.0.0.1', port, { source: PEER_SOURCE.INBOUND });
      const original = peerManager.get(key);
      expect(original).to.not.be.undefined;

      // The dial's handshake completes against the held pair: it must lose.
      await waitFor(() => settled.length === 1, 5000);
      await waitFor(() => !peerManager.isPending(key), 5000);

      expect(settled).to.deep.equal([true]); // the duty IS satisfied — by the survivor
      expect(peerManager.get(key)).to.equal(original); // the held connection survives
      expect(peerManager.get(key).direction).to.equal('inbound');
      expect(held.readyState).to.equal(WebSocket.OPEN); // never closed
      expect(peerManager.outboundCount).to.equal(0);
      expect(peerManager.inboundCount).to.equal(1);
    });

    it('a probe in flight to a peer does not refuse the duty dial to it, nor the reverse: each guards its own duplicate', async () => {
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: false, height: 0 });
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
      peerManager.reset();
      const { port } = localWsServer.address();
      const key = `127.0.0.1:${port}`;

      const marked = sinon.spy(peerManager, 'markPendingEphemeral');
      const probe = fluxCommunication.openEphemeralConnection(key);
      sinon.assert.calledOnceWithExactly(marked, key);
      expect(peerManager.isPendingEphemeral(key), 'the probe is in flight').to.equal(true);
      expect(peerManager.isPending(key), 'the standing set is not touched by a probe').to.equal(false);

      const settled = [];
      fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC, {
        onSettle: (v) => settled.push(v),
      });
      const peer = await probe;
      expect(peer, 'the probe opened').to.not.equal(null);
      await waitFor(() => settled.length === 1, 5000);
      expect(settled, 'the duty dial behind the probe connected').to.deep.equal([true]);
      peer.close();

      // the reverse: a standing dial in flight leaves a probe free
      peerManager.markPending(key);
      const again = await fluxCommunication.openEphemeralConnection(key);
      expect(again, 'a probe behind a standing dial opened').to.not.equal(null);
      again.close();
      peerManager.clearPending(key);
    });

    it('names to the far end the local API port the node holds when it connects, with no dial made first', async () => {
      const { port } = localWsServer.address();
      const key = `127.0.0.1:${port}`;
      sinon.stub(peerManager, 'getOwnSocketAddress').returns('44.192.51.11:16199');
      const requested = new Promise((resolve) => { localWsServer.once('connection', (ws, req) => resolve(req.url)); });

      const peer = await fluxCommunication.openEphemeralConnection(key);

      expect(peer, 'the connection opened').to.not.equal(null);
      expect(await requested).to.equal('/ws/flux/16199');
      peer.close();
    });

    it('opens no connection while the node does not know its own address, and leaves none pending', async () => {
      const { port } = localWsServer.address();
      const key = `127.0.0.1:${port}`;
      sinon.stub(peerManager, 'getOwnSocketAddress').returns(null);
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(null);

      expect(await fluxCommunication.openEphemeralConnection(key)).to.equal(null);
      expect(peerManager.isPendingEphemeral(key)).to.equal(false);
    });

    it('a dial that completes after the stop began is closed with the stop code, and the duty learns nothing from it', async () => {
      // The stop announces itself on the held connections; a dial still in
      // flight would land after that and drop unannounced at exit. The
      // manager closes it with the stop code instead, the dial settles with
      // no evidence, and once the stop has begun no further dial is made.
      sinon.stub(rateLimit, 'lruRateLimit').returns(true);
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: false, height: 0 });
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').returns('44.192.51.11:16127');
      peerManager.reset();

      const { port } = localWsServer.address();
      const key = `127.0.0.1:${port}`;
      const settled = [];
      // past the gate before the stop, its handshake completes after it
      fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC, {
        onSettle: (v) => settled.push(v),
      });
      await peerManager.closeAllForStop(CLOSE_CODES.RESTARTING, { flushMs: 10 });

      await waitFor(() => settled.length === 1, 5000);
      expect(settled).to.deep.equal([null]);
      expect(peerManager.has(key)).to.equal(false);
      expect(peerManager.isPending(key)).to.equal(false);

      const again = [];
      await fluxCommunication.initiateAndHandleConnection(key, PEER_SOURCE.DETERMINISTIC, {
        onSettle: (v) => again.push(v),
      });
      expect(again).to.deep.equal([null]);
      expect(peerManager.isPending(key)).to.equal(false);
    });
  });

  describe('nodedown certificates over the app-state sync stream', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('routes them through the certificate intake, never the unverified store', async () => {
      // A booting node catches up on stored certificates over sync. The rows
      // are self-proving (jury signatures inside), so they bypass the envelope
      // filter — a locally-assembled row has no envelope at all — and must
      // reach the same verifying intake as gossip, never the plain app-state
      // store that takes an envelope check as sufficient.
      // The handlers gate on isSyncResponseWanted(socket), not on the ephemeral
      // isSyncRequested(key) this test was written against - see the REBASE-ADAPTER
      // (D12) note in serviceManager. Same adaptation as the block at :2119.
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves({ result: fluxCommunicationUtils.VerifyResult.OK });
      const intake = sinon.stub(nodeDownService, 'onCertificateSyncEvent')
        .resolves({ accepted: true, rebroadcast: false, reason: 'stored' });
      const stateStore = sinon.stub(messageStore, 'storeAppStateEvent').resolves();

      const peerKey = '10.20.30.41:16127';
      const bare = {
        type: 'nodedown',
        subject: 'aa:0',
        broadcastedAt: '2026-08-30T00:00:00.000Z',
        data: { certificate: { subject: 'aa:0', height: 100, fingerprint: 'fp', verdicts: [] } },
        envelope: null,
      };
      const enveloped = {
        ...bare,
        subject: 'bb:0',
        data: { certificate: { subject: 'bb:0', height: 100, fingerprint: 'fp', verdicts: [] } },
        envelope: {
          version: 1, pubKey: 'pk', timestamp: 1_700_000_000_000, signature: 'sig',
        },
      };

      const completed = [];
      const onComplete = (...args) => completed.push(args);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      try {
        // The handler directly, as the block above does: syncResponseDispatcher is
        // null until the peer manager is wired at boot, so driving through it here
        // would test nothing at all.
        await fluxCommunication.handleAppRunningSyncResponse(
          { data: { type: 'fluxapprunningsync', done: true, messages: [bare, enveloped] } },
          { key: peerKey },
        );
      } finally {
        appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      }

      expect(intake.callCount).to.equal(2);
      expect(intake.firstCall.args[0]).to.deep.equal(bare);
      expect(intake.secondCall.args[0]).to.deep.equal(enveloped);
      expect(stateStore.callCount).to.equal(0);
      expect(completed).to.deep.equal([['apprunning', peerKey, undefined]]);
    });

    it('a signed alive record in the stream is stored as the node\'s alive record', async () => {
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      const node = { txhash: 'tx', outidx: 1 };
      sinon.stub(fluxCommunicationUtils, 'verifyBroadcasts').resolves([{ result: fluxCommunicationUtils.VerifyResult.OK, announcer: node }]);
      const stateStore = sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      sinon.stub(messageStore, 'storeBatchAppRunningEvents').resolves({ stored: 0 });
      const alive = {
        type: 'nodealive',
        ip: '1.2.3.4:16127',
        data: { type: 'fluxnodealive', version: 1, ip: '1.2.3.4:16127', broadcastedAt: 1_700_000_000_000 },
        envelope: {
          version: 1, pubKey: 'pk', timestamp: 1_700_000_000_000, signature: 'sig',
        },
      };

      // The handler directly, as its siblings do: syncResponseDispatcher is
      // null until the peer manager is wired at boot.
      await fluxCommunication.handleAppRunningSyncResponse(
        { data: { type: 'fluxapprunningsync', done: true, messages: [alive] } },
        { key: '10.20.30.43:16127' },
      );

      sinon.assert.calledOnce(stateStore);
      expect(stateStore.firstCall.args[0]).to.equal('nodealive');
      expect(stateStore.firstCall.args[1].message).to.deep.equal(alive.data);
      expect(stateStore.firstCall.args[1].announcer).to.equal(node);
    });

    it('an event without an envelope that is not a certificate is dropped: nothing unsigned reaches the store', async () => {
      // The certificate is the only self-proving row. Every other event must
      // carry the envelope of the node that produced it, or it is not stored —
      // there is no type the intake takes on the relaying peer's say-so. (The
      // eviction event was exactly that, and it is gone.)
      //
      // The gate is isSyncResponseWanted(socket), as its two siblings above say:
      // isSyncRequested(key) is the ephemeral one, so the handler returned before
      // any of this and the round was never marked done.
      sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
      sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
        .resolves({ result: fluxCommunicationUtils.VerifyResult.OK });
      const intake = sinon.stub(nodeDownService, 'onCertificateSyncEvent').resolves();
      const stateStore = sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      const batchStore = sinon.stub(messageStore, 'storeBatchAppRunningEvents').resolves({ stored: 0 });

      const peerKey = '10.20.30.42:16127';
      const unsigned = [
        { type: 'evicted', ip: '1.2.3.4', createdAt: '2026-09-05T00:00:00.000Z', envelope: null },
        { type: 'appremoved', ip: '1.2.3.4', data: { appName: 'a', broadcastedAt: 1_700_000_000_000 } },
        { type: 'apprunning', ip: '1.2.3.4', data: { apps: [{ name: 'a', hash: 'h' }] } },
      ];

      const completed = [];
      const onComplete = (...args) => completed.push(args);
      appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      try {
        // The handler directly, as its siblings above do: syncResponseDispatcher
        // is null until the peer manager is wired at boot, so driving through it
        // here reached nothing.
        await fluxCommunication.handleAppRunningSyncResponse(
          { data: { type: 'fluxapprunningsync', done: true, messages: unsigned } },
          { key: peerKey },
        );
      } finally {
        appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
      }

      expect(stateStore.callCount).to.equal(0);
      expect(batchStore.callCount).to.equal(0);
      expect(intake.callCount).to.equal(0);
      expect(completed).to.deep.equal([['apprunning', peerKey, undefined]]);
    });
  });
});

describe('fluxcourtesynote wire contract', () => {
  const makePeerSocket = (source) => ({
    ip: '45.45.45.45',
    port: '16127',
    key: '45.45.45.45:16127',
    direction: 'inbound',
    source,
    closeCodes: { invalidMsg: 4016, blocked: 4003 },
    close: sinon.stub(),
    badMessageTimestamps: [],
    msgMap: new Map([['requestHash', 0], ['newHash', 0]]),
  });
  const makeMsg = (marker) => ({
    timestamp: Date.now(),
    pubKey: 'pubkey',
    signature: 'sig',
    version: 1,
    data: { type: 'fluxcourtesynote', version: 1, statement: { marker } },
  });

  let onNoteStub;

  beforeEach(() => {
    sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
    sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
    sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    onNoteStub = sinon.stub(nodeDownService, 'onCourtesyNote').resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  it('dispatches a note arriving on an ephemeral connection', async () => {
    await peerManager.messageDispatcher(makeMsg(1), makePeerSocket(PEER_SOURCE.EPHEMERAL));
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.calledOnce(onNoteStub);
    expect(onNoteStub.firstCall.args[0].data.statement).to.deep.equal({ marker: 1 });
  });

  it('ignores a note arriving down a peering, and says so once per connection', async () => {
    const warn = sinon.stub(log, 'warn');
    const onPeering = () => warn.args.map(([line]) => line).filter((line) => line.includes('Stop note from')).length;
    const socket = makePeerSocket(PEER_SOURCE.INBOUND);
    await peerManager.messageDispatcher(makeMsg(2), socket);
    await peerManager.messageDispatcher(makeMsg(3), socket);
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.notCalled(onNoteStub);
    expect(onPeering()).to.equal(1);
  });
});

describe('fluxnodedownverdict wire contract', () => {
  // A verdict rides only an ephemeral connection. One arriving down a
  // peering must be silently ignored - otherwise the gossip plane can be
  // used to inject verdicts.
  const makePeerSocket = (source) => ({
    ip: '44.44.44.44',
    port: '16127',
    key: '44.44.44.44:16127',
    direction: 'inbound',
    source,
    closeCodes: { invalidMsg: 4016, blocked: 4003 },
    close: sinon.stub(),
    badMessageTimestamps: [],
    msgMap: new Map([['requestHash', 0], ['newHash', 0]]),
  });
  const makeMsg = (marker) => ({
    timestamp: Date.now(),
    pubKey: 'pubkey',
    signature: 'sig',
    version: 1,
    data: { type: 'fluxnodedownverdict', verdict: { subject: `s:${marker}` } },
  });

  let onVerdictStub;

  beforeEach(() => {
    sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
    sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
    sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    onVerdictStub = sinon.stub(nodeDownService, 'onVerdictMessage');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('dispatches a verdict arriving on an ephemeral connection', async () => {
    await peerManager.messageDispatcher(makeMsg(1), makePeerSocket(PEER_SOURCE.EPHEMERAL));
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.calledOnce(onVerdictStub);
  });

  it('ignores a verdict arriving down a peering, and says so once per connection', async () => {
    const warn = sinon.stub(log, 'warn');
    const onPeering = () => warn.args.map(([line]) => line).filter((line) => line.includes('arrived on a inbound peering')).length;
    const socket = makePeerSocket(PEER_SOURCE.INBOUND);
    await peerManager.messageDispatcher(makeMsg(2), socket);
    await peerManager.messageDispatcher(makeMsg(3), socket);
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.notCalled(onVerdictStub);
    expect(onPeering(), 'two verdicts on one peering, one line').to.equal(1);
    // a second connection is its own edge
    await peerManager.messageDispatcher(makeMsg(4), makePeerSocket(PEER_SOURCE.INBOUND));
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(onPeering()).to.equal(2);
  });

  it('a repeated verdict message is dropped and said once per sender, again only after a fresh one', async () => {
    FluxTTLCache.prototype.has.restore();
    const has = sinon.stub(FluxTTLCache.prototype, 'has');
    const warn = sinon.stub(log, 'warn');
    const repeats = () => warn.args.map(([line]) => line).filter((line) => line.includes('already seen')).length;
    has.returns(true);
    await peerManager.messageDispatcher(makeMsg(5), makePeerSocket(PEER_SOURCE.EPHEMERAL));
    await peerManager.messageDispatcher(makeMsg(5), makePeerSocket(PEER_SOURCE.EPHEMERAL));
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.notCalled(onVerdictStub);
    expect(repeats(), 'two repeats, one line').to.equal(1);
    has.returns(false);
    await peerManager.messageDispatcher(makeMsg(6), makePeerSocket(PEER_SOURCE.EPHEMERAL));
    await new Promise((resolve) => { setImmediate(resolve); });
    sinon.assert.calledOnce(onVerdictStub);
    has.returns(true);
    await peerManager.messageDispatcher(makeMsg(6), makePeerSocket(PEER_SOURCE.EPHEMERAL));
    expect(repeats(), 'a fresh one re-arms the edge').to.equal(2);
  });
});

describe('the dispatcher hands each type to the handler the route table declares', () => {
  const makeSocket = () => ({
    ip: '49.49.49.49',
    port: '16127',
    key: '49.49.49.49:16127',
    direction: 'outbound',
    source: PEER_SOURCE.OUTBOUND,
    closeCodes: { invalidMsg: 4016, blocked: 4003 },
    close: sinon.stub(),
    send: sinon.stub(),
    sendNak: sinon.stub(),
    badMessageTimestamps: [],
    msgMap: new Map([['requestHash', 0], ['newHash', 0]]),
  });
  const signed = (data) => ({
    timestamp: Date.now(), pubKey: 'pubkey', signature: 'sig', version: 1, data,
  });
  const announcer = { collateral: 'txid:0', pubkey: 'pubkey' };
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  beforeEach(() => {
    sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer });
    sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    capabilities.resetForTests();
    capabilities.setForTests('localDbPrepared', true);
  });

  afterEach(() => {
    sinon.restore();
    capabilities.resetForTests();
  });

  it('offers a policy bundle to the store, from the peer that sent it', async () => {
    const offer = sinon.stub(policyStore, 'offerBundle').resolves();
    const socket = makeSocket();
    await peerManager.messageDispatcher(signed({ type: 'fluxpolicy', bundle: { seq: 7 }, correlationId: 'c1' }), socket);
    await settle();
    sinon.assert.calledOnceWithExactly(offer, { seq: 7 }, socket.key, 'c1');
  });

  it('notes a peer\'s policy sequence', async () => {
    const note = sinon.stub(policyStore, 'notePeerSeq');
    const socket = makeSocket();
    await peerManager.messageDispatcher(signed({ type: 'fluxpolicyseq', seq: 7, correlationId: 'c2' }), socket);
    await settle();
    sinon.assert.calledOnceWithExactly(note, 7, socket.key, 'c2');
  });

  it('answers a policy request on the socket it came from', async () => {
    const respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithPolicy').resolves();
    const socket = makeSocket();
    const message = signed({ type: 'fluxpolicyrequest', correlationId: 'c3' });
    await peerManager.messageDispatcher(message, socket);
    await settle();
    sinon.assert.calledOnceWithExactly(respond, message, socket);
  });

  // The announcer is resolved once, by the signature check, and the event log records it.
  ['fluxapprunning', 'fluxmasterlease', 'fluxnodealive'].forEach((type) => {
    it(`hands ${type} the announcer its signature check resolved`, async () => {
      const store = sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: false });
      sinon.stub(messageStore, 'releaseInstallingClaims').resolves({ released: 0 });
      await peerManager.messageDispatcher(signed(type === 'fluxapprunning'
        ? { ...wellFormedRunning(), ip: '50.50.50.50:16127' }
        : {
          type, name: `app-${type}`, ip: '50.50.50.50:16127', version: 2, apps: [], broadcastedAt: Date.now(),
        }), makeSocket());
      await settle();
      await settle();
      sinon.assert.calledOnce(store);
      expect(store.firstCall.args[1].announcer).to.equal(announcer);
    });
  });

  // RELEASED-FLEET COMPATIBILITY: delete with appMessaging/releasedFleetSigterm.
  describe('fluxnodesigterm, carried for released nodes', () => {
    let relayed;
    beforeEach(() => {
      relayed = sinon.stub(peerManager, 'broadcastHash');
    });
    const sigterm = (broadcastedAt) => signed({
      type: 'fluxnodesigterm', version: 1, ip: '50.50.50.50:16127', broadcastedAt,
    });

    it('is passed on to every other peer, once, and acted on not at all', async () => {
      const store = sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      const message = sigterm(Date.now() + 1);
      const socket = makeSocket();

      await peerManager.messageDispatcher(message, socket);
      await peerManager.messageDispatcher({ ...message }, { ...makeSocket(), key: '51.51.51.51:16127', ip: '51.51.51.51' });
      await settle();

      sinon.assert.calledOnce(relayed);
      expect(relayed.firstCall.args[1], 'not back to the peer it came from').to.equal(socket.key);
      sinon.assert.notCalled(store);
    });

    it('is not passed on once older than a released node accepts', async () => {
      fluxCommunicationUtils.verifyTimestampInFluxBroadcast.withArgs(sinon.match.any, sinon.match.any, 240_000).returns(false);

      await peerManager.messageDispatcher(sigterm(Date.now() + 2), makeSocket());
      await settle();

      sinon.assert.notCalled(relayed);
    });
  });

  // A question carries nothing but itself, so two peers asking it are byte-identical,
  // and each of them is owed the answer.
  it('answers the same question from two peers', async () => {
    const respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithManifestIndex').resolves();
    const first = makeSocket();
    const second = { ...makeSocket(), key: '51.51.51.51:16127', ip: '51.51.51.51' };
    const question = signed({ type: 'fluxappcontentmanifestindexrequest' });
    await peerManager.messageDispatcher(question, first);
    await peerManager.messageDispatcher({ ...question }, second);
    await settle();
    expect(respond.getCalls().map((call) => call.args[0])).to.deep.equal([first, second]);
  });

  // The reconcile services key a round by the peer they asked, so the answer has to
  // arrive under that peer's key.
  [
    ['fluxappcontentmanifestindex', { index: ['a'] }, contentManifestSyncService, 'depositIndex', ['a']],
    ['fluxappingressindex', { digests: ['d'] }, ingressAttestationSyncService, 'depositDigests', ['d']],
  ].forEach(([type, body, service, method, deposited]) => {
    it(`deposits a ${type} answer under the key of the peer that sent it`, async () => {
      sinon.stub(service, 'isPeerInActiveRound').returns(true);
      const deposit = sinon.stub(service, method);
      const socket = makeSocket();
      await peerManager.syncResponseDispatcher(signed({ type, ...body, done: true }), socket);
      await settle();
      await settle();
      sinon.assert.calledOnceWithExactly(deposit, socket.key, deposited);
    });
  });

  it('says an ordered type reaching the gossip pipeline is unsolicited, and runs nothing', async () => {
    const warn = sinon.stub(log, 'warn');
    await peerManager.messageDispatcher(signed({ type: 'fluxappingresssync', messages: [], done: true }), makeSocket());
    await settle();
    expect(warn.args.some(([line]) => line.includes('Unsolicited fluxappingresssync'))).to.equal(true);
  });
});

describe('hash request/response rides the arrival socket', () => {
  // Hash-sync requests arrive on ephemeral connections that are never in
  // the peer map — the reply must go down the socket the question came on.
  // A map lookup by ip:port answered nobody, silently, and the symptom
  // (zero hashes resolved) surfaced two subsystems away.
  const makeSocket = () => ({
    ip: '45.45.45.45',
    port: '16127',
    key: '45.45.45.45:16127',
    direction: 'inbound',
    source: PEER_SOURCE.EPHEMERAL,
    closeCodes: { invalidMsg: 4016 },
    close: sinon.stub(),
    send: sinon.stub(),
    remoteCapabilities: new Set(),
    badMessageTimestamps: [],
    msgMap: new Map([['requestHash', 0], ['newHash', 0]]),
  });

  afterEach(() => sinon.restore());

  it('answers a hash request from a socket that is not in the peer map', async () => {
    const hash = 'a'.repeat(40);
    const cached = {
      timestamp: 1, pubKey: 'k', signature: 's', version: 1, data: { type: 'x' },
    };
    sinon.stub(FluxTTLCache.prototype, 'has').returns(true);
    sinon.stub(FluxTTLCache.prototype, 'get').returns(cached);
    // The reply signs this node's hop with its key.
    sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('KxA2iy4aVuVKXsK8pBnJGM9vNm4z6PLNRTzsPuSFBw6vWL5StbqD');
    const socket = makeSocket();

    await peerManager.messageDispatcher({ requestMessageHash: hash }, socket);
    await new Promise((resolve) => { setImmediate(resolve); });

    sinon.assert.calledOnce(socket.send);
    expect(socket.send.firstCall.args[0]).to.include('"pubKey":"k"');
  });

  it('asks for an announced hash on the socket that announced it', async () => {
    const hash = 'b'.repeat(40);
    sinon.stub(FluxTTLCache.prototype, 'has').returns(false);
    const socket = makeSocket();

    await peerManager.messageDispatcher({ messageHashPresent: hash }, socket);
    await new Promise((resolve) => { setImmediate(resolve); });

    sinon.assert.calledOnce(socket.send);
    expect(socket.send.firstCall.args[0]).to.equal(JSON.stringify({ requestMessageHash: hash }));
  });
  describe('addOutgoingPeer — a dial-back reads the node-down stand-down', () => {
    afterEach(() => sinon.restore());

    it('refuses a dial-back to a node the plane holds out, before any dial', async () => {
      sinon.stub(nodeConfirmationService, 'isConfirmed').returns(true);
      sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').resolves([{ ip: '10.0.0.5:16127' }]);
      const mayDialBack = sinon.stub(nodeDownService, 'mayDialBack').resolves({ allowed: false, reason: 'stood_down', subject: 'x:0' });
      const req = {
        inputs: { ip: '10.0.0.5:16127' }, ip: '10.0.0.5', headers: {}, connection: {}, socket: {},
      };
      const res = { json: sinon.stub() };
      await fluxCommunication.addOutgoingPeer(req, res);
      sinon.assert.calledOnceWithExactly(mayDialBack, '10.0.0.5:16127');
      const answer = res.json.firstCall.args[0];
      expect(answer.status).to.equal('error');
      expect(answer.data.message).to.match(/held out of the network \(stood_down\)/);
    });
  });
});

describe('a relayed broadcast is handed to the peer that asks for it', () => {
  // A relay announces the hash; a peer that lacks the message asks for it by that
  // hash, and only this node's answer carries it one hop further.
  const makeSocket = () => ({
    ip: '46.46.46.46',
    port: '16127',
    key: '46.46.46.46:16127',
    direction: 'inbound',
    source: PEER_SOURCE.EPHEMERAL,
    closeCodes: { invalidMsg: 4016 },
    close: sinon.stub(),
    send: sinon.stub(),
    remoteCapabilities: new Set(),
    badMessageTimestamps: [],
    msgMap: new Map([['requestHash', 0], ['newHash', 0]]),
  });

  const broadcast = (type) => ({
    version: 1,
    timestamp: Date.now(),
    pubKey: `pubkey-${type}`,
    signature: `signature-${type}`,
    // a removal is exactly its format: it names its app as appName
    data: type === 'fluxappremoved'
      ? {
        type, version: 1, appName: `app-${type}`, ip: '47.47.47.47:16127', broadcastedAt: Date.now(),
      }
      : {
        type, version: 1, ip: '47.47.47.47:16127', name: `app-${type}`, broadcastedAt: Date.now(),
      },
  });

  const handlers = [
    ['fluxapptemp', () => {
      sinon.stub(messageStore, 'storeAppTemporaryMessage').resolves({ rebroadcast: true });
      holdSettlesAtOnce();
    }, fluxCommunication.handleAppMessages],
    ['fluxapprunning', () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      sinon.stub(messageStore, 'releaseInstallingClaims').resolves({ released: 0 });
    }, fluxCommunication.handleAppRunningMessage],
    ['fluxappinstalling', () => {
      sinon.stub(messageStore, 'storeAppInstallingMessage').resolves(true);
      sinon.stub(messageStore, 'storeSignedAppInstallingBroadcast');
    }, fluxCommunication.handleAppInstallingMessage],
    ['fluxappinstallingerror', () => {
      sinon.stub(messageStore, 'storeAppInstallingErrorMessage').resolves(true);
      sinon.stub(messageStore, 'storeSignedAppInstallingErrorBroadcast');
    }, fluxCommunication.handleAppInstallingErrorMessage],
    ['fluxipchanged', () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      sinon.stub(messageStore, 'storeIPChangedMessage').resolves(true);
    }, fluxCommunication.handleIPChangedMessage],
    ['fluxappremoved', () => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true });
      sinon.stub(messageStore, 'storeAppRemovedMessage').resolves(true);
    }, fluxCommunication.handleAppRemovedMessage],
    ['fluxgrantgeneration', () => sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true }), fluxCommunication.handleGrantGenerationMessage],
    ['fluxmasterlease', () => sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true }), fluxCommunication.handleMasterleaseMessage],
    ['fluxnodealive', () => sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true }), fluxCommunication.handleNodeAliveMessage],
    ['fluxaddressreleased', () => sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: true }), fluxCommunication.handleAddressReleasedMessage],
    ['fluxnodedown', () => sinon.stub(nodeDownService, 'onCertificateBroadcast').resolves({ rebroadcast: true }), fluxCommunication.handleNodeDownMessage],
  ];

  beforeEach(() => {
    sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    // The answer signs this node's hop with its key.
    sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves('KxA2iy4aVuVKXsK8pBnJGM9vNm4z6PLNRTzsPuSFBw6vWL5StbqD');
  });

  afterEach(() => sinon.restore());

  // an announced message is held in the announcement store until it expires
  after(() => cacheManager.resetCaches());

  handlers.forEach(([type, stubStore, handle]) => {
    it(`answers a request for the ${type} broadcast it announced`, async () => {
      stubStore();
      const announce = sinon.stub(peerManager, 'broadcastHash');
      const message = broadcast(type);

      await handle(message, '48.48.48.48', '16127');
      sinon.assert.calledOnce(announce);
      const [announcedHash] = announce.firstCall.args;

      const socket = makeSocket();
      await peerManager.messageDispatcher({ requestMessageHash: announcedHash }, socket);
      await new Promise((resolve) => { setImmediate(resolve); });

      sinon.assert.calledOnce(socket.send);
      // The broadcast as stored, its path extended by this node's hop to the asker.
      const { networkPath: path, ...sent } = JSON.parse(socket.send.firstCall.args[0]);
      expect(sent).to.deep.equal(message);
      expect(path).to.have.length(1);
    });
  });
});

describe('the flood filter cannot be talked out of deduplicating', () => {

  // The dispatcher is not exported - the transport installs it on the peer manager as
  // it loads, which is the same object production calls.
  const peerSocket = {
    ip: '127.0.0.9',
    port: '16127',
    key: '127.0.0.9:16127',
    direction: 'outgoing',
    badMessageTimestamps: [],
    close: () => {},
    sendNak: () => {},
  };

  let verify;

  beforeEach(() => {
    cacheManager.announcementSeen.clear();
    verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
    sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    sinon.stub(peerManager, 'broadcastHash');
    sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: false });
    sinon.stub(messageStore, 'storeIPChangedMessage').resolves(false);
    sinon.stub(policyStore, 'notePeerSeq');
    capabilities.resetForTests();
    capabilities.setForTests('localDbPrepared', true);
  });

  afterEach(() => {
    sinon.restore();
    capabilities.resetForTests();
  });

  const envelope = (data) => ({
    version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data,
  });

  it('deduplicates an announce type that claims to be an ask', async () => {
    // A marker inside the signed payload survives every relay, so a node that could
    // sign one would otherwise have every honest node announce it onward again.
    const data = {
      type: 'fluxipchanged',
      version: 1,
      oldIP: '1.1.1.1',
      newIP: '2.2.2.2',
      broadcastedAt: Date.now(),
      intent: 'ask',
    };

    await peerManager.messageDispatcher(envelope(data), peerSocket);
    expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
    expect(verify.callCount).to.equal(1);

    await peerManager.messageDispatcher(envelope(data), peerSocket);
    // The filter sits in front of verification, so a second copy costs nothing.
    expect(verify.callCount).to.equal(1);
  });

  it('still lets two peers answer the same question', async () => {
    // The other half, and the reason the marker exists: an answer carries no sender,
    // so two peers answering "seq 5" are byte-identical and a content filter would
    // deliver the first and drop the rest.
    const data = {
      type: 'fluxpolicyseq', version: 1, seq: 5, intent: 'answer', correlationId: 'abc',
    };

    await peerManager.messageDispatcher(envelope(data), peerSocket);
    await peerManager.messageDispatcher(envelope(data), peerSocket);

    expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(false);
    expect(verify.callCount).to.equal(2);
  });

  // AN UNMARKED POLICY ANNOUNCEMENT IS NOT FILTERED EITHER, for the reason the answer
  // above is not: it carries nothing about its sender, and the sender is the whole of
  // what it says. Two peers announcing the same sequence are two peers to ask, and the
  // type is never relayed - so a content filter cannot be discarding a second route to
  // one fact, only the second peer offering it.
  it('does not deduplicate an unmarked policy announcement either', async () => {
    const data = { type: 'fluxpolicyseq', version: 1, seq: 5 };

    await peerManager.messageDispatcher(envelope(data), peerSocket);
    await peerManager.messageDispatcher(envelope(data), peerSocket);

    expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(false);
    expect(verify.callCount, 'the second peer to announce it is still heard').to.equal(2);
  });

  // A message that never verified was never established as anything, so the fingerprint
  // it left behind must not stand as one this node has seen. Left there, it suppresses
  // the genuine message that hashes the same for the whole of the cache's ttl - which is
  // a forged copy of any announcement silencing the real one.
  it('gives the slot back when a message does not verify', async () => {
    const data = {
      type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.4:16127', broadcastedAt: 1,
    };
    verify.resolves({ result: fluxCommunicationUtils.VerifyResult.NODE_NOT_FOUND });

    await peerManager.messageDispatcher(envelope(data), peerSocket);

    expect(
      cacheManager.announcementSeen.has(objectHash(data)),
      'a message that failed verification is holding the fingerprint',
    ).to.equal(false);
  });

  // The canary: the same type, verifying, DOES hold it - so the release above is the
  // verification failing and not the filter having been switched off.
  it('keeps the slot for a message that verifies', async () => {
    const data = {
      type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.4:16127', broadcastedAt: 2,
    };

    await peerManager.messageDispatcher(envelope(data), peerSocket);

    expect(cacheManager.announcementSeen.has(objectHash(data))).to.equal(true);
  });
});

// A broadcast dated ahead of this node's clock is a timing verdict, as one past its
// window is: the peer that relayed it, or whose clock runs ahead, is not at fault.
describe('a broadcast dated ahead of this node\'s clock', () => {
  const AHEAD = { result: fluxCommunicationUtils.VerifyResult.FROM_FUTURE, reason: 'it is dated ahead of this node\'s clock' };
  let peerSocket;
  let verify;
  let n = 0;
  const envelope = () => {
    n += 1;
    return {
      version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data: { type: 'fluxapprunning', version: 2, apps: [], ip: '1.2.3.4:16127', broadcastedAt: n },
    };
  };

  beforeEach(() => {
    cacheManager.announcementSeen.clear();
    peerSocket = {
      ip: '127.0.0.11', port: '16127', key: '127.0.0.11:16127', direction: 'outgoing', badMessageTimestamps: [], close: sinon.stub(), sendNak: sinon.stub(),
    };
    verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast').resolves(AHEAD);
    capabilities.resetForTests();
    capabilities.setForTests('localDbPrepared', true);
  });

  afterEach(() => {
    sinon.restore();
    capabilities.resetForTests();
  });

  it('counts no bad message against the peer that relayed it, and answers it stale', async () => {
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await peerManager.messageDispatcher(envelope(), peerSocket);
    }

    expect(peerSocket.badMessageTimestamps).to.deep.equal([]);
    sinon.assert.notCalled(peerSocket.close);
    expect(peerSocket.sendNak.callCount).to.equal(6);
  });

  // The canary: the same path counts a message whose signature does not verify.
  it('counts a bad signature against the peer that relayed it', async () => {
    verify.resolves({ result: fluxCommunicationUtils.VerifyResult.BAD_SIGNATURE });

    await peerManager.messageDispatcher(envelope(), peerSocket);

    expect(peerSocket.badMessageTimestamps).to.have.lengthOf(1);
  });

  it('counts no bad message against a peer whose handshake is dated ahead', async () => {
    expect(await peerManager.handshakeFrameVerifier(envelope(), peerSocket)).to.equal(false);

    expect(peerSocket.badMessageTimestamps).to.deep.equal([]);
  });

  it('refuses a proposal dated ahead saying it is dated ahead', async () => {
    capabilities.setForTests('appRegistryConsistent', true);
    sinon.stub(admissionQuorum, 'sendReceipt');
    sinon.stub(admissionQuorum, 'openProposal').returns(true);
    const answer = sinon.stub(admissionQuorum, 'answerProposal');
    const hash = 'a'.repeat(64);

    await fluxCommunication.handleAppProposal({ type: 'appproposal', envelope: { ...envelope(), data: { type: 'fluxappupdate', hash } } }, peerSocket);

    sinon.assert.calledOnceWithExactly(answer, hash, admissionQuorum.RECEIPT_STATE.REFUSED, 'its envelope does not verify: it is dated ahead of this node\'s clock');
  });
});

// A message whose type needs a capability that is down is skipped before anything
// judges it, and the copy that arrives once the capability is up is handled.
describe('a message is skipped while a capability its type needs is down', () => {
  const peerSocket = {
    ip: '127.0.0.10',
    port: '16127',
    key: '127.0.0.10:16127',
    direction: 'outgoing',
    badMessageTimestamps: [],
    close: () => {},
    sendNak: () => {},
  };
  const envelope = (data) => ({
    version: 1, pubKey: '0400', timestamp: Date.now(), signature: 'sig', data,
  });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });

  let verify;

  beforeEach(() => {
    cacheManager.announcementSeen.clear();
    capabilities.resetForTests();
    verify = sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
    sinon.stub(fluxCommunicationUtils, 'verifyTimestampInFluxBroadcast').returns(true);
    sinon.stub(peerManager, 'broadcastHash');
  });

  afterEach(() => {
    sinon.restore();
    capabilities.resetForTests();
  });

  it('skips gossip unjudged, gives its slot back, and handles the next copy once the capability is up', async () => {
    const warn = sinon.stub(log, 'warn');
    const store = sinon.stub(messageStore, 'storeAppStateEvent').resolves({ isNewer: false });
    sinon.stub(messageStore, 'storeIPChangedMessage').resolves(false);
    const data = {
      type: 'fluxipchanged', version: 1, oldIP: '1.1.1.1', newIP: '3.3.3.3', broadcastedAt: Date.now(),
    };

    await peerManager.messageDispatcher(envelope(data), peerSocket);
    await settle();
    sinon.assert.notCalled(verify);
    sinon.assert.notCalled(store);
    expect(cacheManager.announcementSeen.has(objectHash(data)), 'a skipped message kept its slot').to.equal(false);
    sinon.assert.calledWithMatch(warn, 'messageRoutes: skipping fluxipchanged while localDbPrepared is not up');

    capabilities.setForTests('localDbPrepared', true);
    await peerManager.messageDispatcher(envelope(data), peerSocket);
    await settle();
    sinon.assert.calledOnce(verify);
    sinon.assert.calledOnce(store);
  });

  it('handles a type that reads no capability whatever is down', async () => {
    const note = sinon.stub(policyStore, 'notePeerSeq');
    await peerManager.messageDispatcher(envelope({ type: 'fluxpolicyseq', version: 1, seq: 4 }), peerSocket);
    await settle();
    sinon.assert.calledOnce(note);
  });

  it('ends a sync answer\'s stream at a chunk it skips, without saying the peer failed', async () => {
    sinon.stub(log, 'warn');
    sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
    sinon.stub(peerManager, 'isSyncArrivalWanted').returns(true);
    sinon.stub(ingressAttestationSyncService, 'isPeerInActiveRound').returns(true);
    const deposit = sinon.stub(ingressAttestationSyncService, 'depositDigests');
    const seen = { unstored: [], unverified: [], completed: [] };
    const onUnstored = (...args) => seen.unstored.push(args);
    const onUnverified = (key) => seen.unverified.push(key);
    const onComplete = (...args) => seen.completed.push(args);
    appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNSTORED, onUnstored);
    appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
    appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
    try {
      // Queued behind the skipped chunk on the same peer, and a type that needs
      // nothing: handled only if the stream carried on past the hole.
      const first = fluxCommunication.dispatchSyncResponse(
        { data: { type: 'fluxapptempsync', done: true, messages: [] } },
        peerSocket,
      );
      const second = fluxCommunication.dispatchSyncResponse(
        { data: { type: 'fluxappingressindex', digests: ['d'], done: true } },
        peerSocket,
      );
      await Promise.all([first, second]);
      await settle();
    } finally {
      appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_UNSTORED, onUnstored);
      appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, onUnverified);
      appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
    }
    expect(seen.unstored).to.deep.equal([[peerSocket.key, 'localDbPrepared']]);
    expect(seen.unverified, 'the peer was blamed for a hole this node made').to.deep.equal([]);
    expect(seen.completed).to.deep.equal([]);
    sinon.assert.notCalled(deposit);
  });
});

describe('keepConnectionsAlive', () => {
  afterEach(() => sinon.restore());

  it('gives the network health monitor the transient dialler for its known-good probe', () => {
    const clock = sinon.useFakeTimers({ toFake: ['setInterval'] });
    const setEphemeralDialer = sinon.spy(networkHealthMonitor, 'setEphemeralDialer');

    fluxCommunication.keepConnectionsAlive();

    sinon.assert.calledOnceWithExactly(setEphemeralDialer, fluxCommunication.openEphemeralConnection);
    clock.restore();
  });
});

describe('a state-sync answer names its request', () => {
  afterEach(() => sinon.restore());

  it('is admitted for the request it names, and completes under that name', async () => {
    const wanted = sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
    const peerKey = '10.20.30.41:16127';
    const socket = { key: peerKey, connectionId: 9 };
    const completed = [];
    const onComplete = (...args) => completed.push(args);
    appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
    try {
      await fluxCommunication.handleAppRunningSyncResponse({
        data: {
          type: 'fluxapprunningsync', done: true, messages: [], requestTimestamp: 1700,
        },
      }, socket);
    } finally {
      appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, onComplete);
    }
    sinon.assert.calledOnceWithExactly(wanted, socket, 1700);
    expect(completed).to.deep.equal([['apprunning', peerKey, 1700]]);
  });

  it('refuses under the name it carries', async () => {
    const wanted = sinon.stub(peerManager, 'isSyncResponseWanted').returns(true);
    const peerKey = '10.20.30.42:16127';
    const socket = { key: peerKey, connectionId: 9 };
    const refused = [];
    const onRefused = (...args) => refused.push(args);
    appSyncEvents.on(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, onRefused);
    try {
      await fluxCommunication.handleTempSyncResponse({
        data: {
          type: 'fluxapptempsync', done: true, messages: [], refused: true, requestTimestamp: 1701,
        },
      }, socket);
    } finally {
      appSyncEvents.off(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, onRefused);
    }
    sinon.assert.calledOnceWithExactly(wanted, socket, 1701);
    expect(refused).to.deep.equal([['apptemp', peerKey, 1701]]);
  });
});

describe('the state-sync request throttle', () => {
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };
  const request = () => ({
    type: 7, sinceTimestamp: 0, requestTimestamp: Date.now(), pubkey: 'pk', signature: 'sig',
  });

  beforeEach(() => {
    sinon.stub(networkStateService, 'getFluxnodesByPubkey').resolves([{ pubkey: 'pk' }]);
    sinon.stub(nodeSignatures, 'verify').resolves(true);
  });

  afterEach(() => sinon.restore());

  it('answers a repeat of the same request once per window, and names the request to the responder', async () => {
    const respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithAppRunningMessages').resolves(true);
    const peer = { key: '203.0.113.5:16127' };
    const same = request();

    peerManager.hashHandlers.handleAppRunningRequest(peer, same);
    await settle();
    peerManager.hashHandlers.handleAppRunningRequest(peer, same);
    await settle();

    sinon.assert.calledOnce(respond);
    sinon.assert.calledWithExactly(respond, peer, 0, same.requestTimestamp);
  });

  it('answers a new request inside the window: each question is answered, a repeat is not', async () => {
    const respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithAppRunningMessages').resolves(true);
    const peer = { key: '203.0.113.7:16127' };
    const first = request();
    const second = { ...request(), requestTimestamp: first.requestTimestamp + 1 };

    peerManager.hashHandlers.handleAppRunningRequest(peer, first);
    await settle();
    peerManager.hashHandlers.handleAppRunningRequest(peer, second);
    await settle();
    peerManager.hashHandlers.handleAppRunningRequest(peer, first);
    await settle();

    expect(respond.callCount, 'two questions, one of them repeated').to.equal(2);
  });

  it('answers at most eight distinct requests of a type per window', async () => {
    const respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithAppRunningMessages').resolves(true);
    const peer = { key: '203.0.113.8:16127' };
    const base = request();
    for (let i = 0; i < 9; i += 1) {
      peerManager.hashHandlers.handleAppRunningRequest(peer, { ...base, requestTimestamp: base.requestTimestamp + i });
      // eslint-disable-next-line no-await-in-loop
      await settle();
    }

    expect(respond.callCount).to.equal(8);
  });

  it('answers a request it refused as soon as the peer repeats it', async () => {
    const respond = sinon.stub(fluxCommunicationMessagesSender, 'respondWithTempMessages');
    respond.onFirstCall().resolves(false);
    respond.resolves(true);
    const peer = { key: '203.0.113.6:16127' };
    const same = request();

    peerManager.hashHandlers.handleTempMessagesRequest(peer, same);
    await settle();
    peerManager.hashHandlers.handleTempMessagesRequest(peer, same);
    await settle();
    peerManager.hashHandlers.handleTempMessagesRequest(peer, same);
    await settle();

    expect(respond.callCount, 'the refusal kept the request, or the answer did not').to.equal(2);
  });
});

describe('a message batch reaches the request it answers', () => {
  const socket = { key: '198.51.100.21:16127', connectionId: 1 };

  beforeEach(() => {
    capabilities.setForTests(['localDbPrepared'], true);
    sinon.stub(fluxCommunicationUtils, 'verifyFluxBroadcast')
      .resolves({ result: fluxCommunicationUtils.VerifyResult.OK, announcer: null });
    // No boot sync is open to this connection: the batch is gated by its own request.
    sinon.stub(peerManager, 'isSyncResponseWanted').returns(false);
  });

  afterEach(() => {
    capabilities.resetForTests();
    sinon.restore();
  });

  it('hands a fluxappmessagesync frame to the batch requests, whatever the boot sync wants', async () => {
    const receive = sinon.stub(messageBatchRequests, 'receiveFrame').resolves();
    const data = {
      type: 'fluxappmessagesync', version: 1, requestId: 'request-1', messages: [], done: true,
    };

    await peerManager.syncResponseDispatcher({ data }, socket);

    sinon.assert.calledOnceWithExactly(receive, data, socket.key);
  });

  it('still drops a boot-sync answer nobody asked for', async () => {
    const receive = sinon.stub(messageBatchRequests, 'receiveFrame').resolves();

    await peerManager.syncResponseDispatcher({ data: { type: 'fluxapptempsync', messages: [], done: true } }, socket);

    sinon.assert.notCalled(receive);
  });
});

describe('getPeers', () => {
  afterEach(() => {
    sinon.restore();
  });

  const peerOf = (ip, link) => ({
    ip,
    port: '16127',
    direction: 'outbound',
    connectedAt: Date.now(),
    badMessageTimestamps: [],
    remoteCapabilities: new Set(),
    link,
  });

  it('says which links are authenticated, and why a failed one is not', () => {
    sinon.stub(peerManager, 'allValues').returns([
      peerOf('192.0.2.1', { authenticated: true, failed: null }),
      peerOf('192.0.2.2', { authenticated: false, failed: 'notListedHere' }),
      peerOf('192.0.2.3', undefined),
    ]);
    const res = { json: sinon.stub() };

    fluxCommunication.getPeers({ inputs: {} }, res);

    const peers = res.json.firstCall.args[0].data;
    expect(peers.map(({ ip, authenticated, linkFailed }) => ({ ip, authenticated, linkFailed }))).to.deep.equal([
      { ip: '192.0.2.1', authenticated: true, linkFailed: null },
      { ip: '192.0.2.2', authenticated: false, linkFailed: 'notListedHere' },
      { ip: '192.0.2.3', authenticated: false, linkFailed: null },
    ]);
  });
});
