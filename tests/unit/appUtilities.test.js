'use strict';

// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const appUtilities = require('../../ZelBack/src/services/utils/appUtilities');
const dockerService = require('../../ZelBack/src/services/dockerService');
const log = require('../../ZelBack/src/lib/log');
const cacheManager = require('../../ZelBack/src/services/utils/cacheManager').default;

describe('appUtilities tests', () => {
  afterEach(() => {
    sinon.restore();
  });
  // which require proper system access. These should be tested in integration tests.

  describe('getContainerStorage tests', () => {
    it('should handle containers with no mounts', async () => {
      sinon.stub(dockerService, 'dockerContainerInspect').resolves({
        SizeRootFs: 1_000_000,
        Mounts: [],
      });

      const result = await appUtilities.getContainerStorage('testapp');

      expect(result.bind).to.equal(0);
      expect(result.volume).to.equal(0);
      expect(result.rootfs).to.equal(1_000_000);
      expect(result.used).to.equal(1_000_000);
      expect(result.status).to.equal('success');
    });

    it('should return error status on failure', async () => {
      sinon.stub(dockerService, 'dockerContainerInspect').rejects(new Error('Container not found'));
      sinon.stub(log, 'error');

      const result = await appUtilities.getContainerStorage('missingapp');

      expect(result.status).to.equal('error');
      expect(result.message).to.include('Container not found');
      expect(result.used).to.equal(0);
    });

    // The mount size cache is keyed by source path and survives across tests,
    // so each test below uses paths of its own.


  });

  describe('module exports tests', () => {
    it('should export all required functions', () => {
      expect(appUtilities.getContainerStorage).to.be.a('function');
      expect(appUtilities.findCommonArchitectures).to.be.a('function');
    });
  });

  // The cache entries this file's cases wrote expire on timers.
  after(() => {
    cacheManager.resetCaches();
  });
});
