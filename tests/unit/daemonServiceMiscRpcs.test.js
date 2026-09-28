'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const log = require('../../ZelBack/src/lib/log');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceMiscRpcs tests', () => {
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
        expect(daemonServiceMiscRpcs.isInsightExplorer()).to.equal(expected);
      });
    });

    it('answers fluxd\'s latest report, so a fluxd restart reaches it', () => {
      insightIndexes.returns(true);
      expect(daemonServiceMiscRpcs.isInsightExplorer()).to.equal(true);
      insightIndexes.returns(false);
      expect(daemonServiceMiscRpcs.isInsightExplorer()).to.equal(false);
    });
  });

  describe('isDaemonSynced tests', () => {
    beforeEach(() => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(0);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return isDaemonSynced message if current height is less than header height, no response passed', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(0);
      const expectedResponse = {
        status: 'success',
        data: { header: 249_187, height: 0, synced: false },
      };

      const result = daemonServiceMiscRpcs.isDaemonSynced();

      expect(result).to.eql(expectedResponse);
    });

    it('should return isDaemonSynced message if current height is more than header height, no response passed', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(259_187);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(0);
      const expectedResponse = {
        status: 'success',
        data: { header: 249_187, height: 259_187, synced: true },
      };

      const result = daemonServiceMiscRpcs.isDaemonSynced();

      expect(result).to.eql(expectedResponse);
    });

    it('should return isDaemonSynced message if current height is more than header height, response passed', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(249_192);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(0);
      const expectedResponse = {
        status: 'success',
        data: { header: 249_187, height: 249_192, synced: true },
      };
      const res = generateResponse();

      const result = daemonServiceMiscRpcs.isDaemonSynced(undefined, res);

      expect(result).to.eql(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });

    it('should return unsynced when the chain has never been updated', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(249_192);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(null);
      const expectedResponse = {
        status: 'success',
        data: { header: 249_187, height: 249_192, synced: false },
      };

      const result = daemonServiceMiscRpcs.isDaemonSynced();

      expect(result).to.eql(expectedResponse);
    });

    it('should return unsynced when the last chain update is older than 300 seconds', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(249_192);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(301 * 1000);
      const expectedResponse = {
        status: 'success',
        data: { header: 249_187, height: 249_192, synced: false },
      };

      const result = daemonServiceMiscRpcs.isDaemonSynced();

      expect(result).to.eql(expectedResponse);
    });

    it('should return synced when the chain updated recently and height is close to header', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(249_192);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(299 * 1000);
      const expectedResponse = {
        status: 'success',
        data: { header: 249_187, height: 249_192, synced: true },
      };

      const result = daemonServiceMiscRpcs.isDaemonSynced();

      expect(result).to.eql(expectedResponse);
    });
  });

  describe('chainHeight', () => {
    const NOW = 1_800_000_000_000;

    beforeEach(() => {
      sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
      daemonServiceMiscRpcs.setCurrentDaemonHeader(50_000);
      daemonServiceMiscRpcs.setCurrentDaemonHeight(50_000);
      daemonServiceMiscRpcs.setLastSuccessfulRpcCall(NOW);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is the height a synced daemon has just reported', () => {
      expect(daemonServiceMiscRpcs.chainHeight()).to.equal(50_000);
    });

    // The daemon is still taken as synced for a while after its last answer,
    // and the chain moves on meanwhile: eight blocks in four minutes.
    it('counts a block for every 30 s since the daemon last answered', () => {
      daemonServiceMiscRpcs.setLastSuccessfulRpcCall(NOW - 4 * 60 * 1000);
      expect(daemonServiceMiscRpcs.chainHeight()).to.equal(50_008);
    });

    // A daemon behind the tip reports a height below the chain's, which would
    // read heights recorded while it was synced as recent.
    it('is 0 while the daemon is behind the tip, whatever height it reports', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(100);
      expect(daemonServiceMiscRpcs.chainHeight()).to.equal(0);
      daemonServiceMiscRpcs.setCurrentDaemonHeight(49_900);
      expect(daemonServiceMiscRpcs.chainHeight()).to.equal(0);
    });

    it('is 0 once the daemon has not answered for longer than it is taken as synced', () => {
      daemonServiceMiscRpcs.setLastSuccessfulRpcCall(NOW - 6 * 60 * 1000);
      expect(daemonServiceMiscRpcs.chainHeight()).to.equal(0);
    });
  });

  describe('fluxDaemonBlockchainInfo tests', () => {
    let daemonServiceBlockchainRpcsStub;
    let logInfoSpy;

    beforeEach(() => {
      daemonServiceBlockchainRpcsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      logInfoSpy = sinon.spy(log, 'info');
      capabilities.resetForTests();

      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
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

      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(60_000);

      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();

      expect(daemonServiceMiscRpcs.getCurrentDaemonHeader()).to.eql(555_555);
      expect(daemonServiceMiscRpcs.getCurrentDaemonHeight()).to.eql(123_456);
      expect(daemonServiceMiscRpcs.getElapsedSinceChainUpdateMs()).to.be.below(1000);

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

      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();

      expect(daemonServiceMiscRpcs.getCurrentDaemonHeader()).to.eql(1234);
      expect(daemonServiceMiscRpcs.getCurrentDaemonHeight()).to.eql(123_456);
      sinon.assert.calledWithExactly(logInfoSpy, `Daemon Sync status: ${123_456}/${1234}`);
    });

    it('raises daemonSynced on a reading within five blocks of the header, and lowers it on one behind', async () => {
      capabilities.setForTests('daemonReachable', true);
      daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 1000, headers: 1002 } });
      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();
      expect(capabilities.isUp('daemonSynced')).to.equal(true);

      daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 1000, headers: 1100 } });
      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();
      expect(capabilities.isUp('daemonSynced')).to.equal(false);
    });

    it('raises daemonSynced from a pushed tip at the header', () => {
      capabilities.setForTests('daemonReachable', true);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(2000);
      daemonServiceMiscRpcs.recordChainTip(2000);
      expect(capabilities.isUp('daemonSynced')).to.equal(true);
    });

    it('should not refresh the chain update time when the RPC call fails', async () => {
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(60_000);

      daemonServiceBlockchainRpcsStub.resolves({
        status: 'error',
        data: {
          message: 'Connection failed',
        },
      });

      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();

      expect(daemonServiceMiscRpcs.getElapsedSinceChainUpdateMs()).to.be.at.least(60_000);
    });

    it('should not refresh the chain update time when the RPC call throws', async () => {
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(60_000);

      daemonServiceBlockchainRpcsStub.rejects(new Error('Network error'));

      await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();

      expect(daemonServiceMiscRpcs.getElapsedSinceChainUpdateMs()).to.be.at.least(60_000);
    });
  });

  describe('recordChainTip tests', () => {
    beforeEach(() => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(null);
    });

    it('should set the height and refresh the chain update time', () => {
      daemonServiceMiscRpcs.recordChainTip(300_000);

      expect(daemonServiceMiscRpcs.getCurrentDaemonHeight()).to.eql(300_000);
      expect(daemonServiceMiscRpcs.getElapsedSinceChainUpdateMs()).to.be.below(1000);
    });

    it('should carry the header up with the tip so a pushed height reads as synced', () => {
      daemonServiceMiscRpcs.recordChainTip(300_000);

      expect(daemonServiceMiscRpcs.getCurrentDaemonHeader()).to.eql(300_000);
      expect(daemonServiceMiscRpcs.isDaemonSynced().data.synced).to.eql(true);
    });

    it('should let the tip move down on a reorg without lowering the header', () => {
      daemonServiceMiscRpcs.recordChainTip(300_000);
      daemonServiceMiscRpcs.recordChainTip(299_998);

      expect(daemonServiceMiscRpcs.getCurrentDaemonHeight()).to.eql(299_998);
      expect(daemonServiceMiscRpcs.getCurrentDaemonHeader()).to.eql(300_000);
    });

    it('should ignore a non integer height rather than corrupt the tip', () => {
      daemonServiceMiscRpcs.recordChainTip(300_000);
      daemonServiceMiscRpcs.recordChainTip(undefined);

      expect(daemonServiceMiscRpcs.getCurrentDaemonHeight()).to.eql(300_000);
    });
  });

  describe('isDaemonSynced staleness tests', () => {
    it('should not be aged out by a wall clock jump', () => {
      daemonServiceMiscRpcs.setCurrentDaemonHeight(249_192);
      daemonServiceMiscRpcs.setCurrentDaemonHeader(249_187);
      daemonServiceMiscRpcs.setLastChainUpdateAgeMs(0);

      const clock = sinon.useFakeTimers({ now: Date.now() + 3_600_000, toFake: ['Date'] });
      try {
        expect(daemonServiceMiscRpcs.isDaemonSynced().data.synced).to.eql(true);
      } finally {
        clock.restore();
      }
    });

    it('calls each height listener with the height a poll reads, and none for a poll that fails', async () => {
      const listener = sinon.stub();
      const stop = daemonServiceMiscRpcs.onDaemonHeight(listener);
      try {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 123_456, headers: 123_456 } });
        await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnceWithExactly(listener, 123_456);

        daemonServiceBlockchainRpcsStub.resolves({ status: 'error', data: { message: 'Connection failed' } });
        await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnce(listener);

        stop();
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 123_457, headers: 123_457 } });
        await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo();
        await new Promise((resolve) => { setImmediate(resolve); });
        sinon.assert.calledOnce(listener);
      } finally {
        stop();
        daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
      }
    });

    it('logs a height listener that fails and keeps polling', async () => {
      const logError = sinon.stub(log, 'error');
      const stop = daemonServiceMiscRpcs.onDaemonHeight(() => Promise.reject(new Error('listener failed')));
      try {
        daemonServiceBlockchainRpcsStub.resolves({ status: 'success', data: { blocks: 123_456, headers: 123_456 } });

        expect(await daemonServiceMiscRpcs.fluxDaemonBlockchainInfo()).to.equal(true);
        await new Promise((resolve) => { setImmediate(resolve); });

        sinon.assert.calledWithMatch(logError, sinon.match({ message: 'listener failed' }));
      } finally {
        stop();
        daemonServiceMiscRpcs.setCurrentDaemonHeight(0);
      }
    });
  });
});
