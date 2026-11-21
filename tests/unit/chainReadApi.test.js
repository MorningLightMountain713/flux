'use strict';

const { expect } = require('chai');
const sinon = require('sinon');

const routeTable = require('../../ZelBack/src/routeTableV1');
const chainReadApi = require('../../ZelBack/src/services/chainReadApi');
const daemonServiceAddressRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceAddressRpcs');
const daemonStatus = require('../../ZelBack/src/services/daemonService/daemonStatus');
const dbHelper = require('../../ZelBack/src/services/dbHelper');

const generateResponse = () => {
  const res = { test: 'testing' };
  res.status = sinon.stub().returns(res);
  res.json = sinon.stub().returns(res);
  return res;
};

describe('chainReadApi tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  // The routes parse their inputs (lib/routeInputs): a request without an address,
  // from the path or the query, never reaches the handlers.
  it('routes every address read with the address required', () => {
    ['getAddressUtxos', 'getAddressTransactions', 'getAddressBalance'].forEach((handler) => {
      const route = routeTable.find((entry) => entry.handler === `chainReadApi#${handler}`);
      expect(route.inputs, handler).to.deep.equal({ address: 'string' });
    });
  });

  describe('getAddressUtxos tests', () => {
    let getSingleAddressUtxosStub;

    beforeEach(() => {
      getSingleAddressUtxosStub = sinon.stub(daemonServiceAddressRpcs, 'getSingleAddressUtxos');
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ height: 100, header: 100, synced: true });
    });

    it('should answer from the daemon address index', async () => {
      const res = generateResponse();
      getSingleAddressUtxosStub.resolves({ value: [{
        address: '1Z123', txid: 'tx1', outputIndex: 2, height: 90, satoshis: 500, script: 'aabb',
      }] });

      await chainReadApi.getAddressUtxos({ inputs: { address: '1Z123' } }, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: [{
          address: '1Z123',
          txid: 'tx1',
          vout: 2,
          height: 90,
          satoshis: 500,
          scriptPubKey: 'aabb',
          confirmations: 10,
        }],
      });
    });

    it('should recompute confirmations from the current height rather than forward the daemon value', async () => {
      const res = generateResponse();
      getSingleAddressUtxosStub.resolves({ value: [{
        address: '1Z123', txid: 'tx1', outputIndex: 0, height: 40, satoshis: 1, script: 'cc', confirmations: 99_999,
      }] });

      await chainReadApi.getAddressUtxos({ inputs: { address: '1Z123' } }, res);

      expect(res.json.firstCall.args[0].data[0].confirmations).to.equal(60);
    });

    it('answers the daemon\'s reason when it refuses', async () => {
      const res = generateResponse();
      getSingleAddressUtxosStub.resolves({ value: null, reason: { code: -5, message: 'Invalid address' } });

      await chainReadApi.getAddressUtxos({ inputs: { address: 'bad' } }, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'error', data: { code: -5, name: undefined, message: 'Invalid address' } });
    });
  });

  describe('getAddressTransactions tests', () => {
    let getSingleAddresssTxidsStub;

    beforeEach(() => {
      getSingleAddresssTxidsStub = sinon.stub(daemonServiceAddressRpcs, 'getSingleAddresssTxids');
    });

    it('should return txids newest first, wrapped as objects', async () => {
      const res = generateResponse();
      getSingleAddresssTxidsStub.resolves({ value: ['oldest', 'middle', 'newest'] });

      await chainReadApi.getAddressTransactions({ inputs: { address: '1Z123' } }, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: [{ txid: 'newest' }, { txid: 'middle' }, { txid: 'oldest' }],
      });
    });

    it('answers the daemon\'s reason when it refuses', async () => {
      const res = generateResponse();
      getSingleAddresssTxidsStub.resolves({ value: null, reason: { code: -5, message: 'Invalid address' } });

      await chainReadApi.getAddressTransactions({ inputs: { address: 'bad' } }, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'error', data: { code: -5, name: undefined, message: 'Invalid address' } });
    });
  });

  describe('getAddressBalance tests', () => {
    let getSingleAddressBalanceStub;

    beforeEach(() => {
      getSingleAddressBalanceStub = sinon.stub(daemonServiceAddressRpcs, 'getSingleAddressBalance');
    });

    it('should return the balance the daemon reports', async () => {
      const res = generateResponse();
      getSingleAddressBalanceStub.resolves({ value: { balance: 12_345 } });

      await chainReadApi.getAddressBalance({ inputs: { address: '1Z123' } }, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 12_345 });
    });

    it('answers the daemon\'s reason when it refuses', async () => {
      const res = generateResponse();
      getSingleAddressBalanceStub.resolves({ value: null, reason: { code: -5, message: 'Invalid address' } });

      await chainReadApi.getAddressBalance({ inputs: { address: 'bad' } }, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'error', data: { code: -5, name: undefined, message: 'Invalid address' } });
    });
  });

  describe('getScannedHeight tests', () => {
    let findOneInDatabaseStub;

    beforeEach(() => {
      findOneInDatabaseStub = sinon.stub(dbHelper, 'findOneInDatabase');
      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    });

    it('answers its route that scanning has not started, without logging an error', async () => {
      const res = generateResponse();
      findOneInDatabaseStub.returns(null);

      await chainReadApi.getScannedHeightAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'error',
        data: { code: undefined, name: undefined, message: 'Scanning not initiated' },
      });
    });

    it('answers its route with the cursor', async () => {
      const res = generateResponse();
      findOneInDatabaseStub.returns({ generalScannedHeight: 200_000 });

      await chainReadApi.getScannedHeightAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, {
        status: 'success',
        data: { generalScannedHeight: 200_000 },
      });
    });

    it('answers the cursor as a value', async () => {
      findOneInDatabaseStub.returns({ generalScannedHeight: 200_000 });

      expect(await chainReadApi.getScannedHeight()).to.eql({ value: { generalScannedHeight: 200_000 } });
    });
  });
});
