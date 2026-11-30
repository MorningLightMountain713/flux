'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonStatus = require('../../ZelBack/src/services/daemonService/daemonStatus');
const log = require('../../ZelBack/src/lib/log');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');

describe('daemonStatus tests', () => {
  describe('isInsightExplorer tests', () => {
    let insightIndexes;

    beforeEach(() => {
      insightIndexes = sinon.stub(daemonServiceUtils, 'insightIndexes');
    });

    afterEach(() => {
      sinon.restore();
    });

    [[true, true], [false, false], [null, false]].forEach(([known, expected]) => {
      it(`answers ${expected} when fluxd's insight indexes are ${known}`, () => {
        insightIndexes.returns(known);
        expect(daemonStatus.isInsightExplorer()).to.equal(expected);
      });
    });

    it('answers fluxd\'s latest report, so a fluxd restart reaches it', () => {
      insightIndexes.returns(true);
      expect(daemonStatus.isInsightExplorer()).to.equal(true);
      insightIndexes.returns(false);
      expect(daemonStatus.isInsightExplorer()).to.equal(false);
    });
  });

  describe('daemonSyncState tests', () => {
    beforeEach(() => {
      daemonStatus.setCurrentDaemonHeight(0);
      daemonStatus.setLastChainUpdateAgeMs(0);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is not synced far below the headers', () => {
      daemonStatus.setCurrentDaemonHeight(0);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(0);
      const expectedResponse = { header: 249_187, height: 0, synced: false };

      const result = daemonStatus.daemonSyncState();

      expect(result).to.eql(expectedResponse);
    });

    it('is synced above the headers', () => {
      daemonStatus.setCurrentDaemonHeight(259_187);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(0);
      const expectedResponse = { header: 249_187, height: 259_187, synced: true };

      const result = daemonStatus.daemonSyncState();

      expect(result).to.eql(expectedResponse);
    });

    it('is synced four blocks behind the headers and not five', () => {
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(0);

      daemonStatus.setCurrentDaemonHeight(249_183);
      expect(daemonStatus.daemonSyncState().synced).to.equal(true);

      daemonStatus.setCurrentDaemonHeight(249_182);
      expect(daemonStatus.daemonSyncState().synced).to.equal(false);
    });

    it('should return unsynced when the chain has never been updated', () => {
      daemonStatus.setCurrentDaemonHeight(249_192);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(null);
      const expectedResponse = { header: 249_187, height: 249_192, synced: false };

      const result = daemonStatus.daemonSyncState();

      expect(result).to.eql(expectedResponse);
    });

    it('should return unsynced when the last chain update is older than 300 seconds', () => {
      daemonStatus.setCurrentDaemonHeight(249_192);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(301 * 1000);
      const expectedResponse = { header: 249_187, height: 249_192, synced: false };

      const result = daemonStatus.daemonSyncState();

      expect(result).to.eql(expectedResponse);
    });

    it('should return synced when the chain updated recently and height is close to header', () => {
      daemonStatus.setCurrentDaemonHeight(249_192);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(299 * 1000);
      const expectedResponse = { header: 249_187, height: 249_192, synced: true };

      const result = daemonStatus.daemonSyncState();

      expect(result).to.eql(expectedResponse);
    });
  });

  describe('chainHeight', () => {
    beforeEach(() => {
      daemonStatus.setCurrentDaemonHeader(50_000);
      daemonStatus.setCurrentDaemonHeight(50_000);
      daemonStatus.setLastChainUpdateAgeMs(0);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is the height a synced daemon has just reported', () => {
      expect(daemonStatus.chainHeight()).to.equal(50_000);
    });

    // The daemon is still taken as synced for a while after its last answer,
    // and the chain moves on meanwhile: eight blocks in four minutes.
    it('counts a block for every 30 s since the daemon last answered', () => {
      daemonStatus.setLastChainUpdateAgeMs(4 * 60 * 1000);
      expect(daemonStatus.chainHeight()).to.equal(50_008);
    });

    // A daemon behind the tip reports a height below the chain's, which would
    // read heights recorded while it was synced as recent.
    it('is 0 while the daemon is behind the tip, whatever height it reports', () => {
      daemonStatus.setCurrentDaemonHeight(100);
      expect(daemonStatus.chainHeight()).to.equal(0);
      daemonStatus.setCurrentDaemonHeight(49_900);
      expect(daemonStatus.chainHeight()).to.equal(0);
    });

    it('is 0 once the daemon has not answered for longer than it is taken as synced', () => {
      daemonStatus.setLastChainUpdateAgeMs(6 * 60 * 1000);
      expect(daemonStatus.chainHeight()).to.equal(0);
    });
  });

  describe('fluxDaemonBlockchainInfo tests', () => {
    let daemonServiceBlockchainRpcsStub;
    let logInfoSpy;

    beforeEach(() => {
      daemonServiceBlockchainRpcsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      logInfoSpy = sinon.spy(log, 'info');
      capabilities.resetForTests();

      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setCurrentDaemonHeight(0);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    it('should set new current header and height', async () => {
      daemonServiceBlockchainRpcsStub.resolves({
        status: 'success',
        data: {
          blocks: 123_456,
          headers: 555_555,
          message: 'testmessage',
        },
      });

      daemonStatus.setLastChainUpdateAgeMs(60_000);

      await daemonStatus.fluxDaemonBlockchainInfo();

      expect(daemonStatus.getCurrentDaemonHeader()).to.eql(555_555);
      expect(daemonStatus.getCurrentDaemonHeight()).to.eql(123_456);
      expect(daemonStatus.getElapsedSinceChainUpdateMs()).to.be.below(1000);

      sinon.assert.calledWithExactly(logInfoSpy, `Daemon Sync status: ${123_456}/${555_555}`);
    });

    it('should follow the header down, because a reorg genuinely shortens the chain', async () => {
      daemonServiceBlockchainRpcsStub.resolves({
        status: 'success',
        data: {
          blocks: 123_456,
          headers: 1234,
          message: 'testmessage',
        },
      });

      await daemonStatus.fluxDaemonBlockchainInfo();

      expect(daemonStatus.getCurrentDaemonHeader()).to.eql(1234);
      expect(daemonStatus.getCurrentDaemonHeight()).to.eql(123_456);
      sinon.assert.calledWithExactly(logInfoSpy, `Daemon Sync status: ${123_456}/${1234}`);
    });

    it('raises daemonSynced on a reading within five blocks of the header, and lowers it on one behind', async () => {
      capabilities.setForTests('daemonReachable', true);
      daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 1000, headers: 1002 } });
      await daemonStatus.fluxDaemonBlockchainInfo();
      expect(capabilities.isUp('daemonSynced')).to.equal(true);

      daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 1000, headers: 1100 } });
      await daemonStatus.fluxDaemonBlockchainInfo();
      expect(capabilities.isUp('daemonSynced')).to.equal(false);
    });

    it('raises daemonReachable and daemonSynced at its first chain reading, as push mode takes it at startup', async () => {
      daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 1000, headers: 1000 } });

      await daemonStatus.fluxDaemonBlockchainInfo();

      expect(capabilities.isUp('daemonReachable')).to.equal(true);
      expect(capabilities.isUp('daemonSynced')).to.equal(true);
    });

    it('raises daemonSynced from a pushed tip at the header', () => {
      capabilities.setForTests('daemonReachable', true);
      daemonStatus.setCurrentDaemonHeader(2000);
      daemonStatus.recordChainTip(2000);
      expect(capabilities.isUp('daemonSynced')).to.equal(true);
    });

    it('should not refresh the chain update time when the RPC call fails', async () => {
      daemonStatus.setLastChainUpdateAgeMs(60_000);

      daemonServiceBlockchainRpcsStub.resolves({
        status: 'error',
        data: {
          message: 'Connection failed',
        },
      });

      await daemonStatus.fluxDaemonBlockchainInfo();

      expect(daemonStatus.getElapsedSinceChainUpdateMs()).to.be.at.least(60_000);
    });

    it('should not refresh the chain update time when the RPC call throws', async () => {
      daemonStatus.setLastChainUpdateAgeMs(60_000);

      daemonServiceBlockchainRpcsStub.rejects(new Error('Network error'));

      await daemonStatus.fluxDaemonBlockchainInfo();

      expect(daemonStatus.getElapsedSinceChainUpdateMs()).to.be.at.least(60_000);
    });

    it('calls each height listener with the height a poll reads, and none for a poll that fails', async () => {
      const listener = sinon.stub();
      const stop = daemonStatus.onDaemonHeight(listener);
      try {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 123_456, headers: 123_456 } });
        await daemonStatus.fluxDaemonBlockchainInfo();
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnceWithExactly(listener, 123_456);

        daemonServiceBlockchainRpcsStub.resolves({ status: 'error', data: { message: 'Connection failed' } });
        await daemonStatus.fluxDaemonBlockchainInfo();
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnce(listener);

        stop();
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 123_457, headers: 123_457 } });
        await daemonStatus.fluxDaemonBlockchainInfo();
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnce(listener);
      } finally {
        stop();
        daemonStatus.setCurrentDaemonHeight(0);
      }
    });

    it('logs a height listener that fails and keeps polling', async () => {
      const logError = sinon.stub(log, 'error');
      const stop = daemonStatus.onDaemonHeight(() => Promise.reject(new Error('listener failed')));
      try {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 123_456, headers: 123_456 } });

        expect(await daemonStatus.fluxDaemonBlockchainInfo()).to.equal(true);
        await new Promise((resolve) => { setImmediate(resolve); });

        sinon.assert.calledWithMatch(logError, sinon.match({ message: 'listener failed' }));
      } finally {
        stop();
        daemonStatus.setCurrentDaemonHeight(0);
      }
    });
  });

  describe('recordChainTip tests', () => {
    beforeEach(() => {
      daemonStatus.setCurrentDaemonHeight(0);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(null);
    });

    it('should set the height and refresh the chain update time', () => {
      daemonStatus.recordChainTip(300_000);

      expect(daemonStatus.getCurrentDaemonHeight()).to.eql(300_000);
      expect(daemonStatus.getElapsedSinceChainUpdateMs()).to.be.below(1000);
    });

    it('should carry the header up with the tip so a pushed height reads as synced', () => {
      daemonStatus.recordChainTip(300_000);

      expect(daemonStatus.getCurrentDaemonHeader()).to.eql(300_000);
      expect(daemonStatus.daemonSyncState().synced).to.eql(true);
    });

    it('should let the tip move down on a reorg without lowering the header', () => {
      daemonStatus.recordChainTip(300_000);
      daemonStatus.recordChainTip(299_998);

      expect(daemonStatus.getCurrentDaemonHeight()).to.eql(299_998);
      expect(daemonStatus.getCurrentDaemonHeader()).to.eql(300_000);
    });

    it('should ignore a non integer height rather than corrupt the tip', () => {
      daemonStatus.recordChainTip(300_000);
      daemonStatus.recordChainTip(undefined);

      expect(daemonStatus.getCurrentDaemonHeight()).to.eql(300_000);
    });
  });

  describe('daemonSyncState staleness tests', () => {
    it('should not be aged out by a wall clock jump', () => {
      daemonStatus.setCurrentDaemonHeight(249_192);
      daemonStatus.setCurrentDaemonHeader(249_187);
      daemonStatus.setLastChainUpdateAgeMs(0);

      const clock = sinon.useFakeTimers({ now: Date.now() + 3_600_000, toFake: ['Date'] });
      try {
        expect(daemonStatus.daemonSyncState().synced).to.eql(true);
      } finally {
        clock.restore();
      }
    });

  });

  after(() => {
    daemonStatus.resetForTests();
  });
});
