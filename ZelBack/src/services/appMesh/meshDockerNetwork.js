'use strict';

// Each mesh app's Docker network on this node. Its driver is flux-meshnetd
// (the flux-mesh package): Docker calls it while it builds a component's
// network, and it plugs the component into the app's mesh namespace before
// the component's first instruction. A component whose app's namespace is not
// up is refused, so no mesh component runs without its mesh.
//
// The network holds nothing of its own. Everything the driver needs comes with
// each component's connection: the app's instance, the component's presented
// address, the device MTU and the mesh range. Its addresses are FluxOS's, so
// the network has no Docker address pool.

const dockerService = require('../dockerService');
const meshRuntimeConfig = require('./meshRuntimeConfig');

const DRIVER = 'flux-mesh';
const NAME_PREFIX = 'fluxMeshNetwork_';

/**
 * @param {string} instance the app's identity segment
 * @returns {string} the app's mesh network's Docker name
 */
function networkName(instance) {
  return `${NAME_PREFIX}${instance}`;
}

/**
 * Creates the app's mesh network when it is not there.
 * @param {string} instance
 */
async function ensure(instance) {
  const name = networkName(instance);
  if (await dockerService.dockerNetworkState(name) === 'exists') return;
  await dockerService.dockerCreateNetwork({
    Name: name,
    Driver: DRIVER,
    IPAM: { Driver: 'null' },
  });
}

/**
 * Removes the app's mesh network, disconnecting anything still on it.
 * @param {string} instance
 */
async function remove(instance) {
  await dockerService.forceRemoveFluxAppDockerNetwork(null, { networkName: networkName(instance) });
}

/**
 * @returns {Promise<string[]>} the instances whose mesh network is on this node
 */
async function listInstances() {
  const networks = await dockerService.dockerListNetworksByDriver(DRIVER);
  return networks
    .map((network) => network.Name)
    .filter((name) => typeof name === 'string' && name.startsWith(NAME_PREFIX))
    .map((name) => name.slice(NAME_PREFIX.length));
}

/**
 * What a component's container is created with to join its app's mesh.
 * @param {string} instance
 * @param {string} presentedIp the component's presented address
 * @returns {{name: string, driverOpts: object}}
 */
function endpointFor(instance, presentedIp) {
  return {
    name: networkName(instance),
    driverOpts: {
      'flux-mesh.instance': instance,
      'flux-mesh.address': presentedIp,
      'flux-mesh.mtu': String(meshRuntimeConfig.IPV4_FACE_MTU),
      'flux-mesh.range': meshRuntimeConfig.MESH_IPV4_RANGE,
    },
  };
}

module.exports = {
  DRIVER,
  networkName,
  ensure,
  remove,
  listInstances,
  endpointFor,
};
