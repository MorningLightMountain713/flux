'use strict';

const { getSpecBackend } = require('../utils/specLibs');
const signatureVerifier = require('../signatureVerifier');
const benchmarkService = require('../benchmarkService');
const { verifyEd25519OpenSsl } = require('../utils/arcaneAttestation');
const { nodeChain } = require('../utils/nodeChain');

async function deserializeMessage(message) {
  const { ConfirmedAppEventLegacy, ConfirmedAppEvent } = await getSpecBackend();
  if (message.version === 2) {
    return ConfirmedAppEvent.deserialize(message, { chain: nodeChain() });
  }
  return ConfirmedAppEventLegacy.deserialize(message, { chain: nodeChain() });
}

async function deserializeTempMessage(message) {
  const { SignedAppEventLegacy, SignedAppEvent } = await getSpecBackend();
  if (message.version === 2) {
    return SignedAppEvent.deserialize(message, { chain: nodeChain() });
  }
  return SignedAppEventLegacy.deserialize(message, { chain: nodeChain() });
}

async function verifyFn(payload, address, signature) {
  return signatureVerifier.verifySignature(payload, address, signature);
}

/**
 * The verifier for one door.
 *
 * Canonical signature form is an ingress rule: a live message is held to it,
 * a message the chain already carries is not. Replaying is how a node catches
 * up, and seven messages on chain carry a signature spelling the rule refuses,
 * so a replay held to it would leave those permanently unsyncable. Only the
 * encoding rules are dropped — the signature still has to be the signer's.
 *
 * @param {boolean} allowLegacyEncoding
 * @returns {(payload: object, address: string, signature: string) => Promise<boolean>}
 */
function verifierFor(allowLegacyEncoding) {
  if (!allowLegacyEncoding) return verifyFn;
  return async (payload, address, signature) => signatureVerifier.verifySignature(
    payload, address, signature, { allowLegacyEncoding: true },
  );
}

/**
 * Authorize an app event against the party entitled to make it.
 *
 * Who that is — the owner a registration names, the owner an update's app
 * already has, and the signers the chain names at the height — is flux-spec's
 * authorizeAppEvent. This supplies what only chain state answers: the app as it
 * stands (previousState, which the caller resolves from the app's active
 * registry row) and the height.
 *
 * @param {{appEvent: object, previousState: object|null, daemonHeight: number,
 *   verifyHash?: boolean, extraSigners?: string[],
 *   allowLegacyEncoding?: boolean}} params - allowLegacyEncoding marks a
 *   replay: the message is already on chain, so it is judged by whether the
 *   signer is right, not by how the signature is spelled.
 */
async function authorize({
  appEvent, previousState, daemonHeight, verifyHash = true, extraSigners = [],
  allowLegacyEncoding = false,
}) {
  if (verifyHash) {
    const hashResult = appEvent.verifyHash();
    if (!hashResult.valid) {
      throw new Error('Invalid Flux App hash received');
    }
  }

  const { authorizeAppEvent } = await getSpecBackend();
  const result = await authorizeAppEvent(appEvent, {
    verifyFn: verifierFor(allowLegacyEncoding),
    previousState,
    height: daemonHeight,
    extraSigners,
  });
  if (result.valid) return { valid: true, signer: result.signer };

  throw new Error(
    'Received signature does not correspond with Flux App owner or Flux App specifications are not properly formatted',
  );
}

/**
 * Request an arcane attestation from the local secure backend for an encrypted spec.
 *
 * Signs over the spec's contentHash AND a hash of the sealed wire form, proving
 * a genuine secure backend both validated this content and produced these bytes.
 * The second half is what a non-Arcane node can actually check: it cannot
 * decrypt, so contentHash alone tells it nothing about the envelope in its hand.
 *
 * Sent as a payload with no domain — the backend prefixes it under the `app`
 * purpose and signs with that purpose's own key, so the caller cannot mint bytes
 * shaped like another protocol's message.
 *
 * Only the originating Arcane node calls this; relayers carry the attestation
 * as-is. Throws on backend failure — this is our own broadcast, so the
 * submission should fail loudly rather than broadcast an unattested encrypted
 * spec.
 *
 * @param {string} contentHash
 * @param {object} specBlob - the sealed wire form being broadcast
 * @returns {Promise<string>} base64 Ed25519 signature
 */
async function requestAttestation(contentHash, specBlob) {
  const backend = await getSpecBackend();
  const message = backend.buildArcaneAttestPayload(
    contentHash,
    backend.envelopeHash(specBlob),
  );
  const response = await benchmarkService.attest({
    message,
    purpose: backend.ARCANE_ATTEST_PURPOSE,
  });
  // A successful benchmark reply rides as a JSON string in data (the same shape
  // contentBlobService unwraps); parse it before reading the signature.
  const ok = response && response.status === 'success';
  const data = ok && typeof response.data === 'string' ? JSON.parse(response.data) : response && response.data;
  if (!ok || !data || !data.signature) {
    const detail = (data && data.message) || (response && response.data) || 'unknown error';
    throw new Error(`Failed to obtain arcane attestation: ${detail}`);
  }
  return data.signature;
}

/**
 * Verify an event's arcane attestation against this chain's `app` attestation key.
 *
 * Local-only (the key flux-spec holds for the chain, verified through OpenSSL),
 * so any node — Arcane or not — can verify without a secure backend.
 *
 * Async because the library's verifyArcaneAttestation is, and the caller MUST
 * await it. The result is a Promise and a Promise is truthy, so an unawaited
 * `if (!verifyAttestation(event))` is a gate that never fires — on the check
 * that decides whether an encrypted message is stored and relayed at all.
 * verifyEd25519OpenSsl itself is synchronous; awaiting a boolean is that
 * boolean.
 *
 * @param {object} appEvent - SignedAppEvent or ConfirmedAppEvent
 * @returns {Promise<boolean>}
 */
async function verifyAttestation(appEvent) {
  return appEvent.verifyArcaneAttestation(nodeChain(), { verify: verifyEd25519OpenSsl });
}

async function computeOutboundHash({
  type, envelopeVersion, specBlob, contentHash, timestamp, extend, signature,
}) {
  const backend = await getSpecBackend();
  if (envelopeVersion === 2) {
    if (!contentHash) {
      throw new Error('computeOutboundHash: envelope v2 requires contentHash');
    }
    return backend.computeMessageHashV2(type, envelopeVersion, contentHash, timestamp, extend, signature);
  }
  if (!specBlob) {
    throw new Error('computeOutboundHash: envelope v1 requires specBlob');
  }
  return backend.computeMessageHash(type, envelopeVersion, specBlob, timestamp, signature);
}

module.exports = {
  deserializeMessage,
  deserializeTempMessage,
  authorize,
  requestAttestation,
  verifyAttestation,
  computeOutboundHash,
  _internal: {
    verifyFn,
    verifierFor,
  },
};
