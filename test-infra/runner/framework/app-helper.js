import { createHash } from 'node:crypto';
import { appIdentityFromUuid, appUuid } from '@runonflux/flux-spec';
import { authenticate, signBtcMessage } from '../auth.js';
import { appOwnerKey } from './keys.js';
import { buildEnterpriseBlob } from './enterprise-helper.js';
import { REGISTRY_REPO_HOST } from './subnet-config.js';
import { assignPorts } from './port-allocator.js';
import * as daemon from './daemon-control.js';
import { waitFor } from './wait.js';
import { submitToNode } from './gated-fetch.js';
import { harnessNow } from './harness-clock.js';

const defaultSpec = {
  version: 8,
  name: 'e2eTestApp',
  description: 'E2E test application for lifecycle testing',
  owner: null,
  compose: [
    {
      name: 'e2eTestApp',
      description: 'default pause test container',
      // the harness registry, NEVER a bare Docker Hub reference: registration
      // verifies the repotag against the registry it names, and a hub repotag
      // makes the suite depend on live internet + hub rate limits (429s broke
      // suites 07/08/09 in the 2026-07-02 gate). The env registry is seeded
      // with this image at bootstrap (test-env.js).
      repotag: `${REGISTRY_REPO_HOST}/e2e-pause:v1`,
      ports: [],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts: [80],
      containerData: '/tmp',
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    },
  ],
  instances: 3,
  contacts: [],
  geolocation: [],
  expire: 22000,
  nodes: [],
  staticip: false,
  enterprise: '',
};

// Every repotag must name the harness registry: anything else is verified or
// pulled over live internet, silently coupling the suite to Docker Hub uptime
// and rate limits (429s failed suites 07/08/09 in the 2026-07-02 gate). A test
// that deliberately needs an external/unreachable repotag opts out explicitly.
export function assertHermeticRepotags(spec, allowExternalRepotag) {
  if (allowExternalRepotag) return;
  for (const comp of spec.compose || []) {
    if (comp.repotag && !comp.repotag.startsWith(`${REGISTRY_REPO_HOST}/`)) {
      throw new Error(`spec repotag leaves the harness: ${comp.repotag} - push to the env registry (${REGISTRY_REPO_HOST}/...) or pass allowExternalRepotag: true for an external-by-design test`);
    }
  }
}

export function buildAppSpec({
  enterprise = false, allowExternalRepotag = false, allowPortReuse = false, ownerKey = appOwnerKey(), ...overrides
} = {}) {
  const spec = { ...defaultSpec, owner: ownerKey.zelid, ...overrides };
  assertHermeticRepotags(spec, allowExternalRepotag);

  // Copied, never referenced. `{ ...defaultSpec }` is shallow, so spec.compose IS
  // defaultSpec.compose - and assignPorts writes the allocated port into the
  // component it is given. Without this the first build in a process stamps a port
  // into the module-level default, and the second reads it back as a hand-picked
  // port inside the allocator's own range and throws. A caller's array is copied
  // for the same reason: nothing reads a port back out of what it passed in, and a
  // builder that writes into its caller's input is the same defect waiting for the
  // first suite that reuses one.
  spec.compose = (overrides.compose ?? defaultSpec.compose).map((c) => ({ ...c }));

  // Registered rather than seeded, but a port is a port: an app here and a
  // seeded app in the same suite would otherwise be drawing from two spaces
  // that nothing keeps apart. Before the blob, because an enterprise spec's
  // compose is emptied into it - and before registerApp signs, which is the
  // next thing that happens to this object. The allocation is stable per app
  // name, so a suite that builds the same app twice to update it does not
  // hand itself a port change it never asked for.
  if (spec.compose?.length) assignPorts(spec.compose, spec.name, { allowPortReuse });

  if (enterprise) {
    spec.enterprise = buildEnterpriseBlob(spec.compose, spec.contacts);
    spec.compose = [];
    spec.contacts = [];
  }

  // specificationFormatter outputs datacenter before enterprise.
  // Since datacenter isn't in defaultSpec, the spread puts it after
  // enterprise. Reorder to match the formatter's field ordering so
  // JSON.stringify produces the same string for signature verification.
  if (spec.datacenter !== undefined) {
    const { enterprise: ent, datacenter, ...rest } = spec;
    return { ...rest, datacenter, enterprise: ent };
  }

  return spec;
}

// signerKey is the owner on record, who alone may sign the message: for a sale it
// is the outgoing owner while spec.owner already names the incoming one.
export async function signAppSpec(spec, type = 'fluxappregister', signerKey = appOwnerKey()) {
  const timestamp = harnessNow();
  const version = 1;
  const payload = type + version + JSON.stringify(spec) + timestamp;
  const signature = await signBtcMessage(payload, signerKey.privkey);
  return { type, version, appSpecification: spec, timestamp, signature };
}

// A temporary app message as a peer relays it: the specification exactly as
// given, signed by the owner's key and hashed over the fields a node hashes.
export async function buildAppMessage(spec, type = 'fluxappregister', ownerKey = appOwnerKey()) {
  const {
    version, appSpecification, timestamp, signature,
  } = await signAppSpec(spec, type, ownerKey);
  const hash = createHash('sha256')
    .update(type + version + JSON.stringify(appSpecification) + timestamp + signature)
    .digest('hex');
  return {
    type, version, appSpecifications: appSpecification, hash, timestamp, signature,
  };
}

// The endpoint follows the message type, because they are two different
// handlers: appregister refuses a name that already exists, appupdate refuses
// one that does not. Sending an update to appregister is answered with "Flux App
// already registered", which reads like a harness fault rather than the wrong
// door.
function endpointForType(type) {
  return type === 'fluxappupdate' || type === 'zelappupdate' ? 'appupdate' : 'appregister';
}

/**
 * Hand a signed app message to a node through its submission door, as a client
 * does. The node answers with the message's hash, which is the hash the signer
 * computed when the spec is in the spelling the node signs.
 *
 * @param {string} nodeUrl
 * @param {object} adminKeypair the key that logs in, any user's
 * @param {{type: string, version: number, appSpecification: object, timestamp: number,
 *   signature: string}} signed the message as its owner signed it
 * @param {{headers?: object}} [options] sent with the submission: a suite whose node
 *   trusts the runner as a balancer names the client it registers for with
 *   `x-forwarded-for`
 */
export async function submitSignedApp(nodeUrl, adminKeypair, signed, { headers = {} } = {}) {
  const auth = await authenticate(nodeUrl, adminKeypair);
  // Updates have their own door — the register route accepts only register types.
  const res = await submitToNode(`${nodeUrl}/apps/${endpointForType(signed.type)}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'text/plain', zelidauth: auth.zelidauth },
    body: JSON.stringify(signed),
  });
  const data = await res.json();
  return { ...data, auth };
}

export async function registerApp(nodeUrl, adminKeypair, spec, type = 'fluxappregister', { signerKey, headers = {}, ...unknown } = {}) {
  // An unknown option would otherwise be dropped, and the message signed by the default owner.
  if (Object.keys(unknown).length) throw new Error(`registerApp: unknown option(s) ${Object.keys(unknown).join(', ')}`);
  const signed = await signAppSpec(spec, type, signerKey);
  return submitSignedApp(nodeUrl, adminKeypair, signed, { headers });
}

/**
 * Confirm an already-submitted app message (register or update) on chain: wait
 * for its temp message to propagate to every node, queue the tx, then wait out
 * the block and explorer sync. Message-type agnostic — queueAppTx takes any hash.
 */
export async function confirmOnChain(appHash, nodes, {
  propagationTimeoutMs = 30000,
  explorerTimeoutMs = 120000,
  valueSat,
} = {}) {
  let tempCount = 0;
  await waitFor(async () => {
    tempCount = 0;
    for (const node of nodes) {
      try {
        const res = await node.getTempMessages(appHash);
        if (res.status === 'success' && res.data?.length > 0) tempCount++;
      } catch { /* */ }
    }
    return tempCount === nodes.length;
  }, { timeout: propagationTimeoutMs, interval: 2000, label: `temp message propagation to ${nodes.length} nodes` });

  const queueResult = await daemon.queueAppTx(appHash, valueSat);
  const targetHeight = queueResult.nextBlockHeight + 2;

  await waitFor(async () => {
    const state = await daemon.getState();
    return state.currentHeight >= targetHeight;
  }, { timeout: explorerTimeoutMs, interval: 2000, label: `daemon height >= ${targetHeight}` });

  await waitFor(async () => {
    const res = await nodes[0].isExplorerSynced();
    return res.status === 'success' && res.data === true;
  }, { timeout: explorerTimeoutMs, interval: 2000, label: 'explorer synced after block' });

  return { tempPropagation: { count: tempCount, total: nodes.length }, targetHeight };
}

export async function registerAndConfirm(nodeUrl, adminKeypair, spec, nodes, {
  type = 'fluxappregister',
  propagationTimeoutMs = 30000,
  explorerTimeoutMs = 120000,
  valueSat,
  signerKey,
} = {}) {
  const regResult = await registerApp(nodeUrl, adminKeypair, spec, type, { signerKey });
  if (regResult.status !== 'success') return regResult;

  const appHash = regResult.data;
  const confirm = await confirmOnChain(appHash, nodes, {
    propagationTimeoutMs, explorerTimeoutMs, valueSat,
  });

  // The app as the decider names it: its uuid is minted from the name and the
  // message hash, and its identity from the uuid, so a suite can name the app's
  // components (componentIdentifier) the moment the registration is confirmed.
  const uuid = appUuid(spec.name, appHash);
  const app = {
    spec: { ...spec, hash: appHash },
    hash: appHash,
    uuid,
    identity: appIdentityFromUuid(uuid),
    registrationVersion: spec.version,
  };
  return {
    status: 'success', appHash, app, ...confirm,
  };
}

// A spec change, confirmed on chain the same way a registration is. The node
// compares the hash it holds against the one the chain now carries, which is
// what the periodic reinstall pass acts on - so this is the only way to reach
// every path that answers an owner changing a running app.
//
// The spec must differ from the installed one somewhere, or the hash matches and
// nothing happens: the update is accepted and the node correctly does nothing
// with it.
export async function updateAndConfirm(nodeUrl, adminKeypair, spec, nodes, options = {}) {
  return registerAndConfirm(nodeUrl, adminKeypair, spec, nodes, { ...options, type: 'fluxappupdate' });
}

/**
 * Wait until a node has reached a pricing verdict on a confirmed message.
 *
 * Promotion stores the permanent message BEFORE it prices anything, so the
 * message arriving means the fee has been computed and acted on. Waiting for it
 * is what lets a refusal be asserted as a refusal, rather than as a race with an
 * acceptance that had not landed yet — no sleep standing in for a signal.
 *
 * @param {object} client - node client, for the post-promotion settle
 * @param {object} db - dbClient for the same node
 * @param {string} appHash - the confirmed message hash
 */
export async function waitForPricingVerdict(client, db, appHash) {
  await waitFor(
    async () => Boolean(await db.getPermanentMessage(appHash)),
    { timeout: 60000, interval: 1000, label: `permanent message ${appHash.slice(0, 12)}` },
  );
  // The registry write follows in the same promotion, so let the node settle it
  // before the row is read.
  await waitFor(
    async () => (await client.isExplorerSynced()).data === true,
    { timeout: 60000, interval: 1000, label: 'explorer settled after promotion' },
  );
}

export async function checkPermanentSpec(nodes, appName) {
  let count = 0;
  for (const node of nodes) {
    try {
      const res = await node.getAppSpecs(appName);
      if (res.status === 'success' && res.data) count++;
    } catch { /* */ }
  }
  return { count, total: nodes.length };
}
