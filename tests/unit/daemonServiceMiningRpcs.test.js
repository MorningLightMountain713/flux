'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const daemonServiceMiningRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiningRpcs');
const { Privilege } = require('../../ZelBack/src/services/utils/privileges');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceMiningRpcs tests', () => {
  describe('getBlockSubsidy tests', () => {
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

      const result = await daemonServiceMiningRpcs.getBlockSubsidy(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockSubsidy', []);
    });

    it('should trigger rpc, height given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { height: 12_345 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.getBlockSubsidy(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockSubsidy', [req.inputs.height]);
    });
  });

  describe('getBlockTemplate tests', () => {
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

      const result = await daemonServiceMiningRpcs.getBlockTemplate(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockTemplate', []);
    });

    it('should trigger rpc, jsonrequestobject given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const req = { inputs: { jsonrequestobject: jsonObject } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.getBlockTemplate(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getBlockTemplate', [jsonObject]);
    });
  });

  describe('getLocalSolPs tests', () => {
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

      const result = await daemonServiceMiningRpcs.getLocalSolPs();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getLocalSolPs');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceMiningRpcs.getLocalSolPs(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getLocalSolPs');
    });
  });

  describe('getMiningInfo tests', () => {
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

      const result = await daemonServiceMiningRpcs.getMiningInfo();

      expect(result).to.equal(expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMiningInfo');
    });

    it('should trigger rpc, response passed', async () => {
      daemonServiceUtilsStub.returns('success');

      const res = generateResponse();
      const expectedResponse = 'success';

      const result = await daemonServiceMiningRpcs.getMiningInfo(undefined, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getMiningInfo');
    });
  });

  describe('getNetworkHashPs tests', () => {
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

      const result = await daemonServiceMiningRpcs.getNetworkHashPs(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getNetworkHashPs', [120, -1]);
    });

    it('should trigger rpc, height given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { blocks: 5, height: 12_345 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.getNetworkHashPs(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getNetworkHashPs', [req.inputs.blocks, req.inputs.height]);
    });
  });

  describe('getNetworkSolPs tests', () => {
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

      const result = await daemonServiceMiningRpcs.getNetworkSolPs(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getNetworkSolPs', [120, -1]);
    });

    it('should trigger rpc, height given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { blocks: 5, height: 12_345 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.getNetworkSolPs(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getNetworkSolPs', [req.inputs.blocks, req.inputs.height]);
    });
  });

  describe('prioritiseTransaction tests', () => {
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
      const req = { inputs: { txid: 'ABC212345F09848', prioritydelta: 45, feedelta: 5 } };
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('asks for the node operator or the flux team, not any user', async () => {
      verifyPrivilegeStub.returns(false);
      const req = { params: { txid: 'ABC212345F09848', prioritydelta: '45', feedelta: '5' } };

      await daemonServiceMiningRpcs.prioritiseTransaction(req, generateResponse());

      expect(verifyPrivilegeStub.firstCall.args[0]).to.equal(Privilege.NODE_OPERATOR_OR_FLUX_TEAM);
    });

    it('should trigger rpc with dns parameter when no txid is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { prioritydelta: 45, feedelta: 5 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [],
      );
    });

    it('should trigger rpc with dns parameter when no feedelta is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: 'ABC212345F09848', prioritydelta: 45 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [],
      );
    });

    it('should trigger rpc without parameters if no prioritydelta is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: 'ABC212345F09848', feedelta: 5 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [],
      );
    });

    it('should trigger rpc, even without params', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'prioritiseTransaction', []);
    });

    it('should trigger rpc, all inputs given,  response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { txid: 'ABC212345F09848', prioritydelta: 45, feedelta: 5 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceMiningRpcs.prioritiseTransaction(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'prioritiseTransaction',
        [req.inputs.txid, req.inputs.prioritydelta, req.inputs.feedelta],
      );
    });
  });

  describe('submitBlock tests', () => {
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
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const req = { inputs: { hexdata: '0x1209378487347821378712384782561656451604567670acdef', jsonparametersobject: jsonObject } };
      const expectedResponse = {
        data: {
          code: 401,
          message: 'Unauthorized. Access denied.',
          name: 'Unauthorized',
        },
        status: 'error',
      };
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlock(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.notCalled(daemonServiceUtilsStub);
    });

    it('should trigger rpc with hexdata parameter when no jsonObject is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { hexdata: '0x1209378487347821378712384782561656451604567670acdef' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlock(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'submitBlock',
        [req.inputs.hexdata],
      );
    });

    it('should trigger rpc without parameters if no hexdata is passed, response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const req = { inputs: { jsonparametersobject: jsonObject } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlock(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'submitBlock',
        [],
      );
    });

    it('should trigger rpc, even without params', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: {} };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlock(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'submitBlock', []);
    });

    it('should trigger rpc, all inputs given,  response passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.returns('success');
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const req = { inputs: { hexdata: '0x1209378487347821378712384782561656451604567670acdef', jsonparametersobject: jsonObject } };
      const expectedResponse = 'success';
      const res = generateResponse();

      const result = await daemonServiceMiningRpcs.submitBlock(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(
        daemonServiceUtilsStub,
        'submitBlock',
        [req.inputs.hexdata, jsonObject],
      );
    });
  });

  describe('submitBlockPost tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call submitBlock rpc', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.resolves('success');
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const params = { hexdata: '0x1209378487347821378712384782561656451604567670acdef', jsonparametersobject: jsonObject };
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlockPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'submitBlock', [params.hexdata, jsonObject]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should call submitBlock rpc no jsonparametersobject passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.resolves('success');
      const params = { hexdata: '0x1209378487347821378712384782561656451604567670acdef' };
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlockPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'submitBlock', [params.hexdata]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should call submitBlock rpc no hexdata passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.resolves('success');
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const params = { jsonparametersobject: jsonObject };
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlockPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'submitBlock', []);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should call submitBlock rpc no params passed', async () => {
      verifyPrivilegeStub.returns(true);
      daemonServiceUtilsStub.resolves('success');
      const params = {};
      const res = generateResponse();

      await daemonServiceMiningRpcs.submitBlockPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'submitBlock', []);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('should return error if user is unauthorized', async () => {
      verifyPrivilegeStub.returns(false);
      const jsonObject = {
        param1: 'val1',
        param2: 'val2',
      };
      const params = { hexdata: '0x1209378487347821378712384782561656451604567670acdef', jsonparametersobject: jsonObject };
      const res = generateResponse();
      const expectedResponse = {
        status: 'error',
        data: {
          code: 401,
          name: 'Unauthorized',
          message: 'Unauthorized. Access denied.',
        },
      };
      await daemonServiceMiningRpcs.submitBlockPost({ inputs: { body: params } }, res);

      sinon.assert.notCalled(daemonServiceUtilsStub);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
    });
  });
});
