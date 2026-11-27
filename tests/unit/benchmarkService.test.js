'use strict';

const chai = require('chai');
const sinon = require('sinon');


const fluxRpc = require('../../ZelBack/src/services/utils/fluxRpc');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const fs = require('node:fs/promises');

const { expect } = chai;
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const benchmarkService = require('../../ZelBack/src/services/benchmarkService');
const routeTable = require('../../ZelBack/src/routeTableV1');

describe('benchmarkService tests', () => {
  // fluxbench refuses a call it has no room for at once, and makes room within a second.
  describe('decryptRSAMessage while fluxbench is busy', () => {
    const request = JSON.stringify({ appName: 'testapp', fluxID: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC', message: 'k', blockHeight: 1 });
    const busy = () => new Error('Work queue depth exceeded');
    let run;
    let clock;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      run = sinon.stub(fluxRpc.FluxRpc.prototype, 'run');
      clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
    });

    afterEach(() => {
      clock.restore();
      sinon.restore();
    });

    it('asks again a second after each busy refusal, and returns the answer once there is room', async () => {
      run.onCall(0).rejects(busy());
      run.onCall(1).rejects(busy());
      run.onCall(2).resolves('unwrapped');

      const reply = benchmarkService.decryptRSAMessage(request);
      await clock.tickAsync(999);
      expect(run.callCount, 'asked again before a second had passed').to.equal(1);
      await clock.tickAsync(1001);

      expect(await reply).to.deep.include({ status: 'success', data: 'unwrapped' });
      expect(run.callCount).to.equal(3);
    });

    it('fails naming the refusals after the fourth busy refusal', async () => {
      run.rejects(busy());

      const reply = benchmarkService.decryptRSAMessage(request).catch((error) => error);
      await clock.tickAsync(3000);

      expect((await reply).message).to.equal('fluxbench refused a key unwrap as busy 4 times');
      expect(run.callCount).to.equal(4);
    });

    it('returns any other failure at once', async () => {
      run.rejects(new Error('No such key'));

      const reply = await benchmarkService.decryptRSAMessage(request);

      expect(reply.status).to.equal('error');
      expect(run.callCount).to.equal(1);
    });
  });

  describe('executeCall tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called properly with no parameters', async () => {
      const executeCallResult = await benchmarkService.executeCall('getstatus');
      expect(executeCallResult).to.be.an('object');
      expect(executeCallResult.status).to.equal('success');
      expect(executeCallResult.data).to.equal('called');
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'getstatus', { params: [] });
    });

    it('should return a sucessful response if called properly with parameters', async () => {
      const params = ['test', 10, '192.168.0.0'];

      const executeCallResult = await benchmarkService.executeCall('getstatus', params);

      expect(executeCallResult).to.be.an('object');
      expect(executeCallResult.status).to.equal('success');
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'getstatus', { params });
    });

    it('should throw error if called function does not exist', async () => {
      benchmarkStub.rejects(new Error('Invalid Method: testing123'));

      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: undefined,
          message: 'Invalid Method: testing123',
          name: 'Error',
        },
      };
      const executeCallRes = await benchmarkService.executeCall('testing123');

      expect(executeCallRes).to.eql(expectedErrorMessage);
    });

    it('should throw error if parameter is not an iterable', async () => {
      benchmarkStub.rejects(new Error('Params must be an Array'));

      const params = {
        test: 'test1',
        test2: 'test3',
      };
      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: undefined,
          name: 'Error',
          message: 'Params must be an Array',
        },
      };
      const executeCallRes = await benchmarkService.executeCall('getstatus', params);

      expect(executeCallRes).to.eql(expectedErrorMessage);
    });
  });

  describe('transport methods', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should request the transport public key as a url-encoded query string', async () => {
      await benchmarkService.transportPublicKey({ appName: 'my app', fluxID: '1abc/def' });

      sinon.assert.calledOnceWithExactly(benchmarkStub, 'transportpublickey', {
        params: ['appName=my%20app&fluxID=1abc%2Fdef'],
      });
    });

    it('should send the transport decap payload as a single stringified param', async () => {
      const payload = {
        appName: 'myapp', fluxID: '1xyz', encapsulatedKey: 'ek',
      };

      await benchmarkService.transportDecap(payload);

      sinon.assert.calledOnceWithExactly(benchmarkStub, 'transportdecap', {
        params: [JSON.stringify(payload)],
      });
    });
  });

  describe('attestation methods', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should send the attest payload as a single stringified param', async () => {
      const payload = { message: 'FLUX_ARCANE_ATTEST_v1deadbeef' };

      await benchmarkService.attest(payload);

      sinon.assert.calledOnceWithExactly(benchmarkStub, 'attest', {
        params: [JSON.stringify(payload)],
      });
    });
  });

  describe('getStatus tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      expect(await benchmarkService.getStatus()).to.deep.equal({ value: 'called' });
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('answers why there is no value when the call fails', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));

      expect(await benchmarkService.getStatus()).to.deep.equal({
        value: null, reason: { code: 'EDOWN', name: 'Error', message: 'benchmark down' },
      });
    });

    it('answers its route with the value as data', async () => {
      const res = { json: sinon.stub() };

      await benchmarkService.getStatusAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'called' });
    });

    it('answers its route with the reason as an error', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));
      const res = { json: sinon.stub() };

      await benchmarkService.getStatusAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'error', data: { code: 'EDOWN', name: 'Error', message: 'benchmark down' } });
    });
  });

  describe('restartNodeBenchmarks tests', () => {
    let benchmarkStub;
    let verificationHelperStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    // No need to test specific privilege - function has been tested in verification helper
    it('should return a sucessful response if called without parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };

      const restartNodeBenchmarksResult = await benchmarkService.restartNodeBenchmarks(req);

      expect(restartNodeBenchmarksResult).to.be.an('object');
      expect(restartNodeBenchmarksResult.status).to.equal('success');
      expect(restartNodeBenchmarksResult.data).to.equal('called');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });

    it('should return a sucessful response if called with parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.restartNodeBenchmarks(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    });

    it('should return an access denied response if called without parameters by an unauthorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uV',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBx=',
          },
        },
      };
      const restartNodeBenchmarksResult = await benchmarkService.restartNodeBenchmarks(req);

      expect(restartNodeBenchmarksResult).to.be.an('object');
      expect(restartNodeBenchmarksResult.status).to.equal('error');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe('signFluxTransaction tests', () => {
    let benchmarkStub;
    let verificationHelperStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        inputs: {
          hexstring: '0x0123ABCDF',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.signFluxTransaction(req, mockResponse);

      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'signzelnodetransaction', { params: [req.inputs.hexstring] });
    });

    it('should return a sucessful response if called with parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uZ',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNx7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        inputs: {
          hexstring: '0x0123ABCDF',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.signFluxTransaction(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'signzelnodetransaction', { params: [req.inputs.hexstring] });
    });

    it('should return an access denied response if called without parameters by an unauthorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
        inputs: {
          hexstring: '0x0123ABCDF',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: 401,
          name: 'Unauthorized',
          message: 'Unauthorized. Access denied.',
        },
      };

      await benchmarkService.signFluxTransaction(req, mockResponse);

      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedErrorMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe('signFluxTransactionPost tests', () => {
    let benchmarkStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('is routed with an optional hexstring in its body', () => {
      const routes = routeTable.filter((entry) => entry.handler === 'benchmarkService#signFluxTransactionPost');
      expect(routes.map((route) => route.body)).to.deep.equal([{ hexstring: 'string?' }, { hexstring: 'string?' }]);
    });

    it('should sign the posted transaction for an authorized party', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = { headers: {}, inputs: { body: { hexstring: '0x0123ABCDF' } } };
      const res = { json: sinon.stub() };

      await benchmarkService.signFluxTransactionPost(req, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'called' });
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'signzelnodetransaction', { params: ['0x0123ABCDF'] });
    });

    it('should refuse an unauthorized party without asking the benchmark', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = { headers: {}, inputs: { body: { hexstring: '0x0123ABCDF' } } };
      const res = { json: sinon.stub() };

      await benchmarkService.signFluxTransactionPost(req, res);

      sinon.assert.calledOnceWithMatch(res.json, { status: 'error', data: { code: 401 } });
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe('help tests', () => {
    let benchmarkStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called with response', async () => {
      const req = {
        inputs: {
          command: 'testing',
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.help(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'help', { params: [req.inputs.command] });
    });

    it('should return a sucessful response if called without a command', async () => {
      const req = { inputs: {} };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.help(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(benchmarkStub, 'help', { params: [''] });
    });
  });

  describe('stop tests', () => {
    let benchmarkStub;
    let verificationHelperStub;

    beforeEach(async () => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should return a sucessful response if called without parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };

      const signFluxTransactionResult = await benchmarkService.stop(req);

      expect(signFluxTransactionResult).to.be.an('object');
      expect(signFluxTransactionResult.status).to.equal('success');
      expect(signFluxTransactionResult.data).to.equal('called');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('should return a sucessful response if called with parameters by an authorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(true);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uZ',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNx7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };
      const generateResponse = () => {
        const res = { test: 'testing' };
        res.status = sinon.stub().returns(res);
        res.json = sinon.stub().returns(res);
        return res;
      };
      const mockResponse = generateResponse();
      const expectedSuccessMessage = { status: 'success', data: 'called' };

      await benchmarkService.stop(req, mockResponse);

      sinon.assert.calledOnce(benchmarkStub);
      sinon.assert.calledOnceWithExactly(mockResponse.json, expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
    });

    it('should return an access denied response if called without parameters by an unauthorized party', async () => {
      verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege').returns(false);
      const req = {
        headers: {
          zelidauth: {
            zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
            loginPhrase: '16125160820394ddsh5skgwv0ipodku92y0jbwvpyj17bh68lzrjlxq9',
            signature: 'IH9d68fk/dYQtuMlNN7ioc52MJ6ryRT0IYss6h/KCwVWGcbVNFoI8Jh6hIklRq+w2itV/6vs/xzCWp4TUdSWDBc=',
          },
        },
      };
      const signFluxTransactionResult = await benchmarkService.stop(req);

      expect(signFluxTransactionResult).to.be.an('object');
      expect(signFluxTransactionResult.status).to.equal('error');
      sinon.assert.calledOnceWithExactly(verificationHelperStub, Privilege.NODE_OPERATOR, authOf(req));
      sinon.assert.notCalled(benchmarkStub);
    });
  });

  describe('getBenchmarks tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      expect(await benchmarkService.getBenchmarks()).to.deep.equal({ value: 'called' });
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('answers why there is no value when the call fails', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));

      expect(await benchmarkService.getBenchmarks()).to.deep.equal({
        value: null, reason: { code: 'EDOWN', name: 'Error', message: 'benchmark down' },
      });
    });

    it('answers its route with the value as data', async () => {
      const res = { json: sinon.stub() };

      await benchmarkService.getBenchmarksAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'called' });
    });

    it('answers its route with the reason as an error', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));
      const res = { json: sinon.stub() };

      await benchmarkService.getBenchmarksAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'error', data: { code: 'EDOWN', name: 'Error', message: 'benchmark down' } });
    });
  });

  describe('getInfo tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      expect(await benchmarkService.getInfo()).to.deep.equal({ value: 'called' });
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('answers why there is no value when the call fails', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));

      expect(await benchmarkService.getInfo()).to.deep.equal({
        value: null, reason: { code: 'EDOWN', name: 'Error', message: 'benchmark down' },
      });
    });

    it('answers its route with the value as data', async () => {
      const res = { json: sinon.stub() };

      await benchmarkService.getInfoAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'success', data: 'called' });
    });

    it('answers its route with the reason as an error', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));
      const res = { json: sinon.stub() };

      await benchmarkService.getInfoAPI({}, res);

      sinon.assert.calledOnceWithExactly(res.json, { status: 'error', data: { code: 'EDOWN', name: 'Error', message: 'benchmark down' } });
    });
  });

  describe('getPublicIp tests', () => {
    let benchmarkStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      benchmarkStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run').resolves('called');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('answers the daemon\'s value', async () => {
      expect(await benchmarkService.getPublicIp()).to.deep.equal({ value: 'called' });
      sinon.assert.calledOnce(benchmarkStub);
    });

    it('answers why there is no value when the call fails', async () => {
      benchmarkStub.rejects(Object.assign(new Error('benchmark down'), { code: 'EDOWN' }));

      expect(await benchmarkService.getPublicIp()).to.deep.equal({
        value: null, reason: { code: 'EDOWN', name: 'Error', message: 'benchmark down' },
      });
    });
  });

  describe('nodeAuthEncrypt tests', () => {
    let runStub;

    beforeEach(() => {
      sinon.stub(fs, 'stat').resolves(true);
      runStub = sinon.stub(fluxRpc.FluxRpc.prototype, 'run');
    });

    afterEach(() => {
      sinon.restore();
    });

    it('should ask encryptmessage under the node-auth identity and answer the ciphertext', async () => {
      runStub.resolves('{"message":"rEiRvMwsSgr1k8Fe/CFsHw==","status":"ok"}');

      const result = await benchmarkService.nodeAuthEncrypt('x');

      expect(result).to.equal('rEiRvMwsSgr1k8Fe/CFsHw==');
      sinon.assert.calledOnce(runStub);
      const [rpc, { params }] = runStub.firstCall.args;
      expect(rpc).to.equal('encryptmessage');
      expect(JSON.parse(params[0])).to.eql({
        fluxID: 'ARCANEOS_NODE_AUTH', appName: 'ARCANEOS_SYSTEM', message: 'x', blockHeight: 0,
      });
    });

    it('should answer the ciphertext when the client has already parsed the result', async () => {
      runStub.resolves({ message: 'abc=', status: 'ok' });

      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal('abc=');
    });

    it('should answer null when fluxbench refuses the identity', async () => {
      runStub.rejects(new Error('System not Secure'));

      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
    });

    it('should answer null for a result that is not ok or carries no ciphertext', async () => {
      runStub.onCall(0).resolves('{"message":"abc=","status":"error"}');
      runStub.onCall(1).resolves('{"status":"ok"}');
      runStub.onCall(2).resolves('not json');

      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
      expect(await benchmarkService.nodeAuthEncrypt('x')).to.equal(null);
    });
  });
});
