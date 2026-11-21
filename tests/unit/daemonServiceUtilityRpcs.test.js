'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceUtilityRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceUtilityRpcs');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => `Response: ${param}`);
  return res;
};

describe('daemonServiceUtilityRpcs tests', () => {
  describe('createMultiSig tests', () => {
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

      const result = await daemonServiceUtilityRpcs.createMultiSig(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { n: 12_345, keys: { key1: 'key1', key2: 'key2' } } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSig(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', [req.inputs.n, req.inputs.keys]);
    });

    it('should trigger rpc, no n param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { keys: { key1: 'key1', key2: 'key2' } } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSig(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', []);
    });

    it('should trigger rpc, no keys param, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { n: 12_345 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSig(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', []);
    });
  });

  describe('createMultiSigPost tests', () => {
    let daemonServiceUtilsStub;
    const execCallResult = 'RPC call executed';

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves(execCallResult);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call createMultiSig if no params are given', async () => {
      const params = {};
      const expectedCallParams = [];
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSigPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', expectedCallParams);
    });

    it('should call createMultiSig with all params', async () => {
      const params = { n: 12_345, keys: { key1: 'key1', key2: 'key2' } };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSigPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', [+params.n, params.keys]);
    });

    it('should call createMultiSig with no keys param', async () => {
      const params = { n: 12_345 };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSigPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', []);
    });

    it('should call rpc with no n param', async () => {
      const params = { keys: { key1: 'key1', key2: 'key2' } };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.createMultiSigPost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'createMultiSig', []);
    });
  });

  describe('estimateFee tests', () => {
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

      const result = await daemonServiceUtilityRpcs.estimateFee(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'estimateFee', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { nblocks: 12_345 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.estimateFee(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'estimateFee', [req.inputs.nblocks]);
    });
  });

  describe('estimatePriority tests', () => {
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

      const result = await daemonServiceUtilityRpcs.estimatePriority(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'estimatePriority', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { nblocks: 12_345 } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.estimatePriority(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'estimatePriority', [req.inputs.nblocks]);
    });
  });

  describe('validateAddress tests', () => {
    let daemonServiceUtilsStub;
    let verifyPrivilegeStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').returns({
        data: {
          test: 'test1',
          ismine: true,
          iswatchonly: true,
        },
      });
      verifyPrivilegeStub = sinon.stub(verificationHelper, 'verifyPrivilege');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call rpc, no response, all params in req', async () => {
      const req = { inputs: { fluxaddress: 'ACEFDABB1235AAC' } };
      const expectedResult = {
        data: {
          test: 'test1',
        },
      };
      const result = await daemonServiceUtilityRpcs.validateAddress(req);

      expect(result).to.eql(expectedResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'validateAddress', [req.inputs.fluxaddress]);
    });

    it('should call rpc, no response, no params in req', async () => {
      const req = { inputs: {} };
      const expectedResult = {
        data: {
          test: 'test1',
        },
      };
      const result = await daemonServiceUtilityRpcs.validateAddress(req);

      expect(result).to.eql(expectedResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'validateAddress', []);
    });

    it('should trigger rpc, all inputs given, response passed, user is not admin', async () => {
      verifyPrivilegeStub.returns(false);
      const req = { inputs: { fluxaddress: 'ACEFDABB1235AAC' } };
      const expectedResult = {
        data: {
          test: 'test1',
        },
      };
      const res = generateResponse();

      const result = await daemonServiceUtilityRpcs.validateAddress(req, res);

      expect(result).to.equal(`Response: ${expectedResult}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'validateAddress', [req.inputs.fluxaddress]);
    });

    it('should trigger rpc, all inputs given, response passed, user is admin', async () => {
      verifyPrivilegeStub.returns(true);
      const req = { inputs: { fluxaddress: 'ACEFDABB1235AAC' } };
      const expectedResult = {
        data: {
          test: 'test1',
          ismine: true,
          iswatchonly: true,
        },
      };
      const res = generateResponse();

      const result = await daemonServiceUtilityRpcs.validateAddress(req, res);

      expect(result).to.equal(`Response: ${expectedResult}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'validateAddress', [req.inputs.fluxaddress]);
    });
  });

  describe('verifyMessage tests', () => {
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

      const result = await daemonServiceUtilityRpcs.verifyMessage(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { fluxaddress: '112376589445679ACFED', signature: '76589445679ACFED', message: 'my test message' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessage(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', [req.inputs.fluxaddress, req.inputs.signature, req.inputs.message]);
    });

    it('should trigger rpc, inputs given, no fluxaddress param,, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { signature: '76589445679ACFED', message: 'my test message' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessage(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });

    it('should trigger rpc, inputs given, no signature param,, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { fluxaddress: '112376589445679ACFED', message: 'my test message' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessage(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });

    it('should trigger rpc, inputs given, no message param,, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { fluxaddress: '112376589445679ACFED', signature: '76589445679ACFED' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessage(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });
  });

  describe('zValidateAddress tests', () => {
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

      const result = await daemonServiceUtilityRpcs.zValidateAddress(req, res);

      expect(result).to.equal(`Response: ${expectedResponse}`);
      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'z_validateaddress', []);
    });

    it('should trigger rpc, inputs given, response passed', async () => {
      daemonServiceUtilsStub.returns('success');
      const req = { inputs: { zaddr: '12345' } };
      const expectedResponse = 'success';
      const res = generateResponse();

      await daemonServiceUtilityRpcs.zValidateAddress(req, res);

      sinon.assert.calledOnceWithExactly(res.json, expectedResponse);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'z_validateaddress', [req.inputs.zaddr]);
    });
  });

  describe('verifyMessagePost tests', () => {
    let daemonServiceUtilsStub;
    const execCallResult = 'RPC call executed';

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves(execCallResult);
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call verifyMessage if no params are given', async () => {
      const params = {};
      const expectedCallParams = [];
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessagePost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', expectedCallParams);
    });

    it('should call verifyMessage with all params', async () => {
      const params = { fluxaddress: '112376589445679ACFED', signature: '76589445679ACFED', message: 'my test message' };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessagePost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', [params.fluxaddress, params.signature, params.message]);
    });

    it('should call createMultiSig with no keys param', async () => {
      const params = { fluxaddress: '112376589445679ACFED', signature: '76589445679ACFED' };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessagePost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });

    it('should call rpc with no n param', async () => {
      const params = { fluxaddress: '112376589445679ACFED', message: 'my test message' };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessagePost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });

    it('should call rpc with no n param', async () => {
      const params = { signature: '76589445679ACFED', message: 'my test message' };
      const res = generateResponse();

      await daemonServiceUtilityRpcs.verifyMessagePost({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(res.json, execCallResult);
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'verifyMessage', []);
    });
  });
});
