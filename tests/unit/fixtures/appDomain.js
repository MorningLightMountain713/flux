'use strict';

/**
 * Real domain objects for tests, built from the same spec library production
 * loads (@runonflux/flux-spec-cjs, the bridge specLibs.getSpecBackend uses).
 *
 * These exist because a double cannot enforce an invariant it does not know
 * about. ConfirmedAppEvent rejects a registration without extend=true and
 * freezes itself; RegisteredSpec decides expiry from the term start it was
 * built with. A stub returning {} satisfies every assertion and states none of
 * that, so a test written against one proves the wiring and nothing about the
 * type it stands in for.
 *
 * Stub at the database and network boundary instead. Everything here is the
 * real class.
 */

const { load } = require('@runonflux/flux-spec-cjs');

const OWNER = '1EHNa6Q4Jz2uvNExL497mE43ikXhwF6kZm';

/**
 * A v9 submission body. Deliberately the smallest one the spec accepts, so a
 * test that cares about a field sets it and a test that does not is not
 * silently relying on it.
 */
function submission(overrides = {}) {
  const { components, ...rest } = overrides;
  return {
    version: 9,
    name: 'testapp',
    description: 'fixture',
    owner: OWNER,
    instances: 3,
    ttl: 2_592_000,
    contacts: { email: ['test@example.com'] },
    components: components ?? {
      web: {
        name: 'web',
        image: 'nginx:latest',
        cpu: 1,
        memory: 1000,
        swapGb: 2,
        rootFsGb: 2,
        persistentStorage: { sizeGb: 10, mounts: {} },
        ports: { tcp_80: { containerPort: 80, hostPort: 31_000, protocol: 'tcp' } },
      },
    },
    ...rest,
  };
}

/**
 * A v8 submission body. The legacy path is still live — a temp message below
 * version 2 deserializes through SignedAppEventLegacy — so tests covering it need a
 * spec the real deserializer accepts. It rejects a bare {name, version, owner}:
 * description, nodes, staticip and enterprise are all required.
 */
function submissionV8(overrides = {}) {
  const { compose, ...rest } = overrides;
  return {
    version: 8,
    name: 'testapp',
    description: 'fixture',
    owner: OWNER,
    instances: 3,
    expire: 22_000,
    contacts: [],
    geolocation: [],
    nodes: [],
    staticip: false,
    enterprise: '',
    compose: compose ?? [{
      name: 'web',
      description: 'c',
      repotag: 'nginx:latest',
      ports: [31_000],
      domains: [''],
      environmentParameters: [],
      commands: [],
      containerPorts: [80],
      containerData: '/data',
      cpu: 1,
      ram: 1000,
      hdd: 10,
      tiered: false,
      secrets: '',
      repoauth: '',
    }],
    ...rest,
  };
}

/** The real FluxAppSpecV8, through the same deserializer production uses. */
async function v8Spec(overrides = {}) {
  const { deserializeSpec, Chain } = await load();
  return deserializeSpec(submissionV8(overrides), { chain: Chain.MAIN });
}

/**
 * A real ENCRYPTED v8 spec. No key material is needed: the enterprise blob stays
 * opaque, so this deserializes to a genuine SealedSpecV8 and an
 * RegisteredSpec built from it reports isEncrypted truthfully. Opening the
 * blob is the part that needs the benchmark channel — a test covering that
 * stubs resolveRegisteredSpec, and only that.
 */
async function encryptedV8Spec(overrides = {}) {
  const { deserializeSpec, Chain } = await load();
  return deserializeSpec({
    ...submissionV8({ compose: [] }),
    name: 'encapp',
    enterprise: 'base64blob',
    ...overrides,
  }, { chain: Chain.MAIN });
}

/**
 * The real FluxAppSpecV3: no compose array, its one component's fields flat on
 * the spec, and that component named after the app.
 */
async function v3Spec(overrides = {}) {
  const { deserializeSpec, Chain } = await load();
  return deserializeSpec({
    version: 3,
    name: 'legacyapp',
    description: 'fixture',
    owner: OWNER,
    repotag: 'nginx:latest',
    ports: ['31000'],
    containerPorts: ['80'],
    domains: [''],
    enviromentParameters: [],
    commands: [],
    containerData: '/data',
    cpu: 1,
    ram: 1000,
    hdd: 10,
    tiered: false,
    instances: 3,
    ...overrides,
  }, { chain: Chain.MAIN });
}

/** The real ConfirmedAppEventLegacy: a message below version 2, with its payment. */
async function confirmedLegacyEvent(overrides = {}) {
  const { ConfirmedAppEventLegacy, Chain } = await load();
  const { spec, ...rest } = overrides;
  const appSpecifications = (spec ?? await v8Spec()).serialize();
  return ConfirmedAppEventLegacy.deserialize({
    type: 'fluxappupdate',
    version: 1,
    appSpecifications,
    hash: 'fixtureHash',
    timestamp: 1_760_000_000_000,
    signature: 'fixtureSignature',
    txid: 'fixtureTxid',
    height: 2_000_000,
    valueSat: 100_000_000,
    ...rest,
  }, { chain: Chain.MAIN });
}

/** The real FluxAppSpecV9. */
async function v9Spec(overrides = {}) {
  const { FluxAppSpecV9, Chain } = await load();
  return FluxAppSpecV9.fromSubmission(submission(overrides), { chain: Chain.MAIN });
}

/**
 * The real ConfirmedAppEvent. `type` decides which invariants apply — a
 * registration must carry extend=true, which is why that is not a caller's
 * problem to remember here.
 */
async function confirmedEvent(overrides = {}) {
  const { ConfirmedAppEvent, Chain } = await load();
  const { spec, ...rest } = overrides;
  const type = rest.type ?? 'fluxappregister';
  const built = spec ?? await v9Spec();
  const appSpecifications = built.serialize();
  return ConfirmedAppEvent.deserialize({
    type,
    version: 2,
    appSpecifications,
    // Derived, not stubbed: the event refuses to construct when contentHash and
    // the spec beside it disagree, because that pairing is what was signed.
    contentHash: built.contentHash(),
    hash: 'fixtureHash',
    timestamp: 1_760_000_000_000,
    extend: type === 'fluxappregister' ? true : (rest.extend ?? false),
    signature: 'fixtureSignature',
    txid: 'fixtureTxid',
    height: 2_000_000,
    valueSat: 100_000_000,
    registeredAt: 1_760_000_000,
    arcaneAttestation: null,
    ...rest,
  }, { chain: Chain.MAIN });
}

/** The real RegisteredSpec, projected from a real event the way production does. */
async function registeredSpec(overrides = {}) {
  const { RegisteredSpec } = await load();
  const { event, ...rest } = overrides;
  const source = event ?? await confirmedEvent();
  return RegisteredSpec.fromEvent({ ...source.toRegisteredSpec(), ...rest });
}

/**
 * The real HostedInstance: a registered record this node runs, the replica it
 * runs as, and the component keys it derived for it. `record` defaults to
 * registeredSpec(rest).
 */
async function hostedInstance(overrides = {}) {
  const { HostedInstance } = await load();
  const {
    record, replica = null, owed = null, componentKeys = null, ...rest
  } = overrides;
  return new HostedInstance({
    record: record ?? await registeredSpec(rest), replica, owed, componentKeys,
  });
}

/**
 * The temporary message a verifier reads before promoting it.
 *
 * `version` here is the MESSAGE version, not the spec's, and it decides which
 * event class deserializes it: 2 and above is ConfirmedAppEvent (v9 specs
 * only), below that is ConfirmedAppEventLegacy. The spec blob has to match — that
 * pairing is the thing a double could not enforce.
 */
async function tempMessage(overrides = {}) {
  const { spec, ...rest } = overrides;
  const version = rest.version ?? 2;
  const built = spec ?? (version >= 2 ? await v9Spec() : await v8Spec());
  const type = rest.type ?? 'fluxappregister';
  return {
    type,
    version,
    appSpecifications: built.serialize(),
    hash: 'fixtureHash',
    timestamp: 1_760_000_000_000,
    signature: 'fixtureSignature',
    // A v2 envelope's contentHash is the fingerprint of the spec beside it —
    // that pairing is what the owner signed, and the event classes refuse to
    // construct when the two disagree. Derived from the built spec rather than
    // stubbed, for the same reason as extend below: a literal would build a
    // message no node could ever have received.
    ...(version >= 2 ? { contentHash: built.contentHash() } : {}),
    // A registration carries extend=true or it does not exist: AppEvent,
    // SignedAppEvent and ConfirmedAppEvent each refuse to construct one
    // without it, so a stored message could never have reached a verifier
    // lacking it. Set here so no test can build an impossible registration.
    ...(type === 'fluxappregister' ? { extend: true } : {}),
    ...rest,
  };
}

// A signature of the right length for a v2 hash, which reads the signature as
// 65 bytes. It signs nothing: a stored message's hash covers the signature, but
// storing never checks who signed.
const FIXTURE_SIGNATURE = Buffer.alloc(65, 7).toString('base64');

/**
 * A temp message whose hash is the hash of its own contents, as every message
 * a mined payment names is.
 * @param {object} [overrides] as tempMessage; a `hash` given is replaced
 * @returns {Promise<object>}
 */
async function paidTempMessage(overrides = {}) {
  const { spec, ...rest } = overrides;
  const version = rest.version ?? 2;
  const built = spec ?? (version >= 2 ? await v9Spec() : await v8Spec());
  const message = await tempMessage({ signature: FIXTURE_SIGNATURE, ...rest, spec: built });
  const { computeMessageHash, computeMessageHashV2 } = await load();
  message.hash = version >= 2
    ? computeMessageHashV2(
      message.type, version, message.contentHash, message.timestamp, message.extend ?? false, message.signature,
    )
    : computeMessageHash(
      message.type, version, (built.allSerializations?.() ?? [built.toCanonical()])[0], message.timestamp, message.signature,
    );
  return message;
}

/**
 * The real AppDecision. Applied by default, naming an app; `decision: 'refused'`
 * gives a refusal with a reason and no app. Any field can be set.
 */
async function appDecision(fields = {}) {
  const { AppDecision, RULE_VERSION } = await load();
  const applied = (fields.decision ?? 'applied') === 'applied';
  return new AppDecision({
    hash: 'fixtureHash',
    name: 'testapp',
    height: 2_000_000,
    txIndex: 0,
    txid: 'fixtureTxid',
    valueSat: 100_000_000,
    blockTime: null,
    type: 'registration',
    decision: 'applied',
    reason: applied ? null : 'underpaid',
    fee: '100000000',
    uuid: applied ? 'fixtureUuid' : null,
    identity: applied ? 'testapp' : null,
    termStart: null,
    ruleVersion: RULE_VERSION,
    ...fields,
  });
}

module.exports = {
  OWNER,
  appDecision,
  paidTempMessage,
  submission,
  submissionV8,
  v9Spec,
  v8Spec,
  v3Spec,
  encryptedV8Spec,
  confirmedEvent,
  confirmedLegacyEvent,
  registeredSpec,
  hostedInstance,
  tempMessage,
};
