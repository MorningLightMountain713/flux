'use strict';

const chai = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const jobRegistry = require('../../ZelBack/src/services/utils/jobRegistry');
const routeTable = require('../../ZelBack/src/routeTableV1');

const { expect } = chai;

describe('operationsController tests', () => {
  let verifyPrivilegeStub;
  let getLocalSocketAddressStub;

  function build(opts = {}) {
    verifyPrivilegeStub = sinon.stub().resolves(true);
    // This node's own address, which the status URL is built against. Stubbed
    // rather than reached for: unstubbed it asks the benchmark daemon.
    getLocalSocketAddressStub = sinon.stub().resolves(
      'address' in opts ? opts.address : '185.209.30.228:16127',
    );
    return proxyquire('../../ZelBack/src/services/appManagement/operationsController', {
      '../verificationHelper': { verifyPrivilege: verifyPrivilegeStub },
      '../fluxNetworkHelper': { getLocalSocketAddress: getLocalSocketAddressStub },
    });
  }

  function mkRes() {
    const res = {};
    res.status = sinon.stub().returns(res);
    res.json = sinon.stub().returns(res);
    res.setHeader = sinon.stub().returns(res);
    return res;
  }

  function mkReq(overrides = {}) {
    return {
      headers: { zelidauth: { zelid: 'F1' } },
      inputs: {},
      ...overrides,
    };
  }

  afterEach(() => {
    sinon.restore();
    jobRegistry.reset();
  });

  describe('accepting work', () => {
    it('answers 202 with the handle in both the headers and the body', async () => {
      const controller = build();
      const res = mkRes();

      await controller.accepted(res, { jobId: 'op_1', statusUrl: '/apps/operations/op_1' });

      const absolute = 'https://185-209-30-228-16127.node.api.runonflux.io/apps/operations/op_1';
      expect(res.status.calledWith(202)).to.equal(true);
      // Location/Operation-Id are the long-running-operation spelling; the body
      // repeats them so a client that cannot read headers is not stuck.
      //
      // Absolute, and against THIS node's own DNS name: an operation is
      // node-local, so a poll that lands on any other node answers 404 - and the
      // address the client used to get here may have been the load balancer.
      expect(res.setHeader.calledWith('Location', absolute)).to.equal(true);
      expect(res.setHeader.calledWith('Operation-Id', 'op_1')).to.equal(true);
      expect(res.setHeader.calledWith('Retry-After', '2')).to.equal(true);
      expect(res.json.firstCall.args[0].data).to.include({
        jobId: 'op_1', statusUrl: absolute, status: 'Running',
      });
    });

    it('falls back to the relative path when the node cannot resolve its own address', async () => {
      // A caller that already reached this node can still follow a relative path.
      // Emitting a URL built from an address we could not confirm cannot.
      const controller = build({ address: null });
      const res = mkRes();

      await controller.accepted(res, { jobId: 'op_1', statusUrl: '/apps/operations/op_1' });

      expect(res.setHeader.calledWith('Location', '/apps/operations/op_1')).to.equal(true);
      expect(res.json.firstCall.args[0].data.statusUrl).to.equal('/apps/operations/op_1');
    });

    it('falls back rather than throwing when the address lookup fails', async () => {
      const controller = build();
      getLocalSocketAddressStub.rejects(new Error('benchmark unavailable'));
      const res = mkRes();

      await controller.accepted(res, { jobId: 'op_1', statusUrl: '/apps/operations/op_1' });

      expect(res.status.calledWith(202)).to.equal(true);
      expect(res.json.firstCall.args[0].data.statusUrl).to.equal('/apps/operations/op_1');
    });

    it('echoes whatever else the endpoint wants to hand back', async () => {
      const controller = build();
      const res = mkRes();

      await controller.accepted(res, { jobId: 'op_1', statusUrl: '/x' }, { messageHash: 'abc' });

      expect(res.json.firstCall.args[0].data.messageHash).to.equal('abc');
    });
  });

  describe('answering work that finished inline', () => {
    // An operation quick enough to beat its deadline answers on the original
    // request rather than handing back something to poll. That answer is built
    // from the JOB, and a job registered by an authenticated caller is owned -
    // so the read has to present the owner or the registry refuses it.

    it('reports a job that succeeded as a success', async () => {
      const controller = build();
      const res = mkRes();
      const handle = jobRegistry.start({ kind: 'fileoperation.remove', owner: 'F1' });
      jobRegistry.succeed(handle.jobId);

      controller.completed(res, handle, 'F1');

      expect(res.status.calledWith(200)).to.equal(true);
      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(res.json.firstCall.args[0].data).to.include({
        jobId: handle.jobId, status: 'Succeeded',
      });
    });

    it('reports a job that FAILED as a failure, carrying what went wrong', async () => {
      // The regression this covers: the read was made without an owner, so the
      // registry refused it, the job came back empty, and the answer fell
      // through to a hardcoded Succeeded. A remove that failed was reported to
      // its caller as having worked.
      const controller = build();
      const res = mkRes();
      const handle = jobRegistry.start({ kind: 'fileoperation.remove', owner: 'F1' });
      jobRegistry.fail(handle.jobId, new Error('File operation failed with exit code 2'));

      controller.completed(res, handle, 'F1');

      const body = res.json.firstCall.args[0];
      expect(body.status).to.equal('error');
      // message, name and code: the shape a failed file operation has always
      // answered with, so a client written before jobs existed still reads it.
      expect(body.data.message).to.equal('File operation failed with exit code 2');
      expect(body.data.name).to.equal('Error');
    });

    it('does not call a result it could not read a success', async () => {
      // Expired, evicted, or presented with the wrong identity - all one answer
      // from the registry. None of them means the work succeeded.
      const controller = build();
      const res = mkRes();
      const handle = jobRegistry.start({ kind: 'fileoperation.remove', owner: 'F1' });
      jobRegistry.succeed(handle.jobId);

      controller.completed(res, handle, 'someone-else');

      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('names the operation in the header whatever the outcome', async () => {
      const controller = build();
      const res = mkRes();
      const handle = jobRegistry.start({ kind: 'fileoperation.remove', owner: 'F1' });
      jobRegistry.fail(handle.jobId, new Error('nope'));

      controller.completed(res, handle, 'F1');

      expect(res.setHeader.calledWith('Operation-Id', handle.jobId)).to.equal(true);
    });
  });

  describe('polling', () => {
    it('tells a client when to come back while the operation runs', async () => {
      const controller = build();
      const handle = jobRegistry.start({ kind: 'test' });
      const res = mkRes();

      await controller.getOperation(mkReq({ inputs: { jobId: handle.jobId } }), res);

      expect(res.json.firstCall.args[0].data.status).to.equal('Running');
      expect(res.setHeader.calledWith('Retry-After', '2')).to.equal(true);
    });

    it('answers 200 for a FAILED operation - a failed job is still a successful poll', async () => {
      // Completion is read from the status field, never inferred from the HTTP
      // code: the poll worked, the operation did not.
      const controller = build();
      const handle = jobRegistry.start({ kind: 'test' });
      jobRegistry.fail(handle.jobId, new Error('it broke'));
      const res = mkRes();

      await controller.getOperation(mkReq({ inputs: { jobId: handle.jobId } }), res);

      expect(res.status.called).to.equal(false);
      expect(res.json.firstCall.args[0].data.status).to.equal('Failed');
      expect(res.json.firstCall.args[0].data.error.detail).to.equal('it broke');
    });

    it('makes a failure\'s problem-detail instance absolute too', async () => {
      // `instance` points at the same status resource under the RFC 7807 name, so
      // it has to be followable from wherever the client is.
      const controller = build();
      const handle = jobRegistry.start({ kind: 'test' });
      jobRegistry.fail(handle.jobId, new Error('it broke'));
      const res = mkRes();

      await controller.getOperation(mkReq({ inputs: { jobId: handle.jobId } }), res);

      expect(res.json.firstCall.args[0].data.error.instance)
        .to.equal(`https://185-209-30-228-16127.node.api.runonflux.io/apps/operations/${handle.jobId}`);
    });

    it('stops sending Retry-After once the operation is terminal', async () => {
      const controller = build();
      const handle = jobRegistry.start({ kind: 'test' });
      jobRegistry.succeed(handle.jobId);
      const res = mkRes();

      await controller.getOperation(mkReq({ inputs: { jobId: handle.jobId } }), res);

      expect(res.setHeader.calledWith('Retry-After', '2')).to.equal(false);
      expect(res.setHeader.args.map((args) => args[0])).to.include('Expires');
    });

    // The cursor is caller input, so it is parsed rather than trusted. A
    // client's own bookkeeping decides what it has already read; the server
    // never discards, so a lost response costs nothing to re-ask for.
    describe('the read cursor', () => {
      function detailFor(cursor) {
        const controller = build();
        const seen = [];
        const handle = jobRegistry.start({
          kind: 'test',
          detail: (readOptions) => {
            seen.push(readOptions);
            return {};
          },
        });
        const res = mkRes();

        return controller
          .getOperation(mkReq({ inputs: { jobId: handle.jobId, ...cursor } }), res)
          .then(() => seen[0]);
      }

      it('passes a supplied cursor through to the operation', async () => {
        expect(await detailFor({ sinceSeq: 42 })).to.deep.equal({ sinceSeq: 42 });
      });

      it('reads no cursor as the whole retained view', async () => {
        expect(await detailFor({})).to.deep.equal({ sinceSeq: 0 });
      });

      it('reads a cursor below the first sequence as the whole retained view', async () => {
        expect(await detailFor({ sinceSeq: -1 })).to.deep.equal({ sinceSeq: 0 });
      });

      // The route parses its inputs (lib/routeInputs): a cursor that is not a
      // whole number is refused, naming it, so a client learns it asked wrongly
      // rather than reading "nothing new".
      it('is routed with the cursor an optional whole number', () => {
        const route = routeTable.find((entry) => entry.handler === 'appManagement/operationsController#getOperation');
        expect(route.inputs).to.deep.equal({ jobId: 'string', sinceSeq: 'integer?' });
      });
    });

    it('404s an unknown job', async () => {
      const controller = build();
      const res = mkRes();

      await controller.getOperation(mkReq({ inputs: { jobId: 'op_nope' } }), res);

      expect(res.status.calledWith(404)).to.equal(true);
    });

    it('404s another owner\'s job rather than admitting it exists', async () => {
      const controller = build();
      const handle = jobRegistry.start({ kind: 'test', owner: 'SOMEONE_ELSE' });
      const res = mkRes();

      await controller.getOperation(mkReq({ inputs: { jobId: handle.jobId } }), res);

      expect(res.status.calledWith(404)).to.equal(true);
    });

    it('is routed with the jobId required, for a read and a cancel', () => {
      const inputsOf = (handler) => routeTable.find((entry) => entry.handler === `appManagement/operationsController#${handler}`).inputs;
      expect(inputsOf('getOperation').jobId).to.equal('string');
      expect(inputsOf('cancelOperation')).to.deep.equal({ jobId: 'string' });
    });
  });

  describe('cancelling', () => {
    it('reports the cancel as requested, with the status still Running', async () => {
      const controller = build();
      const handle = jobRegistry.start({ kind: 'test' });
      const res = mkRes();

      await controller.cancelOperation(mkReq({ inputs: { jobId: handle.jobId } }), res);

      const { data } = res.json.firstCall.args[0];
      expect(data.cancelRequested).to.equal(true);
      // The worker has not stopped yet, and the response does not pretend it has.
      expect(data.status).to.equal('Running');
      expect(jobRegistry.isCanceled(handle.jobId)).to.equal(true);
    });

    it('404s a cancel for an unknown job', async () => {
      const controller = build();
      const res = mkRes();

      await controller.cancelOperation(mkReq({ inputs: { jobId: 'op_nope' } }), res);

      expect(res.status.calledWith(404)).to.equal(true);
    });
  });
});
