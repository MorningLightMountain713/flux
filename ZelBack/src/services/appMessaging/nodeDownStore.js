'use strict';

const config = require('config');

const dbHelper = require('../dbHelper');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const networkStateService = require('../networkStateService');
const signatureVerifier = require('../signatureVerifier');
const downCertificates = require('../quorumGrant/downCertificates');
const { APP_STATE_EVENT_TYPES } = require('./messageStore');
const { globalAppStateEvents, CLOCK_SKEW_ALLOWANCE_MS, NODE_DOWN_GRACE_MS } = require('../utils/appConstants');
const {
  verifyCertificate,
  standingRowsHold,
  PLACEMENT_FREEZE_ROWS,
  LOCKOUT_ROWS,
  RECORD_LIFETIME_MS,
  VERDICT_LIFETIME_BLOCKS,
  FUTURE_BLOCKS_TOLERANCE,
  DROP_REASON,
} = require('../utils/nodeDownCertificates');
const { normalizeSocketAddress } = require('../utils/socketAddressUtils');
const { listedOutpointAt } = require('../utils/nodeListLookup');
const { LIE_REASON, verifyLieCertificate } = require('../utils/stopStatements');

// The nodedown record store: one row PER DEATH, keyed on the death's number
// — the number the jury counted it as, carried in the certificate as the
// middle of its quorum (nodeDownCertificates.deathOf). Every juror whose pile
// crosses the quorum assembles its own certificate, so one death reaches a
// node under several; keyed on the number they are one row, and a copy
// arriving later is refused as the same death whatever its assembler, its
// height, or the order it came in. The rungs' count is the rows. A
// certificate whose jurors named no number (none could read their count) is
// keyed on its height, as every certificate was before 2026-09-07.
// Verification runs at EVERY intake, gossip and sync alike, and an invalid
// certificate is never stored and never relayed — a forgery dies at its
// first hop.
//
// Record semantics throughout: a row STANDS while it is unexpired and no
// announcement from the subject - its apprunning or its nodealive record -
// carries broadcastedAt >= the row's (the pipeline's own $gte rule). An arriving
// certificate is a duplicate only while a standing row exists; a refuted or
// lapsed row means a new incident and a new row. No window, no timer.

/**
 * Cold verification of one certificate: jury recomputed at the NAMED
 * fingerprint from the in-memory membership history, each verdict's signature
 * against its juror's owner, strict exact-or-refuse.
 *
 * @param {object} certificate {subject, assembler, height, fingerprint, verdicts[]}
 * @returns {Promise<{valid: boolean, subject: string|null, reason: string,
 *   counted?: number, needed?: number, discarded?: object}>}
 */
async function verifyNodeDownCertificate(certificate) {
  // A proven lie: the subject's own two statements are the evidence.
  if (certificate?.reason === LIE_REASON && typeof certificate.subject === 'string') {
    const listed = networkStateService.networkState()
      .find((node) => `${node.txhash}:${node.outidx}` === certificate.subject) ?? null;
    const check = await verifyLieCertificate(certificate, listed);
    return { valid: check.valid, subject: check.valid ? certificate.subject : null, reason: check.reason };
  }
  if (
    !certificate
    || typeof certificate.subject !== 'string'
    || typeof certificate.fingerprint !== 'string'
    || !Number.isFinite(certificate.height)
    || !Array.isArray(certificate.verdicts)
  ) {
    return { valid: false, subject: null, reason: 'malformed' };
  }

  const topology = networkStateService.nodeDownTopology();
  const height = networkStateService.chainHeight();
  if (!topology || height === null) {
    return { valid: false, subject: null, reason: 'not_ready' };
  }
  if (certificate.height > height + FUTURE_BLOCKS_TOLERANCE) {
    return { valid: false, subject: null, reason: 'future_height' };
  }

  const watchers = topology.juryAt(certificate.fingerprint, certificate.subject);
  if (watchers === null) {
    return { valid: false, subject: null, reason: 'unknown_fingerprint' };
  }
  const sameJury = topology.sameJuryFor(certificate.subject, certificate.fingerprint)
    || new Set([certificate.fingerprint]);
  const cotenants = topology.cotenants(certificate.subject, watchers);

  // Verdict freshness is measured at the CERTIFICATE's height, not this
  // reader's: the window proves the verdicts were fresh when the quorum
  // formed, and a record stands for six hours — a reader measuring against
  // its own height could never restore a certificate older than the verdict
  // lifetime, unsyncing the record for almost all of its life. Total age is
  // bounded by the record lifetime at intake, and the future check above
  // keeps the anchor honest against this reader's chain.
  const verdict = await verifyCertificate(
    certificate,
    watchers,
    sameJury,
    (entries) => signatureVerifier.verifySignatures(
      entries.map(({ owner, payload, signature }) => ({ message: payload.toString(), address: owner, signature })),
      { allowLegacyEncoding: true },
    ),
    certificate.height,
    VERDICT_LIFETIME_BLOCKS,
    cotenants,
  );
  return {
    valid: verdict.accepted,
    subject: verdict.accepted ? certificate.subject : null,
    reason: verdict.reason,
    counted: verdict.counted,
    needed: verdict.needed,
    discarded: verdict.discarded,
  };
}

function eventsCollection() {
  const db = dbHelper.databaseConnection();
  return db.db(config.get('database.appsglobal.database')).collection(globalAppStateEvents);
}

/**
 * The highest death number among the subject's live rows: zero with none.
 *
 * @param {Array<object>} live rows from liveRowsFor
 * @returns {number}
 */
function highestDeathOf(live) {
  return live.reduce((most, row) => (Number.isInteger(row.death) && row.death > most ? row.death : most), 0);
}

/**
 * Which death of the subject a verdict cast now would name: the highest
 * number among the rows this node holds live, plus one. From the rows and
 * nothing else — no memory beyond them: the rows are the same on every node
 * to within seconds, a restart changes nothing, and when the window empties
 * every juror starts again at one together. A memory that outlived the rows
 * would have a restarted juror and a continuous one name different numbers
 * for one death, and a release splits every jury that way.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<number>}
 */
async function nextDeathFor(subject) {
  return highestDeathOf(await liveRowsFor(subject)) + 1;
}

const RECORD_STATE = Object.freeze({
  STANDING: 'standing',
  REFUTED: 'refuted',
  NONE: 'none',
});

/**
 * The subject's unexpired nodedown rows. Expiry is checked here as well as
 * by the TTL index — a TTL sweep lags deletion by up to a minute.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<Array<object>>}
 */
async function liveRowsFor(subject) {
  const rows = await eventsCollection()
    .find({ type: APP_STATE_EVENT_TYPES.NODEDOWN, subject })
    .toArray();
  const now = Date.now();
  return rows.filter((row) => new Date(row.expireAt).getTime() > now);
}

/**
 * Every unexpired nodedown row for a subject as the message that carried it,
 * oldest first — what a door hands a locked-out dialer before it closes, so
 * the dialer's own store can reach the count whichever rows it missed while
 * it was dark.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<Array<{certificate: object, broadcastedAt: number}>>}
 */
async function certificatesFor(subject) {
  const rows = await liveRowsFor(subject);
  return rows
    .sort((a, b) => new Date(a.broadcastedAt) - new Date(b.broadcastedAt))
    .map((row) => ({
      certificate: row.data.certificate,
      broadcastedAt: new Date(row.broadcastedAt).getTime(),
    }));
}

// A subject's own announcements, each a return: its running apps, and its
// alive record, which a node sends whether or not it runs an app.
const ANNOUNCEMENT_TYPES = [APP_STATE_EVENT_TYPES.APPRUNNING, APP_STATE_EVENT_TYPES.NODEALIVE];

// Subjects this node last read with a standing record, so the read that first
// finds one refuted publishes the edge. A refutation is derived at read time,
// never written, so a read is the only place it can be seen to happen.
// Tracked only while the event stream is on.
const readStanding = new Set();

/**
 * The subject's freshest unexpired nodedown row and the announcement that
 * refuted it, if any.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<{row: object, refutation: object|null} | null>}
 */
async function latestRecordFor(subject) {
  const live = await liveRowsFor(subject);
  if (!live.length) {
    readStanding.delete(subject);
    return null;
  }
  const row = live.reduce((newest, candidate) => (
    new Date(candidate.broadcastedAt) > new Date(newest.broadcastedAt) ? candidate : newest
  ));

  const refutation = await eventsCollection().findOne({
    type: { $in: ANNOUNCEMENT_TYPES },
    outpoint: subject,
    broadcastedAt: { $gte: new Date(row.broadcastedAt) },
  });
  noteRefutationEdge(subject, Boolean(refutation));
  return { row, refutation: refutation || null };
}

function noteRefutationEdge(subject, refuted) {
  if (!fluxEventBus.enabled) return;
  if (!refuted) {
    readStanding.add(subject);
    return;
  }
  if (!readStanding.delete(subject)) return;
  fluxEventBus.publish('nodedown:refuted', { subject });
}

/**
 * Intake for a nodedown broadcast, gossip and sync paths alike.
 *
 * @param {object} params
 * @param {object} params.message {certificate, broadcastedAt}
 * @param {object} [params.envelope] the broadcast envelope, stored verbatim
 * @returns {Promise<{accepted: boolean, rebroadcast: boolean, reason: string}>}
 */
async function handleNodeDownEvent({ message, envelope = null }) {
  try {
    const certificate = message?.certificate;
    const broadcastedAt = message?.broadcastedAt;
    if (!certificate || !Number.isFinite(broadcastedAt)) {
      return { accepted: false, rebroadcast: false, reason: 'malformed' };
    }
    const skew = Number.isFinite(CLOCK_SKEW_ALLOWANCE_MS) ? CLOCK_SKEW_ALLOWANCE_MS : 0;
    const now = Date.now();
    if (broadcastedAt > now + skew) {
      return { accepted: false, rebroadcast: false, reason: 'future' };
    }
    if (broadcastedAt + RECORD_LIFETIME_MS <= now) {
      return { accepted: false, rebroadcast: false, reason: 'expired' };
    }

    const check = await verifyNodeDownCertificate(certificate);
    if (!check.valid) {
      return { accepted: false, rebroadcast: false, reason: check.reason };
    }

    // The drop the jury saw. A certificate whose verdicts saw none dates it
    // from its broadcast. A drop after the broadcast (beyond skew) or older
    // than two graces before it is not this death: the derivation negates
    // the subject's rows at since + the grace, so since is what a stored
    // certificate is FOR, and it is bounded here against the one wall-clock
    // fact every reader holds — the row's broadcast time.
    const since = certificate.since ?? broadcastedAt;
    const reason = certificate.reason ?? DROP_REASON.UNANNOUNCED;
    if (since > broadcastedAt + skew || broadcastedAt - since > 2 * NODE_DOWN_GRACE_MS) {
      return { accepted: false, rebroadcast: false, reason: 'since_out_of_range' };
    }

    // The identity of a death is its number (see the header). A copy of a
    // death this node holds — the same number under another assembler's
    // height, or its own row again over a sync — is refused without relay:
    // concurrent assemblies cost the fleet one flood. A number no live row
    // carries is a death not held, stored and counted: a higher one is a NEW
    // death, a lower one an OLDER death this node had missed. Neither reads
    // the subject's announcements, which the store keeps only the latest of
    // (one apprunning row per address), and neither depends on the order the
    // rows arrive in — a node hearing them after the subject's newest
    // announcement, or by a pull that serves them backwards, reaches the same
    // rows (formal/death-identity, nth-*).
    const death = Number.isInteger(certificate.death) && certificate.death > 0 ? certificate.death : null;
    let dedupKey = death !== null
      ? `nodedown:${certificate.subject}:${death}`
      : `nodedown:${certificate.subject}:h${certificate.height}`;
    // A proven lie is one row per lying process, whoever proved it.
    if (reason === LIE_REASON) dedupKey = `nodedown:${certificate.subject}:lie:${certificate.proof[0].data.processId}`;
    const live = await liveRowsFor(certificate.subject);
    if (live.some((row) => row.dedupKey === dedupKey)) {
      return { accepted: false, rebroadcast: false, reason: 'same_death' };
    }
    const latestAnnounce = await eventsCollection().findOne(
      { type: { $in: ANNOUNCEMENT_TYPES }, outpoint: certificate.subject },
      { sort: { broadcastedAt: -1 }, projection: { broadcastedAt: 1 } },
    );
    const announcedAt = latestAnnounce ? new Date(latestAnnounce.broadcastedAt).getTime() : null;
    const heldMax = highestDeathOf(live);
    if (death !== null && death > heldMax && live.length) {
      // A number above every row held is a NEW death, and a new death needs
      // a return: while the newest record stands unrefuted there has been
      // none, so this is a copy under a number one higher — the window's
      // last row expired between two jurors' looks and the quorums split
      // across it. Refused without relay; a node that merely lacks the
      // subject's return yet refuses for now and takes the row on its next
      // delivery, once the announcement is in.
      const newest = live.reduce((a, b) => (new Date(b.broadcastedAt) > new Date(a.broadcastedAt) ? b : a));
      if (announcedAt === null || announcedAt < new Date(newest.broadcastedAt).getTime()) {
        return { accepted: false, rebroadcast: false, reason: 'already_standing' };
      }
    }
    // News, or a past incident? A certificate is not news when the subject
    // has announced since its drop — the one announcement the store holds is
    // exactly that fact — or when a later death is already held.
    const superseded = (announcedAt !== null && since <= announcedAt) || (death !== null && heldMax > death);

    // Filed at the address its jury probed: the subject's in the membership
    // the certificate was cast under, which every verifier has rebuilt to
    // check it, so every node files one certificate at one address whatever
    // the list says when it arrives. A proven lie names no membership and is
    // filed where the list holds the subject now.
    const cast = certificate.fingerprint ? networkStateService.membershipAt(certificate.fingerprint) : null;
    const listed = (cast ?? networkStateService.networkState())
      .find((node) => `${node.txhash}:${node.outidx}` === certificate.subject);
    const ip = listed ? normalizeSocketAddress(listed.ip) : null;

    await eventsCollection().updateOne(
      {
        type: APP_STATE_EVENT_TYPES.NODEDOWN,
        dedupKey,
      },
      {
        $set: {
          type: APP_STATE_EVENT_TYPES.NODEDOWN,
          dedupKey,
          subject: certificate.subject,
          ip,
          broadcastedAt: new Date(broadcastedAt),
          since: new Date(since),
          reason,
          death,
          expireAt: new Date(broadcastedAt + RECORD_LIFETIME_MS),
          data: { certificate },
          envelope,
          receivedAt: new Date(),
        },
      },
      { upsert: true },
    );
    return {
      accepted: true, rebroadcast: true, reason: 'stored', superseded,
    };
  } catch (err) {
    log.error(`nodeDownStore.handleNodeDownEvent: ${err.message}`);
    return { accepted: false, rebroadcast: false, reason: 'error' };
  }
}

/**
 * R5a+b: the standing certificate for a node, or null — standing means
 * unexpired AND unrefuted. Carries the record's broadcastedAt so the $gte
 * refutation rule is checkable against it.
 *
 * @param {string} outpoint
 * @returns {Promise<object|null>}
 */
async function standingCertificateFor(outpoint) {
  const held = await latestRecordFor(outpoint);
  if (!held || held.refutation) return null;
  return {
    ...held.row.data.certificate,
    broadcastedAt: new Date(held.row.broadcastedAt).getTime(),
  };
}

/**
 * Where the subject's latest record stands, named by its row key so a
 * reader can tell one record's lapse from the next record's.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<{state: string, key: string|null}>} state is a RECORD_STATE
 */
async function recordStateFor(subject) {
  const held = await latestRecordFor(subject);
  if (!held) return { state: RECORD_STATE.NONE, key: null };
  return {
    state: held.refutation ? RECORD_STATE.REFUTED : RECORD_STATE.STANDING,
    key: held.row.dedupKey,
  };
}

/**
 * The rungs for a subject, counted over every unexpired certification row —
 * refuted ones included, since each is a death the network certified. Rows
 * are synced, so every node counts the same.
 */
async function rowExpiries(subject) {
  const live = await liveRowsFor(subject);
  return live.map((row) => new Date(row.expireAt).getTime());
}

/**
 * Placement freeze: the subject's own spawner declines new apps; nothing
 * else changes.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<{frozen: boolean, count: number, liftsAt: number|null}>}
 */
async function placementFreezeFor(subject) {
  const { held, count, liftsAt } = standingRowsHold(await rowExpiries(subject), Date.now(), PLACEMENT_FREEZE_ROWS);
  return { frozen: held, count, liftsAt };
}

/**
 * Lockout: peers refuse the subject's inbound, its jurors stand down, and
 * it removes every app it holds.
 *
 * @param {string} subject collateral outpoint
 * @returns {Promise<{lockedOut: boolean, count: number, liftsAt: number|null}>}
 */
async function lockoutFor(subject) {
  const { held, count, liftsAt } = standingRowsHold(await rowExpiries(subject), Date.now(), LOCKOUT_ROWS);
  return { lockedOut: held, count, liftsAt };
}

/**
 * The listed subject at an address — what a node has for itself before it
 * knows its outpoint. An address the list does not carry has no rows.
 *
 * @param {string} socketAddress ip or ip:port
 * @returns {string|null} outpoint
 */
function listedSubjectAt(socketAddress) {
  return listedOutpointAt(networkStateService.networkState(), socketAddress);
}

async function placementFreezeForAddress(socketAddress) {
  const subject = listedSubjectAt(socketAddress);
  if (!subject) return { frozen: false, count: 0, liftsAt: null };
  return placementFreezeFor(subject);
}

async function lockoutForAddress(socketAddress) {
  const subject = listedSubjectAt(socketAddress);
  if (!subject) return { lockedOut: false, count: 0, liftsAt: null };
  return lockoutFor(subject);
}

/**
 * The announcement that revoked the subject's latest certificate, or null —
 * a merely-lapsed certificate has none, so its cancellation stands.
 *
 * @param {string} outpoint
 * @returns {Promise<object|null>}
 */
async function refutationFor(outpoint) {
  const held = await latestRecordFor(outpoint);
  if (!held || !held.refutation) return null;
  return {
    broadcastedAt: new Date(held.refutation.broadcastedAt).getTime(),
    data: held.refutation.data ?? null,
    envelope: held.refutation.envelope ?? null,
  };
}

/**
 * The $gte rule: the subject's announcement supersedes the certificate when
 * stamped at or after it — a tie goes to the announcement, or a returning
 * node waits out a block it already survived.
 *
 * @param {object} refutation {broadcastedAt}
 * @param {object} certificate {broadcastedAt}
 * @returns {boolean}
 */
function verifyRefutation(refutation, certificate) {
  const alive = refutation?.broadcastedAt;
  const cert = certificate?.broadcastedAt;
  if (!Number.isFinite(alive) || !Number.isFinite(cert)) return false;
  return alive >= cert;
}

/**
 * Wire this store in as the grant plane's certificate provider. Called once
 * at service wiring; until then the plane stays inert and fail-closed.
 */
function registerWithGrantPlane() {
  downCertificates.registerProvider({
    standingCertificateFor,
    refutationFor,
    verifyCertificate: async (certificate) => {
      const check = await verifyNodeDownCertificate(certificate);
      return { valid: check.valid, subject: check.subject };
    },
    verifyRefutation,
  });
}

module.exports = {
  RECORD_STATE,
  verifyNodeDownCertificate,
  handleNodeDownEvent,
  standingCertificateFor,
  certificatesFor,
  listedSubjectAt,
  recordStateFor,
  placementFreezeFor,
  placementFreezeForAddress,
  lockoutFor,
  lockoutForAddress,
  nextDeathFor,
  refutationFor,
  verifyRefutation,
  registerWithGrantPlane,
};
