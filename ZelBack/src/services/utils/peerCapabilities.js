'use strict';

const linkCrypto = require('./linkCrypto');

/**
 * What this build understands, advertised at the handshake.
 *
 * A capability is how two nodes on different releases agree which form of
 * something to use, so a peer is sent - and held to - what it advertised,
 * never what its version implies. Adding a name here is what makes a new
 * behaviour reachable; removing one retires the old form for everybody.
 *
 * Declared apart from the socket so the harness can enumerate it: suite 121
 * drives its matrix off this list, and a capability added without a case is a
 * failing suite rather than a gap nobody notices.
 */
// The capability of a peer that holds a mutual duty on its designated dialer.
const DESIGNATED_DIALER = 'designatedDialer';

const FLUX_CAPABILITIES = Object.freeze([
  'transmissionTimestamps',
  'peerExchange',
  'binaryMessages',
  'appStateSync',
  // This build answers a state-sync request it cannot usefully serve with a
  // refusal, instead of an empty batch that reads as a completed survey. A peer
  // that does not claim it cannot tell us it knows nothing, so it is still held
  // to the uptime proxy - see getEligibleSyncPeers.
  'appStateSyncRefusal',
  // This build tells a peer whose state-sync request it declined when it can
  // answer it (stateSyncReady), and asks again a peer that tells it the same.
  'appStateSyncReady',
  'appInstallingClaims',
  'limitCounterRecords',
  'masterlease',
  // This build signs a sync request over a domain-separated payload, where the
  // field boundaries are in the encoding rather than in the values. A peer that
  // does not claim it is sent, and held to, the run-together form.
  'syncSigV2',
  // This build speaks the policy bundle protocol - it answers fluxpolicyrequest and
  // understands an adoption announcement. A peer that does not claim it is not a quiet
  // participant, it is not a participant: asking it spends a window waiting for a reply
  // that cannot come, and announcing to it logs an unrecognised type on its side.
  'policyBundle',
  // This build authenticates links between Arcane nodes (services/arcaneLink.js).
  // Only an Arcane node claims it: a legacy node's fluxbench cannot derive the
  // link secret.
  ...(process.env.FLUXOS_PATH ? [linkCrypto.CAPABILITY] : []),
  // This build signs its stop: before it closes a held connection with a stop
  // code it sends that peer its signed stop statement (utils/processIdentity),
  // and as a juror it honours a stop code only with one. A peer that does not
  // claim it is sent the close alone.
  'processStop',
  // This build answers a fluxapprequest v3 - a list of message hashes - with the
  // contents it holds in signed fluxappmessagesync frames, capped by bytes, the
  // last naming the hashes it does not hold. A peer that does not claim it is
  // asked by v2, one message per hash.
  'appMessageBatch',
  // This build holds a mutual duty's one connection on its designated dialer
  // (PeerRings.designatedDialer): a crossing keeps the dialer's connection, and
  // the dialer replaces one the peer opened with its own. A pair with a peer
  // that does not claim it keeps the connection the lower address dialed.
  DESIGNATED_DIALER,
]);

module.exports = { FLUX_CAPABILITIES, DESIGNATED_DIALER };
