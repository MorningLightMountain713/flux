const { expect } = require('chai');
// The shipped values, not the unit-test mirror.
const config = require('../../ZelBack/config/default');
const { verifyEncryptedSpec } = require('../../ZelBack/src/services/utils/enterpriseSpec');
const harnessLimits = require('../../test-infra/runner/framework/message-limits.cjs');
const { loadSpecLibrary } = require('./fixtures/fluxSpec');
const {
  MAX_APP_COMPONENTS, MAX_APP_NAME_LENGTH, MAX_COMPONENT_NAME_LENGTH, MAX_ENTERPRISE_LENGTH, INSTALL_ERROR_MAX_LENGTH,
} = require('../../ZelBack/src/services/utils/appConstants');

// The largest app message a node takes, and the frame a node broadcasts it in.
//
// Every string is at its limit and made of a character JSON escapes to six bytes, where no
// character rule applies. Every number is counted at 24 bytes, the longest JSON form of a
// double; the spec itself holds values the submission rules accept (flux-spec, as a node
// applies them to a submission), so they are shown to take the spec whose size is counted.

const HEIGHT = 3_000_000;
const WIDE = '\u0001';
const LONGEST_NUMBER = -1.797_693_134_862_315_7e+308;

// The most blocks a spec may buy at HEIGHT, from flux-spec once it has loaded.
let maxExpire;

const wide = (n) => WIDE.repeat(n);
const list = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const componentName = (length, i) => `${'c'.repeat(length - 1)}${String.fromCharCode(97 + i)}`;
const PORTS = [31_001, 31_002, 31_003, 31_004, 31_005];

/** JSON bytes, with every number at its longest. */
const worstBytes = (value) => Buffer.byteLength(
  JSON.stringify(value, (_, v) => (typeof v === 'number' ? LONGEST_NUMBER : v)),
);

function component(nameLength, i, extra) {
  return {
    name: componentName(nameLength, i),
    description: wide(256),
    repotag: wide(200),
    ports: PORTS,
    containerPorts: PORTS,
    environmentParameters: list(20, () => wide(400)),
    commands: list(20, () => wide(400)),
    containerData: `/${wide(199)}`,
    domains: list(5, () => wide(253)),
    ...extra,
    cpu: 1.5,
    ram: 2000,
    hdd: 20,
  };
}

function largestV7(components = MAX_APP_COMPONENTS) {
  return {
    version: 7,
    name: 'a'.repeat(32),
    description: wide(256),
    owner: `0x${'a'.repeat(40)}`,
    compose: list(components, (i) => component(32, i, { secrets: wide(15_000), repoauth: wide(15_000) })),
    instances: config.fluxapps.maximumInstances,
    contacts: list(5, () => wide(75)),
    geolocation: list(10, () => wide(50)),
    expire: maxExpire,
    nodes: list(120, () => wide(70)),
    staticip: false,
  };
}

/** A v8 enterprise spec as a node holds it once decrypted. */
function largestV8Decrypted(components = MAX_APP_COMPONENTS) {
  return {
    version: 8,
    name: 'a'.repeat(MAX_APP_NAME_LENGTH),
    description: wide(256),
    owner: `0x${'a'.repeat(40)}`,
    compose: list(components, (i) => component(MAX_COMPONENT_NAME_LENGTH, i, { repoauth: wide(15_000) })),
    instances: config.fluxapps.maximumInstances,
    contacts: list(5, () => wide(75)),
    geolocation: list(10, () => wide(50)),
    expire: maxExpire,
    nodes: list(120, () => wide(70)),
    staticip: false,
    datacenter: false,
    enterprise: 'A'.repeat(MAX_ENTERPRISE_LENGTH),
  };
}

/** An encrypted spec as a client sends it, its enterprise string at the enterprise limit. */
function encryptedAtLimit() {
  return {
    ...largestV8Decrypted(1), compose: [], contacts: [], enterprise: 'A'.repeat(MAX_ENTERPRISE_LENGTH),
  };
}

/** A broadcast frame as serialiseAndSignFluxBroadcast sends it, every field at its longest. */
function frameBytes(appSpecifications) {
  return worstBytes({
    version: 1,
    timestamp: 0,
    pubKey: 'a'.repeat(130),
    signature: 'a'.repeat(132),
    data: {
      type: 'fluxappregister',
      version: 1,
      appSpecifications,
      hash: 'a'.repeat(64),
      timestamp: 0,
      signature: 'a'.repeat(132),
      clientTag: 'a'.repeat(64),
      clientTagHeight: 0,
      clientTagCap: 0,
    },
  });
}

/**
 * The error the submission rules refuse a spec with, or null when they take it. A v8
 * enterprise spec is judged as a node judges it once decrypted: its contents, without
 * the ciphertext.
 */
async function refusal(spec) {
  const flux = await loadSpecLibrary();
  const context = { chain: flux.Chain.MAIN, height: HEIGHT };
  try {
    if (spec.enterprise) {
      const contents = { ...spec };
      delete contents.enterprise;
      await flux.versionClassFor(contents.version).fromPrivateSubmission(contents, context);
    } else {
      await flux.versionClassFor(spec.version).fromSubmission(spec, context);
    }
  } catch (error) {
    return error;
  }
  return null;
}

describe('gossip message size tests', () => {
  before(async function loadLibrary() {
    this.timeout(30_000);
    const flux = await loadSpecLibrary();
    maxExpire = flux.Chain.MAIN.blocksFor(flux.MAX_SUBSCRIPTION_SECONDS, HEIGHT);
  });

  it('the submission rules take a v7 component with every field at its limit', async () => {
    expect(await refusal(largestV7(1))).to.equal(null);
  });

  it('the submission rules refuse a v7 spec one secret character over the limit', async () => {
    const spec = largestV7(1);
    spec.compose[0].secrets += WIDE;
    const refused = await refusal(spec);
    expect(refused?.errors?.map((error) => error.path.join('.')), 'the fields refused').to.deep.equal([`compose.${spec.compose[0].name}.secrets`]);
  });

  it('the submission rules take a decrypted v8 enterprise component with every field at its limit', async () => {
    expect(await refusal(largestV8Decrypted(1))).to.equal(null);
  });

  // Every component at its limits is over the size a legacy spec may have, so the largest
  // spec a node takes is one at that size.
  it('the submission rules refuse a spec over their size cap, and a spec at it travels under the per-message limit', async () => {
    const refused = await refusal(largestV7());
    const [{ code, meta }] = refused.errors;
    expect(code).to.equal('DOCUMENT_TOO_LARGE');
    const envelope = frameBytes({}) - Buffer.byteLength('{}');
    expect(envelope + meta.maxBytes).to.be.below(config.fluxapps.gossipMessageMaxBytes);
    expect((await refusal(largestV8Decrypted())).errors[0].code, 'a decrypted v8 spec').to.equal('DOCUMENT_TOO_LARGE');
  });

  it('a decrypted v8 spec at the size cap encrypts to an enterprise string within the enterprise limit', async () => {
    const { errors: [{ meta }] } = await refusal(largestV8Decrypted());
    // RSA-wrapped key, nonce, ciphertext of the spec's bytes and tag, base64
    expect(Math.ceil((256 + 12 + meta.maxBytes + 16) / 3) * 4).to.be.at.most(MAX_ENTERPRISE_LENGTH);
  });

  it('the largest encrypted v8 spec is taken, and its frame is under the per-message limit', () => {
    const wire = encryptedAtLimit();
    expect(() => verifyEncryptedSpec(wire)).to.not.throw();
    expect(frameBytes(wire)).to.be.below(config.fluxapps.gossipMessageMaxBytes);
  });

  it('an encrypted spec with an enterprise string one character over the limit is refused', () => {
    const wire = encryptedAtLimit();
    wire.enterprise += 'A';
    expect(() => verifyEncryptedSpec(wire)).to.throw(`Maximum of ${MAX_ENTERPRISE_LENGTH} characters`);
  });

  it('the harness sends either side of the limits the product holds', async () => {
    const flux = await loadSpecLibrary();
    expect(harnessLimits).to.deep.equal({
      GOSSIP_MESSAGE_MAX_BYTES: config.fluxapps.gossipMessageMaxBytes,
      PEER_FRAME_MAX_BYTES: config.fluxapps.peerFrameMaxBytes,
      LEGACY_APP_MESSAGE_MAX_BYTES: flux.SealedSpecV8.maxWireBytes + (4 * 1024),
      MAX_ENTERPRISE_LENGTH,
      INSTALL_ERROR_MAX_LENGTH,
    });
  });

  it('a sync answer batch holds any message a node takes', () => {
    expect(config.fluxapps.syncAnswerBatchBytes).to.be.at.least(config.fluxapps.gossipMessageMaxBytes);
  });

  it('the frame limit holds a full sync answer: its events, their separators and its envelope', () => {
    const { syncAnswerBatchBytes, syncAnswerBatchSize, peerFrameMaxBytes } = config.fluxapps;
    const envelope = {
      version: 1,
      timestamp: Date.now(),
      pubKey: '04'.repeat(65),
      signature: 'A'.repeat(88),
      data: { type: 'fluxappinstallingerrorsync', version: 1, messages: [], done: false },
    };
    // `T<ms>|`, inside `M<64 hex><number>|`: the transmission time and the link MAC.
    const prefixes = 16 + 86;

    expect(syncAnswerBatchBytes + syncAnswerBatchSize + JSON.stringify(envelope).length + prefixes).to.be.at.most(peerFrameMaxBytes);
    expect(config.fluxapps.wsMaxPayloadBytes).to.be.above(peerFrameMaxBytes);
  });
});
