'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');
const routeTable = require('../../ZelBack/src/routeTableV1');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceBlockchainRpcs tests', () => {
  describe('getBestBlockHash tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBestBlockHash();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBestBlockHash');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBestBlockHash(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBestBlockHash');
    });
  });

  describe('getBlock tests', () => {
    const blockHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc with no identifier and the default verbosity', async () => {
      daemonServiceUtilsStub.returns('success');

      const result = await daemonServiceBlockchainRpcs.getBlock();

      expect(result).to.equal('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [undefined, 2]);
    });

    it('should pass the verbosity it was given', async () => {
      daemonServiceUtilsStub.returns('success');

      const result = await daemonServiceBlockchainRpcs.getBlock({ hashheight: 'testing', verbosity: 1 });

      expect(result).to.equal('success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', ['testing', 1]);
    });

    it('should keep an explicit verbosity of 0 rather than defaulting it', async () => {
      daemonServiceUtilsStub.returns('success');

      await daemonServiceBlockchainRpcs.getBlock({ hashheight: blockHash, verbosity: 0 });

      // 0 is the serialized block, and it is the one verbosity a truthiness test
      // cannot tell apart from having been left out.
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [blockHash, 0]);
    });

    it('should ask for a height as the string the daemon takes', async () => {
      daemonServiceUtilsStub.returns('success');

      await daemonServiceBlockchainRpcs.getBlock({ hashheight: 1998, verbosity: 1 });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', ['1998', 1]);
    });
  });

  describe('lookupBlockTime tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the block\'s time, asking for the block by height', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: { time: 1_750_000_000 } });

      expect(await daemonServiceBlockchainRpcs.lookupBlockTime(1998)).to.equal(1_750_000_000);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', ['1998', 1]);
    });

    it('answers null when the daemon cannot say', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { message: 'Block height out of range' } });
      expect(await daemonServiceBlockchainRpcs.lookupBlockTime(1998)).to.equal(null);

      daemonServiceUtilsStub.resolves({ status: 'success', data: {} });
      expect(await daemonServiceBlockchainRpcs.lookupBlockTime(1998)).to.equal(null);
    });
  });

  describe('getBlockApi tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    // The route parses its inputs (lib/routeInputs): an absent hashheight, or a
    // verbosity that is not a whole number, never reaches the handler.
    it('is routed with hashheight required and verbosity an optional integer', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceBlockchainRpcs#getBlockApi');
      expect(route.inputs).to.deep.equal({ hashheight: 'string', verbosity: 'integer?' });
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hashheight: 'testing' } };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockApi(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', ['testing', 2]);
    });

    it('should trigger rpc, inputs given, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hashheight: 'testing', verbosity: 1 } };
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockApi(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [req.inputs.hashheight, req.inputs.verbosity]);
    });

    it('should trigger rpc, inputs given, no verbosity provided, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hashheight: 'testing' } };
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockApi(req);

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', [req.inputs.hashheight, 2]);
    });

    it('should not default a verbosity of 0', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hashheight: '1998', verbosity: 0 } };

      await daemonServiceBlockchainRpcs.getBlockApi(req);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlock', ['1998', 0]);
    });
  });

  describe('getBlockchainInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: 7 });

      expect(await daemonServiceBlockchainRpcs.getBlockchainInfo()).to.deep.equal({ value: 7 });
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockchainInfo');
    });

    it('answers why there is no value when the daemon refuses', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { code: -28, message: 'Loading block index' } });

      expect(await daemonServiceBlockchainRpcs.getBlockchainInfo()).to.deep.equal({ value: null, reason: { code: -28, message: 'Loading block index' } });
    });

    it('answers GET /daemon/getblockchaininfo with the daemon\'s message', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: 7 });
      const res = { json: sinon.stub() };

      await daemonServiceBlockchainRpcs.getBlockchainInfoAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 7 });
    });
  });

  describe('getBlockCount tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: 7 });

      expect(await daemonServiceBlockchainRpcs.getBlockCount()).to.deep.equal({ value: 7 });
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockCount');
    });

    it('answers why there is no value when the daemon refuses', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { code: -28, message: 'Loading block index' } });

      expect(await daemonServiceBlockchainRpcs.getBlockCount()).to.deep.equal({ value: null, reason: { code: -28, message: 'Loading block index' } });
    });

    it('answers GET /daemon/getblockcount with the daemon\'s message', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: 7 });
      const res = { json: sinon.stub() };

      await daemonServiceBlockchainRpcs.getBlockCountAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 7 });
    });
  });

  describe('getBlockHash tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockHash(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHash', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { index: 1234 } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHash(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHash', [req.inputs.index]);
    });
  });

  describe('getBlockDeltas tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockDeltas(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockdeltas', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hash: '1234' } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockDeltas(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockdeltas', [req.inputs.hash]);
    });
  });

  describe('getBlockHashes tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockHashes(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { high: 99, low: 1, noOrphans: true, logicalTimes: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHashes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [req.inputs.high, req.inputs.low, { noOrphans: true, logicalTimes: false }]);
    });

    it('should trigger rpc, inputs given, no logicalTimes param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { high: 99, low: 1, noOrphans: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHashes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [req.inputs.high, req.inputs.low, { noOrphans: false }]);
    });

    it('should trigger rpc, inputs given, no noOrphans param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { high: 99, low: 1, logicalTimes: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHashes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [req.inputs.high, req.inputs.low, { logicalTimes: false }]);
    });

    it('should trigger rpc, inputs given, no low param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { high: 99, noOrphans: true, logicalTimes: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHashes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [req.inputs.high, { noOrphans: true, logicalTimes: false }]);
    });

    it('should trigger rpc, inputs given, no high param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { low: 1, noOrphans: true, logicalTimes: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHashes(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [req.inputs.low, { noOrphans: true, logicalTimes: false }]);
    });
  });

  describe('getBlockHashesPost tests', () => {
    let daemonServiceUtilsStub;
    const execCallResult = 'RPC call executed';

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves(execCallResult);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is routed with high and low required integers and options an optional object', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceBlockchainRpcs#getBlockHashesPost');
      expect(route.body).to.deep.equal({ high: 'integer', low: 'integer', options: 'object?' });
    });

    it('should call getblockhashes with all params', async () => {
      const params = { high: 99, low: 1, options: { noOrphans: true, logicalTimes: false } };
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getBlockHashesPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [params.high, params.low, params.options]);
    });

    it('should call with no options', async () => {
      const params = { high: 99, low: 1 };
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getBlockHashesPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getblockhashes', [params.high, params.low]);
    });
  });

  describe('getBlockHeader tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hash: '180457923ACDF99', verbose: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', [req.inputs.hash, req.inputs.verbose]);
    });

    it('should trigger rpc, inputs given, no hash param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { verbose: true } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', []);
    });

    it('should trigger rpc, inputs given, no verbose param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hash: '180457923ACDF99' } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getBlockHeader(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockHeader', [req.inputs.hash, true]);
    });
  });

  describe('getChainTips tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: 7 });

      expect(await daemonServiceBlockchainRpcs.getChainTips()).to.deep.equal({ value: 7 });
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getChainTips', []);
    });

    it('answers why there is no value when the daemon refuses', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { code: -28, message: 'Loading block index' } });

      expect(await daemonServiceBlockchainRpcs.getChainTips()).to.deep.equal({ value: null, reason: { code: -28, message: 'Loading block index' } });
    });

    it('answers GET /daemon/getchaintips with the daemon\'s message', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: 7 });
      const res = { json: sinon.stub() };

      await daemonServiceBlockchainRpcs.getChainTipsAPI({ inputs: {} }, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 7 });
    });

    it('asks from a height when given one', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: [] });

      await daemonServiceBlockchainRpcs.getChainTips(55_555);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getChainTips', [55_555]);
    });

    it('takes the height its route is asked from', async () => {
      daemonServiceUtilsStub.resolves({ status: 'success', data: [] });

      await daemonServiceBlockchainRpcs.getChainTipsAPI({ inputs: { minheight: 55_555 } }, { json: sinon.stub() });

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getChainTips', [55_555]);
    });
  });

  describe('getDifficulty tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getDifficulty();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getDifficulty');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getDifficulty(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getDifficulty');
    });
  });

  describe('getMempoolInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getMempoolInfo();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMempoolInfo');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getMempoolInfo(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMempoolInfo');
    });
  });

  describe('getRawMemPool tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc,no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getRawMemPool(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getRawMemPool', [false]);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { verbose: true } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getRawMemPool(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getRawMemPool', [req.inputs.verbose]);
    });
  });

  describe('getTxOut tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getTxOut(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: '123490856ACFE', n: 3, includemempool: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', [req.inputs.txid, req.inputs.n, req.inputs.includemempool]);
    });

    it('should trigger rpc, inputs given, no includemempool param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: '123490856ACFE', n: 3 } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', [req.inputs.txid, req.inputs.n, true]);
    });

    it('should trigger rpc, inputs given, no n parameter, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: '123490856ACFE', includemempool: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', []);
    });

    it('should trigger rpc, inputs given, no txid, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { n: 3, includemempool: false } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOut(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOut', []);
    });
  });

  describe('getTxOutProof tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txids: '123490856ACFE, AA3490856ACFE, BB3490856ACFE', blockhash: '809123477801234178902343' } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', [req.inputs.txids.split(','), req.inputs.blockhash]);
    });

    it('should trigger rpc, inputs given, no blockhash param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txids: '123490856ACFE, AA3490856ACFE, BB3490856ACFE' } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', [req.inputs.txids.split(',')]);
    });

    it('should trigger rpc, inputs given, no txids parameter, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { blockhash: '809123477801234178902343' } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.getTxOutProof(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutProof', []);
    });
  });

  describe('getTxOutSetInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getTxOutSetInfo();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutSetInfo');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.getTxOutSetInfo(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getTxOutSetInfo');
    });
  });

  describe('verifyChain tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should throw error if user is unauthorized, response passed', async () => {
      verifyPrivilegeStub.returns(false);
      const req = { inputs: { checklevel: 1, numblocks: 233 } };
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.verifyChain(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc with dns parameter when no numblocks is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { checklevel: 1 } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.verifyChain(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyChain', [req.inputs.checklevel, 288]);
    });

    it('should trigger rpc without parameters if no checklevel is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { numblocks: 233 } };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.verifyChain(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyChain', [3, req.inputs.numblocks]);
    });

    it('should trigger rpc, even without params', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const expectedResponse = 'success';

      const res = generateResponse();
      await daemonServiceBlockchainRpcs.verifyChain(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyChain', [3, 288]);
    });

    it('should trigger rpc, all inputs given, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { checklevel: 1, numblocks: 233 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceBlockchainRpcs.verifyChain(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyChain', [req.inputs.checklevel, req.inputs.numblocks]);
    });
  });

  describe('verifyTxOutProof tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should trigger rpc, no params, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceBlockchainRpcs.verifyTxOutProof(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyTxOutProof', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { proof: '123089123781237890ACFDE' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceBlockchainRpcs.verifyTxOutProof(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyTxOutProof', [req.inputs.proof]);
    });
  });

  describe('getSpentInfo tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is routed with txid and index required', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceBlockchainRpcs#getSpentInfo');
      expect(route.inputs).to.deep.equal({ txid: 'string', index: 'integer' });
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: '123089123781237890ACFDE', index: 3 } };
      const expectedResponse = 'success';
      const res = generateResponse();
      const expectedParameters = [{ txid: '123089123781237890ACFDE', index: 3 }];

      const result = await daemonServiceBlockchainRpcs.getSpentInfo(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', expectedParameters);
    });
  });

  describe('getSpentInfoPost tests', () => {
    let daemonServiceUtilsStub;
    const execCallResult = 'RPC call executed';

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves(execCallResult);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is routed with txid and index required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceBlockchainRpcs#getSpentInfoPost');
      expect(route.body).to.deep.equal({ txid: 'string', index: 'integer' });
    });

    it('should call getspentinfo with all params', async () => {
      const params = { txid: '123089123781237890ACFDE', index: 3 };
      const res = generateResponse();

      await daemonServiceBlockchainRpcs.getSpentInfoPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getspentinfo', [{ txid: '123089123781237890ACFDE', index: 3 }]);
    });
  });
});
