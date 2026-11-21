'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');
const routeTable = require('../../ZelBack/src/routeTableV1');

const routeOf = (handler) => routeTable.find((entry) => entry.handler === `appManagement/imageCacheController#${handler}`);

describe('imageCacheController tests', () => {
  let stubs;
  let originalFluxosPath;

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
      inputs: { body: {} },
      ...overrides,
    };
  }

  function build() {
    process.env.FLUXOS_PATH = '/tmp/fluxos'; // isArcane is read at module load
    stubs = {
      verifyPrivilege: sinon.stub().resolves(true),
      getCachedEnterpriseIdentity: sinon.stub().returns(true),
      getCachedAllowedOwnersForNode: sinon.stub().returns(['F1']),
      submitEncrypted: sinon.stub().resolves({ jobId: 'op_J1', statusUrl: '/apps/operations/op_J1' }),
      getJob: sinon.stub(),
      listImages: sinon.stub(),
      getImageDetail: sinon.stub(),
      deleteImage: sinon.stub(),
    };
    return proxyquire('../../ZelBack/src/services/appManagement/imageCacheController', {
      config: asConfig({ fluxapps: { imageCacheEnabled: true } }),
      '../messageHelper': {
        createErrorMessage: (message) => ({ status: 'error', data: { message } }),
        createDataMessage: (data) => ({ status: 'success', data }),
      },
      '../verificationHelper': { verifyPrivilege: stubs.verifyPrivilege },
      '../utils/enterpriseNetwork': {
        getCachedEnterpriseIdentity: stubs.getCachedEnterpriseIdentity,
        getCachedAllowedOwnersForNode: stubs.getCachedAllowedOwnersForNode,
      },
      '../../lib/log': { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() },
      // The REAL operations controller - the 202 shape is the contract under test -
      // with only its network reach stubbed. It resolves this node's own address to
      // build an absolute status URL, and unstubbed that asks the benchmark daemon.
      './operationsController': proxyquire('../../ZelBack/src/services/appManagement/operationsController', {
        '../fluxNetworkHelper': { getLocalSocketAddress: async () => '185.209.30.228:16127' },
      }),
      '../appLifecycle/imageCacheService': {
        submitEncrypted: stubs.submitEncrypted,
        getJob: stubs.getJob,
        listImages: stubs.listImages,
        getImageDetail: stubs.getImageDetail,
        deleteImage: stubs.deleteImage,
      },
    });
  }

  before(() => { originalFluxosPath = process.env.FLUXOS_PATH; });
  afterEach(() => {
    sinon.restore();
    if (originalFluxosPath === undefined) delete process.env.FLUXOS_PATH;
    else process.env.FLUXOS_PATH = originalFluxosPath;
  });

  describe('gate + auth', () => {
    it('403 when the node is not enterprise', async () => {
      const c = build();
      stubs.getCachedEnterpriseIdentity.returns(false);
      const res = mkRes();
      await c.getImageCacheList(mkReq(), res);
      expect(res.status.calledWith(403)).to.equal(true);
    });

    it('401 when the signature does not verify', async () => {
      const c = build();
      stubs.verifyPrivilege.resolves(false);
      const res = mkRes();
      await c.getImageCacheList(mkReq(), res);
      expect(res.status.calledWith(401)).to.equal(true);
    });

    it('403 when the signing FluxID is not an allowed owner on this node', async () => {
      const c = build();
      stubs.getCachedAllowedOwnersForNode.returns(['SOMEONE_ELSE']);
      const res = mkRes();
      await c.getImageCacheList(mkReq(), res);
      expect(res.status.calledWith(403)).to.equal(true);
    });
  });

  describe('postImageCache', () => {
    it('202 with jobId + statusUrl on a valid submission', async () => {
      const c = build();
      const res = mkRes();
      await c.postImageCache(mkReq({ inputs: { body: { data: 'BLOB' } } }), res);
      expect(stubs.submitEncrypted.calledOnceWith('F1', 'BLOB')).to.equal(true);
      expect(res.status.calledWith(202)).to.equal(true);
      // Points at the shared operation resource, not a per-feature status URL.
      // Absolute, against THIS node's own name: an operation is node-local, so a poll
      // landing anywhere else 404s - and the client may have reached us via the load
      // balancer rather than the node directly.
      const statusUrl = 'https://185-209-30-228-16127.node.api.runonflux.io/apps/operations/op_J1';
      expect(res.json.firstCall.args[0].data).to.include({ jobId: 'op_J1', statusUrl });
      expect(res.setHeader.calledWith('Location', statusUrl)).to.equal(true);
      expect(res.setHeader.calledWith('Operation-Id', 'op_J1')).to.equal(true);
    });

    // The route parses its body (lib/routeInputs): a submission without the
    // encrypted data as text never reaches the handler.
    it('is routed with the encrypted data required as text', () => {
      expect(routeOf('postImageCache').body).to.deep.equal({ data: 'string' });
    });

    it('maps service bad-request -> 400 and over-capacity -> 507', async () => {
      const c = build();
      const badErr = new Error('bad'); badErr.kind = 'bad-request';
      stubs.submitEncrypted.rejects(badErr);
      let res = mkRes();
      await c.postImageCache(mkReq({ inputs: { body: { data: 'BLOB' } } }), res);
      expect(res.status.calledWith(400)).to.equal(true);

      const capErr = new Error('full'); capErr.kind = 'over-capacity';
      stubs.submitEncrypted.rejects(capErr);
      res = mkRes();
      await c.postImageCache(mkReq({ inputs: { body: { data: 'BLOB' } } }), res);
      expect(res.status.calledWith(507)).to.equal(true);
    });
  });

  describe('getImageCacheList', () => {
    it('200 with the owner listing', async () => {
      const c = build();
      stubs.listImages.resolves({ images: [], allocation: { usedBytes: 0 } });
      const res = mkRes();
      await c.getImageCacheList(mkReq(), res);
      expect(res.json.firstCall.args[0].data).to.have.property('allocation');
    });
  });

  describe('getImageCacheItem', () => {
    // The route parses its inputs (lib/routeInputs): a request without an
    // identifier never reaches the handler.
    it('is routed with the identifier required', () => {
      expect(routeOf('getImageCacheItem').inputs).to.deep.equal({ identifier: 'string' });
    });

    it('404 when missing, 200 when found', async () => {
      const c = build();
      stubs.getImageDetail.resolves(null);
      let res = mkRes();
      await c.getImageCacheItem(mkReq({ inputs: { identifier: 'repo:1' } }), res);
      expect(res.status.calledWith(404)).to.equal(true);

      stubs.getImageDetail.resolves({ repotag: 'repo:1' });
      res = mkRes();
      await c.getImageCacheItem(mkReq({ inputs: { identifier: 'repo:1' } }), res);
      expect(res.json.firstCall.args[0].data.repotag).to.equal('repo:1');
    });
  });

  describe('removeImageCache', () => {
    it('is routed with the identifier optional in the query and in the body', () => {
      expect(routeOf('removeImageCache').inputs).to.deep.equal({ identifier: 'string?' });
      expect(routeOf('removeImageCache').body).to.deep.equal({ identifier: 'string?' });
    });

    it('400 without identifier, 404 when not found, 200 when removed', async () => {
      const c = build();
      let res = mkRes();
      await c.removeImageCache(mkReq(), res);
      expect(res.status.calledWith(400)).to.equal(true);

      stubs.deleteImage.resolves({ found: false, message: 'no' });
      res = mkRes();
      await c.removeImageCache(mkReq({ inputs: { body: { identifier: 'repo:1' } } }), res);
      expect(res.status.calledWith(404)).to.equal(true);

      stubs.deleteImage.resolves({ found: true, removed: true, imageRemoved: true });
      res = mkRes();
      await c.removeImageCache(mkReq({ inputs: { body: { identifier: 'repo:1' } } }), res);
      expect(res.json.firstCall.args[0].data).to.include({ removed: true });
    });
  });
});
