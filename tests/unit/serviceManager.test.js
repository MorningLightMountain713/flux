'use strict';

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const sinon = require('sinon');

chai.use(chaiAsPromised);
const { expect } = chai;

const { prepareDatabaseSchema, dosState, startRouterAddressUpkeep } = require('../../ZelBack/src/services/serviceManager');
const { untilSucceeds } = require('../../ZelBack/src/services/utils/untilSucceeds');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const nodeDosState = require('../../ZelBack/src/services/nodeDosState');
const appTamperingDetectionService = require('../../ZelBack/src/services/appTamperingDetectionService');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const explorerService = require('../../ZelBack/src/services/explorerService');
const upnpMappingRecord = require('../../ZelBack/src/services/upnpMappingRecord');
const enterpriseRows = require('../../ZelBack/src/services/migrations/enterpriseRows');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const upnpService = require('../../ZelBack/src/services/upnpService');
const portManager = require('../../ZelBack/src/services/appNetwork/portManager');
const serviceManager = require('../../ZelBack/src/services/serviceManager');
const nodeDownService = require('../../ZelBack/src/services/nodeDownService');
const appStartupManager = require('../../ZelBack/src/services/appLifecycle/appStartupManager');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonSubscriptionService = require('../../ZelBack/src/services/daemonService/daemonSubscriptionService');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const capabilityHistory = require('../../ZelBack/src/services/capabilityHistory');
const limitCounterRecords = require('../../ZelBack/src/services/utils/limitCounterRecords');
const appIdentityMoveStore = require('../../ZelBack/src/services/appLifecycle/appIdentityMoveStore');
const playgroundAudit = require('../../ZelBack/src/services/appPlayground/playgroundAudit');
const temporaryPoolSweep = require('../../ZelBack/src/services/appMessaging/temporaryPoolSweep');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const log = require('../../ZelBack/src/lib/log');
const {
  stubHostedInstances, stubInstanceResources, stubMessages, stubDecisions, stubRegistry, stubManifests,
} = require('./fixtures/appRecords');
const { loadSpecLibrary } = require('./fixtures/fluxSpec');

// The record collections the schema step prepares, each an operation-for-operation stub,
// and the collections whose modules prepare them on the node's own connection.
function stubRecordCollections() {
  stubHostedInstances();
  stubInstanceResources();
  stubMessages();
  stubDecisions();
  stubRegistry();
  stubManifests();
  sinon.stub(appIdentityMoveStore, 'prepareCollection').resolves();
  sinon.stub(playgroundAudit, 'prepareCollection').resolves();
  sinon.stub(limitCounterRecords, 'prepareCollection').resolves();
  sinon.stub(capabilityHistory, 'prepareCollection').resolves();
  sinon.stub(temporaryPoolSweep, 'prepareCollection').resolves();
}

describe('untilSucceeds', () => {
  afterEach(() => sinon.restore());

  it('runs a failing step again after a wait, until it succeeds, and answers what it resolved', async () => {
    const wait = sinon.stub(serviceHelper, 'delay').resolves();
    const step = sinon.stub();
    step.onFirstCall().rejects(new Error('connection timed out'));
    step.onSecondCall().rejects(new Error('connection timed out'));
    step.resolves('prepared');

    expect(await untilSucceeds('a step', step)).to.equal('prepared');

    sinon.assert.calledThrice(step);
    sinon.assert.calledTwice(wait);
    sinon.assert.alwaysCalledWithExactly(wait, 15 * 1000);
  });
});

describe('serviceManager prepareDatabaseSchema', () => {
  before(async () => { await loadSpecLibrary(); });
  beforeEach(() => stubRecordCollections());
  afterEach(() => sinon.restore());

  it('rejects when the login rows cannot be cleared of signatures, so boot prepares the schema again', async () => {
    sinon.stub(dbHelper, 'maintenanceConnection').returns({ db: (name) => ({ name, client: 'maintenance' }) });
    const unset = sinon.stub(dbHelper, 'updateInDatabase').rejects(new Error('connection timed out'));

    await expect(prepareDatabaseSchema()).to.be.rejectedWith('connection timed out');
    expect(unset.firstCall.args[0].client, 'the schema runs on the maintenance client').to.equal('maintenance');
  });

  it('writes the UPnP mappings the node recorded before its database was connected, as it prepares the local database', async () => {
    const collection = {};
    sinon.stub(dbHelper, 'maintenanceConnection').returns({ db: () => ({ collection: () => collection }) });
    sinon.stub(dbHelper, 'updateInDatabase').resolves();
    sinon.stub(dbHelper, 'dropCollection').resolves();
    sinon.stub(dbHelper, 'ensureIndexes').resolves();
    sinon.stub(appTamperingDetectionService, 'prepareIncidentRollup').resolves();
    sinon.stub(appTamperingDetectionService, 'checkNodeReboot').resolves();
    sinon.stub(appsRuntimeState, 'prepareCollection').resolves();
    const written = sinon.stub(upnpMappingRecord, 'writeWaiting').resolves();
    // the step after the record's, to end the preparation there
    sinon.stub(explorerService, 'prepareCollections').rejects(new Error('stop here'));

    await expect(prepareDatabaseSchema()).to.be.rejectedWith('stop here');

    sinon.assert.calledOnce(written);
  });
});

describe('serviceManager prepareDatabaseSchema, temp messages and install errors', () => {
  before(async () => { await loadSpecLibrary(); });
  beforeEach(() => stubRecordCollections());
  afterEach(() => sinon.restore());

  async function prepared() {
    const deletes = {};
    const collection = (name) => ({ collectionName: name, deleteMany: async (query) => { deletes[name] = query; } });
    sinon.stub(dbHelper, 'maintenanceConnection').returns({ db: () => ({ collection }) });
    sinon.stub(dbHelper, 'updateInDatabase').resolves();
    sinon.stub(dbHelper, 'dropCollection').resolves();
    const indexes = sinon.stub(dbHelper, 'ensureIndexes').resolves();
    sinon.stub(appTamperingDetectionService, 'prepareIncidentRollup').resolves();
    sinon.stub(appTamperingDetectionService, 'checkNodeReboot').resolves();
    sinon.stub(appsRuntimeState, 'prepareCollection').resolves();
    sinon.stub(upnpMappingRecord, 'writeWaiting').resolves();
    sinon.stub(explorerService, 'prepareCollections').resolves();
    const dropped = sinon.stub(messageStore, 'dropMalformedStoredEvents').resolves(0);
    const lowercased = sinon.stub(messageStore, 'lowercaseStoredAppNames').resolves();
    const blanked = sinon.stub(enterpriseRows, 'blankStoredEnterpriseSecrets').resolves(0);
    sinon.stub(registryManager, 'prepareInstallingClaimsCollections').resolves();
    await prepareDatabaseSchema();
    return {
      deletes, indexes, dropped, lowercased, blanked,
    };
  }

  const specsOf = (indexes, name) => indexes.getCalls().find((c) => c.args[0].collectionName === name).args[1];

  it('gives every installed app its derived key before the hosted instances\' unique index is built', async () => {
    await prepared();
    const installed = stubHostedInstances();
    sinon.assert.calledOnce(installed.completeDerivedFields);
    sinon.assert.calledOnce(installed.ensureIndexes);
    sinon.assert.callOrder(installed.completeDerivedFields, installed.ensureIndexes);
  });

  it('prepares the app messages\' indexes and leaves the retired temporary pool alone', async () => {
    const { indexes } = await prepared();
    sinon.assert.calledOnce(stubMessages().ensureIndexes);
    expect(indexes.getCalls().map((c) => c.args[0].collectionName)).to.not.include('zelappstemporarymessages');
  });

  it('keeps an unannounced removal until its expireAt', async () => {
    const { indexes } = await prepared();
    const specs = specsOf(indexes, 'unannouncedremovals');
    expect(specs.find((s) => s.key.expireAt === 1).expireAfterSeconds).to.equal(0);
  });

  it('holds one row per message for checking, ended by its expireAt', async () => {
    const { indexes } = await prepared();
    const specs = specsOf(indexes, 'zelappsheldmessages');
    expect(specs.find((s) => s.key.key === 1).unique).to.equal(true);
    expect(specs.find((s) => s.key.expireAt === 1).expireAfterSeconds).to.equal(0);
  });

  it('gives the stored events their app names lowercased, once their indexes are in place', async () => {
    const { indexes, lowercased } = await prepared();
    sinon.assert.calledOnceWithMatch(lowercased, { collectionName: 'appstateevents' });
    const eventIndexes = indexes.getCalls().find((c) => c.args[0].collectionName === 'appstateevents');
    expect(eventIndexes.calledBefore(lowercased.firstCall), 'the names were lowercased before their indexes were in place').to.equal(true);
  });

  it('drops the stored events not exactly their format before it names the rest', async () => {
    const { dropped, lowercased } = await prepared();
    sinon.assert.calledOnceWithMatch(dropped, { collectionName: 'appstateevents' });
    expect(dropped.calledBefore(lowercased), 'names were given to events about to be deleted').to.equal(true);
  });

  it('blanks the installed enterprise apps\' components and contacts', async () => {
    const { blanked } = await prepared();
    sinon.assert.calledOnceWithMatch(blanked, { collectionName: 'zelappsinformation' });
  });

  it('removes install error rows a ttl index cannot', async () => {
    const { deletes } = await prepared();
    expect(deletes.appsInstallingErrorsLocations).to.deep.equal({ expireAt: { $not: { $type: 'date' } } });
  });
});

describe('serviceManager apps availability DOS state', () => {
  afterEach(() => {
    nodeDosState.setDosMessage(null);
    nodeDosState.setDosStateValue(0);
  });

  it('writes its message as the node\'s own', () => {
    dosState.dosMessage = 'Ports tested from outside failed. No answer over TCP: [49521].';

    chai.expect(nodeDosState.getDosMessage()).to.equal('Ports tested from outside failed. No answer over TCP: [49521].');
  });

  it('reads the node\'s own message, whoever set it', () => {
    nodeDosState.setDosMessage('Flux IP detection failed');

    chai.expect(dosState.dosMessage).to.equal('Flux IP detection failed');
  });
});

describe('serviceManager router address upkeep', () => {
  let saved;
  let clock;

  beforeEach(() => {
    saved = globalThis.userconfig;
    globalThis.userconfig = { initial: { ...saved.initial, routerIP: '192.168.1.1' } };
    clock = sinon.useFakeTimers();
    sinon.stub(upnpService, 'adjustFirewallForUPNP').resolves();
    sinon.stub(portManager, 'callOtherNodeToKeepUpnpPortsOpen').resolves();
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
    globalThis.userconfig = saved;
  });

  it('runs nothing on a node that does not map through UPnP, whatever its router address', () => {
    sinon.stub(upnpService, 'isUPNP').returns(false);

    expect(startRouterAddressUpkeep()).to.equal(false);
    clock.tick(2 * 60 * 60 * 1000);

    sinon.assert.notCalled(upnpService.adjustFirewallForUPNP);
    sinon.assert.notCalled(portManager.callOtherNodeToKeepUpnpPortsOpen);
  });

  it('keeps a UPnP node with a router address open: its firewall rules hourly, peers asked every 8 minutes', () => {
    sinon.stub(upnpService, 'isUPNP').returns(true);

    expect(startRouterAddressUpkeep()).to.equal(true);
    clock.tick(60 * 1000);
    sinon.assert.calledOnce(portManager.callOtherNodeToKeepUpnpPortsOpen);
    clock.tick(8 * 60 * 1000);
    sinon.assert.calledTwice(portManager.callOtherNodeToKeepUpnpPortsOpen);
    clock.tick(60 * 60 * 1000);
    sinon.assert.calledOnce(upnpService.adjustFirewallForUPNP);
  });
});

describe('serviceManager tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('wireServices', () => {
    it('hands the node-down service the placement check that removes apps', () => {
      const setPlacementCheck = sinon.stub(nodeDownService, 'setPlacementCheck');

      serviceManager.wireServices();

      sinon.assert.calledOnce(setPlacementCheck);
      expect(setPlacementCheck.firstCall.args[0]).to.equal(appStartupManager.enforceNodePlacement);
    });
  });

  describe('startDaemon', () => {
    class Exited extends Error {}

    beforeEach(() => {
      sinon.stub(daemonServiceUtils, 'waitForFluxd').resolves(10);
      sinon.stub(fluxNetworkHelper, 'checkInsightExplorerAllowed').returns(true);
      sinon.stub(log, 'error');
      // The real exit ends the process; this one ends the call, so what would
      // have run after it is observable.
      sinon.stub(process, 'exit').throws(new Exited());
    });

    it('exits before following a daemon that runs another chain', async () => {
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlockchainInfo').resolves({ value: { blocks: 10, chain: 'labnet' } });
      const subscribe = sinon.stub(daemonSubscriptionService, 'start');

      let thrown;
      try { await serviceManager.startDaemon(); } catch (error) { thrown = error; }

      expect(thrown).to.be.instanceOf(Exited);
      sinon.assert.calledOnceWithExactly(process.exit, 1);
      sinon.assert.calledWithMatch(log.error, /"labnet".*"main"/);
      sinon.assert.notCalled(subscribe);
    });

    it('follows a daemon that runs the configured chain', async () => {
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlockchainInfo').resolves({ value: { blocks: 10, chain: 'main' } });
      const subscribe = sinon.stub(daemonSubscriptionService, 'start').throws(new Error('followed'));

      let thrown;
      try { await serviceManager.startDaemon(); } catch (error) { thrown = error; }

      expect(thrown.message).to.equal('followed');
      sinon.assert.notCalled(process.exit);
      sinon.assert.calledOnce(subscribe);
    });
  });
});
