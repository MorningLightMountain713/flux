'use strict';

const sinon = require('sinon');
const config = require('config');
const daemonSubscriptionService = require('../../ZelBack/src/services/daemonService/daemonSubscriptionService');
const proxyquire = require('proxyquire');
const explorerService = require('../../ZelBack/src/services/explorerService');
const chainState = require('../../ZelBack/src/services/chainState');
const specLibs = require('../../ZelBack/src/services/utils/specLibs');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const specReconciler = require('../../ZelBack/src/services/appLifecycle/specReconciler');
const appGiveUp = require('../../ZelBack/src/services/appLifecycle/appGiveUp');
const appOperations = require('../../ZelBack/src/services/appLifecycle/appOperations');
const portManager = require('../../ZelBack/src/services/appNetwork/portManager');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');
const daemonStatus = require('../../ZelBack/src/services/daemonService/daemonStatus');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { stubMessages, inMemoryMessages, stubDecisions } = require('./fixtures/appRecords');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const log = require('../../ZelBack/src/lib/log');
const fluxnodeAddressRecord = require('../../ZelBack/src/services/fluxnodeAddressRecord');

// The fluxnode address record's reads and writes, stubbed for a test that drives
// the scan or the start over a fake database. A built record by default.
function stubAddressRecord({ built = true } = {}) {
  return {
    recordBlock: sinon.stub(fluxnodeAddressRecord, 'recordBlock').resolves(),
    isBuilt: sinon.stub(fluxnodeAddressRecord, 'isBuilt').resolves(built),
    resumeAt: sinon.stub(fluxnodeAddressRecord, 'resumeAt'),
    rebuild: sinon.stub(fluxnodeAddressRecord, 'rebuild').resolves(),
    ensureIndexes: sinon.stub(fluxnodeAddressRecord, 'ensureIndexes').resolves(),
    drop: sinon.stub(fluxnodeAddressRecord, 'drop').resolves(),
    restoreToHeight: sinon.stub(fluxnodeAddressRecord, 'restoreToHeight').resolves(),
  };
}
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');
const { requireMongo } = require('./dbTestHelper');

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const priceOracleState = require('../../ZelBack/src/services/pricing/priceOracleState');
const unclaimedPayments = require('../../ZelBack/src/services/appDecisions/unclaimedPayments');
const decider = require('../../ZelBack/src/services/appDecisions/decider');
const fluxSpecCjs = require('@runonflux/flux-spec-cjs');
const specLibrary = require('../../ZelBack/src/services/utils/specLibrary');

// 320-char OP_RETURN payload, hoisted so the call site stays inside max-len.
// A standard P2PKH output's script, as the daemon reports it. Every payment output
// carries one, so a soft-fork fixture's payment output does too.
const PAY_ASM = 'OP_DUP OP_HASH160 8f1c27f0e5d0b0a8fdcb5a8e6e1fbb7f0c6b2a31 OP_EQUALVERIFY OP_CHECKSIG';
// The mainnet app payment addresses, oldest first.
const PAYMENT_FIRST = 't1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6';
const PAYMENT_MULTISIG = 't3aGJvdtd8NR6GrnqnRuVEzH6MbrXuJFLUX';
const PAYMENT_MULTISIG_B = 't3NryfAQLGeFs9jEoeqsxmBN2QLRaRKFLUX';
const longAsm = 'OP_RETURN 6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031';

chai.use(chaiAsPromised);
const { expect } = chai;

describe('explorerService tests', () => {
  // The app messages every block of tests reads and writes: a stub per test.
  let messages;
  beforeEach(() => {
    messages = stubMessages();
    stubDecisions();
  });

  // The daemon is synced and the local database prepared unless a test says otherwise.
  beforeEach(() => {
    capabilities.resetForTests();
    capabilities.setForTests(['daemonSynced', 'localDbPrepared'], true);
  });
  after(() => capabilities.resetForTests());

  describe('explorerSynced', () => {
    it('rises within two blocks of the tip and falls only beyond ten', () => {
      capabilities.setForTests('chainStateConsistent', true);
      explorerService.publishExplorerSynced(98, 100);
      expect(capabilities.isUp('explorerSynced')).to.equal(true);
      explorerService.publishExplorerSynced(90, 100);
      expect(capabilities.isUp('explorerSynced'), 'ten behind is inside the band').to.equal(true);
      explorerService.publishExplorerSynced(89, 100);
      expect(capabilities.isUp('explorerSynced')).to.equal(false);
      explorerService.publishExplorerSynced(95, 100);
      expect(capabilities.isUp('explorerSynced'), 'five behind does not bring it back').to.equal(false);
    });

    it('falls with chain state', () => {
      capabilities.setForTests('chainStateConsistent', true);
      explorerService.publishExplorerSynced(100, 100);
      capabilities.setForTests('chainStateConsistent', false);
      expect(capabilities.isUp('explorerSynced')).to.equal(false);
    });
  });

  before(requireMongo);

  // initiateBlockProcessor ends by starting the scan loop. Stop it between tests so a
  // loop from one test cannot still be advancing during the next one's assertions.
  afterEach(async () => {
    await explorerService.stopScanning();
  });

  describe('getVerboseBlock tests', () => {
    let daemonServiceBlockchainRpcsStub;
    const hash = '12345';

    beforeEach(() => {
      daemonServiceBlockchainRpcsStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlock');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if daemonService returns error', async () => {
      daemonServiceBlockchainRpcsStub.returns({
        status: 'error',
        data: 'there was an error',
      });

      await expect(explorerService.getVerboseBlock(hash)).to.eventually.be.rejectedWith('there was an error');
      sinon.assert.calledOnceWithExactly(daemonServiceBlockchainRpcsStub, { hashheight: '12345', verbosity: 2 });
    });

    it('should return data if daemonService returns data', async () => {
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: 'test data',
      });

      const result = await explorerService.getVerboseBlock(hash);
      expect(result).to.eql('test data');
      sinon.assert.calledOnceWithExactly(daemonServiceBlockchainRpcsStub, { hashheight: '12345', verbosity: 2 });
    });
  });

  describe('processInsight tests', () => {
    let dbStubFind;
    let dbStubInsert;
    const database = {};

    beforeEach(async () => {
      dbStubFind = sinon.stub(dbHelper, 'findOneInDatabase');
      dbStubInsert = sinon.stub(dbHelper, 'insertManyToDatabase');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should do nothing if version is >5', async () => {
      const blockVerbose = {
        tx: [
          {
            version: 6,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
          },
        ],
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('should do nothing if version is 0', async () => {
      const blockVerbose = {
        tx: [
          {
            version: 0,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
          },
        ],
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('log error and not call db if version is >0 and <5 and data is correct, but tx exists in db', async () => {
      dbStubFind.returns(true);
      const blockVerbose = {
        tx: [
          {
            version: 3,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
            vin: [],
            vout: [{
              n: 444,
              scriptPubKey:
              {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 20_000_000,
            }],
          },
        ],
        height: 983_000,
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('log error and not call db if version is >0 and <5 and data is correct, but message value < priceSpecifications.minPrice', async () => {
      dbStubFind.returns(false);
      const blockVerbose = {
        tx: [
          {
            version: 3,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
            vin: [],
            vout: [{
              n: 444,
              scriptPubKey:
              {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 1000,
            }],
          },
        ],
        height: 983_000,
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });

    it('log error and not call db if version is >0 and <5 and data is correct, but height < epoch start', async () => {
      dbStubFind.returns(false);
      const blockVerbose = {
        tx: [
          {
            version: 3,
            txid: '12345',
            type: 'send',
            update_type: 'someType',
            ip: '192.168.1.1',
            benchmark_tier: 'stratus',
            txhash: 'hash1234',
            outidx: '1111',
            vin: [],
            vout: [{
              n: 444,
              scriptPubKey:
              {
                addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
              },
              valueSat: 20_000_000,
            }],
          },
        ],
        height: 1,
      };
      await explorerService.processInsight(blockVerbose, database);

      sinon.assert.notCalled(dbStubInsert);
    });
  });

  describe('processOneBlock tests', () => {
    let dbStubUpdate;
    let dbStubCollectionStats;
    let logInfoSpy;
    let blockScannedStub;
    let reconcileInstalledAppsStub;
    let restorePortsSupportStub;
    let daemonServiceBlockchainRpcsStub;
    let daemonStatusStub;

    beforeEach(async () => {
      explorerService.resetBlockCadenceForTests();
      // An unsynced daemon makes processBlock retry itself in two minutes. Left
      // real, that timer outlives this file and re-enters block processing
      // against restored stubs.
      sinon.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
      sinon.stub(dbHelper, 'findOneInDatabase');
      sinon.stub(dbHelper, 'insertManyToDatabase');
      dbStubUpdate = sinon.stub(dbHelper, 'updateOneInDatabase');
      dbStubCollectionStats = sinon.stub(dbHelper, 'collectionStats');
      blockScannedStub = sinon.stub(chainState, 'blockScanned').resolves();
      reconcileInstalledAppsStub = sinon.stub(specReconciler, 'requestFullConvergence').resolves();
      restorePortsSupportStub = sinon.stub(portManager, 'restorePortsSupport');
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      daemonStatusStub = sinon.stub(daemonStatus, 'daemonSyncState');
      daemonServiceBlockchainRpcsStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlock');
      logInfoSpy = sinon.spy(log, 'info');
      capabilities.setForTests('appRegistryConsistent', true);
    });

    afterEach(() => {
      capabilities.setForTests('appRegistryConsistent', false);
      sinon.restore();
    });

    // fluxd answers a height its chain does not reach yet out of range: the block is
    // waited for, and nothing is written or restored for it.
    it('waits for a block fluxd does not hold yet, writing nothing', async () => {
      daemonStatusStub.returns({ synced: true });
      daemonServiceBlockchainRpcsStub.returns({ status: 'error', data: { code: -8, message: 'Block height out of range' } });

      const step = await explorerService.processOneBlock(1_900_001, true, { atTip: true });

      expect(step).to.deep.equal({ notHeld: true });
      sinon.assert.notCalled(dbStubUpdate);
      sinon.assert.notCalled(blockScannedStub);
    });

    it('fails on any other answer fluxd gives for the block', async () => {
      daemonStatusStub.returns({ synced: true });
      daemonServiceBlockchainRpcsStub.returns({ status: 'error', data: { code: -1, message: 'internal error' } });

      let thrown = null;
      await explorerService.processOneBlock(1_900_001, true, { atTip: true }).catch((error) => { thrown = error; });

      expect(thrown).to.include({ code: -1 });
    });

    it('steps over a range of the chain the network profile says holds no app message', async () => {
      daemonStatusStub.returns({ synced: true });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [], height: 700_000, time: 1_600_000_000, confirmations: 1,
        },
      });

      const next = await explorerService.processOneBlock(700_000, true, { atTip: false });

      expect(next).to.equal(862_002);
      sinon.assert.notCalled(blockScannedStub);
      sinon.assert.neverCalledWithMatch(dbStubUpdate, sinon.match.any, sinon.match.any, sinon.match.any, { $set: { generalScannedHeight: 700_000 } });
    });

    it('scans every height on a network whose profile names no range', async () => {
      const { get } = config;
      sinon.stub(config, 'get').callsFake((key) => (key === 'fluxapps.explorerInsightSkipRanges' ? [] : get.call(config, key)));
      daemonStatusStub.returns({ synced: true });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [], height: 700_000, time: 1_600_000_000, confirmations: 1,
        },
      });

      const next = await explorerService.processOneBlock(700_000, true, { atTip: false });

      expect(next).to.equal(700_001);
      sinon.assert.calledWithMatch(dbStubUpdate, sinon.match.any, sinon.match.any, sinon.match.any, { $set: { generalScannedHeight: 700_000 } });
    });

    it('should update db if all parameters are passed correctly, block height == 695000', async () => {
      const blockHeight = 695_000;
      const isInsightExplorer = true;
      dbStubUpdate.returns(true);
      // prevent infinite func loop while testing
      dbStubCollectionStats.returns({
        size: 10_000,
        count: 15,
        avgObjSize: 1111,
      });
      daemonStatusStub.returns({
        synced: true,
      });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20_000_000,
              }],
            },
          ],
          height: 695_000,
          time: 1_700_000_000,
          confirmations: 1,
        },
      });

      await explorerService.processOneBlock(blockHeight, isInsightExplorer, { atTip: true });

      sinon.assert.calledOnceWithExactly(blockScannedStub, { height: 695_000, time: 1_700_000_000 });
      sinon.assert.notCalled(restorePortsSupportStub);
      sinon.assert.calledOnceWithMatch(
        dbStubUpdate,
        sinon.match.object,
        'scannedheight',
        { generalScannedHeight: { $gte: 0 } },
        { $set: { generalScannedHeight: 695_000 } },
        { upsert: true },
      );
      sinon.assert.calledWith(logInfoSpy, 'Processing Explorer Block Height: 695000');
    });

    it('leaves the work paced by the chain to the tip when a newer tip arrived while the block waited', async () => {
      const blockHeight = 695_002;
      const giveUpStub = sinon.stub(appGiveUp, 'checkAndGiveUpAnApp').resolves();
      dbStubUpdate.returns(true);
      dbStubCollectionStats.returns({ size: 10_000, count: 15, avgObjSize: 1111 });
      daemonStatusStub.returns({ synced: true, height: blockHeight + 2 });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [], height: blockHeight, time: 1_700_000_000, confirmations: 3,
        },
      });

      await explorerService.processOneBlock(blockHeight, true, { atTip: true });

      sinon.assert.notCalled(giveUpStub);
      sinon.assert.notCalled(reconcileInstalledAppsStub);
    });

    it('finishes a tip block while the block\'s convergence and give-up pass are still running', async () => {
      const blockHeight = 695_002;
      const never = new Promise(() => {});
      reconcileInstalledAppsStub.returns(never);
      const giveUpStub = sinon.stub(appGiveUp, 'checkAndGiveUpAnApp').returns(never);
      dbStubUpdate.returns(true);
      dbStubCollectionStats.returns({ size: 10_000, count: 15, avgObjSize: 1111 });
      daemonStatusStub.returns({ synced: true });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [], height: blockHeight, time: 1_700_000_000, confirmations: 1,
        },
      });

      await explorerService.processOneBlock(blockHeight, true, { atTip: true });

      sinon.assert.calledOnce(reconcileInstalledAppsStub);
      sinon.assert.calledOnce(giveUpStub);
    });

    it('hands the give-up pass the block times it and the pass before fell due on, and the elected-primary check, at a removal-period tip block', async () => {
      // 695,002 is a multiple of removeFluxAppsPeriod (11) below the PON fork, and of
      // neither the hash-rebuild nor the benchmark period.
      const blockHeight = 695_002;
      const giveUpStub = sinon.stub(appGiveUp, 'checkAndGiveUpAnApp').resolves();
      dbStubUpdate.returns(true);
      dbStubCollectionStats.returns({ size: 10_000, count: 15, avgObjSize: 1111 });
      daemonStatusStub.returns({ synced: true });
      daemonServiceBlockchainRpcsStub.callsFake(async ({ hashheight }) => ({
        status: 'success',
        data: {
          tx: [], height: hashheight, time: 1_700_000_000 - (blockHeight - hashheight) * 30, confirmations: 1,
        },
      }));

      await explorerService.processOneBlock(blockHeight, true, { atTip: true });

      sinon.assert.calledOnce(giveUpStub);
      const [deps] = giveUpStub.firstCall.args;
      expect(deps).to.deep.equal({
        height: blockHeight,
        pass: { timeMs: 1_700_000_000_000, previousTimeMs: (1_700_000_000 - 11 * 30) * 1000 },
        dueHeight: blockHeight,
        period: 11,
        isElectedPrimary: appOperations.isElectedPrimary,
      });
    });

    it('past the Proof of Node height the removal period counts four blocks for each of the chain\'s first', async () => {
      // 2,020,007 is a multiple of removeFluxAppsPeriod (11) and not of 44;
      // 2,020,040 is a multiple of 44.
      const giveUpStub = sinon.stub(appGiveUp, 'checkAndGiveUpAnApp').resolves();
      dbStubUpdate.returns(true);
      dbStubCollectionStats.returns({ size: 10_000, count: 15, avgObjSize: 1111 });
      daemonStatusStub.returns({ synced: true });
      for (const blockHeight of [2_020_007, 2_020_040]) {
        daemonServiceBlockchainRpcsStub.returns({
          status: 'success',
          data: {
            tx: [], height: blockHeight, time: 1_700_000_000, confirmations: 1,
          },
        });
        // eslint-disable-next-line no-await-in-loop
        await explorerService.processOneBlock(blockHeight, true, { atTip: true });
      }

      sinon.assert.calledOnce(giveUpStub);
    });

    it('should update db if all parameters are passed correctly, height == 900009', async () => {
      const blockHeight = 900_009;
      const isInsightExplorer = true;
      dbStubUpdate.returns(true);
      reconcileInstalledAppsStub.resolves(true);
      // prevent infinite func loop while testing
      dbStubCollectionStats.returns({
        size: 10_000,
        count: 15,
        avgObjSize: 1111,
      });
      daemonStatusStub.returns({
        synced: true,
      });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20_000_000,
              }],
            },
          ],
          height: 900_009,
          confirmations: 1,
        },
      });

      await explorerService.processOneBlock(blockHeight, isInsightExplorer, { atTip: true });

      sinon.assert.calledOnceWithMatch(blockScannedStub, { height: 900_009 });
      sinon.assert.notCalled(restorePortsSupportStub);
      sinon.assert.calledOnceWithMatch(
        dbStubUpdate,
        sinon.match.object,
        'scannedheight',
        { generalScannedHeight: { $gte: 0 } },
        { $set: { generalScannedHeight: 900_009 } },
        { upsert: true },
      );
    });

    // Catching up, the cursor is written every explorerCursorBatchSize blocks
    // (500 here), and each write names the block the registry's clock moves to.
    it('reports a block the scan catches up past only when it writes the cursor', async () => {
      dbStubCollectionStats.returns({ size: 10_000, count: 15, avgObjSize: 1111 });
      daemonStatusStub.returns({ synced: false });
      const block = (height) => ({
        status: 'success', data: { tx: [], height, time: 1_700_000_000, confirmations: 10 },
      });

      daemonServiceBlockchainRpcsStub.returns(block(900_499));
      await explorerService.processOneBlock(900_499, true, { atTip: false });
      sinon.assert.notCalled(blockScannedStub);

      daemonServiceBlockchainRpcsStub.returns(block(900_500));
      await explorerService.processOneBlock(900_500, true, { atTip: false });
      sinon.assert.calledOnceWithExactly(blockScannedStub, { height: 900_500, time: 1_700_000_000 });
    });

    it('should update db if all parameters are passed correctly, height == 900025', async () => {
      const blockHeight = 900_025;
      const isInsightExplorer = true;
      dbStubUpdate.returns(true);
      reconcileInstalledAppsStub.resolves(true);
      // prevent infinite func loop while testing
      dbStubCollectionStats.returns({
        size: 10_000,
        count: 15,
        avgObjSize: 1111,
      });
      daemonStatusStub.returns({
        synced: true,
      });
      daemonServiceBlockchainRpcsStub.returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20_000_000,
              }],
            },
          ],
          height: 900_025,
          confirmations: 1,
        },
      });

      await explorerService.processOneBlock(blockHeight, isInsightExplorer, { atTip: true });

      sinon.assert.calledOnceWithMatch(blockScannedStub, { height: 900_025 });
      sinon.assert.calledOnceWithMatch(
        dbStubUpdate,
        sinon.match.object,
        'scannedheight',
        { generalScannedHeight: { $gte: 0 } },
        { $set: { generalScannedHeight: 900_025 } },
        { upsert: true },
      );
    });
  });

  describe('initiateBlockProcessor tests', () => {
    let findInDatabaseStub;
    let getBlockCountStub;
    let dropCollectionStub;
    let logErrorSpy;
    let logInfoSpy;
    let addressRecord;

    beforeEach(async () => {
      addressRecord = stubAddressRecord();
      findInDatabaseStub = sinon.stub(dbHelper, 'findOneInDatabase');
      dropCollectionStub = sinon.stub(dbHelper, 'dropCollection').resolves(true);
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true });
      getBlockCountStub = sinon.stub(daemonServiceBlockchainRpcs, 'getBlockCount');
      sinon.stub(daemonServiceUtils, 'getConfigValue').returns('5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ'); // Valid WIF private key
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      logErrorSpy = sinon.spy(log, 'error');
      logInfoSpy = sinon.spy(log, 'info');
      sinon.stub(dbHelper, 'insertManyToDatabase').returns(true);
      sinon.stub(dbHelper, 'updateOneInDatabase').returns(true);
      sinon.stub(dbHelper, 'collectionStats').returns({
        size: 10_000,
        count: 15,
        avgObjSize: 1111,
      });
      sinon.stub(chainState, 'blockScanned').resolves();
      sinon.stub(specReconciler, 'requestFullConvergence').resolves();
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').returns({
        status: 'success',
        data: {
          tx: [
            {
              version: 3,
              txid: '12345',
              type: 'send',
              update_type: 'someType',
              ip: '192.168.1.1',
              benchmark_tier: 'stratus',
              txhash: 'hash1234',
              outidx: '1111',
              vin: [],
              vout: [{
                n: 444,
                scriptPubKey:
                {
                  addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
                  asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
                },
                valueSat: 20_000_000,
              }],
            },
          ],
          height: 695_000,
          confirmations: 1,
        },
      });
    });

    afterEach(() => {
      explorerService.setIsInInitiationOfBP(false);
      sinon.restore();
    });

    it('should return right away if isInInitiationOfBP is true', async () => {
      explorerService.setIsInInitiationOfBP(true);

      const result = await explorerService.initiateBlockProcessor({ deepRestore: true });

      expect(result).to.be.undefined;
      sinon.assert.notCalled(findInDatabaseStub);
    });

    it('should throw and log error if getBlockCount does not return success', async () => {
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      getBlockCountStub.returns({ value: null, reason: {
        message: 'message',
      } });

      await explorerService.initiateBlockProcessor({});
      await serviceHelper.delay(200);

      sinon.assert.calledOnce(logErrorSpy);
      sinon.assert.calledWithMatch(findInDatabaseStub, sinon.match.object, 'scannedheight', { generalScannedHeight: { $gte: 0 } }, { projection: { _id: 0, generalScannedHeight: 1 } });
    });

    it('should run the block processor, all params false', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      findInDatabaseStub.returns({ generalScannedHeight: 0 });
      dropCollectionStub.resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({ createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]) });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: dbFake });
      getBlockCountStub.returns({ value: 200_000 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(true);
      sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: [] });
      sinon.stub(daemonServiceUtils, 'executeBatchCall').resolves({ status: 'success', data: [] });

      await explorerService.initiateBlockProcessor({});
      await serviceHelper.delay(200);

      sinon.assert.notCalled(logErrorSpy);
      sinon.assert.calledWithMatch(logInfoSpy, 'Bootstrap: Using address-index fast path');
      sinon.assert.calledWithMatch(logInfoSpy, 'Bootstrap complete');
      sinon.assert.calledWithMatch(logInfoSpy, 'Preparing daemon collections');
      sinon.assert.calledWithMatch(logInfoSpy, 'Preparation done');
      sinon.assert.calledOnce(messages.clearPayments);
    });

    it('should rewind to the cursor and scan, height > 0', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 1000 });
      dropCollectionStub.resolves(true);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({ createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]) });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: dbFake });
      getBlockCountStub.returns({ value: 200_000 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(true);

      await explorerService.initiateBlockProcessor();
      await serviceHelper.delay(200);

      sinon.assert.notCalled(logErrorSpy);
      expect(explorerService.scanning()).to.equal(true);
      sinon.assert.calledWithMatch(logInfoSpy, 'Chain state - rewinding from 1000 to 1000: restore at start');
      expect(capabilities.isUp('chainStateConsistent')).to.equal(true);
      // A cursor below the height app payments count from moves up to it.
      sinon.assert.calledWithMatch(dbHelper.updateOneInDatabase, sinon.match.any, sinon.match.any, sinon.match.any, { $set: { generalScannedHeight: 693_999 } });
    });

    describe('the fluxnode address record at the start', () => {
      const start = async ({ cursor, daemonHeight }) => {
        sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
        sinon.stub(dbHelper, 'findInDatabase').resolves([]);
        sinon.stub(dbHelper, 'countInDatabase').resolves(1);
        findInDatabaseStub.returns({ generalScannedHeight: cursor });
        const collectionFake = sinon.fake.returns({ createIndex: sinon.fake.resolves(true), updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]) });
        sinon.stub(dbHelper, 'databaseConnection').returns({ db: sinon.fake.returns({ collection: collectionFake }) });
        getBlockCountStub.returns({ value: daemonHeight });
        sinon.stub(daemonStatus, 'isInsightExplorer').returns(false);
        await explorerService.initiateBlockProcessor();
        await serviceHelper.delay(200);
      };

      it('resumes a built record at the cursor', async () => {
        await start({ cursor: 900_000, daemonHeight: 900_010 });

        sinon.assert.calledOnceWithExactly(addressRecord.resumeAt, 900_000);
        sinon.assert.notCalled(addressRecord.rebuild);
      });

      it('builds a record it does not hold from the blocks up to a cursor within them of the tip', async () => {
        addressRecord.isBuilt.resolves(false);

        await start({ cursor: 900_000, daemonHeight: 900_010 });

        sinon.assert.calledOnceWithMatch(addressRecord.rebuild, 900_000, sinon.match.func, sinon.match.any);
        sinon.assert.notCalled(addressRecord.resumeAt);
      });

      it('leaves a record it does not hold to the scan when the cursor is further behind than its blocks', async () => {
        addressRecord.isBuilt.resolves(false);

        await start({ cursor: 900_000, daemonHeight: 900_000 + fluxnodeAddressRecord.RECORD_BLOCKS });

        sinon.assert.notCalled(addressRecord.rebuild);
        sinon.assert.notCalled(addressRecord.resumeAt);
      });
    });

    it('builds chain state before the daemon is synced, and scans only once it is', async () => {
      capabilities.setForTests('daemonSynced', false);
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 1000 });
      const dbFake = sinon.fake.returns({ collection: sinon.fake.returns({ indexes: sinon.fake.resolves([]) }) });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: dbFake });
      getBlockCountStub.returns({ value: 1000 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(false);

      const started = explorerService.initiateBlockProcessor();
      await serviceHelper.delay(100);

      expect(capabilities.isUp('chainStateConsistent')).to.equal(true);
      sinon.assert.notCalled(getBlockCountStub);
      expect(explorerService.scanning()).to.equal(false);

      capabilities.setForTests('daemonSynced', true);
      await started;
      expect(explorerService.scanning()).to.equal(true);
    });

    it('scans only once the local database is prepared', async () => {
      capabilities.setForTests('localDbPrepared', false);
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 1000 });
      const dbFake = sinon.fake.returns({ collection: sinon.fake.returns({ indexes: sinon.fake.resolves([]) }) });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: dbFake });
      getBlockCountStub.returns({ value: 1000 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(false);

      const started = explorerService.initiateBlockProcessor();
      await serviceHelper.delay(100);

      expect(capabilities.isUp('chainStateConsistent')).to.equal(true);
      sinon.assert.notCalled(getBlockCountStub);

      capabilities.setForTests('localDbPrepared', true);
      await started;
      expect(explorerService.scanning()).to.equal(true);
    });

    it('leaves chain state alone when an initiation is already running', async () => {
      capabilities.setForTests('chainStateConsistent', true);
      const moves = [];
      capabilities.onTransition('chainStateConsistent', (record) => moves.push(record.to));
      explorerService.setIsInInitiationOfBP(true);

      await explorerService.initiateBlockProcessor({ deepRestore: true });

      expect(moves).to.deep.equal([]);
    });

    it('should rewind below the cursor with deepRestore and scan, height > 0', async () => {
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves(true);
      sinon.stub(dbHelper, 'updateInDatabase').resolves(true);
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      findInDatabaseStub.returns({ generalScannedHeight: 1000 });
      dropCollectionStub.resolves(true);
      const createIndexFake = sinon.fake.resolves(true);
      const collectionFake = sinon.fake.returns({ createIndex: createIndexFake, updateMany: sinon.fake.resolves({ modifiedCount: 0 }), indexes: sinon.fake.resolves([]) });
      const dbFake = sinon.fake.returns({ collection: collectionFake });
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: dbFake });
      getBlockCountStub.returns({ value: 200_000 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(true);

      await explorerService.initiateBlockProcessor({ deepRestore: true });
      await serviceHelper.delay(200);

      sinon.assert.notCalled(logErrorSpy);
      expect(explorerService.scanning()).to.equal(true);
      const deepRestoreBlocks = config.get('fluxapps.explorerDeepRestoreBlocks');
      sinon.assert.calledWithMatch(logInfoSpy, `Chain state - rewinding from 1000 to ${1000 - deepRestoreBlocks}: deep restore at start`);
    });
  });

  describe('the block processor routes', () => {
    afterEach(() => sinon.restore());

    ['stopBlockProcessingApi', 'startBlockProcessingApi', 'restartBlockProcessingApi'].forEach((route) => {
      it(`${route} is Flux team only, as reindex and rescan are`, async () => {
        const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
        const res = { json: sinon.stub() };

        await explorerService[route]({}, res);

        sinon.assert.calledOnce(verify);
        expect(verify.firstCall.args[0]).to.equal(Privilege.FLUX_TEAM);
        expect(res.json.firstCall.args[0].status).to.equal('error');
      });
    });
  });

  describe('startBlockProcessingApi', () => {
    const respond = () => ({ json: sinon.stub() });
    const answered = (res) => res.json.firstCall.args[0];

    beforeEach(() => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      // An initiation started here stays in progress: its first database read never answers.
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(dbHelper, 'countInDatabase').returns(new Promise(() => {}));
    });

    afterEach(() => {
      explorerService.setIsInInitiationOfBP(false);
      sinon.restore();
    });

    it('starts block processing a stop left stopped, as boot starts it', async () => {
      const res = respond();

      await explorerService.startBlockProcessingApi({}, res);

      expect(answered(res)).to.include({ status: 'success' });
      expect(answered(res).data.message).to.equal('Block processing initiated');
      sinon.assert.calledOnce(dbHelper.countInDatabase);
    });

    it('starts nothing while block processing runs or is starting', async () => {
      explorerService.setIsInInitiationOfBP(true);
      const res = respond();

      await explorerService.startBlockProcessingApi({}, res);

      expect(answered(res).data.message).to.equal('Block processing is already running');
      sinon.assert.notCalled(dbHelper.countInDatabase);
    });

    it('refuses a caller without the privilege', async () => {
      verificationHelper.verifyPrivilege.resolves(false);
      const res = respond();

      await explorerService.startBlockProcessingApi({}, res);

      expect(answered(res).status).to.equal('error');
      sinon.assert.notCalled(dbHelper.countInDatabase);
    });
  });

  describe('processBootstrapTx tests', () => {
    const priceSpecs = [{ height: -1, minPrice: 0.01 }];

    function makeTx(overrides = {}) {
      return {
        txid: 'abc123',
        version: 1,
        height: 700_000,
        blocktime: 1_750_000_000,
        vin: [{ address: 't1SenderAddr' }],
        vout: [{
          valueSat: 500_000_000,
          scriptPubKey: {
            addresses: [PAYMENT_FIRST],
            asm: longAsm,
          },
        }],
        ...overrides,
      };
    }

    it('makes a payment record with the transaction position and block time', () => {
      const record = explorerService.processBootstrapTx(makeTx(), priceSpecs, 7);
      expect(record.txid).to.equal('abc123');
      expect(record.txIndex).to.equal(7);
      expect(record.hash).to.have.length(64);
      // the confirming block's timestamp rides the row — it becomes v9 registeredAt
      expect(record.blockTime).to.equal(1_750_000_000);
      // an old payment's year of looking counts from its first look, not its block
      expect(record).to.not.have.property('retryFromHeight');
    });

    it('makes no record for a transaction with no height', () => {
      expect(explorerService.processBootstrapTx(makeTx({ height: undefined }), priceSpecs, 0)).to.equal(null);
    });

    it('makes no record for a tx with version >= 5', () => {
      expect(explorerService.processBootstrapTx(makeTx({ version: 5 }), priceSpecs, 0)).to.equal(null);
    });

    it('makes no record for a payment below minPrice', () => {
      const tx = makeTx({ vout: [{ valueSat: 100, scriptPubKey: { addresses: [PAYMENT_FIRST], asm: longAsm } }] });
      expect(explorerService.processBootstrapTx(tx, [{ height: -1, minPrice: 1 }], 0)).to.equal(null);
    });

    it('makes no record for a soft fork (handled by bootstrapSoftForks pre-pass)', () => {
      const tx = makeTx({
        vin: [{ address: PAYMENT_MULTISIG }],
        vout: [{
          valueSat: 0,
          scriptPubKey: {
            addresses: [PAYMENT_MULTISIG],
            asm: 'OP_RETURN 705f302e30315f302e30315f302e3030345f302e30315f302e345f302e385f302e34',
          },
        }],
      });
      expect(explorerService.processBootstrapTx(tx, priceSpecs, 0)).to.equal(null);
    });

    it('does not count a multisig payment before enforcement height', () => {
      const tx = makeTx({
        height: 1_200_000,
        vout: [{
          valueSat: 500_000_000,
          scriptPubKey: {
            addresses: [PAYMENT_MULTISIG],
            asm: 'OP_RETURN 6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031',
          },
        }],
      });
      expect(explorerService.processBootstrapTx(tx, priceSpecs, 0)).to.equal(null);
    });
  });

  describe('bootstrapAppHashes tests', () => {
    const PAY = PAYMENT_FIRST;
    let executeCallStub;
    let executeBatchCallStub;
    let updateOneStub;

    const hashHex1 = '6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435363738394142434445464748494a4b4c4d4e4f505152535455565758595a3031';
    const hashHex2 = '30313233343536373839616263646566303132333435363738396162636465663031323334353637383961626364656630313233343536373839616263646566';

    function makeRpcTx(txid, height, address, valueSat, hashHex) {
      return {
        txid,
        version: 1,
        height,
        vin: [{ address: 't1Sender' }],
        vout: [{
          valueSat,
          scriptPubKey: { addresses: [address], asm: `OP_RETURN ${hashHex || hashHex1}` },
        }],
      };
    }

    // The address index answers the payment addresses with `deltas`, and every
    // other address set (the soft-fork signers) with nothing.
    function addressIndex(deltas) {
      const paymentAddresses = [PAYMENT_FIRST, PAYMENT_MULTISIG, PAYMENT_MULTISIG_B];
      executeCallStub.callsFake(async (method, [{ addresses }]) => {
        if (method === 'getaddressdeltas' && addresses.every((address) => paymentAddresses.includes(address))) {
          return { status: 'success', data: deltas };
        }
        return { status: 'success', data: [] };
      });
    }
    const delta = (txid, height, blockindex, satoshis = 500_000_000) => ({
      txid, height, blockindex, satoshis, address: PAY,
    });
    const answer = (...txs) => ({ status: 'success', data: txs.map((tx, id) => ({ id, result: tx, error: null })) });

    beforeEach(async () => {
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall');
      executeBatchCallStub = sinon.stub(daemonServiceUtils, 'executeBatchCall');
      sinon.stub(dbHelper, 'insertManyToDatabase').resolves();
      updateOneStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
      sinon.stub(serviceHelper, 'delay').resolves();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('records each payment with its position and moves the cursor', async () => {
      addressIndex([delta('tx1', 700_000, 3), delta('tx2', 700_001, 1)]);
      executeBatchCallStub.resolves(answer(makeRpcTx('tx1', 700_000, PAY, 500_000_000, hashHex1), makeRpcTx('tx2', 700_001, PAY, 500_000_000, hashHex2)));

      await explorerService.bootstrapAppHashes(2_579_000);

      sinon.assert.calledOnce(messages.recordPayments);
      const inserted = messages.recordPayments.getCall(0).args[0];
      expect(inserted.map((record) => [record.txid, record.txIndex])).to.deep.equal([['tx1', 3], ['tx2', 1]]);

      const updateCall = updateOneStub.getCalls().find((c) => c.args[1] === config.database.daemon.collections.scannedHeight);
      expect(updateCall.args[3].$set.generalScannedHeight).to.equal(2_579_000);
    });

    it('asks the address index for every payment address in force at the tip, from the height payments count from', async () => {
      addressIndex([]);
      executeBatchCallStub.resolves(answer());

      await explorerService.bootstrapAppHashes(2_579_000);

      const paymentCall = executeCallStub.getCalls().find((call) => call.args[1][0].addresses.includes(PAYMENT_FIRST));
      expect(paymentCall.args[1][0]).to.deep.equal({
        addresses: [PAYMENT_FIRST, PAYMENT_MULTISIG, PAYMENT_MULTISIG_B], start: 694_000, end: 2_579_000,
      });
    });

    it('keeps the first payment of a hash paid twice in one block, whatever order the daemon answers in', async () => {
      addressIndex([delta('later', 700_000, 9), delta('earlier', 700_000, 2)]);
      executeBatchCallStub.resolves(answer(makeRpcTx('later', 700_000, PAY, 500_000_000, hashHex1), makeRpcTx('earlier', 700_000, PAY, 500_000_000, hashHex1)));

      await explorerService.bootstrapAppHashes(2_579_000);

      const inserted = messages.recordPayments.getCall(0).args[0];
      expect(inserted.map((record) => record.txid)).to.deep.equal(['earlier']);
    });

    it('does not fetch a transaction that only spends from a payment address', async () => {
      addressIndex([delta('pay', 700_000, 0), delta('spend', 700_002, 0, -500_000_000)]);
      executeBatchCallStub.resolves(answer(makeRpcTx('pay', 700_000, PAY, 500_000_000)));

      await explorerService.bootstrapAppHashes(2_579_000);
      expect(executeBatchCallStub.getCall(0).args[0].map((call) => call.params[0])).to.deep.equal(['pay']);
    });

    it('asks the address index again, and throws once it has failed every time', async () => {
      executeCallStub.resolves({ status: 'error', data: { message: 'RPC failed' } });
      await expect(explorerService.bootstrapAppHashes(2_579_000)).to.be.rejectedWith('getaddressdeltas failed');
      expect(executeCallStub.callCount).to.equal(5);
    });

    it('throws when the address index gives no position', async () => {
      addressIndex([{ txid: 'tx1', height: 700_000, satoshis: 500_000_000, address: PAY }]);
      await expect(explorerService.bootstrapAppHashes(2_579_000)).to.be.rejectedWith('no blockindex for tx1');
    });

    it('asks a failed batch again, and throws once it has failed every time', async () => {
      addressIndex([delta('tx1', 700_000, 0)]);
      executeBatchCallStub.resolves({ status: 'error', data: { message: 'Batch failed' } });
      await expect(explorerService.bootstrapAppHashes(2_579_000)).to.be.rejectedWith('getrawtransaction failed for 1 transaction(s), tx1 first: Batch failed');
      expect(executeBatchCallStub.callCount).to.equal(5);
    });

    it('asks again, alone, for a transaction a batch did not return', async () => {
      addressIndex([delta('tx1', 700_000, 0), delta('tx2', 700_001, 0)]);
      executeBatchCallStub.onFirstCall().resolves({
        status: 'success',
        data: [
          { id: 0, result: makeRpcTx('tx1', 700_000, PAY, 500_000_000), error: null },
          { id: 1, result: null, error: { code: -28, message: 'Work queue depth exceeded' } },
        ],
      });
      executeBatchCallStub.onSecondCall().resolves(answer(makeRpcTx('tx2', 700_001, PAY, 500_000_000, hashHex2)));

      await explorerService.bootstrapAppHashes(2_579_000);

      expect(executeBatchCallStub.secondCall.args[0].map((call) => call.params[0])).to.deep.equal(['tx2']);
      expect(messages.recordPayments.getCall(0).args[0].map((record) => record.txid)).to.deep.equal(['tx1', 'tx2']);
    });

    it('records nothing and leaves the cursor when a transaction fails every attempt', async () => {
      addressIndex([delta('tx1', 700_000, 0), delta('tx2', 700_001, 0)]);
      executeBatchCallStub.callsFake(async (calls) => ({
        status: 'success',
        data: calls.map(({ params: [txid] }, id) => (txid === 'tx1'
          ? { id, result: makeRpcTx('tx1', 700_000, PAY, 500_000_000), error: null }
          : { id, result: null, error: { code: -5, message: 'No such transaction' } })),
      }));

      await expect(explorerService.bootstrapAppHashes(2_579_000)).to.be.rejectedWith('tx2 first: No such transaction');

      sinon.assert.notCalled(messages.recordPayments);
      expect(updateOneStub.getCalls().some((c) => c.args[1] === config.database.daemon.collections.scannedHeight)).to.equal(false);
    });

    it('fetches a transaction once when several of its outputs pay', async () => {
      addressIndex([delta('tx1', 700_000, 0), delta('tx1', 700_000, 0), delta('tx2', 700_001, 0)]);
      executeBatchCallStub.resolves(answer(makeRpcTx('tx1', 700_000, PAY, 500_000_000), makeRpcTx('tx2', 700_001, PAY, 500_000_000, hashHex2)));

      await explorerService.bootstrapAppHashes(2_579_000);
      expect(executeBatchCallStub.getCall(0).args[0]).to.have.length(2);
    });

    it('inserts in chunks', async () => {
      const count = 6000;
      addressIndex(Array.from({ length: count }, (_, i) => delta(`tx${i}`, 700_000 + i, 0)));
      executeBatchCallStub.callsFake(async (calls) => ({
        status: 'success',
        data: calls.map(({ params: [txid] }, id) => ({
          id,
          result: makeRpcTx(txid, 700_000 + Number(txid.slice(2)), PAY, 500_000_000, Buffer.from(`hash${txid.padStart(60, '0')}`).toString('hex')),
          error: null,
        })),
      }));

      await explorerService.bootstrapAppHashes(2_579_000);
      expect(messages.recordPayments.callCount).to.equal(2);
      expect(messages.recordPayments.getCalls().reduce((sum, call) => sum + call.args[0].length, 0)).to.equal(count);
    });
  });

  describe('bootstrapSoftForks tests', () => {
    const multisigA = PAYMENT_MULTISIG;
    const multisigB = PAYMENT_MULTISIG_B;
    let executeCallStub;
    let executeBatchCallStub;
    let updateOneStub;

    // "p1_100000_200000_0.5_300_20_0.01_1_0" encoded as hex
    const priceForkMsg = 'p1_100000_200000_0.5_300_20_0.01_1_0';
    const priceForkHex = Buffer.from(priceForkMsg).toString('hex');

    function makeDelta(txid, address, satoshis) {
      // blockindex is the transaction's position in its block, which is what a
      // soft-fork message is ordered by; index is the input/output index within
      // the transaction, and is not it.
      return { txid, address, satoshis, blockindex: 0, index: 0, height: 1_594_832 };
    }

    function makeSoftForkTx(txid, height, msgHex, { opReturnFirst = false } = {}) {
      const payment = { valueSat: 100_000, scriptPubKey: { addresses: [multisigA], asm: PAY_ASM } };
      const data = { valueSat: 0, scriptPubKey: { addresses: [], asm: `OP_RETURN ${msgHex}` } };
      return {
        txid,
        height,
        blocktime: 1_700_000_000 + height * 30,
        vin: [{ address: multisigA }],
        vout: opReturnFirst ? [data, payment] : [payment, data],
      };
    }

    beforeEach(async () => {
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall');
      executeBatchCallStub = sinon.stub(daemonServiceUtils, 'executeBatchCall');
      updateOneStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
      sinon.stub(serviceHelper, 'delay').resolves();
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getaddressdeltas for both multisig addresses', async () => {
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(2_579_000);

      sinon.assert.calledOnce(executeCallStub);
      const { args } = executeCallStub.firstCall;
      expect(args[0]).to.equal('getaddressdeltas');
      expect(args[1][0].addresses).to.include(multisigA);
      expect(args[1][0].addresses).to.include(multisigB);
      expect(args[1][0].end).to.equal(2_579_000);
    });

    it('should identify self-send transactions and fetch them', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('selfTx1', multisigA, -500_000),
          makeDelta('selfTx1', multisigA, 500_000),
          makeDelta('onlySpend', multisigA, -100_000),
          makeDelta('onlyReceive', multisigB, 200_000),
        ],
      });
      executeBatchCallStub.resolves({
        status: 'success',
        data: [{ id: 0, result: makeSoftForkTx('selfTx1', 1_594_832, priceForkHex), error: null }],
      });

      await explorerService.bootstrapSoftForks(2_579_000);

      sinon.assert.calledOnce(executeBatchCallStub);
      const batch = executeBatchCallStub.firstCall.args[0];
      expect(batch).to.have.lengthOf(1);
      expect(batch[0].params[0]).to.equal('selfTx1');
    });

    it('should call processSoftFork for foundation-to-foundation tx with OP_RETURN', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('forkTx', multisigA, -500_000),
          makeDelta('forkTx', multisigA, 500_000),
        ],
      });
      executeBatchCallStub.resolves({
        status: 'success',
        data: [{ id: 0, result: makeSoftForkTx('forkTx', 1_594_832, priceForkHex), error: null }],
      });

      await explorerService.bootstrapSoftForks(2_579_000);

      const forkWrite = updateOneStub.getCalls().find(
        (c) => c.args[2]?.txid === 'forkTx',
      );
      expect(forkWrite).to.not.be.undefined;
      expect(forkWrite.args[3].$set.height).to.equal(1_594_832);
      expect(forkWrite.args[3].$set.message).to.equal(priceForkMsg);
    });

    it('refuses a soft-fork transaction the daemon gives no block time for', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('timelessTx', multisigA, -500_000),
          makeDelta('timelessTx', multisigA, 500_000),
        ],
      });
      const { blocktime, ...timeless } = makeSoftForkTx('timelessTx', 1_594_832, priceForkHex);
      expect(blocktime).to.be.a('number');
      executeBatchCallStub.resolves({ status: 'success', data: [{ id: 0, result: timeless, error: null }] });

      await expect(explorerService.bootstrapSoftForks(2_579_000)).to.be.rejectedWith(/no blocktime for timelessTx/);
      expect(updateOneStub.getCalls().some((c) => c.args[2]?.txid === 'timelessTx')).to.equal(false);
    });

    it('should batch-fetch in chunks of 500', async () => {
      const deltas = [];
      for (let i = 0; i < 600; i++) {
        deltas.push(makeDelta(`tx${i}`, multisigA, -100));
        deltas.push(makeDelta(`tx${i}`, multisigA, 100));
      }
      executeCallStub.resolves({ status: 'success', data: deltas });
      executeBatchCallStub.callsFake(async (calls) => ({
        status: 'success',
        data: calls.map(({ params: [txid] }, id) => ({ id, result: { txid, vin: [], vout: [] }, error: null })),
      }));

      await explorerService.bootstrapSoftForks(2_579_000);

      expect(executeBatchCallStub.callCount).to.equal(2);
      expect(executeBatchCallStub.firstCall.args[0]).to.have.lengthOf(500);
      expect(executeBatchCallStub.secondCall.args[0]).to.have.lengthOf(100);
    });

    it('asks the address index again, and rejects once it has failed every time', async () => {
      executeCallStub.resolves({ status: 'error', data: { message: 'RPC unavailable' } });

      await expect(explorerService.bootstrapSoftForks(2_579_000)).to.be.rejectedWith(/getaddressdeltas failed: RPC unavailable/);

      expect(executeCallStub.callCount).to.equal(5);
      sinon.assert.notCalled(executeBatchCallStub);
    });

    it('asks again, alone, for a soft-fork transaction a batch did not return', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('forkTx', multisigA, -500_000),
          makeDelta('forkTx', multisigA, 500_000),
          makeDelta('otherTx', multisigA, -500_000),
          makeDelta('otherTx', multisigA, 500_000),
        ],
      });
      executeBatchCallStub.onFirstCall().resolves({
        status: 'success',
        data: [
          { id: 0, result: null, error: { code: -28, message: 'Work queue depth exceeded' } },
          { id: 1, result: { txid: 'otherTx', vin: [], vout: [] }, error: null },
        ],
      });
      executeBatchCallStub.onSecondCall().resolves({
        status: 'success',
        data: [{ id: 0, result: makeSoftForkTx('forkTx', 1_594_832, priceForkHex), error: null }],
      });

      await explorerService.bootstrapSoftForks(2_579_000);

      expect(executeBatchCallStub.secondCall.args[0].map((call) => call.params[0])).to.deep.equal(['forkTx']);
      expect(updateOneStub.getCalls().some((c) => c.args[2]?.txid === 'forkTx')).to.equal(true);
    });

    it('should skip transactions without OP_RETURN message', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('noOpReturn', multisigA, -500_000),
          makeDelta('noOpReturn', multisigA, 500_000),
        ],
      });
      const txWithoutOpReturn = {
        txid: 'noOpReturn',
        height: 1_594_832,
        vin: [{ address: multisigA }],
        vout: [{ valueSat: 500_000, scriptPubKey: { addresses: [multisigA], asm: PAY_ASM } }],
      };
      executeBatchCallStub.resolves({
        status: 'success',
        data: [{ id: 0, result: txWithoutOpReturn, error: null }],
      });

      await explorerService.bootstrapSoftForks(2_579_000);

      sinon.assert.notCalled(updateOneStub);
    });

    it('applies a legacy price message only from the last output, as a released node does', async () => {
      executeCallStub.resolves({
        status: 'success',
        data: [
          makeDelta('lastTx', multisigA, -500_000),
          makeDelta('lastTx', multisigA, 500_000),
          makeDelta('firstTx', multisigA, -500_000),
          makeDelta('firstTx', multisigA, 500_000),
        ],
      });
      executeBatchCallStub.resolves({
        status: 'success',
        data: [
          { id: 0, result: makeSoftForkTx('lastTx', 1_594_832, priceForkHex), error: null },
          { id: 1, result: makeSoftForkTx('firstTx', 1_594_832, priceForkHex, { opReturnFirst: true }), error: null },
        ],
      });

      const recorded = sinon.stub(priceOracleState, 'recordLegacyPrice');

      await explorerService.bootstrapSoftForks(2_579_000);

      const written = updateOneStub.getCalls().map((c) => c.args[2]?.txid);
      expect(written).to.include('lastTx');
      expect(written).to.not.include('firstTx');
      // the price cards held in memory take it as the store does
      expect(recorded.getCalls().map((c) => c.args[0].txid)).to.deep.equal(['lastTx']);
    });
  });

  // ── Phase 2: the oracle's own addresses ──────────────────────────────
  //
  // A catching-up node does not reread every block; it jumps to known signer
  // addresses through the address index. RateMessages are not published from any
  // of those — they come from the oracle's own address, which is not configuration
  // but whatever the foundation named in an OracleKeyMessage, and it rotates. So
  // they are reachable only by a second query, built from what the first one read.
  //
  // Without it a re-synced node rebuilds every other message and no rate history,
  // has no FLUX/USD rate, resolves a v9 fee to zero — and zero is fail-closed at
  // the registration gate, so it refuses registrations a node running at the time
  // accepted.
  describe('bootstrapSoftForks — the oracle addresses phase 1 discovers', () => {
    const authority = config.fluxapps.messageAuthorityAddress;

    // Independent literals, not derived by the code under test: this pubkey names
    // this address under the Flux t1 P2PKH derivation. If the derivation moves,
    // this says so rather than moving with it.
    const ORACLE_PUBKEY_HEX = '02c7f5b5e6e7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4';
    const ORACLE_ADDR = 't1NfrwmYygJYwm4krB9KkhnBNLRffuCqvw8';
    // A real P2PKH scriptSig: 72-byte signature push tagged SIGHASH_ALL, then the
    // pubkey. Both authority checks require the input to commit to all outputs.
    const ALL_SCRIPTSIG = '483045022100d8a57c5364a2eb062a6fdac519d665074a1a075dff2215eb15e17c4dfb170eef02203b96971b6a07f880a2d946de2155e3a296d3ebf02d1754cba1f4a648fc2e4591012103a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';

    const KEY_HEIGHT = 2_000_000;
    // SOFT_FORK_EFFECTIVE_DEPTH is 40: a rate below its key's effective height can
    // never validate, so the rate sits comfortably past it.
    const RATE_HEIGHT = KEY_HEIGHT + 100;
    const TIP = 2_579_000;

    let executeCallStub;
    let executeBatchCallStub;
    let policy;

    const delta = (txid, address, satoshis, height) => ({
      txid, address, satoshis, blockindex: 0, index: 0, height,
    });

    // `layout` lists the outputs in order: 'pay' a payment back to the sender, and
    // each hex string an OP_RETURN carrying it.
    const signedTx = (txid, height, from, msgHex, layout = ['pay', msgHex]) => ({
      txid,
      height,
      blocktime: 1_700_000_000 + height * 30,
      vin: [{ address: from, scriptSig: { hex: ALL_SCRIPTSIG } }],
      vout: layout.map((out) => (out === 'pay'
        ? { valueSat: 100_000, scriptPubKey: { addresses: [from], asm: PAY_ASM } }
        : { valueSat: 0, scriptPubKey: { addresses: [], asm: `OP_RETURN ${out}` } })),
    });

    const selfSend = (txid, address, height) => [
      delta(txid, address, -500_000, height),
      delta(txid, address, 500_000, height),
    ];

    before(async () => {
      policy = await fluxSpecCjs.load();
    });

    beforeEach(async () => {
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      executeCallStub = sinon.stub(daemonServiceUtils, 'executeCall');
      executeBatchCallStub = sinon.stub(daemonServiceUtils, 'executeBatchCall');
      sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
      // The real histories, emptied — a hand-written double would answer whatever
      // this file expected rather than what the class does.
      priceOracleState.getOracleKeyHistory().removeAtHeight(0);
      priceOracleState.getRateMessageHistory().removeAtHeight(0);
    });

    afterEach(() => {
      sinon.restore();
      priceOracleState.getOracleKeyHistory().removeAtHeight(0);
      priceOracleState.getRateMessageHistory().removeAtHeight(0);
    });

    const oracleKeyHex = () => Buffer.from(
      policy.OracleKeyMessage.encode({ role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(ORACLE_PUBKEY_HEX, 'hex') }),
    ).toString('hex');

    const rateHex = () => Buffer.from(
      policy.RateMessage.encode({ timestamp: 1_780_000_000, fluxUsdPriceE4: 691 }),
    ).toString('hex');

    it('asks only once while no oracle key has been published', async () => {
      // Mainnet today. No OracleKeyMessage exists, so no rate message is authorised
      // and there is nothing for a second query to find.
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(TIP);

      sinon.assert.calledOnce(executeCallStub);
      expect(executeCallStub.firstCall.args[1][0].start).to.equal(694_000);
    });

    it('queries the oracle address a published key names, from that key\'s height', async () => {
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(ORACLE_PUBKEY_HEX, 'hex') }, KEY_HEIGHT, 0,
      );
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(TIP);

      sinon.assert.calledTwice(executeCallStub);
      const second = executeCallStub.secondCall.args[1][0];
      expect(second.addresses).to.deep.equal([ORACLE_ADDR]);
      // Not epochstart: a rate below its own key can never validate, so starting
      // earlier would only fetch transactions guaranteed to be refused.
      expect(second.start).to.equal(KEY_HEIGHT);
      expect(second.end).to.equal(TIP);
    });

    it('asks the foundation first — the oracle address is only knowable after', async () => {
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(ORACLE_PUBKEY_HEX, 'hex') }, KEY_HEIGHT, 0,
      );
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(TIP);

      const first = executeCallStub.firstCall.args[1][0];
      expect(first.addresses).to.include(authority);
      expect(first.addresses).to.not.include(ORACLE_ADDR);
      expect(executeCallStub.secondCall.calledAfter(executeCallStub.firstCall)).to.equal(true);
    });

    it('scans every address the key has ever had, and each one once', async () => {
      const OTHER_PUBKEY_HEX = '03a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(ORACLE_PUBKEY_HEX, 'hex') }, KEY_HEIGHT, 0,
      );
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(OTHER_PUBKEY_HEX, 'hex') }, KEY_HEIGHT + 5000, 0,
      );
      // The same key again: a rotation back, or a re-publication. One address.
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(ORACLE_PUBKEY_HEX, 'hex') }, KEY_HEIGHT + 9000, 0,
      );
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(TIP);

      const { addresses } = executeCallStub.secondCall.args[1][0];
      expect(addresses).to.have.lengthOf(2);
      expect(addresses).to.include(ORACLE_ADDR);
      // The earliest key still sets the lower bound, not the latest.
      expect(executeCallStub.secondCall.args[1][0].start).to.equal(KEY_HEIGHT);
    });

    it('scans the availability key\'s address in the second query too, from its own height', async () => {
      const AVAILABILITY_PUBKEY_HEX = '03a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';
      const AVAILABILITY_ADDR = 't1KRvTTXmaYZmjpgEVbk7cAfu83uYJDoAn4';
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.AVAILABILITY, pubkey: Buffer.from(AVAILABILITY_PUBKEY_HEX, 'hex') }, KEY_HEIGHT, 0,
      );
      priceOracleState.getOracleKeyHistory().add(
        { role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(ORACLE_PUBKEY_HEX, 'hex') }, KEY_HEIGHT + 5000, 0,
      );
      executeCallStub.resolves({ status: 'success', data: [] });

      await explorerService.bootstrapSoftForks(TIP);

      const { addresses, start } = executeCallStub.secondCall.args[1][0];
      expect(addresses).to.have.members([AVAILABILITY_ADDR, ORACLE_ADDR]);
      expect(start).to.equal(KEY_HEIGHT);
    });

    it('rebuilds a rate message that only the second query can reach', async () => {
      // The whole point, end to end: the foundation's message names the key, and
      // the rate that key signed is at an address the first query never asks about.
      executeCallStub
        .onFirstCall().resolves({ status: 'success', data: selfSend('keyTx', authority, KEY_HEIGHT) })
        .onSecondCall().resolves({ status: 'success', data: selfSend('rateTx', ORACLE_ADDR, RATE_HEIGHT) });
      executeBatchCallStub
        .onFirstCall().resolves({
          status: 'success',
          data: [{ id: 0, result: signedTx('keyTx', KEY_HEIGHT, authority, oracleKeyHex()), error: null }],
        })
        .onSecondCall().resolves({
          status: 'success',
          data: [{ id: 0, result: signedTx('rateTx', RATE_HEIGHT, ORACLE_ADDR, rateHex()), error: null }],
        });

      await explorerService.bootstrapSoftForks(TIP);

      // The key was read from the chain, not seeded by this test.
      expect([...priceOracleState.getOracleKeyHistory().entries()]).to.have.lengthOf(1);
      // And the rate it authorised is in the history a v9 fee reads.
      const rates = [...priceOracleState.getRateMessageHistory().entries()];
      expect(rates, 'no rate message was rebuilt — phase 2 did not reach it').to.have.lengthOf(1);
      expect(rates[0].chainHeight).to.equal(RATE_HEIGHT);
      expect(rates[0].blockTime, 'placed by its block\'s time').to.equal(1_700_000_000 + RATE_HEIGHT * 30);
    });

    describe('an UnclaimedPaymentMessage in the block walk', () => {
      const AVAILABILITY_PUBKEY_HEX = '03a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';
      const AVAILABILITY_ADDR = 't1KRvTTXmaYZmjpgEVbk7cAfu83uYJDoAn4';
      const VOID_HEIGHT = KEY_HEIGHT + 100;
      const HASH_HEX = 'ab'.repeat(32);
      const voidHex = () => Buffer.from(policy.UnclaimedPaymentMessage.encode({ hash: HASH_HEX })).toString('hex');
      const keyInForce = (role, pubkeyHex) => priceOracleState.getOracleKeyHistory().add(
        { role, pubkey: Buffer.from(pubkeyHex, 'hex') }, KEY_HEIGHT, 0,
      );
      const voidRows = () => dbHelper.updateOneInDatabase.getCalls().filter((call) => call.args[2]?.txid === 'voidTx');
      let voids;
      let applyVoidStub;

      beforeEach(() => {
        voids = new policy.UnclaimedPaymentHistory();
        unclaimedPayments.installUnclaimedPaymentState({ unclaimedPaymentHistory: voids });
        applyVoidStub = sinon.stub(unclaimedPayments, 'applyVoid').resolves(true);
      });

      afterEach(() => {
        unclaimedPayments.installUnclaimedPaymentState({ unclaimedPaymentHistory: null });
      });

      const walk = (from) => explorerService.processInsight(
        { height: VOID_HEIGHT, tx: [{ ...signedTx('voidTx', VOID_HEIGHT, from, voidHex()), version: 1 }] }, {},
      );

      it('is recorded, kept in the history and applied with the decider\'s paymentsChanged when the availability key signs it', async () => {
        keyInForce(policy.OracleKeyMessage.ROLE.AVAILABILITY, AVAILABILITY_PUBKEY_HEX);

        await walk(AVAILABILITY_ADDR);

        expect([...voids.entries()].map((entry) => entry.message.hashHex)).to.deep.equal([HASH_HEX]);
        expect(voidRows()).to.have.lengthOf(1);
        expect(voidRows()[0].args[1]).to.equal(config.database.chainparams.collections.unclaimedPaymentMessages);
        sinon.assert.calledOnce(applyVoidStub);
        const [message, height, paymentsChanged] = applyVoidStub.firstCall.args;
        expect(message.hashHex).to.equal(HASH_HEX);
        expect(height).to.equal(VOID_HEIGHT);
        expect(paymentsChanged).to.equal(decider.paymentsChanged);
      });

      it('is refused from the oracle key, whose role is the rate', async () => {
        keyInForce(policy.OracleKeyMessage.ROLE.ORACLE, AVAILABILITY_PUBKEY_HEX);

        await walk(AVAILABILITY_ADDR);

        expect([...voids.entries()]).to.have.lengthOf(0);
        expect(voidRows()).to.have.lengthOf(0);
        sinon.assert.notCalled(applyVoidStub);
      });

      it('is refused from the foundation, and from the availability address while no availability key is in force', async () => {
        await walk(authority);
        await walk(AVAILABILITY_ADDR);

        expect([...voids.entries()]).to.have.lengthOf(0);
        expect(voidRows()).to.have.lengthOf(0);
        sinon.assert.notCalled(applyVoidStub);
      });
    });

    describe('where a transaction carries its messages', () => {
      const OTHER_PUBKEY_HEX = '03a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';
      const keyHex = (pubkeyHex) => Buffer.from(
        policy.OracleKeyMessage.encode({ role: policy.OracleKeyMessage.ROLE.ORACLE, pubkey: Buffer.from(pubkeyHex, 'hex') }),
      ).toString('hex');
      const pubkeysHeld = () => [...priceOracleState.getOracleKeyHistory().entries()]
        .map((entry) => Buffer.from(entry.message.pubkey).toString('hex'));
      const rowKeys = (txid) => dbHelper.updateOneInDatabase.getCalls()
        .filter((call) => call.args[2]?.txid === txid)
        .map((call) => call.args[2]);

      // The two paths a message reaches a node by: the block walk, and the
      // address-index bootstrap of a node catching up.
      const paths = {
        'the live block walk': async (tx) => {
          await explorerService.processInsight({ height: KEY_HEIGHT, tx: [{ ...tx, version: 1 }] }, {});
        },
        'the bootstrap': async (tx) => {
          executeCallStub
            .onFirstCall().resolves({ status: 'success', data: selfSend(tx.txid, authority, KEY_HEIGHT) })
            .onSecondCall().resolves({ status: 'success', data: [] });
          executeBatchCallStub.resolves({ status: 'success', data: [{ id: 0, result: tx, error: null }] });
          await explorerService.bootstrapSoftForks(TIP);
        },
      };

      Object.entries(paths).forEach(([path, ingest]) => {
        describe(path, () => {
          const layouts = {
            first: (m) => [m, 'pay', 'pay'],
            'between two payments': (m) => ['pay', m, 'pay'],
            last: (m) => ['pay', 'pay', m],
          };
          Object.entries(layouts).forEach(([where, layout]) => {
            it(`applies a message whose OP_RETURN is ${where}`, async () => {
              await ingest(signedTx('keyTx', KEY_HEIGHT, authority, null, layout(keyHex(ORACLE_PUBKEY_HEX))));

              expect(pubkeysHeld()).to.deep.equal([ORACLE_PUBKEY_HEX]);
            });
          });

          it('applies every message one transaction carries, in output order, each stored under its own output', async () => {
            await ingest(signedTx('twoTx', KEY_HEIGHT, authority, null, [
              'pay', keyHex(ORACLE_PUBKEY_HEX), keyHex(OTHER_PUBKEY_HEX),
            ]));

            expect(pubkeysHeld()).to.deep.equal([ORACLE_PUBKEY_HEX, OTHER_PUBKEY_HEX]);
            expect(rowKeys('twoTx')).to.deep.equal([{ txid: 'twoTx', vout: 1 }, { txid: 'twoTx', vout: 2 }]);
          });
        });
      });
    });
  });

  describe('soft-fork message authority', () => {
    let ROLE;

    before(async () => {
      ({ OracleKeyMessage: { ROLE } } = await explorerService.loadSpecPolicy());
    });

    afterEach(() => sinon.restore());

    // A real mainnet oracle RateMessage scriptSig: a P2PKH spend (72-byte signature
    // push tagged SIGHASH_ALL, then the 33-byte pubkey). The authority checks require
    // the input signature to commit to all outputs, so a valid scriptSig is needed.
    const ALL_SCRIPTSIG = '483045022100d8a57c5364a2eb062a6fdac519d665074a1a075dff2215eb15e17c4dfb170eef02203b96971b6a07f880a2d946de2155e3a296d3ebf02d1754cba1f4a648fc2e4591012103a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';
    // Same signature re-tagged SIGHASH_NONE (hashtype byte 01 -> 02): binds inputs,
    // not outputs, so it must be rejected.
    const NONE_SCRIPTSIG = `${ALL_SCRIPTSIG.slice(0, 144)}02${ALL_SCRIPTSIG.slice(146)}`;
    const allSig = () => ({ scriptSig: { hex: ALL_SCRIPTSIG } });

    describe('isMessageAuthority', () => {
      it('accepts a tx whose authority input signs all outputs (SIGHASH_ALL)', () => {
        const addr = config.fluxapps.messageAuthorityAddress;
        const tx = { vin: [{ address: 'tSomeoneElse', ...allSig() }, { address: addr, ...allSig() }] };
        expect(explorerService.isMessageAuthority(tx)).to.equal(true);
      });
      it('rejects a tx with no input from the authority address', () => {
        const tx = { vin: [{ address: 'tSomeoneElse', ...allSig() }] };
        expect(explorerService.isMessageAuthority(tx)).to.equal(false);
      });
      it('rejects when the authority input does not sign all outputs (SIGHASH_NONE)', () => {
        const addr = config.fluxapps.messageAuthorityAddress;
        const tx = { vin: [{ address: addr, scriptSig: { hex: NONE_SCRIPTSIG } }] };
        expect(explorerService.isMessageAuthority(tx)).to.equal(false);
      });
      it('rejects when the authority input carries no signature', () => {
        const addr = config.fluxapps.messageAuthorityAddress;
        const tx = { vin: [{ address: addr }] };
        expect(explorerService.isMessageAuthority(tx)).to.equal(false);
      });
    });

    describe('isOracleSigner', () => {
      // pubKeyToAddr(pubkeyHex, '1cb8') === oracleAddr (Flux t1 P2PKH derivation)
      const pubkeyHex = '02c7f5b5e6e7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4';
      const oracleAddr = 't1NfrwmYygJYwm4krB9KkhnBNLRffuCqvw8';
      const oracleKeyInForce = () => sinon.stub(priceOracleState, 'getOracleKeyHistory').returns({
        resolveAt: () => ({ pubkey: Buffer.from(pubkeyHex, 'hex') }),
      });

      it('accepts a RateMessage tx signed by the on-chain oracle key with SIGHASH_ALL', () => {
        oracleKeyInForce();
        const tx = { vin: [{ address: oracleAddr, ...allSig() }] };
        expect(explorerService.isOracleSigner(tx, 100)).to.equal(true);
      });

      it('rejects when no oracle key is in force at the height', () => {
        sinon.stub(priceOracleState, 'getOracleKeyHistory').returns({ resolveAt: () => null });
        const tx = { vin: [{ address: oracleAddr, ...allSig() }] };
        expect(explorerService.isOracleSigner(tx, 100)).to.equal(false);
      });

      it('rejects a tx not signed by the oracle key', () => {
        oracleKeyInForce();
        const tx = { vin: [{ address: 't1SomeoneElse', ...allSig() }] };
        expect(explorerService.isOracleSigner(tx, 100)).to.equal(false);
      });

      it('rejects an oracle input that does not sign all outputs (SIGHASH_NONE)', () => {
        oracleKeyInForce();
        const tx = { vin: [{ address: oracleAddr, scriptSig: { hex: NONE_SCRIPTSIG } }] };
        expect(explorerService.isOracleSigner(tx, 100)).to.equal(false);
      });

      it('rejects when the key in force is the availability role\'s, not the oracle\'s', () => {
        sinon.stub(priceOracleState, 'getOracleKeyHistory').returns({
          resolveAt: (height, role) => (role === ROLE.AVAILABILITY ? { pubkey: Buffer.from(pubkeyHex, 'hex') } : null),
        });
        const tx = { vin: [{ address: oracleAddr, ...allSig() }] };
        expect(explorerService.isOracleSigner(tx, 100)).to.equal(false);
      });
    });

    describe('isAvailabilitySigner', () => {
      const pubkeyHex = '02c7f5b5e6e7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4';
      const availabilityAddr = 't1NfrwmYygJYwm4krB9KkhnBNLRffuCqvw8';
      const keyInForceFor = (held) => sinon.stub(priceOracleState, 'getOracleKeyHistory').returns({
        resolveAt: (height, role) => (role === held ? { pubkey: Buffer.from(pubkeyHex, 'hex') } : null),
      });

      it('accepts a tx signed by the key in force for the availability role with SIGHASH_ALL', () => {
        keyInForceFor(ROLE.AVAILABILITY);
        const tx = { vin: [{ address: availabilityAddr, ...allSig() }] };
        expect(explorerService.isAvailabilitySigner(tx, 100)).to.equal(true);
      });

      it('rejects when the key in force is the oracle\'s: each role rotates on its own', () => {
        keyInForceFor(ROLE.ORACLE);
        const tx = { vin: [{ address: availabilityAddr, ...allSig() }] };
        expect(explorerService.isAvailabilitySigner(tx, 100)).to.equal(false);
      });

      it('rejects when no key is in force at the height', () => {
        sinon.stub(priceOracleState, 'getOracleKeyHistory').returns({ resolveAt: () => null });
        const tx = { vin: [{ address: availabilityAddr, ...allSig() }] };
        expect(explorerService.isAvailabilitySigner(tx, 100)).to.equal(false);
      });

      it('rejects a tx not signed by the availability key', () => {
        keyInForceFor(ROLE.AVAILABILITY);
        const tx = { vin: [{ address: 't1SomeoneElse', ...allSig() }] };
        expect(explorerService.isAvailabilitySigner(tx, 100)).to.equal(false);
      });

      it('rejects an availability input that does not sign all outputs (SIGHASH_NONE)', () => {
        keyInForceFor(ROLE.AVAILABILITY);
        const tx = { vin: [{ address: availabilityAddr, scriptSig: { hex: NONE_SCRIPTSIG } }] };
        expect(explorerService.isAvailabilitySigner(tx, 100)).to.equal(false);
      });
    });
  });

  describe('processSoftFork failure handling', () => {

    // Same real mainnet P2PKH scriptSig the authority tests use: SIGHASH_ALL, so the
    // input commits to the OP_RETURN and isMessageAuthority accepts the transaction.
    const ALL_SCRIPTSIG = '483045022100d8a57c5364a2eb062a6fdac519d665074a1a075dff2215eb15e17c4dfb170eef02203b96971b6a07f880a2d946de2155e3a296d3ebf02d1754cba1f4a648fc2e4591012103a9329557d633a7b261290f7c3b17506d460c3fcfd0cb8fd9339b27d4f583eca7';
    const authorityTx = () => ({
      vin: [{ address: config.fluxapps.messageAuthorityAddress, scriptSig: { hex: ALL_SCRIPTSIG } }],
    });

    const PAYLOAD = { vout: 1, bytes: new Uint8Array([0x02, 0x00]), legacyPosition: true };
    const PARSED_PRICE = { fields: { cpu: 1n }, unknownTags: [] };

    let realPolicy;
    let ValidationError;

    before(async () => {
      realPolicy = await specLibs.getSpecPolicy();
      ({ ValidationError } = realPolicy);
    });

    afterEach(() => sinon.restore());

    // explorerService loaded with spec-policy's dispatch under the test's control.
    // The CJS bridge freezes the namespace it hands out, so `dispatch` cannot be
    // stubbed on it — the accessor is the only seam.
    function explorerWith(dispatch) {
      const policy = { ...realPolicy, dispatch };
      return proxyquire('../../ZelBack/src/services/explorerService', {
        './utils/specLibs': { ...specLibs, getSpecPolicy: async () => policy },
      });
    }

    describe('telling a bad message from a broken parser', () => {
      it('skips a message the parser rejects, and reports it against the sender', async () => {
        const warnSpy = sinon.spy(log, 'warn');
        const errorSpy = sinon.spy(log, 'error');
        const svc = explorerWith(() => {
          throw new ValidationError([
            { path: [], code: 'MALFORMED_ENCODING', message: 'trailing bytes' },
          ]);
        });

        await svc.processSoftFork('badTx', 1_594_832, 4, 1_750_000_000, PAYLOAD, false, authorityTx());

        expect(warnSpy.calledWithMatch(/Rejected soft-fork message badTx/)).to.equal(true);
        expect(errorSpy.calledWithMatch(/defect/)).to.equal(false);
      });

      it('surfaces a broken parser instead of blaming the sender', async () => {
        const warnSpy = sinon.spy(log, 'warn');
        const errorSpy = sinon.spy(log, 'error');
        const svc = explorerWith(() => {
          // Not a ValidationError: a coding fault inside spec-policy. Swallowed as
          // "rejected message", one of these skips every price message on every node
          // while the log accuses the foundation of publishing garbage.
          throw new TypeError('PRICE_TAGS.get is not a function');
        });

        await expect(svc.processSoftFork('goodTx', 1_594_832, 4, 1_750_000_000, PAYLOAD, false, authorityTx()))
          .to.eventually.be.rejectedWith('PRICE_TAGS.get is not a function');

        expect(errorSpy.calledWithMatch(/FluxOS\/spec-policy.*defect, not a bad message/)).to.equal(true);
        expect(warnSpy.calledWithMatch(/Rejected soft-fork message/)).to.equal(false);
      });
    });

    describe('the stored row and the in-memory history move together', () => {
      it('does not write the row when the in-memory apply refuses the message', async () => {
        const updateStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
        sinon.stub(priceOracleState, 'getPriceMessageHistory').returns({
          add: sinon.stub().throws(new TypeError('PriceMessageHistory.add: chainHeight must be a non-negative integer')),
        });
        const svc = explorerWith(() => ({ kind: 'price', message: PARSED_PRICE, firstByte: 0x02 }));

        await expect(svc.processSoftFork('priceTx', 1_594_832, 4, 1_750_000_000, PAYLOAD, false, authorityTx()))
          .to.eventually.be.rejectedWith(/chainHeight must be a non-negative integer/);

        // A row the history refuses is a poison pill: every rewind builds the history
        // from the stored rows through the same add(), unguarded.
        expect(updateStub.called).to.equal(false);
      });

      it('places a message the live walk reads by the time of the block it was mined in', async () => {
        const updateStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
        sinon.stub(dbHelper, 'findOneInDatabase').resolves(null);
        sinon.stub(dbHelper, 'insertManyToDatabase').resolves();
        await dbHelper.initiateDB();
        const addStub = sinon.stub();
        sinon.stub(priceOracleState, 'getPriceMessageHistory').returns({ add: addStub });
        const svc = explorerWith(() => ({ kind: 'price', message: PARSED_PRICE, firstByte: 0x02 }));
        const authority = config.fluxapps.messageAuthorityAddress;

        await svc.processInsight({
          height: 1_594_832,
          time: 1_750_000_123,
          tx: [{
            txid: 'walkTx',
            version: 4,
            ...authorityTx(),
            vout: [
              { valueSat: 100_000, scriptPubKey: { addresses: [authority], asm: PAY_ASM } },
              { valueSat: 0, scriptPubKey: { addresses: [], asm: 'OP_RETURN 0200' } },
            ],
          }],
        });

        sinon.assert.calledOnceWithExactly(addStub, PARSED_PRICE, 1_594_832, 0, 1_750_000_123);
        const write = updateStub.getCalls().find((c) => c.args[2]?.txid === 'walkTx');
        expect(write.args[3].$set.blockTime).to.equal(1_750_000_123);
      });

      it('writes the row and applies the message when both succeed', async () => {
        const updateStub = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
        const addStub = sinon.stub();
        sinon.stub(priceOracleState, 'getPriceMessageHistory').returns({ add: addStub });
        const svc = explorerWith(() => ({ kind: 'price', message: PARSED_PRICE, firstByte: 0x02 }));

        await svc.processSoftFork('priceTx', 1_594_832, 4, 1_750_000_000, PAYLOAD, false, authorityTx());

        sinon.assert.calledOnceWithExactly(addStub, PARSED_PRICE, 1_594_832, 4, 1_750_000_000);
        const write = updateStub.getCalls().find((c) => c.args[2]?.txid === 'priceTx');
        expect(write, 'the price row must be stored').to.not.be.undefined;
        expect(write.args[2]).to.deep.equal({ txid: 'priceTx', vout: 1 });
        expect(write.args[3].$set.message).to.equal(PARSED_PRICE);
        expect(write.args[3].$set.vout).to.equal(1);
        expect(write.args[3].$set.blockTime, 'its block\'s time, which the history places it by').to.equal(1_750_000_000);
      });
    });
  });

  describe('the scan and every rewind share one lock', () => {
    let cursor;
    let cursorHash;
    let fetched;
    let onFetch;
    let blockAt;

    let addressRecord;

    beforeEach(() => {
      addressRecord = stubAddressRecord();
      capabilities.setForTests('chainStateConsistent', true);
      cursor = 1000;
      cursorHash = null;
      explorerService.forgetScannedBlockForTests();
      fetched = [];
      onFetch = null;
      blockAt = (height) => ({ height, tx: [] });
      const db = { collection: () => ({}) };
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => db });
      sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (_db, collection) => (
        collection === 'scannedheight' ? { generalScannedHeight: cursor, ...(cursorHash ? { generalScannedHash: cursorHash } : {}) } : null));
      sinon.stub(dbHelper, 'updateOneInDatabase').callsFake(async (_db, _collection, _query, update) => {
        if (update.$set && 'generalScannedHeight' in update.$set) cursor = update.$set.generalScannedHeight;
        if (update.$set && 'generalScannedHash' in update.$set) cursorHash = update.$set.generalScannedHash;
        if (update.$unset && 'generalScannedHash' in update.$unset) cursorHash = null;
      });
      sinon.stub(dbHelper, 'removeDocumentsFromCollection').resolves();
      sinon.stub(dbHelper, 'findInDatabase').resolves([]);
      sinon.stub(dbHelper, 'insertManyToDatabase').resolves();
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 1005 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(false);
      sinon.stub(daemonSubscriptionService, 'isTopicAvailable').returns(true);
      // A block at the chain's tip schedules the UPnP bench, which reads this node's address.
      sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('203.0.113.5:16127');
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').callsFake(async ({ hashheight }) => {
        fetched.push(hashheight);
        if (onFetch) onFetch(hashheight);
        return { status: 'success', data: blockAt(hashheight) };
      });
    });

    afterEach(() => {
      sinon.restore();
    });

    // A block fluxd refuses for any reason but not holding it yet is recovered from,
    // and asked for again at the poll's pace rather than as fast as fluxd answers.
    describe('a block fluxd refuses', () => {
      const POLL = config.get('fluxapps.explorerIdlePollMs');
      let clock;

      beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      });

      afterEach(() => {
        explorerService.stopScanning();
        clock.restore();
      });

      const recoversAtThePollsPace = async () => {
        await explorerService.startScanning();

        sinon.assert.called(addressRecord.restoreToHeight);
        const askedOnce = fetched.filter((height) => height === 1003).length;
        expect(askedOnce, 'asked once before the recovery').to.equal(1);

        await clock.tickAsync(POLL - 1);
        expect(fetched.filter((height) => height === 1003).length, 'not asked again before the poll interval').to.equal(1);
        await clock.tickAsync(1);
        expect(fetched.filter((height) => height === 1003).length, 'asked again at the poll interval').to.equal(2);
      };

      it('is recovered from, and asked for one poll interval later, when fluxd refuses it for another reason', async () => {
        let refused = false;
        daemonServiceBlockchainRpcs.getBlock.callsFake(async ({ hashheight }) => {
          fetched.push(hashheight);
          if (hashheight === 1003 && !refused) {
            refused = true;
            return { status: 'error', data: { code: -28, name: 'RPCError', message: 'Loading block index...' } };
          }
          return { status: 'success', data: blockAt(hashheight) };
        });

        await recoversAtThePollsPace();
      });

      it('is recovered from when out of range is raised after the block was fetched', async () => {
        let raised = false;
        addressRecord.recordBlock.callsFake(async (block) => {
          if (block.height === 1003 && !raised) {
            raised = true;
            throw Object.assign(new Error('Block height out of range'), { code: -8 });
          }
        });

        await recoversAtThePollsPace();
      });
    });

    it('starts the drain again from the rewound cursor when a rewind lands between blocks', async () => {
      let rewound = null;
      onFetch = (height) => {
        if (height === 1002 && !rewound) rewound = chainState.rewind('test', 1000);
      };

      await explorerService.startScanning();
      await rewound;

      expect(fetched).to.deep.equal([1001, 1002, 1001, 1002, 1003, 1004, 1005]);
      expect(addressRecord.recordBlock.args.map(([block]) => block.height), 'the address record takes each block the scan writes')
        .to.deep.equal([1001, 1002, 1001, 1002, 1003, 1004, 1005]);
      sinon.assert.calledWith(addressRecord.restoreToHeight, 1000);
    });

    function paymentTx(txid, valueSat = 20_000_000) {
      return {
        version: 3,
        txid,
        vin: [],
        vout: [{
          n: 0,
          scriptPubKey: {
            addresses: ['t1LUs6quf7TB2zVZmexqPQdnqmrFMGZGjV6'],
            asm: 'OP_RETURN 5468697320737472696e672069732065786163746c792036342063686172616374657273206c6f6e672e20496e636c7564696e67207468697320737472696e67',
          },
          valueSat,
        }],
      };
    }

    it('records a payment at the block that finds it, behind the tip', async () => {
      const PAYMENT_HEIGHT = 983_001;
      cursor = PAYMENT_HEIGHT - 1;
      daemonStatus.daemonSyncState.returns({ synced: true, height: PAYMENT_HEIGHT + 3 });
      blockAt = (height) => ({ height, time: 1_700_000_000, tx: height === PAYMENT_HEIGHT ? [paymentTx('payment')] : [] });
      let recordedBeforeNextBlock = null;
      let cursorThen = null;
      onFetch = (height) => {
        if (height !== PAYMENT_HEIGHT + 1) return;
        recordedBeforeNextBlock = messages.recordPayments.getCalls().flatMap((call) => call.args[0]);
        cursorThen = cursor;
      };

      await explorerService.startScanning();

      expect(recordedBeforeNextBlock.map((record) => record.txid)).to.deep.equal(['payment']);
      expect(cursorThen, 'the cursor had not moved: the block was behind the tip').to.equal(PAYMENT_HEIGHT - 1);
    });

    it('asks for the message of a payment found behind the tip once the scan reaches the tip', async () => {
      const PAYMENT_HEIGHT = 983_001;
      cursor = PAYMENT_HEIGHT - 1;
      daemonStatus.daemonSyncState.returns({ synced: true, height: PAYMENT_HEIGHT + 2 });
      blockAt = (height) => ({ height, time: 1_700_000_000, tx: height === PAYMENT_HEIGHT ? [paymentTx('payment')] : [] });
      messages.recordPayments.callsFake(async (payments) => ({ recorded: payments.map((payment) => payment.hash), standing: [], replaced: [] }));
      const asked = sinon.stub(messageVerifier, 'checkAndRequestApp').resolves(true);
      let askedBeforeTheTip = null;
      onFetch = (height) => {
        if (height === PAYMENT_HEIGHT + 2) askedBeforeTheTip = asked.callCount;
      };

      await explorerService.startScanning();
      await new Promise((resolve) => { setTimeout(resolve, 20); });

      expect(askedBeforeTheTip).to.equal(0);
      sinon.assert.calledOnce(asked);
      expect(asked.firstCall.args[0]).to.equal(messages.recordPayments.firstCall.args[0][0].hash);
    });

    it('keeps a hash\'s first payment in a block, and hands a later block\'s payment of it to the store', async () => {
      const PAYMENT_HEIGHT = 983_001;
      cursor = PAYMENT_HEIGHT - 1;
      daemonStatus.daemonSyncState.returns({ synced: true, height: PAYMENT_HEIGHT + 1 });
      blockAt = (height) => ({
        height,
        time: 1_700_000_000,
        tx: height === PAYMENT_HEIGHT ? [paymentTx('coinbase', 0), paymentTx('first'), paymentTx('second')] : [paymentTx('third')],
      });

      await explorerService.startScanning();

      const perBlock = messages.recordPayments.getCalls().map((call) => call.args[0].map((record) => [record.txid, record.txIndex]));
      expect(perBlock).to.deep.equal([[['first', 1]], [['third', 0]]]);
    });

    it('has a hash\'s name decided again when it records its payment in place of one the chain does not hold', async () => {
      const PAYMENT_HEIGHT = 983_001;
      cursor = PAYMENT_HEIGHT - 1;
      daemonStatus.daemonSyncState.returns({ synced: true, height: PAYMENT_HEIGHT });
      blockAt = (height) => ({ height, time: 1_700_000_000, tx: [paymentTx('coinbase', 0), paymentTx('again')] });
      messages.recordPayments.callsFake(async (payments) => {
        const hashes = payments.map((payment) => payment.hash);
        return { recorded: hashes, standing: [], replaced: hashes };
      });
      const paymentsChanged = sinon.stub(decider, 'paymentsChanged').resolves([]);

      await explorerService.startScanning();

      const [recorded] = messages.recordPayments.firstCall.args[0];
      sinon.assert.calledOnceWithExactly(paymentsChanged, [recorded.hash]);
      sinon.assert.callOrder(messages.recordPayments, paymentsChanged);
    });

    it('places a payment a rewind replaced at the block that pays its hash again', async () => {
      const PAYMENT_HEIGHT = 983_001;
      const { messages: stored } = await inMemoryMessages();
      sinon.stub(decider, 'paymentsChanged').resolves([]);
      cursor = PAYMENT_HEIGHT - 1;
      daemonStatus.daemonSyncState.returns({ synced: true, height: PAYMENT_HEIGHT });
      let minedBy = 'first';
      blockAt = (height) => ({ height, time: 1_700_000_000, tx: [paymentTx('coinbase', 0), paymentTx(minedBy)] });

      await explorerService.startScanning();
      await chainState.rewind('test', PAYMENT_HEIGHT - 1);
      const [replaced] = await stored.replacedPayments(PAYMENT_HEIGHT + 1);
      expect(replaced?.txid, 'the rewind replaced the payment').to.equal('first');

      minedBy = 'again';
      await explorerService.startScanning();

      expect(await stored.replacedPayments(PAYMENT_HEIGHT + 1), 'no payment stands replaced').to.deep.equal([]);
      expect((await stored.byHash(replaced.hash)).payment).to.include({ txid: 'again', height: PAYMENT_HEIGHT });
    });

    it('writes no block while chain state is down, and its recovery rewinds', async () => {
      capabilities.claim('chainStateConsistent', 'chainState').lower('test: a rewind that threw');
      const errorSpy = sinon.spy(log, 'error');

      await explorerService.startScanning();

      expect(fetched).to.deep.equal([]);
      expect(errorSpy.calledWithMatch(sinon.match.has('message', sinon.match(/Chain state is not consistent/)))).to.equal(true);
      expect(capabilities.isUp('chainStateConsistent')).to.equal(true);
    });

    // fluxd's chain: the blocks above `branchAbove` are a branch that replaced
    // the ones the scan saw first. fluxd answers for blocks of either branch, or
    // for none when `answers` is false.
    function fluxdHolds(branchAbove, { answers = true } = {}) {
      const hashAt = (height) => (height > branchAbove ? `x${height}` : `h${height}`);
      blockAt = (height) => ({
        height, hash: hashAt(height), previousblockhash: hashAt(height - 1), tx: [],
      });
      daemonServiceUtils.executeCall.callsFake(async (rpc, params) => {
        if (answers && rpc === 'getBlockHash') return { status: 'success', data: hashAt(params[0]) };
        if (answers && rpc === 'getBlockHeader') {
          const [hash] = params;
          return { status: 'success', data: { previousblockhash: `${hash[0]}${Number(hash.slice(1)) - 1}` } };
        }
        return { status: 'error', data: { message: `test: fluxd does not answer ${rpc}` } };
      });
    }

    async function scannedTo(height) {
      daemonStatus.daemonSyncState.returns({ synced: true, height });
      await explorerService.startScanning();
      fetched = [];
    }

    it('rewinds to the fork when a block does not follow the last block processed, and scans the branch from there', async () => {
      sinon.stub(daemonServiceUtils, 'executeCall');
      fluxdHolds(Infinity);
      await scannedTo(1003);
      expect([cursor, cursorHash], 'the cursor holds the hash of its block').to.deep.equal([1003, 'h1003']);

      fluxdHolds(1002);
      await scannedTo(1005);

      sinon.assert.calledWith(messages.replacePaymentsAbove, 1002, 1003);
      sinon.assert.calledWith(addressRecord.restoreToHeight, 1002);
      expect([cursor, cursorHash]).to.deep.equal([1005, 'x1005']);
    });

    it('scans the branch from the block after the fork', async () => {
      sinon.stub(daemonServiceUtils, 'executeCall');
      fluxdHolds(Infinity);
      await scannedTo(1003);
      fluxdHolds(1002);
      daemonStatus.daemonSyncState.returns({ synced: true, height: 1005 });

      await explorerService.startScanning();

      expect(fetched).to.deep.equal([1004, 1003, 1004, 1005]);
    });

    it('checks the first block after a restart against the hash stored with the cursor', async () => {
      sinon.stub(daemonServiceUtils, 'executeCall');
      cursor = 1003;
      cursorHash = 'h1003';
      fluxdHolds(1002);
      daemonStatus.daemonSyncState.returns({ synced: true, height: 1005 });

      await explorerService.startScanning();

      expect(fetched).to.deep.equal([1004, 1003, 1004, 1005]);
      sinon.assert.calledWith(messages.replacePaymentsAbove, 1002, 1003);
    });

    it('rewinds explorerDeepRestoreBlocks below a block whose fork fluxd does not answer for', async () => {
      sinon.stub(daemonServiceUtils, 'executeCall');
      fluxdHolds(Infinity);
      await scannedTo(1003);
      fluxdHolds(1002, { answers: false });
      daemonStatus.daemonSyncState.returns({ synced: true, height: 1005 });

      await explorerService.startScanning();

      sinon.assert.calledWith(messages.replacePaymentsAbove, 903, 1003);
      expect(fetched.slice(0, 2)).to.deep.equal([1004, 904]);
      expect([cursor, cursorHash]).to.deep.equal([1005, 'x1005']);
    });

    it('takes the next block without a parent check when no fork is found and the rewind stays at its parent', async () => {
      sinon.stub(daemonServiceUtils, 'executeCall');
      const configGet = sinon.stub(config, 'get').callThrough();
      configGet.withArgs('fluxapps.explorerDeepRestoreBlocks').returns(0);
      fluxdHolds(Infinity);
      await scannedTo(1003);
      fluxdHolds(1002, { answers: false });
      onFetch = () => {
        if (fetched.length > 10) explorerService.stopScanning();
      };
      daemonStatus.daemonSyncState.returns({ synced: true, height: 1005 });

      await explorerService.startScanning();

      expect(fetched).to.deep.equal([1004, 1004, 1005]);
      expect([cursor, cursorHash]).to.deep.equal([1005, 'x1005']);
    });

    it('writes nothing of a block that does not follow the last block processed', async () => {
      sinon.stub(daemonServiceUtils, 'executeCall');
      fluxdHolds(Infinity);
      await scannedTo(1003);
      addressRecord.recordBlock.resetHistory();
      fluxdHolds(1002);
      onFetch = (height) => {
        if (height === 1004) explorerService.stopScanning();
      };
      daemonStatus.daemonSyncState.returns({ synced: true, height: 1005 });

      await explorerService.startScanning();

      sinon.assert.notCalled(addressRecord.recordBlock);
      expect(cursor).to.equal(1002);
    });

    it('lowers explorerSynced on a rewind, whatever the scan last published', async () => {
      explorerService.publishExplorerSynced(1005, 1005);
      expect(capabilities.isUp('explorerSynced')).to.equal(true);

      await chainState.rewind('test', 900);

      expect(capabilities.isUp('chainStateConsistent')).to.equal(true);
      expect(capabilities.isUp('explorerSynced')).to.equal(false);
    });
  });

  describe('reindex and rescan rewind through the start path', () => {
    let rewindStub;
    let rewound;

    beforeEach(() => {
      // The processor stops at the rewind: what follows it drops collections and
      // asks the daemon, and is not these tests' subject.
      rewound = new Promise((resolve) => {
        rewindStub = sinon.stub(chainState, 'rewind').callsFake(() => {
          resolve();
          return new Promise(() => {});
        });
      });
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
    });

    afterEach(() => {
      explorerService.setIsInInitiationOfBP(false);
      sinon.restore();
    });

    it('reindex rewinds to height 0', async () => {
      await explorerService.reindexExplorer();
      await rewound;

      sinon.assert.calledWith(rewindStub.firstCall, 'reindex', 0);
    });

    it('rescan rewinds to the height asked for', async () => {
      sinon.stub(dbHelper, 'findOneInDatabase').resolves({ generalScannedHeight: 2000 });

      await explorerService.rescanExplorer({ blockheight: 1500 });
      await rewound;

      sinon.assert.calledWith(rewindStub.firstCall, 'rescan from 1500', 1500);
    });
  });

  describe('initiateBlockProcessor never rejects', () => {
    beforeEach(async () => {
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true });
      await dbHelper.initiateDB();
      dbHelper.databaseConnection();
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
    });

    afterEach(() => {
      explorerService.setIsInInitiationOfBP(false);
      sinon.restore();
    });

    // Every caller starts this as a fire-and-forget promise — boot, and the
    // /explorer/restart|reindex|rescan routes. There is no process-level
    // unhandledRejection handler, so anything escaping here ends fluxos: the failure
    // path is the one that must not be able to fail.
    it('swallows a failure in its own recovery rather than taking the process down', async () => {
      const errorSpy = sinon.spy(log, 'error');
      sinon.stub(dbHelper, 'findOneInDatabase').resolves({ generalScannedHeight: 700_000 });
      // The body fails...
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlockCount').returns({ value: null, reason: { message: 'daemon is down' } });
      // ...and so does the recovery it triggers.
      const rewind = sinon.stub(chainState, 'rewind');
      rewind.onFirstCall().resolves(700_000);
      rewind.rejects(new Error('rewind hit a dead database'));

      await expect(explorerService.initiateBlockProcessor({})).to.eventually.be.fulfilled;

      expect(errorSpy.calledWithMatch(/Block processor recovery failed/)).to.equal(true);
    });
  });
  describe('a bootstrap that fails', () => {
    let clock;
    let rewind;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      stubAddressRecord();
      const db = { collection: () => ({}) };
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => db });
      sinon.stub(dbHelper, 'countInDatabase').resolves(1);
      sinon.stub(dbHelper, 'dropCollection').resolves();
      sinon.stub(dbHelper, 'ensureIndexes').resolves();
      sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
      rewind = sinon.stub(chainState, 'rewind').resolves(0);
      sinon.stub(daemonServiceBlockchainRpcs, 'getBlockCount').resolves({ value: 2_600_000 });
      sinon.stub(daemonStatus, 'isInsightExplorer').returns(true);
      sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'error', data: { message: 'test: work queue depth exceeded' } });
      sinon.stub(serviceHelper, 'delay').resolves();
      messages.clearPayments.resolves({ kept: 0, removed: 0 });
    });

    afterEach(async () => {
      await explorerService.stopScanning();
      explorerService.setIsInInitiationOfBP(false);
      clock.restore();
      sinon.restore();
    });

    it('leaves nothing scanned and does not start the scan', async () => {
      await explorerService.initiateBlockProcessor();

      sinon.assert.notCalled(dbHelper.updateOneInDatabase);
      expect(explorerService.scanning()).to.equal(false);
    });

    it('starts the block processor again after a minute', async () => {
      await explorerService.initiateBlockProcessor();
      expect(rewind.callCount).to.equal(1);

      await clock.tickAsync(60_000);

      expect(rewind.callCount).to.equal(2);
    });
  });

  describe('the hashblockheight subscriber', () => {
    it('carries the pushed height into the scan request, so the drain never trusts the cache alone', async () => {
      // The push handler chain is synchronous and ordered by registration:
      // the explorer's drain reads daemonSyncState() before chainTipSource's
      // sibling handler records the new height, so the drain sees the
      // pre-block tip and returns without scanning — and nothing re-arms in
      // push mode. The message itself carries the freshest fact; the
      // subscriber records it before asking for the scan.
      const captured = new Map();
      const fresh = proxyquire('../../ZelBack/src/services/explorerService', {
        './daemonService/daemonSubscriptionService': {
          ...daemonSubscriptionService,
          subscribe: (topic, handler) => captured.set(topic, handler),
        },
      });
      const handler = captured.get(daemonSubscriptionService.TOPICS.hashBlockHeight);
      expect(handler, 'explorer subscribes to hashblockheight').to.exist;
      // The record is synchronous at requestScan entry - assert before any
      // microtask can run the drain (which consumes the target per round).
      handler.onMessage({ height: 2_100_777 });
      expect(fresh.pushedTip(), 'the drain floors on the height the push carried').to.equal(2_100_777);
      await fresh.stopScanning();
    });
  });

  describe('speedMultiplierAt', () => {
    it('scales the block loop\'s periods by how many blocks span one of the chain\'s first', () => {
      expect(explorerService.speedMultiplierAt(2_019_999)).to.equal(1);
      expect(explorerService.speedMultiplierAt(2_020_000)).to.equal(4);
    });

    it('on labnet, from height 2', () => {
      const { Chain } = specLibrary.loaded();
      const onLabnet = proxyquire('../../ZelBack/src/services/explorerService', {
        './utils/nodeChain': { nodeChain: () => Chain.LABNET },
      });
      expect(onLabnet.speedMultiplierAt(1)).to.equal(1);
      expect(onLabnet.speedMultiplierAt(2)).to.equal(4);
    });
  });
});
