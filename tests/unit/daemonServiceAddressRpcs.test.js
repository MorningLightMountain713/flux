'use strict';

const sinon = require('sinon');
const { expect } = require('chai');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceAddressRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceAddressRpcs');
const routeTable = require('../../ZelBack/src/routeTableV1');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.fake((param) => param);
  return res;
};

describe('daemonServiceAddressRpcs tests', () => {
  describe('getAddressTxids tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return transactions\' ids for specified address(es)', async () => {
      daemonServiceUtilsStub.resolves('success');
      const params = { addresses: ['12QSasdfggYy4sditOpQzsee'], start: 1_670_654_443, end: 167_068_000 };
      const res = generateResponse();

      await daemonServiceAddressRpcs.getAddressTxids({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [params]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('is routed with the addresses required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getAddressTxids');
      expect(route.body).to.deep.equal({ addresses: 'json', start: 'integer?', end: 'integer?' });
    });
  });

  describe('getSingleAddresssTxids tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: 'answer' });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('asks the daemon about the address', async () => {
      expect(await daemonServiceAddressRpcs.getSingleAddresssTxids('t1abc', 100, 200)).to.deep.equal({ value: 'answer' });
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'], start: 100, end: 200 }]);
    });

    it('answers why there is no value when the daemon refuses', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { code: -5, message: 'Invalid address' } });

      expect(await daemonServiceAddressRpcs.getSingleAddresssTxids('t1abc', 100, 200)).to.deep.equal({ value: null, reason: { code: -5, message: 'Invalid address' } });
    });

    it('takes what its route is asked for', async () => {
      const res = { json: sinon.stub() };

      await daemonServiceAddressRpcs.getSingleAddresssTxidsAPI({ inputs: { address: 't1abc', start: 100, end: 200 } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'], start: 100, end: 200 }]);
      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'answer' });
    });

    it('asks for every height when none is given', async () => {
      await daemonServiceAddressRpcs.getSingleAddresssTxids('t1abc');

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddresstxids', [{ addresses: ['t1abc'] }]);
    });
  });

  describe('getAddressBalance tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getAddressBalance rpc', async () => {
      daemonServiceUtilsStub.resolves('success');
      const params = { addresses: ['12QSasdfggYy4sditOpQzsee'] };
      const res = generateResponse();

      await daemonServiceAddressRpcs.getAddressBalance({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [params]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('is routed with the addresses required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getAddressBalance');
      expect(route.body).to.deep.equal({ addresses: 'json' });
    });
  });

  describe('getSingleAddressBalance tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: 'answer' });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('asks the daemon about the address', async () => {
      expect(await daemonServiceAddressRpcs.getSingleAddressBalance('t1abc')).to.deep.equal({ value: 'answer' });
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [{ addresses: ['t1abc'] }]);
    });

    it('answers why there is no value when the daemon refuses', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { code: -5, message: 'Invalid address' } });

      expect(await daemonServiceAddressRpcs.getSingleAddressBalance('t1abc')).to.deep.equal({ value: null, reason: { code: -5, message: 'Invalid address' } });
    });

    it('takes what its route is asked for', async () => {
      const res = { json: sinon.stub() };

      await daemonServiceAddressRpcs.getSingleAddressBalanceAPI({ inputs: { address: 't1abc' } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressbalance', [{ addresses: ['t1abc'] }]);
      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'answer' });
    });
  });

  describe('getAddressDeltas tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getAddressDeltas rpc', async () => {
      daemonServiceUtilsStub.resolves('success');
      const params = { addresses: ['12QSasdfggYy4sditOpQzsee'], start: 1_670_654_443, end: 167_068_000, chaininfo: true };

      const expectedParams = {
        addresses: ['12QSasdfggYy4sditOpQzsee'],
        start: 1_670_654_443,
        end: 167_068_000,
        chainInfo: true,
      };
      const res = generateResponse();

      await daemonServiceAddressRpcs.getAddressDeltas({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressdeltas', [expectedParams]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('is routed with the addresses required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getAddressDeltas');
      expect(route.body).to.deep.equal({ addresses: 'json', start: 'integer?', end: 'integer?', chaininfo: 'boolean?' });
    });
  });

  describe('getSingleAddressDeltas tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should execute RPC if parameters are given, response passed', async () => {
      const req = { inputs: { address: '12QSasdfggYy4sditOpQzsee', start: 1_670_654_443, end: 167_068_000, chaininfo: true } };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.inputs.address],
        start: req.inputs.start,
        end: req.inputs.end,
        chainInfo: req.inputs.chaininfo,
      };

      const res = generateResponse();
      await daemonServiceAddressRpcs.getSingleAddressDeltas(req, res);

      sinon.assert.calledOnceWithExactly(res.json, 'success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressdeltas', [expectedParams]);
    });

    it('is routed with the address required', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getSingleAddressDeltas');
      expect(route.inputs).to.deep.equal({ address: 'string', start: 'integer?', end: 'integer?', chaininfo: 'boolean?' });
    });
  });

  describe('getAddressUtxos tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getAddressDeltas rpc', async () => {
      daemonServiceUtilsStub.resolves('success');
      const params = { addresses: ['12QSasdfggYy4sditOpQzsee'], chainInfo: true };
      const res = generateResponse();

      await daemonServiceAddressRpcs.getAddressUtxos({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [params]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('is routed with the addresses required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getAddressUtxos');
      expect(route.body).to.deep.equal({ addresses: 'json', chainInfo: 'boolean?' });
    });
  });

  describe('getSingleAddressUtxos tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall').resolves({ status: 'success', data: 'answer' });
    });

    afterEach(() => {
      sinon.restore();
    });

    it('asks the daemon about the address', async () => {
      expect(await daemonServiceAddressRpcs.getSingleAddressUtxos('t1abc', true)).to.deep.equal({ value: 'answer' });
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [{ addresses: ['t1abc'], chainInfo: true }]);
    });

    it('answers why there is no value when the daemon refuses', async () => {
      daemonServiceUtilsStub.resolves({ status: 'error', data: { code: -5, message: 'Invalid address' } });

      expect(await daemonServiceAddressRpcs.getSingleAddressUtxos('t1abc', true)).to.deep.equal({ value: null, reason: { code: -5, message: 'Invalid address' } });
    });

    it('takes what its route is asked for', async () => {
      const res = { json: sinon.stub() };

      await daemonServiceAddressRpcs.getSingleAddressUtxosAPI({ inputs: { address: 't1abc', chaininfo: true } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressutxos', [{ addresses: ['t1abc'], chainInfo: true }]);
      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'answer' });
    });
  });

  describe('getAddressMempool tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should call getAddressMempool rpc', async () => {
      daemonServiceUtilsStub.resolves('success');
      const params = { addresses: ['12QSasdfggYy4sditOpQzsee'] };
      const res = generateResponse();

      await daemonServiceAddressRpcs.getAddressMempool({ inputs: { body: params } }, res);

      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [params]);
      sinon.assert.calledOnceWithExactly(res.json, 'success');
    });

    it('is routed with the addresses required in its body', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getAddressMempool');
      expect(route.body).to.deep.equal({ addresses: 'json' });
    });
  });

  describe('getSingleAddressMempool tests', () => {
    let daemonServiceUtilsStub;

    beforeEach(() => {
      daemonServiceUtilsStub = sinon.stub(daemonServiceUtils, 'executeCall');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should execute RPC if parameters are given, response passed', async () => {
      const req = { inputs: { address: '12QSasdfggYy4sditOpQzsee' } };
      daemonServiceUtilsStub.returns('success');
      const expectedParams = {
        addresses: [req.inputs.address],
      };

      const res = generateResponse();
      await daemonServiceAddressRpcs.getSingleAddressMempool(req, res);

      sinon.assert.calledOnceWithExactly(res.json, 'success');
      sinon.assert.calledOnceWithExactly(daemonServiceUtilsStub, 'getaddressmempool', [expectedParams]);
    });

    it('is routed with the address required', () => {
      const route = routeTable.find((entry) => entry.handler === 'daemonService/daemonServiceAddressRpcs#getSingleAddressMempool');
      expect(route.inputs).to.deep.equal({ address: 'string' });
    });
  });
});
