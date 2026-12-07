'use strict';

const signatureVerifier = require('../signatureVerifier');
const { getSpec } = require('../utils/specLibs');

// The owner generation record: one signed object that retires a grant key's
// current world and names the moment the next one is drawn from. It is the
// §8.3 re-found for founding (a new write-once round) and the tier-2 referee
// re-roll for dark committees (§7.1) — one record, both jobs, because both
// are the same statement: "for my app, this role, generation N, as of block
// H, as the owner from block F."
//
// Signed by the APP OWNER's key — the ZelID that signs every registration
// and update — never a node key: nodes relay and verify it, no node may
// mint it. FluxOS never holds this key; the record arrives already signed
// from the owner's own tooling, exactly like an app registration does.
//
// The record, its signed text and its hash are flux-spec's
// (OwnerGenerationRecord): the frontend signs what the library says, and every
// node verifies the same string.

/**
 * The record a relayed or stored form holds, read once at each intake.
 * @param {object} raw {identity, role, generation, height, at, ownedFrom, ...}
 * @returns {Promise<?object>} flux-spec's OwnerGenerationRecord; null when a
 *   field is not of its type
 */
async function read(raw) {
  const { OwnerGenerationRecord, ValidationError } = await getSpec();
  try {
    return OwnerGenerationRecord.from(raw);
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
}

/**
 * Whether the record is signed by the given owner. The owner is looked up by
 * the VERIFIER from its own copy of the app's history — never taken from the
 * record, or anyone could name a friendly "owner".
 *
 * @param {object} record flux-spec's OwnerGenerationRecord
 * @param {string} signature the owner's signature over the record's text
 * @param {string} owner an owner of the app (ZelID)
 * @returns {Promise<boolean>}
 */
async function verify(record, signature, owner) {
  if (!owner || typeof signature !== 'string' || !signature) return false;
  // An owner's word, held to the owner rule; a stored record is judged on who
  // signed it, not on how the signature is spelled.
  return signatureVerifier.verifySignature(record.text, owner, signature, { allowLegacyEncoding: true });
}

module.exports = {
  read,
  verify,
};
