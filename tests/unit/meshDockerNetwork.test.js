const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');

const meshRuntimeConfig = require('../../ZelBack/src/services/appMesh/meshRuntimeConfig');

describe('meshDockerNetwork tests', () => {
  let meshDockerNetwork;
  let dockerService;

  beforeEach(() => {
    dockerService = {
      dockerNetworkState: sinon.stub().resolves('absent'),
      dockerCreateNetwork: sinon.stub().resolves({}),
      forceRemoveFluxAppDockerNetwork: sinon.stub().resolves('removed'),
      dockerListNetworksByDriver: sinon.stub().resolves([]),
    };
    meshDockerNetwork = proxyquire('../../ZelBack/src/services/appMesh/meshDockerNetwork', {
      '../dockerService': dockerService,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('ensure', () => {
    it('creates the app\'s network on the flux-mesh driver with no address pool', async () => {
      await meshDockerNetwork.ensure('abc123');

      sinon.assert.calledOnceWithExactly(dockerService.dockerCreateNetwork, {
        Name: 'fluxMeshNetwork_abc123',
        Driver: 'flux-mesh',
        IPAM: { Driver: 'null' },
      });
    });

    it('leaves a network that is there', async () => {
      dockerService.dockerNetworkState.resolves('exists');

      await meshDockerNetwork.ensure('abc123');

      sinon.assert.calledOnceWithExactly(dockerService.dockerNetworkState, 'fluxMeshNetwork_abc123');
      sinon.assert.notCalled(dockerService.dockerCreateNetwork);
    });
  });

  describe('remove', () => {
    it('removes the app\'s network, disconnecting what is left on it', async () => {
      await meshDockerNetwork.remove('abc123');

      sinon.assert.calledOnceWithExactly(dockerService.forceRemoveFluxAppDockerNetwork, null, { networkName: 'fluxMeshNetwork_abc123' });
    });
  });

  describe('listInstances', () => {
    it('names the instance of each flux-mesh network', async () => {
      dockerService.dockerListNetworksByDriver.resolves([
        { Name: 'fluxMeshNetwork_abc123' },
        { Name: 'fluxMeshNetwork_def456' },
        { Name: 'someone-elses' },
      ]);

      expect(await meshDockerNetwork.listInstances()).to.deep.equal(['abc123', 'def456']);
      sinon.assert.calledOnceWithExactly(dockerService.dockerListNetworksByDriver, 'flux-mesh');
    });
  });

  describe('endpointFor', () => {
    it('carries the instance, the presented address, the device MTU and the mesh range', () => {
      expect(meshDockerNetwork.endpointFor('abc123', '10.127.3.7')).to.deep.equal({
        name: 'fluxMeshNetwork_abc123',
        driverOpts: {
          'flux-mesh.instance': 'abc123',
          'flux-mesh.address': '10.127.3.7',
          'flux-mesh.mtu': String(meshRuntimeConfig.IPV4_FACE_MTU),
          'flux-mesh.range': meshRuntimeConfig.MESH_IPV4_RANGE,
        },
      });
    });
  });
});
