'use strict';

/* eslint-disable no-underscore-dangle */
const config = require('config');
const hash = require('object-hash');
const WebSocket = require('ws');
const { TTLCache } = require('@isaacs/ttlcache');
const log = require('../lib/log');
const { callerAddress } = require('./utils/apiSocket');
const serviceHelper = require('./serviceHelper');
const messageStore = require('./appMessaging/messageStore');
const admissionQuorum = require('./appMessaging/admissionQuorum');
const tempMessageHold = require('./appMessaging/tempMessageHold');
const nodeDownService = require('./nodeDownService');
const nodeStartupRepository = require('./appDatabase/nodeStartupRepository');
const messageVerifier = require('./appMessaging/messageVerifier');
const appsRepository = require('./appDatabase/appsRepository');
const ingressAttestationService = require('./appMessaging/ingressAttestationService');
const ingressAttestationSyncService = require('./appMessaging/ingressAttestationSyncService');
const verificationHelper = require('./verificationHelper');
const fluxCommunicationMessagesSender = require('./fluxCommunicationMessagesSender');
const fluxBroadcastHelper = require('./utils/fluxBroadcastHelper');
const policyStore = require('./policyStore');
const fluxCommunicationUtils = require('./fluxCommunicationUtils');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const arcaneLink = require('./arcaneLink');
const messageHelper = require('./messageHelper');
const { peerManager, PEER_SOURCE, CLOSE_CODES } = require('./utils/peerState');
const globalState = require('./utils/globalState');
const limitCounter = require('./utils/limitCounter');
const cacheManager = require('./utils/cacheManager').default;
const networkStateService = require('./networkStateService');
const nodeConfirmationService = require('./nodeConfirmationService');
const capabilities = require('./utils/capabilities');
const {
  extractIp, extractPort, normalizeSocketAddress, parseSocketAddress, socketAddressesMatch,
} = require('./utils/socketAddressUtils');
const registryManager = require('./appDatabase/registryManager');
const contentSlotService = require('./appLifecycle/contentSlotService');
const contentManifestSyncService = require('./appMessaging/contentManifestSyncService');
const fluxEventBus = require('./utils/fluxEventBus');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('./utils/appSyncEvents');
const messageBatchRequests = require('./appMessaging/messageBatchRequests');
const { INTENT } = require('./utils/messageIntent');
const {
  NONE, ROUTE, register, declaredIntent, handlerFor, isOrdered, noteSkipped, unmetNeed,
} = require('./utils/messageRoutes');

const {
  announcementSeen, announcementStore, announcementPeers, wsPeerCache,
} = cacheManager;
// The hashes of app messages being handled from copies that cannot settle them (see
// dispatchFluxMessage), each only while its copy is handled.
const unsettledInHand = new Set();

// Messages this node asked for after a peer announced them, by message hash. A
// late message for a paid hash is relayed only when it arrived this way or by
// the delivery route, never when it answers this node's own request for the
// hash: a node catching up asks for hundreds its peers already hold. Kept as
// long as a relaying envelope is valid.
const fetchedAfterAnnouncement = new TTLCache({ max: 10_000, ttl: 5 * 60 * 1000 });

/* const LRUTest = {
  max: 25000000, // 25M
  ttl: 60 * 60 * 1000, // 1h
  maxAge: 60 * 60 * 1000, // 1h
};

const testListCache = new LRUCache(LRUTest); */

const {
  FluxPeerManager, DIRECTION, FLUX_VERSION, isValidPeerKey,
} = require('./utils/FluxPeerManager');
const { NetworkStateManager } = require('./utils/networkStateManager');
const { arrivedAuthenticated } = require('./utils/FluxPeerSocket');
const { FLUX_CAPABILITIES } = require('./utils/peerCapabilities');
const { NAK_REASON, buildSyncSignatureMessage, encodeHashRequest } = require('./utils/peerCodec');
const { networkHealthMonitor } = require('./utils/NetworkHealthMonitor');
const announcementFetch = require('./utils/announcementFetch');
const networkPath = require('./utils/networkPath');
const { signedBroadcast } = require('./utils/fluxBroadcastHelper');
const { wellFormed } = require('./utils/broadcastShape');
const nodeSignatures = require('./utils/nodeSignatures');
const { Privilege, authOf } = require('./utils/privileges');
const clockDrift = require('./clockDrift');
// RELEASED-FLEET COMPATIBILITY: delete with appMessaging/releasedFleetSigterm.
const releasedFleetSigterm = require('./appMessaging/releasedFleetSigterm');

// Upper bound of the random delay before each reconciler dial. Reciprocal
// duties make simultaneous crossing dials the common case; the jitter breaks
// the symmetry so a crossing loss cannot repeat in lockstep.
const DIAL_JITTER_MS = config.get('fluxapps.dialJitterMs');

// How a dial resolved, for the reconciler's settle callback. HELD: the pair
// holds a live connection (this dial's, or the survivor of a crossing race).
// FAILED: the dial resolved without one — evidence against the target.
// NO_DIAL: nothing was dialed, no evidence gained — retry later.
const DIAL_RESULT = Object.freeze({ HELD: true, FAILED: false, NO_DIAL: null });

// The broadcast type each signed event of a sync response carries.
const SIGNED_EVENT_TYPES = new Map([
  ['apprunning', 'fluxapprunning'],
  ['sigterm', 'fluxnodesigterm'],
  ['appremoved', 'fluxappremoved'],
  ['ipchanged', 'fluxipchanged'],
  ['masterlease', 'fluxmasterlease'],
  ['grantgeneration', 'fluxgrantgeneration'],
  ['nodealive', 'fluxnodealive'],
  ['addressreleased', 'fluxaddressreleased'],
]);

// How many events of a sync response are carried through verification and
// storage together. A response holds up to 2500, and each event fans out into a
// database operation per app it reports, so the whole response is never held at
// once.
const SYNC_EVENTS_PER_SLICE = 250;

/**
 * Fire the store's promotion signal: a just-stored temp message matched an
 * unresolved on-chain hash, so confirm it (spec materialization) off the hot path.
 * @param {object|null} promotion Promotion descriptor from storeAppTemporaryMessage.
 */
function schedulePromotion(promotion) {
  if (!promotion) return;
  setImmediate(() => {
    messageVerifier.checkAndRequestApp(promotion.hash, 2)
      .catch((err) => log.error(`Immediate promotion failed for ${promotion.hash}: ${err.message}`));
  });
}

/**
 * Announces an app message this node signs for its peers, as the relay of a
 * message delivered to it directly. A peer that lacks it fetches it after the
 * announcement, and relays it in turn.
 * @param {object} data The app message.
 * @returns {Promise<void>}
 */
async function announceAppMessage(data) {
  const signed = await fluxBroadcastHelper.serialiseAndSignFluxBroadcast(data);
  if (!signed) throw new Error('announceAppMessage - the broadcast could not be signed');
  announceToPeers(JSON.parse(signed));
}

/**
 * To handle temporary app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppMessages(message, fromIP, port) {
  try {
    const authenticated = arrivedAuthenticated(message);
    // A relay of a message this node is admitting, or holds for a quorum, is that
    // admission's: an authenticated one commits the held proposal.
    if (admissionQuorum.takeRelay(message.data?.hash, authenticated)) return;
    // Hash sync waits on a paid message missing here, and the registry is built from
    // what it stores, so it is not held for the registry.
    if (await tempMessageHold.isPaidAndMissing(message.data?.hash)) {
      // eslint-disable-next-line no-use-before-define
      settleHeldAppMessage({ message, from: `${fromIP}:${port}` }, await messageStore.storeAppTemporaryMessage(message.data, { frame: message, authenticated }));
      return;
    }
    await tempMessageHold.hold([{ message: message.data, authenticated, relay: { message, from: `${fromIP}:${port}` } }]);
  } catch (error) {
    // Not kept, so a copy from another peer has to be let through.
    announcementSeen.delete(hash(message.data));
    log.error(error);
    fluxEventBus.publish('network:appmessageRefused', {
      hash: message.data?.hash, type: message.data?.type, name: message.data?.appSpecifications?.name, reason: error.message,
    });
  }
}

const APP_MESSAGE_TYPES = new Set(['zelappregister', 'zelappupdate', 'fluxappregister', 'fluxappupdate']);

/**
 * An unpaid app message an authenticated peer proposes (admissionQuorum): check
 * it as any network message is checked, hold it pending, and write and relay it
 * only on that peer's commit.
 * @param {object} msg The proposal: {type, envelope}.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
async function handleAppProposal(msg, peer) {
  const { envelope } = msg;
  const appHash = envelope?.data?.hash;
  if (!admissionQuorum.isMessageHash(appHash) || !APP_MESSAGE_TYPES.has(envelope.data.type)) return;
  const { RECEIPT_STATE } = admissionQuorum;
  admissionQuorum.sendReceipt(peer, appHash, RECEIPT_STATE.RECEIVED);
  // Its checks read the registry, so a node rebuilding it holds no opinion.
  if (!capabilities.isUp('appRegistryConsistent')) {
    admissionQuorum.sendReceipt(peer, appHash, RECEIPT_STATE.REFUSED, 'its registry is not ready');
    return;
  }
  // Only the first proposal of a message runs its checks; every proposer is
  // answered from them.
  if (!admissionQuorum.openProposal(appHash, peer)) return;
  const refuse = (reason) => admissionQuorum.answerProposal(appHash, RECEIPT_STATE.REFUSED, reason);

  const { result: verdict, reason } = await fluxCommunicationUtils.verifyFluxBroadcast(envelope);
  if (verdict !== fluxCommunicationUtils.VerifyResult.OK) {
    refuse(`its envelope does not verify: ${reason ?? verdict}`);
    return;
  }
  if (!fluxCommunicationUtils.verifyTimestampInFluxBroadcast(envelope, Date.now())) {
    refuse('its envelope is outside the broadcast window');
    return;
  }
  if (await appsRepository.getPermanentMessage(appHash) || await appsRepository.getTempMessage(appHash)) {
    admissionQuorum.answerProposal(appHash, RECEIPT_STATE.HELD);
    return;
  }

  let refusal = null;
  let held = false;
  try {
    const stored = await messageStore.storeAppTemporaryMessage(envelope.data, {
      frame: envelope,
      authenticated: true,
      beforeWrite: async () => {
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.ADMISSION_BEFORE_HELD, appHash);
        held = true;
        return admissionQuorum.hold(appHash);
      },
      onRefusal: (reason) => { refusal = reason; },
    });
    if (stored?.rebroadcast === true) {
      fluxEventBus.publish('network:appmessage', { hash: appHash, type: envelope.data.type, name: envelope.data.appSpecifications?.name });
      announcementSeen.set(hash(envelope.data), true);
      announceToPeers(envelope, peer.key);
    } else if (!held) {
      refuse(refusal ?? (stored instanceof Error ? stored.message : 'not taken'));
    }
  } catch (error) {
    if (held) log.error(error);
    else refuse(error.message);
  }
}

/**
 * The admission protocol's messages, which arrive only in frames carrying a
 * valid link MAC.
 * @param {object} msg
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 */
function dispatchLinkMessage(msg, peer) {
  if (msg.type === ARCANE_PEERS_TYPE) {
    // eslint-disable-next-line no-use-before-define
    takeArcanePeers(msg, peer);
  } else if (msg.type === admissionQuorum.PROPOSAL) {
    handleAppProposal(msg, peer).catch((error) => log.error(error));
  } else if (msg.type === admissionQuorum.RECEIPT) {
    admissionQuorum.onReceipt(peer, msg);
  } else if (msg.type === admissionQuorum.COMMIT) {
    admissionQuorum.onCommit(peer, msg);
  }
}

/**
 * What a held message's check came to: passed on while its broadcast is fresh enough for
 * peers to take it, or reported as refused.
 * @param {{message: object, from: string}} held
 * @param {boolean|Error} outcome What the store answered, or the error that refused it.
 * @returns {void}
 */
function settleHeldAppMessage({ message, from }, outcome) {
  if (!message) {
    // A synced copy: nothing to relay, but a paid one's promotion is due.
    schedulePromotion(outcome?.promotion);
    return;
  }
  if (outcome instanceof Error) {
    log.warn(`handleAppMessages - message ${message.data?.hash} from ${from} rejected: ${outcome.message}`);
    fluxEventBus.publish('network:appmessageRefused', {
      hash: message.data?.hash, type: message.data?.type, name: message.data?.appSpecifications?.name, reason: outcome.message,
    });
    return;
  }
  if (!outcome) return;
  schedulePromotion(outcome.promotion);
  const lateAndAnnounced = Boolean(outcome.promotion) && fetchedAfterAnnouncement.has(hash(message.data));
  if (!outcome.rebroadcast && !lateAndAnnounced) return;
  fluxEventBus.publish('network:appmessage', { hash: message.data.hash, type: message.data.type, name: message.data.appSpecifications?.name });
  if (fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, Date.now())) announceToPeers(message, from);
}

/**
 * Verify and store an inbound ingress attestation, then flood it onward the
 * first time it is seen. The attestation's own signature (by the ingress node)
 * is what is verified; a bad or duplicate one is dropped without relay.
 * @param {object} message Parsed message object.
 * @param {string} fromIP Sender's IP.
 * @param {string} port Sender's node Api port.
 */
async function handleIngressAttestation(message, fromIP, port) {
  try {
    const result = await ingressAttestationService.receive(message.data);
    if (result instanceof Error) {
      log.warn(`handleIngressAttestation - from ${fromIP}:${port} rejected: ${result.message}`);
      return;
    }
    if (result.rebroadcast) {
      await fluxCommunicationMessagesSender.broadcastIngressAttestation(result.record);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * The broadcasts of a sync response that verify, and the node each speaks for.
 * Rejects when any of them could not be verified because the database did not
 * answer: the response is then not all recorded, and its peer has not answered.
 * @param {object[]} broadcasts
 * @param {string} label
 * @returns {Promise<{verified: object[], announcers: Map<object, object|null>}>}
 *   announcers is keyed by the broadcast object itself, so callers that already track
 *   broadcasts by identity keep working unchanged.
 */
async function batchVerifyBroadcasts(broadcasts, label) {
  if (broadcasts.length === 0) return { verified: [], announcers: new Map() };

  const { VerifyResult } = fluxCommunicationUtils;
  const verdicts = await fluxCommunicationUtils.verifyBroadcasts(broadcasts);
  const unreadable = verdicts.filter(({ result }) => result === VerifyResult.UNREADABLE).length;
  if (unreadable > 0) throw new Error(`${label} - ${unreadable} broadcasts could not be verified, the database did not answer`);
  const verified = [];
  const announcers = new Map();
  broadcasts.forEach((broadcast, i) => {
    if (verdicts[i].result !== VerifyResult.OK) return;
    verified.push(broadcast);
    announcers.set(broadcast, verdicts[i].announcer);
  });
  const signatureFailures = verdicts.filter(({ result }) => result === VerifyResult.BAD_SIGNATURE).length;
  const nodeCheckFailures = broadcasts.length - verified.length - signatureFailures;

  if (nodeCheckFailures > 0) {
    log.warn(`${label} - ${nodeCheckFailures} broadcasts failed node lookup`);
  }

  log.info(`${label} - Verified ${verified.length}/${broadcasts.length} broadcasts (${nodeCheckFailures} node lookup failures, ${signatureFailures} signature failures)`);
  const taken = verified.filter((broadcast) => wellFormed(broadcast.data));
  if (taken.length < verified.length) log.warn(`${label} - ${verified.length - taken.length} verified broadcasts are not well formed`);
  return { verified: taken, announcers };
}

async function handleTempSyncResponse(message, peerSocket) {
  try {
    if (!message.data || message.data.type !== 'fluxapptempsync') return;
    if (!peerManager.isSyncResponseWanted(peerSocket, message.data.requestTimestamp)) return;
    const peerKey = peerSocket.key;
    const { messages, done, refused } = message.data;
    // A peer whose own app state is not authoritative holds an unknown fraction
    // of the network's pending registrations, and says so rather than sending
    // the fraction. A refusal is an answer and not a completion - see
    // handleAppRunningSyncResponse - and a peer refuses all four streams or
    // none, so whichever refusal arrives first ends the request.
    if (refused) {
      log.info(`handleTempSyncResponse - ${peerKey} declined: its app state is not authoritative yet`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'apptemp', peerKey, message.data.requestTimestamp);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleTempSyncResponse - Received ${messages.length} temp messages from ${peerKey} (done: ${!!done})`);
    const authenticated = arrivedAuthenticated(message);
    try {
      await tempMessageHold.hold(messages.map((msg) => ({ message: msg, authenticated })));
    } catch (err) {
      // What this peer sent is not all kept, so its request ends here and another
      // peer is asked; the rest of its answer is not read.
      log.warn(`handleTempSyncResponse - a write failed, ending ${peerKey}'s request: ${err.message}`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, peerKey);
      return;
    }
    // COUNTED LIKE THE REST. A peer is credited once it has delivered every
    // stream it was asked for, so the record that admits its responses stays
    // open until this one has ended too - the three surveys finishing first no
    // longer cuts off what is still arriving here.
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apptemp', peerKey, message.data.requestTimestamp);
      log.info('handleTempSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Ends the request of a peer whose sync response threw part way: what it sent is
 * not all recorded, so another peer is asked, and the rest of its answer is not
 * read. A peer whose response this node no longer wants has no request to end.
 * @param {{key: string, connectionId?: number}} peerSocket
 * @param {string} handler Names the handler in the log.
 * @returns {void}
 */
function endUnrecordedRequest(peerSocket, handler) {
  if (!peerManager.isSyncResponseWanted(peerSocket)) return;
  log.warn(`${handler} - the response was not all recorded, ending ${peerSocket.key}'s request`);
  appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, peerSocket.key);
}

async function handleAppRunningSyncResponse(message, peerSocket) {
  try {
    if (!message.data || message.data.type !== 'fluxapprunningsync') return;
    if (!peerManager.isSyncResponseWanted(peerSocket, message.data.requestTimestamp)) return;
    const peerKey = peerSocket.key;
    const { messages, done, refused } = message.data;
    // A peer that says its own app state is not worth surveying has ANSWERED,
    // and the answer is not a completion. Marking it declined stops it being
    // offered again on this connection, which opens a deficit in the pool of
    // outstanding requests and gets another peer asked.
    if (refused) {
      log.info(`handleAppRunningSyncResponse - ${peerKey} declined: its app state is not authoritative yet`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', peerKey, message.data.requestTimestamp);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleAppRunningSyncResponse - Received ${messages.length} events from ${peerKey} (done: ${!!done})`);

    // A sync response is processed a slice at a time. Verifying and storing the
    // whole response at once holds the events, their verification copies and the
    // database encoding of every location update in memory together, which is
    // what made a single response cost hundreds of megabytes that were never
    // returned to the OS.
    const nodeDowns = [];
    const stateEvents = [];
    let eventWriteFailed = false;
    // The announcer the verifier resolved rides with the event: the masterlease
    // intake binds the record's grantee to it, and a synced record must meet the
    // same rule a gossiped one does. Outer scope because the apply loop below runs
    // after every slice, not inside one.
    const announcerOf = new Map();

    await serviceHelper.processInSlices(messages, SYNC_EVENTS_PER_SLICE, async (slice) => {
      const appRunningBroadcasts = [];
      const otherBroadcasts = [];
      const nodeDownEvents = [];
      for (const event of slice) {
        // A sync event's `type` is its sender's word: only `data` is signed.
        if (event.envelope && event.data?.type !== SIGNED_EVENT_TYPES.get(event.type)) continue;
        if (event.envelope && event.type === 'apprunning') {
          appRunningBroadcasts.push({ ...event.envelope, data: event.data });
        } else if (event.type === 'nodedown') {
          // A certificate row is self-proving: the jury signatures inside it
          // are the gate, checked by the same verification as the gossip
          // intake. The envelope is provenance only — a locally-assembled row
          // carries none — so these bypass the envelope filter below.
          nodeDownEvents.push(event);
        } else if (event.envelope) {
          otherBroadcasts.push(event);
        }
      }

      const { verified: verifiedAppRunning, announcers } = await batchVerifyBroadcasts(appRunningBroadcasts, 'handleAppRunningSyncResponse');

      const otherToVerify = otherBroadcasts.map((e) => ({ ...e.envelope, data: e.data }));
      const { verified: verifiedOther, announcers: otherAnnouncers } = await batchVerifyBroadcasts(otherToVerify, 'handleAppRunningSyncResponse');
      const verifiedOtherSet = new Set(verifiedOther);
      nodeDowns.push(...nodeDownEvents);
      for (let i = 0; i < otherBroadcasts.length; i++) {
        if (verifiedOtherSet.has(otherToVerify[i])) {
          stateEvents.push(otherBroadcasts[i]);
          announcerOf.set(otherBroadcasts[i], otherAnnouncers.get(otherToVerify[i]) ?? null);
        }
      }

      if (verifiedAppRunning.length > 0) {
        const { stored, writeFailed } = await messageStore.storeBatchAppRunningEvents(verifiedAppRunning, announcers);
        if (writeFailed) eventWriteFailed = true;
        log.info(`handleAppRunningSyncResponse - Stored ${stored} of ${verifiedAppRunning.length} verified apprunning events`);
        fluxEventBus.publish('sync:chunkVerified', { syncType: 'apprunning', peer: peerKey, verified: verifiedAppRunning.length, stored });
      }
    });

    if (eventWriteFailed) {
      // What this peer sent is not all recorded, so its request ends here and
      // another peer is asked; the rest of its answer is not read.
      log.warn(`handleAppRunningSyncResponse - an apprunning event write failed, ending ${peerKey}'s request`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, peerKey);
      return;
    }

    // Applied after every slice, never inside one: a slice is a memory bound, not
    // a unit of meaning, and an event's effect must not depend on which slice it
    // landed in.
    for (const event of [...nodeDowns, ...stateEvents]) {
      if (event.type === 'appremoved' || event.type === 'masterlease' || event.type === 'grantgeneration'
        || event.type === 'nodealive' || event.type === 'addressreleased') {
        await messageStore.storeAppStateEvent(event.type, { message: event.data, envelope: event.envelope, announcer: announcerOf.get(event) ?? null });
      } else if (event.type === 'ipchanged') {
        await messageStore.storeAppStateEvent(event.type, { message: event.data, envelope: event.envelope, announcer: announcerOf.get(event) ?? null });
        if (await messageStore.storeIPChangedMessage(event.data) === true) {
          await arcaneLink.noteMoveTaken(event.data.newIP, event.envelope.pubKey, event.data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS);
        }
      } else if (event.type === 'nodedown') {
        await nodeDownService.onCertificateSyncEvent(event);
      }
    }

    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apprunning', peerKey, message.data.requestTimestamp);
      log.info('handleAppRunningSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppRunningSyncResponse');
  }
}

async function handleAppInstallingSyncResponse(message, peerSocket) {
  try {
    if (!message.data || message.data.type !== 'fluxappinstallingsync') return;
    if (!peerManager.isSyncResponseWanted(peerSocket, message.data.requestTimestamp)) return;
    const peerKey = peerSocket.key;
    const { messages, done, refused } = message.data;
    // A refusal is an answer and not a completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleAppInstallingSyncResponse - ${peerKey} declined: its app state is not authoritative yet`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'appinstalling', peerKey, message.data.requestTimestamp);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleAppInstallingSyncResponse - Received ${messages.length} broadcasts from ${peerKey} (done: ${!!done})`);
    let writeFailed = false;
    await serviceHelper.processInSlices(messages, SYNC_EVENTS_PER_SLICE, async (slice) => {
      const { verified } = await batchVerifyBroadcasts(slice, 'handleAppInstallingSyncResponse');
      if (verified.length === 0) return;
      const stored = await messageStore.storeBatchAppInstallingMessages(verified);
      if (stored.writeFailed) writeFailed = true;
      log.info(`handleAppInstallingSyncResponse - Stored ${stored.stored} of ${verified.length} verified broadcasts`);
      fluxEventBus.publish('sync:chunkVerified', { syncType: 'appinstalling', peer: peerKey, verified: verified.length, stored: stored.stored });
    });
    if (writeFailed) {
      // What this peer sent is not all recorded, so its request ends here and
      // another peer is asked; the rest of its answer is not read.
      log.warn(`handleAppInstallingSyncResponse - a write failed, ending ${peerKey}'s request`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, peerKey);
      return;
    }
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'appinstalling', peerKey, message.data.requestTimestamp);
      log.info('handleAppInstallingSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppInstallingSyncResponse');
  }
}

async function handleAppInstallingErrorsSyncResponse(message, peerSocket) {
  try {
    if (!message.data || message.data.type !== 'fluxappinstallingerrorssync') return;
    if (!peerManager.isSyncResponseWanted(peerSocket, message.data.requestTimestamp)) return;
    const peerKey = peerSocket.key;
    const { messages, done, refused } = message.data;
    // A refusal is an answer and not a completion - see handleAppRunningSyncResponse.
    if (refused) {
      log.info(`handleAppInstallingErrorsSyncResponse - ${peerKey} declined: its app state is not authoritative yet`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_REFUSED, 'apperrors', peerKey, message.data.requestTimestamp);
      return;
    }
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleAppInstallingErrorsSyncResponse - Received ${messages.length} broadcasts from ${peerKey} (done: ${!!done})`);
    let writeFailed = false;
    await serviceHelper.processInSlices(messages, SYNC_EVENTS_PER_SLICE, async (slice) => {
      const { verified } = await batchVerifyBroadcasts(slice, 'handleAppInstallingErrorsSyncResponse');
      if (verified.length === 0) return;
      const stored = await messageStore.storeBatchAppInstallingErrorMessages(verified);
      if (stored.writeFailed) writeFailed = true;
      log.info(`handleAppInstallingErrorsSyncResponse - Stored ${stored.stored} of ${verified.length} verified broadcasts`);
      fluxEventBus.publish('sync:chunkVerified', { syncType: 'apperrors', peer: peerKey, verified: verified.length, stored: stored.stored });
    });
    if (writeFailed) {
      // What this peer sent is not all recorded, so its request ends here and
      // another peer is asked; the rest of its answer is not read.
      log.warn(`handleAppInstallingErrorsSyncResponse - a write failed, ending ${peerKey}'s request`);
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, peerKey);
      return;
    }
    if (done) {
      appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apperrors', peerKey, message.data.requestTimestamp);
      log.info('handleAppInstallingErrorsSyncResponse - Sync complete');
    }
  } catch (error) {
    log.error(error);
    endUnrecordedRequest(peerSocket, 'handleAppInstallingErrorsSyncResponse');
  }
}

/**
 * Tell peers this node holds a message, and keep it for whichever of them asks.
 *
 * The store is written here rather than at dispatch because this is where a message
 * becomes something a peer can ask for: a request follows an announcement, and only a
 * verified message reaches a handler. The sender keeps what this node creates, the one
 * other thing a peer asks of it.
 * @param {object} message The verified signed envelope, as it will be handed over.
 * @param {string} excludeKey The peer it came from, which has it already.
 */
function announceToPeers(message, excludeKey) {
  const messageHash = hash(message.data);
  announcementStore.set(messageHash, signedBroadcast(message));
  peerManager.broadcastHash(messageHash, excludeKey, announcementPeers.get(messageHash));
}

// A peer's index of (identity, version) for every confirmed manifest — step 1 of the
// two-step reconcile. Accepted only from a peer we asked this round (the reconcile
// service owns the round, as the orchestrator's isSyncResponseWanted owns the boot-sync one).
async function handleContentManifestIndexResponse(message, peerKey) {
  try {
    if (!contentManifestSyncService.isPeerInActiveRound(peerKey)) return;
    if (!message.data || message.data.type !== 'fluxappcontentmanifestindex') return;
    const { index } = message.data;
    if (!Array.isArray(index) || index.length > 100_000) return;
    contentManifestSyncService.depositIndex(peerKey, index);
  } catch (error) {
    log.error(error);
  }
}

// A peer's bucket digests for its confirmed attestation set — step 1 of the two-step
// ingress reconcile. Accepted only from a peer we asked this round (the reconcile
// service owns the round, as the orchestrator's isSyncResponseWanted owns the boot-sync one).
async function handleIngressIndexResponse(message, peerKey) {
  try {
    if (!ingressAttestationSyncService.isPeerInActiveRound(peerKey)) return;
    if (!message.data || message.data.type !== 'fluxappingressindex') return;
    const { digests } = message.data;
    if (!Array.isArray(digests) || digests.length > 1024) return;
    ingressAttestationSyncService.depositDigests(peerKey, digests);
  } catch (error) {
    log.error(error);
  }
}

// The requested attestation bodies — step 2 of the two-step ingress reconcile. Same
// active-round gate; each record is verified by its own node signature in receive()
// before storing. No rebroadcast — this is a targeted backfill, not gossip.
async function handleIngressSyncResponse(message, peerKey) {
  try {
    if (!ingressAttestationSyncService.isPeerInActiveRound(peerKey)) return;
    if (!message.data || message.data.type !== 'fluxappingresssync') return;
    const { messages } = message.data;
    if (!Array.isArray(messages) || messages.length > 2500) return;
    let stored = 0;
    for (const record of messages) {
      // Same rule as live gossip: durability comes from whether this node holds the
      // message, not from the serving peer asserting it is confirmed.
      // eslint-disable-next-line no-await-in-loop
      const result = await ingressAttestationService.receive(record);
      if (!(result instanceof Error)) stored += 1;
    }
    log.info(`handleIngressSyncResponse - Stored ${stored} of ${messages.length} attestations from ${peerKey}`);
  } catch (error) {
    log.error(error);
  }
}

// The requested manifest bodies — step 2 of the two-step reconcile. Same active-round
// gate; bodies get the full owner-sig + spec gate in storeBatchContentManifests (no
// rebroadcast — this is a targeted backfill, not gossip).
async function handleContentManifestSyncResponse(message, peerKey) {
  try {
    if (!contentManifestSyncService.isPeerInActiveRound(peerKey)) return;
    if (!message.data || message.data.type !== 'fluxappcontentmanifestsync') return;
    const { messages, done } = message.data;
    if (!Array.isArray(messages) || messages.length > 2500) return;
    log.info(`handleContentManifestSyncResponse - Received ${messages.length} manifests from ${peerKey}`);
    // batchVerifyBroadcasts verifies the relaying node's envelope; storeBatchContentManifests
    // then applies the manifest owner-sig + spec gate before storing (or quarantining) each.
    const { verified } = await batchVerifyBroadcasts(messages, 'handleContentManifestSyncResponse');
    if (verified.length > 0) {
      const { stored } = await contentSlotService.storeBatchContentManifests(verified);
      log.info(`handleContentManifestSyncResponse - Stored ${stored} of ${verified.length} verified manifests`);
      fluxEventBus.publish('sync:chunkVerified', { syncType: 'appcontentmanifest', peer: peerKey, verified: verified.length, stored });
    }
    // The responder marks its last batch, exactly as the ephemeral sync responses do.
    // Released after the store above, so the round re-reads its gap knowing everything
    // this peer sent has already landed. Without it the round has no signal that a peer
    // has finished and can only wait out its settle bound.
    if (done) contentManifestSyncService.depositFetchDone(peerKey);
  } catch (error) {
    log.error(error);
  }
}

async function handleCheckMessageHashPresent(messageHash, peerSocket) {
  try {
    noteOwnMoveHeardBack(messageHash);
    // The filter, not the store: the question is whether this node already has the
    // message, and it has plenty it never announced - anything the database already
    // held when it arrived. Asking the store would re-request those.
    const peerKey = peerSocket.key;
    // Asked for because a peer announced it: a late copy of a paid hash that
    // arrives this way is relayed (handleAppMessages).
    if (!announcementSeen.has(messageHash)) fetchedAfterAnnouncement.set(messageHash, true);
    // A transient (ephemeral) connection is never in the peer map, so the fetch
    // engine, which asks by peer key, cannot reach it: the question goes back down
    // the socket the announce arrived on.
    if (peerManager.get(peerKey) !== peerSocket) {
      if (!announcementSeen.has(messageHash)) {
        if (peerSocket.remoteCapabilities.has('binaryMessages')) {
          peerSocket.send(encodeHashRequest(messageHash));
        } else {
          peerSocket.send(JSON.stringify({ requestMessageHash: messageHash }));
        }
      }
      return;
    }
    const announcers = announcementPeers.get(messageHash) ?? new Set();
    announcers.add(peerKey);
    announcementPeers.set(messageHash, announcers);
    announcementFetch.announced(messageHash, peerKey);
  } catch (error) {
    log.error(error);
  }
}

/**
 * To handle a request of a message, from the message hash from one of the ws connections.
 * @param {string} messageHash Message hash.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket the
 *   connection the request arrived on
 */
async function handleRequestMessageHash(messageHash, peerSocket) {
  try {
    // The store, not the filter: this hands the message over, so it needs the message.
    // What a peer can ask for is what this node announced or created, which is exactly
    // what the store holds.
    if (announcementStore.has(messageHash)) {
      const message = announcementStore.get(messageHash);
      if (message) {
        // Reply on the socket the request arrived on: a request can ride a transient
        // connection that is never in the peer map.
        const privateKey = await fluxNetworkHelper.getFluxNodePrivateKey();
        peerSocket.send(networkPath.framed(message, (text) => verificationHelper.signMessage(text, privateKey), peerSocket.key));
      }
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To handle running app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppRunningMessage(message, fromIP, port, announcer = null) {
  try {
    // Whether this told us anything new is the event log's answer, not the claim
    // release's: the log is what holds the node's running state, so it is what knows
    // if this announcement moved it. An announcement that advances nothing stops here
    // rather than being passed on.
    const { isNewer } = await messageStore.storeAppStateEvent(
      messageStore.APP_STATE_EVENT_TYPES.APPRUNNING,
      { signedBroadcast: message, announcer },
    );
    const released = await messageStore.releaseInstallingClaims(message.data);
    if (released instanceof Error) {
      log.warn(`handleAppRunningMessage - claims not released, from ${fromIP}:${port} for ${message.data?.ip}: ${released.message}`);
    }
    if (isNewer) {
      fluxEventBus.publish('network:apprunning', { ip: message.data.ip, apps: message.data.apps || [{ name: message.data.name }] });
    }
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp, 240_000);
    if (isNewer && timestampOK) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To handle installing app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppInstallingMessage(message, fromIP, port) {
  try {
    const rebroadcastToPeers = await messageStore.storeAppInstallingMessage(message.data);
    if (rebroadcastToPeers === true) {
      // Version 2 either withdraws the sender's claim or renews it, and both
      // arrive through this handler, so the event names which it was.
      fluxEventBus.publish('network:appinstalling', {
        ip: message.data.ip,
        name: message.data.name,
        withdrawn: message.data.withdrawn === true,
      });
    }
    // The signed claim is what this node serves to peers syncing from it: one that is
    // not recorded is not relayed as though it were.
    await messageStore.storeSignedAppInstallingBroadcast(message);
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp);
    if (rebroadcastToPeers === true && timestampOK) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To handle installing error app messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppInstallingErrorMessage(message, fromIP, port) {
  try {
    const rebroadcastToPeers = await messageStore.storeAppInstallingErrorMessage(message.data);
    if (rebroadcastToPeers === true) {
      fluxEventBus.publish('network:appinstallingerror', { ip: message.data.ip, name: message.data.name });
    } else if (rebroadcastToPeers instanceof Error) {
      fluxEventBus.publish('network:appinstallingerrorRefused', { ip: message.data?.ip, name: message.data?.name, reason: rebroadcastToPeers.message });
    }
    await messageStore.storeSignedAppInstallingErrorBroadcast(message);
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp);
    if (rebroadcastToPeers === true && timestampOK) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Record this node's own address move the way its peers record it: the signed
 * ipchanged event, and its location rows carried to the new address. Its own
 * broadcast reaches it only if a peer happens to relay it back, so without this
 * the one node that moved would be the one that cannot follow the move - it
 * would read FDM naming its old IP, for the minute or two FDM takes to catch up,
 * as another node holding its primary. Carrying its rows also keeps the
 * runningSince it announces, and with it its place in every app's order.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt When the move was made (ms).
 */
async function recordOwnAddressMove(oldIp, newIp, broadcastedAt) {
  const move = {
    type: 'fluxipchanged', version: 1, oldIP: oldIp, newIP: newIp, broadcastedAt,
  };
  const signed = await fluxCommunicationMessagesSender.serialiseAndSignFluxBroadcast(move);
  if (!signed) {
    log.warn(`recordOwnAddressMove - this node cannot sign as itself; its move from ${oldIp} to ${newIp} is not recorded`);
    return;
  }
  const {
    version, timestamp, pubKey, signature,
  } = JSON.parse(signed);
  await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, {
    message: move, envelope: { version, timestamp, pubKey, signature },
  });
  await messageStore.storeIPChangedMessage(move);
}

// A signed copy of a move is re-signed once it is this old, so a peer it reaches
// still has at least half of the relay window (verifyTimestampInFluxBroadcast's
// 240s in handleIPChangedMessage) to pass it on.
const OWN_MOVE_RESIGN_MS = 120 * 1000;

// This node's moves still being told to the network: each is sent to every peer
// as it connects, and dropped once a peer announces it back or it is too old to
// be applied. A move keeps the time it was made however often it is signed: that
// time decides which rows it carries and where it falls among the node's moves.
// `recordedLoaded` is whether the moves recorded before this process started
// have been read yet.
const pendingOwnMoves = [];
let sendingOwnMoves = false;
let recordedLoaded = true;

/**
 * Sign a move afresh: a new envelope timestamp over the same move.
 * @param {object} move A pending move.
 * @returns {Promise<void>}
 */
async function signOwnMove(move) {
  const signed = await fluxCommunicationMessagesSender.serialiseAndSignFluxBroadcast(move.data);
  if (!signed) return;
  /* eslint-disable no-param-reassign */
  move.signed = signed;
  move.signedAt = Date.now();
  /* eslint-enable no-param-reassign */
}

function addPendingOwnMove(oldIp, newIp, broadcastedAt) {
  const known = pendingOwnMoves.some((move) => socketAddressesMatch(move.oldIp, oldIp) && socketAddressesMatch(move.newIp, newIp));
  if (!known) {
    const data = {
      type: 'fluxipchanged', version: 1, oldIP: oldIp, newIP: newIp, broadcastedAt,
    };
    pendingOwnMoves.push({
      oldIp, newIp, data, hash: hash(data), signed: null, signedAt: 0,
    });
  }
}

/**
 * Drops the pending moves too old for a peer to apply.
 * @returns {void}
 */
function dropExpiredOwnMoves() {
  const now = Date.now();
  for (let i = pendingOwnMoves.length - 1; i >= 0; i -= 1) {
    const move = pendingOwnMoves[i];
    if (now - move.data.broadcastedAt >= messageStore.IP_CHANGED_VALIDITY_MS) {
      pendingOwnMoves.splice(i, 1);
      log.info(`Address move from ${move.oldIp} to ${move.newIp} is too old to be applied - no longer sent`);
    }
  }
}

/**
 * The moves this node signed to the address it holds now, read once per
 * process: a restart between noticing a move and the network hearing it would
 * otherwise leave the network without it. A move to this address that another
 * key signed is the previous holder's.
 */
async function loadRecordedOwnMoves() {
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    const ownKey = await fluxNetworkHelper.getFluxNodePublicKey();
    if (!ownKey) return;
    const recorded = await registryManager.addressMovesTo(localSocketAddr);
    // eslint-disable-next-line no-restricted-syntax
    for (const [oldIp, { to, at, signer }] of recorded) {
      if (signer === ownKey) addPendingOwnMove(oldIp, to, at);
    }
    // Only a completed read counts: until then each connecting peer asks again.
    recordedLoaded = true;
  } catch (error) {
    log.warn(`loadRecordedOwnMoves - this node's recorded moves cannot be read: ${error.message}`);
  }
}

/**
 * Send every pending move to a peer that has just connected.
 * @param {string} peerKey
 */
async function sendOwnMovesTo(peerKey) {
  if (!recordedLoaded) await loadRecordedOwnMoves();
  dropExpiredOwnMoves();
  const peer = peerManager.get(peerKey);
  if (!peer) return;
  // eslint-disable-next-line no-restricted-syntax
  for (const move of pendingOwnMoves) {
    try {
      // eslint-disable-next-line no-await-in-loop
      if (!move.signed || Date.now() - move.signedAt > OWN_MOVE_RESIGN_MS) await signOwnMove(move);
      if (move.signed && peer.send(move.signed)) {
        log.info(`Address move from ${move.oldIp} to ${move.newIp} sent to ${peerKey}`);
      }
    } catch (error) {
      log.error(`sendOwnMovesTo - the move from ${move.oldIp} to ${move.newIp} could not be sent to ${peerKey}: ${error.message}`);
    }
  }
  stopSendingOwnMovesWhenDone();
}

function startSendingOwnMoves() {
  if (sendingOwnMoves) return;
  sendingOwnMoves = true;
  peerManager.on('peerConnected', sendOwnMovesTo);
}

function stopSendingOwnMoves() {
  if (!sendingOwnMoves) return;
  sendingOwnMoves = false;
  peerManager.off('peerConnected', sendOwnMovesTo);
}

/**
 * Stop listening for peers once nothing is left to send: every pending move is
 * gone and the recorded ones have been read.
 */
function stopSendingOwnMovesWhenDone() {
  if (recordedLoaded && !pendingOwnMoves.length) stopSendingOwnMoves();
}

/**
 * A peer announced, or relayed, a message this node holds the hash of. When it
 * is one of this node's own moves, the move has gone further than the peers
 * this node sent it to - a peer never announces a message back to the one it
 * had it from - and gossip is carrying it: it is no longer sent.
 * @param {string} messageHash
 * @returns {boolean} Whether it was one of this node's moves.
 */
function noteOwnMoveHeardBack(messageHash) {
  const index = pendingOwnMoves.findIndex((move) => move.hash === messageHash);
  if (index === -1) return false;
  const [move] = pendingOwnMoves.splice(index, 1);
  log.info(`Address move from ${move.oldIp} to ${move.newIp} heard back from the network - no longer sent`);
  stopSendingOwnMovesWhenDone();
  return true;
}

/**
 * Tell the network that this node moved. Every connection it holds was made to
 * its old address and carries nothing now, so all of them are dropped; the move
 * goes to each peer as it connects at the new address, until one announces it
 * back.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt When the move was made (ms).
 */
function announceOwnAddressMove(oldIp, newIp, broadcastedAt) {
  addPendingOwnMove(oldIp, newIp, broadcastedAt);
  peerManager.dropAllConnections();
  startSendingOwnMoves();
}

/**
 * Whether this node's move from `oldIp` to `newIp` made at `broadcastedAt` is
 * recorded.
 * @param {string} oldIp
 * @param {string} newIp
 * @param {number} broadcastedAt
 * @returns {Promise<boolean>}
 */
async function ownMoveRecorded(oldIp, newIp, broadcastedAt) {
  const recorded = (await registryManager.addressMovesFrom([oldIp])).get(normalizeSocketAddress(oldIp));
  return Boolean(recorded && recorded.at === broadcastedAt && socketAddressesMatch(recorded.to, newIp));
}

/**
 * Record this node's own move and announce it, once: a move a previous process
 * recorded is left as it is, since the network hears it from the moves sent at
 * startup. What serviceManager wires to fluxNetworkHelper's address-moved seam.
 * @param {string} oldIp This node's former socket address.
 * @param {string} newIp Its new socket address.
 * @param {number} broadcastedAt When the move was made (ms).
 */
async function handleOwnAddressMove(oldIp, newIp, broadcastedAt) {
  if (await ownMoveRecorded(oldIp, newIp, broadcastedAt)) return;
  await recordOwnAddressMove(oldIp, newIp, broadcastedAt);
  announceOwnAddressMove(oldIp, newIp, broadcastedAt);
}

/**
 * At startup, send the moves this node recorded to the address it holds now to
 * each peer as it connects, until one announces it back.
 */
function announceRecordedOwnMovesWhenConnected() {
  recordedLoaded = false;
  startSendingOwnMoves();
}

/**
 * To handle IP changed messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleIPChangedMessage(message, fromIP, port) {
  try {
    noteOwnMoveHeardBack(hash(message.data));
    const envelope = { version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, { message: message.data, envelope });
    // storeIPChangedMessage answers true, false for a move too old to apply, or an
    // Error for one it refused - only true is a move worth passing on
    const rebroadcastToPeers = await messageStore.storeIPChangedMessage(message.data);
    if (rebroadcastToPeers === true) {
      fluxEventBus.publish('network:ipchanged', { oldIP: message.data.oldIP, newIP: message.data.newIP });
      await arcaneLink.noteMoveTaken(message.data.newIP, message.pubKey, message.data.broadcastedAt + messageStore.IP_CHANGED_VALIDITY_MS);
    }
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp, 240_000);
    if (rebroadcastToPeers === true && timestampOK) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To handle app removed messages.
 * @param {object} message Message.
 * @param {string} fromIP Sender's IP address.
 * @param {string} port Sender's node Api port.
 */
async function handleAppRemovedMessage(message, fromIP, port) {
  try {
    // check if we have it any app running on that location and if yes, delete that information
    // rebroadcast message to the network if it's valid
    const envelope = { version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, { message: message.data, envelope });
    // storeAppRemovedMessage answers true, false for a removal too old to apply, or
    // an Error for one it refused - only true is a removal worth passing on
    const rebroadcastToPeers = await messageStore.storeAppRemovedMessage(message.data);
    if (rebroadcastToPeers === true) {
      messageStore.removedAppNames(message.data).forEach((name) => fluxEventBus.publish('network:appremoved', { ip: message.data.ip, name }));
    }
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp, 240_000);
    if (rebroadcastToPeers === true && timestampOK) {
      announceToPeers(message, `${fromIP}:${port}`);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * The owner generation record: the app owner's signed word that a grant
 * key's world is retired and the next one draws from the named height. The
 * store verifies the inner OWNER signature against its own copy of the
 * spec; the outer envelope only had to be a valid node broadcast.
 * @param {object} message Signed broadcast whose data is the generation record.
 * @param {string} fromIP Sender's node ip.
 * @param {string} port Sender's node Api port.
 */
async function handleGrantGenerationMessage(message, fromIP, port) {
  try {
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp, 240_000);
    if (!timestampOK) {
      return;
    }

    const envelope = {
      version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature,
    };
    await messageStore.storeAppStateEvent(
      messageStore.APP_STATE_EVENT_TYPES.GRANTGENERATION,
      { message: message.data, envelope },
    );

    announceToPeers(message, `${fromIP}:${port}`);
  } catch (error) {
    log.error(error);
  }
}

/**
 * The published grant record (doc §9): who holds an app role, at what epoch.
 * The store is epoch-newer-wins, so relaying an already-superseded record is
 * harmless and dropping a fresher one only delays the peers one flood.
 * @param {object} message Signed broadcast whose data is the masterlease record.
 * @param {string} fromIP Sender's node ip.
 * @param {string} port Sender's node Api port.
 * @param {object|null} announcer Resolved list entry for the announcing node.
 */
async function handleMasterleaseMessage(message, fromIP, port, announcer) {
  try {
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp, 240_000);
    if (!timestampOK) {
      return;
    }

    const envelope = {
      version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature,
    };
    await messageStore.storeAppStateEvent(
      messageStore.APP_STATE_EVENT_TYPES.MASTERLEASE,
      { message: message.data, envelope, announcer },
    );

    announceToPeers(message, `${fromIP}:${port}`);
  } catch (error) {
    log.error(error);
  }
}

/**
 * A node's alive record arriving off the wire: stored against the node whose
 * key signed it, relayed when it is news here.
 * @param {object} message Signed broadcast whose data is the alive record.
 * @param {string} fromIP Sender's node ip.
 * @param {string} port Sender's node api port.
 * @param {object|null} announcer Resolved list entry for the announcing node.
 */
async function handleNodeAliveMessage(message, fromIP, port, announcer) {
  try {
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, Date.now(), 240_000);
    if (!timestampOK) return;
    const envelope = {
      version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature,
    };
    const { isNewer } = await messageStore.storeAppStateEvent(
      messageStore.APP_STATE_EVENT_TYPES.NODEALIVE,
      { message: message.data, envelope, announcer },
    );
    if (isNewer) announceToPeers(message, `${fromIP}:${port}`);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Tell the network that this node holds nothing from `from`, the address the
 * chain moved its collateral here from: signed by this node at `to`, where the
 * list holds it, stored here and sent to every peer.
 * @param {string} from The released socket address.
 * @param {string} to This node's socket address.
 * @returns {Promise<boolean>} Whether it was signed and sent.
 */
async function tellAddressReleased(from, to) {
  const message = {
    type: 'fluxaddressreleased', version: 1, ip: to, released: from, broadcastedAt: Date.now(),
  };
  const signed = await fluxCommunicationMessagesSender.broadcastMessageToAll(message);
  if (!signed) {
    log.warn(`tellAddressReleased - this node cannot sign as itself; ${from} is not released`);
    return false;
  }
  const {
    version, timestamp, pubKey, signature,
  } = signed;
  await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.ADDRESSRELEASED, {
    message, envelope: { version, timestamp, pubKey, signature },
  });
  log.info(`tellAddressReleased - this node holds nothing from ${from}, which the chain moved its collateral from`);
  fluxEventBus.publish('network:addressReleased', { released: from, ip: to });
  return true;
}

/**
 * A node's release of the address the chain moved its collateral from,
 * arriving off the wire: stored, and relayed when it is news here.
 * @param {object} message Signed broadcast whose data is the release.
 * @param {string} fromIP Sender's node ip.
 * @param {string} port Sender's node api port.
 */
async function handleAddressReleasedMessage(message, fromIP, port) {
  try {
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, Date.now(), 240_000);
    if (!timestampOK) return;
    const envelope = {
      version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature,
    };
    const { isNewer } = await messageStore.storeAppStateEvent(
      messageStore.APP_STATE_EVENT_TYPES.ADDRESSRELEASED,
      { message: message.data, envelope },
    );
    if (isNewer) announceToPeers(message, `${fromIP}:${port}`);
  } catch (error) {
    log.error(error);
  }
}

/**
 * A node-down certificate arriving off the wire: store on independent
 * verification, relay only what was accepted — a forgery dies at this hop.
 * @param {object} message Signed broadcast whose data carries the certificate.
 * @param {string} fromIP Sender's node ip.
 * @param {string} port Sender's node api port.
 */
async function handleNodeDownMessage(message, fromIP, port) {
  try {
    const currentTimeStamp = Date.now();
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(message, currentTimeStamp, 240_000);
    if (!timestampOK) {
      return;
    }

    const envelope = {
      version: message.version, timestamp: message.timestamp, pubKey: message.pubKey, signature: message.signature,
    };
    const result = await nodeDownService.onCertificateBroadcast(message.data, envelope);
    if (!result.rebroadcast) return;

    announceToPeers(message, `${fromIP}:${port}`);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Unified message dispatcher for both inbound and outbound peer connections.
 * Handles message validation, cache checking, signature verification, and message type dispatch.
 * Registered as peerManager.messageDispatcher to break circular dependencies.
 * @param {object} msgObj Parsed message object.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket FluxPeerSocket instance.
 */
// Only an announcement is a fact whose identity is its payload, so only an announcement
// is deduplicated. An ask and an answer are about the two nodes exchanging them, and
// `hash(data)` throws the sender away - see utils/messageIntent for the table.
//
// THE FILTER WAS NEVER WHAT BOUNDED THESE. It keys on the payload, which a peer sending a
// question controls: varying the hash on a fluxapprequest defeats it in one line. What it
// suppresses is accidental duplicates, which is the job it is for. The per-peer bound is
// FluxPeerSocket's inbound token bucket - lruRateLimit(ip:port, 120), applied to every
// frame before dispatch.
//
// That bucket counts messages, not bytes, and a ~60-byte fluxpolicyrequest draws a whole
// bundle back. It is still not a reflection vector: these arrive on an established
// websocket, so the sender cannot be spoofed and receives every byte it asks for. A peer
// can make this node serve it quickly; it cannot make this node serve anyone else. If a
// byte budget is ever wanted it belongs in lruRateLimit, covering every type, not in a
// second counter here.

// How long a broadcast this node could not verify, because its database did
// not answer, waits before it is dispatched again.
const BROADCAST_VERIFY_RETRY_MS = 30 * 1000;
// Senders whose last verdict was a repeat already said. Bounded by the jurors that
// push to this node.
const duplicateVerdictSenders = new Set();

/**
 * Wire contract: a verdict rides only an ephemeral connection. One arriving down a
 * peering is ignored, so the gossip plane can never be used to inject verdicts - and
 * said once per connection, on the first, so a juror whose verdicts never count can be
 * found.
 * @param {object} msgObj
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @returns {Promise<void>}
 */
async function handleNodeDownVerdictMessage(msgObj, peerSocket) {
  if (peerSocket.source === PEER_SOURCE.EPHEMERAL) {
    await nodeDownService.onVerdictMessage(msgObj);
  } else if (!peerSocket.verdictOnPeeringSeen) {
    peerSocket.verdictOnPeeringSeen = true;
    log.warn(`Verdict from ${msgObj.pubKey} arrived on a ${peerSocket.direction} peering (${peerSocket.key}), ignored: verdicts ride ephemeral connections only`);
  }
}

const RECENT_NETWORK_PATHS = 256;
const recentNetworkPaths = [];

/**
 * A corrupted or forged message from a peer, tracked against it with a rolling
 * window: 5 in 10 minutes disconnect it.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @param {string} verifyResult
 */
function noteBadMessage(peerSocket, verifyResult) {
  const BAD_MSG_WINDOW = 10 * 60 * 1000;
  const BAD_MSG_THRESHOLD = 5;
  const now = Date.now();
  const cutoff = now - BAD_MSG_WINDOW;
  peerSocket.badMessageTimestamps.push(now);
  while (peerSocket.badMessageTimestamps.length > 0 && peerSocket.badMessageTimestamps[0] < cutoff) {
    peerSocket.badMessageTimestamps.shift();
  }
  // Safety cap — prevent unbounded growth from adversarial peers
  if (peerSocket.badMessageTimestamps.length > 20) {
    peerSocket.badMessageTimestamps = peerSocket.badMessageTimestamps.slice(-10);
  }
  const count = peerSocket.badMessageTimestamps.length;
  log.warn(`Bad message (${verifyResult}) from ${peerSocket.direction} peer ${peerSocket.key}, count: ${count}/10min`);
  if (count >= BAD_MSG_THRESHOLD) {
    log.warn(`Disconnecting ${peerSocket.direction} peer ${peerSocket.key} after ${count} bad messages in 10 minutes`);
    peerSocket.close(peerSocket.closeCodes.badOrigin, 'too many bad messages');
  }
}

/**
 * What a peer has been asked for in the current hashFetchMissWindowMs.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @returns {{startedAt: number, misses: number, served: number, reported: boolean}}
 */
function fetchRecordOf(peerSocket) {
  const now = Date.now();
  const { fetchRecord } = peerSocket;
  if (now - fetchRecord.startedAt < config.get('fluxapps.hashFetchMissWindowMs')) return fetchRecord;
  Object.assign(fetchRecord, {
    startedAt: now, misses: 0, served: 0, reported: false,
  });
  return fetchRecord;
}

/**
 * A peer announced a message, did not deliver it when asked, and another peer
 * did. A peer that delivers at all keeps its connection through a burst that
 * outruns it: one that announces and never delivers misses nearly everything.
 * Below hashFetchDisconnectFrom the connection stays, and the peer is logged once
 * in a window, as many times as it would have been disconnected.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 */
function noteFetchMiss(peerSocket) {
  const record = fetchRecordOf(peerSocket);
  record.misses += 1;
  const { hashFetchMissesToDisconnect, hashFetchMissesPerServed, hashFetchDisconnectFrom } = config.get('fluxapps');
  if (record.misses < hashFetchMissesToDisconnect || record.misses <= hashFetchMissesPerServed * record.served) return;
  const outcome = `${peerSocket.direction} peer ${peerSocket.key}: ${record.misses} announced messages not delivered, ${record.served} delivered`;
  if (serviceHelper.semverAtLeast(config.get('minimumFluxOSAllowedVersion'), hashFetchDisconnectFrom)) {
    log.warn(`Disconnecting ${outcome}`);
    peerSocket.close(peerSocket.closeCodes.badOrigin, 'announced messages it did not deliver');
  } else if (!record.reported) {
    record.reported = true;
    log.warn(`Keeping ${outcome}`);
  }
}

/**
 * Whether a link handshake frame may be handled: its peer is not blocked, it is
 * signed by a listed node, and it is inside the broadcast window.
 * @param {object} msgObj
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 * @returns {Promise<boolean>}
 */
async function verifyHandshakeFrame(msgObj, peerSocket) {
  if (wsPeerCache.has(msgObj.pubKey)) {
    log.info(`Closing ${peerSocket.direction} connection, peer is on blockedList`);
    peerSocket.close(peerSocket.closeCodes.blocked, 'blocked list');
    return false;
  }
  const now = Date.now();
  const { VerifyResult } = fluxCommunicationUtils;
  const { result: verifyResult } = await fluxCommunicationUtils.verifyFluxBroadcast(msgObj);
  if (verifyResult === VerifyResult.OK) return fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msgObj, now) === true;
  if (![VerifyResult.UNREADABLE, VerifyResult.NODE_NOT_FOUND, VerifyResult.FROM_FUTURE].includes(verifyResult)) noteBadMessage(peerSocket, verifyResult);
  return false;
}

/**
 * Keeps the path of a message that arrived with one.
 * @param {string} messageHash
 * @param {object} msgObj
 */
function noteNetworkPath(messageHash, msgObj) {
  const path = networkPath.validPath(msgObj.networkPath);
  if (!path.length) return;
  recentNetworkPaths.push({
    hash: messageHash, type: msgObj.data.type, timestamp: msgObj.timestamp, receivedAt: Date.now(), networkPath: path,
  });
  if (recentNetworkPaths.length > RECENT_NETWORK_PATHS) recentNetworkPaths.shift();
}

/**
 * The paths of the messages this node received most recently, each read back
 * from this node and verified.
 * GET /flux/networkpaths
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<object>} The response.
 */
async function getNetworkPaths(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (!authorized) return res.json(messageHelper.errUnauthorizedMessage());
  const ownAddress = peerManager.getOwnSocketAddress();
  const addressesOf = async (pubKey) => [...((await networkStateService.getFluxnodesByPubkey(pubKey))?.keys() ?? [])];
  const paths = await Promise.all(recentNetworkPaths.map(async (received) => ({
    hash: received.hash,
    type: received.type,
    timestamp: received.timestamp,
    receivedAt: received.receivedAt,
    ...await networkPath.readPath(received, ownAddress, addressesOf),
  })));
  return res.json(messageHelper.createDataMessage(paths));
}

/**
 * A juror's forward of a subject's signed stop. Like a verdict, it rides only
 * an ephemeral connection; one arriving down a peering is ignored, said once
 * per connection.
 * @param {object} msgObj
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peerSocket
 */
function handleCourtesyNoteMessage(msgObj, peerSocket) {
  if (peerSocket.source === PEER_SOURCE.EPHEMERAL) {
    nodeDownService.onCourtesyNote(msgObj).catch((error) => log.warn(`Stop note: ${error.message}`));
  } else if (!peerSocket.noteOnPeeringSeen) {
    peerSocket.noteOnPeeringSeen = true;
    log.warn(`Stop note from ${msgObj.pubKey} arrived on a ${peerSocket.direction} peering (${peerSocket.key}), ignored: notes ride ephemeral connections only`);
  }
}

async function dispatchFluxMessage(msgObj, peerSocket) {
  const codes = peerSocket.closeCodes;
  const {
    pubKey, timestamp, signature, version, data,
    messageHashPresent, requestMessageHash,
  } = msgObj;

  if (messageHashPresent) {
    if (typeof messageHashPresent !== 'string' || messageHashPresent.length !== 40) {
      try {
        log.info(`Invalid message of type messageHashPresent received from ${peerSocket.direction} peer ${peerSocket.key}. Closing connection`);
        peerSocket.close(codes.invalidMsg, 'Message not valid, disconnect');
      } catch (e) {
        log.error(e);
      }
      return;
    }
    const counter = peerSocket.msgMap.get('newHash');
    peerSocket.msgMap.set('newHash', counter + 1);
    setImmediate(() => handleCheckMessageHashPresent(messageHashPresent, peerSocket));
    return;
  }
  if (requestMessageHash) {
    if (typeof requestMessageHash !== 'string' || requestMessageHash.length !== 40) {
      try {
        log.info(`Invalid message of type requestMessageHash from ${peerSocket.direction} peer ${peerSocket.key}. Closing connection`);
        peerSocket.close(codes.invalidMsg, 'Message not valid, disconnect');
      } catch (e) {
        log.error(e);
      }
      return;
    }
    const counter = peerSocket.msgMap.get('requestHash');
    peerSocket.msgMap.set('requestHash', counter + 1);
    setImmediate(() => handleRequestMessageHash(requestMessageHash, peerSocket));
    return;
  }
  if (!pubKey || !timestamp || !signature || !version || !data) {
    try {
      log.info(`Invalid received from ${peerSocket.direction} peer ${peerSocket.key}. Closing connection`);
      peerSocket.close(codes.invalidMsg, 'Message not valid, disconnect');
    } catch (e) {
      log.error(e);
    }
    return;
  }

  // Also what a NAK names further down, so it is computed for every message.
  const messageHash = hash(msgObj.data);
  // THE FILTER IS FOR MESSAGES THAT REACH THIS NODE BY MORE THAN ONE ROUTE, WHICH IS WHAT
  // MAKES CONTENT THEIR IDENTITY. A relayed announcement arriving three ways is one fact and
  // acting once is the point. Everything else is point to point, so it reaches this node once
  // per peer that sends it, and two peers sending the same bytes are two peers rather than
  // one fact twice. Filtering those on content discards every sender after the first, which
  // for a message whose whole meaning is "ask me" discards the only thing it carries.
  //
  // The TYPE decides, never the message: one that chose for itself could opt out of the
  // filter by saying so, and a relayed type doing that is a flood every honest node joins in.
  //
  // CLAIMED BEFORE VERIFICATION, HELD ONLY BY A MESSAGE THAT EARNED IT. The filter runs first
  // because that is what bounds the cost of verifying a flood of copies. But a message that
  // does not go on to verify was never established as anything, and a hash it leaves behind
  // suppresses the genuine message that hashes the same. So the slot is released on every
  // path that does not reach a handler, and what remains is the window of one signature check
  // rather than the cache's whole ttl.
  //
  // A COPY THAT CANNOT SETTLE THE MESSAGE LEAVES NO MARK. An Arcane node takes an unpaid app
  // message only over an authenticated link (messageStore), so an app message from any other
  // link may be refused for its route alone, which says nothing of the message. Such a copy
  // is still dropped when the message is already marked, and copies like it are handled one
  // at a time, but it never marks the message, so the authenticated copy after it is handled.
  const claimedSlot = declaredIntent(msgObj.data.type) === INTENT.ANNOUNCE;
  const settles = !(globalState.isArcane() && APP_MESSAGE_TYPES.has(msgObj.data.type) && !arrivedAuthenticated(msgObj));
  const isVerdict = msgObj.data.type === 'fluxnodedownverdict';
  if (claimedSlot) {
    if (announcementSeen.has(messageHash)) {
      if (announcementFetch.copyWhileVerifying(messageHash, peerSocket.key)) {
        fluxEventBus.count('gossip:copyWhileVerifying', messageHash, peerSocket.ip);
      }
      // Gossip repeats by design and says nothing. A verdict does not: each is pushed
      // once, point to point, so a repeat is a fact worth one line - the first time per
      // sender, and again only after a fresh one from that sender has come through.
      if (isVerdict && !duplicateVerdictSenders.has(pubKey)) {
        duplicateVerdictSenders.add(pubKey);
        log.warn(`Verdict from ${pubKey} via ${peerSocket.direction} peer ${peerSocket.key} already seen, dropped (subject ${msgObj.data.verdict?.subject ?? '?'})`);
      }
      return;
    }
    if (settles) {
      announcementSeen.set(messageHash, true);
    } else {
      if (unsettledInHand.has(messageHash)) return;
      unsettledInHand.add(messageHash);
    }
    if (isVerdict) duplicateVerdictSenders.delete(pubKey);
  }
  const releaseSlot = () => {
    if (!claimedSlot) return;
    if (settles) announcementSeen.delete(messageHash);
    else unsettledInHand.delete(messageHash);
  };

  // check blocked list
  if (wsPeerCache.has(pubKey)) {
    try {
      log.info(`Closing ${peerSocket.direction} connection, peer is on blockedList`);
      peerSocket.close(codes.blocked, 'blocked list');
    } catch (e) {
      log.error(e);
    }
    // Nothing here judged the message; the peer is what was refused.
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    return;
  }
  // Skipped, not judged: the next copy is handled once the capability is up.
  const unmet = unmetNeed(msgObj.data.type);
  if (unmet) {
    releaseSlot();
    noteSkipped(msgObj.data.type, unmet);
    return;
  }
  const currentTimeStamp = Date.now();
  const { VerifyResult } = fluxCommunicationUtils;
  if (claimedSlot) announcementFetch.verifyingCopy(messageHash);
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GOSSIP_BEFORE_VERIFY, messageHash);
  const { result: verifyResult, announcer } = await fluxCommunicationUtils.verifyFluxBroadcast(msgObj, undefined, currentTimeStamp);

  if (verifyResult === VerifyResult.UNREADABLE) {
    // The slot stays claimed while the broadcast waits, so its copies are not
    // verified meanwhile; it is dispatched afresh while it is within its window.
    if (fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msgObj, currentTimeStamp + BROADCAST_VERIFY_RETRY_MS)) {
      log.warn(`Deferring a ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}: the database did not answer`);
      setTimeout(() => {
        releaseSlot();
        dispatchFluxMessage(msgObj, peerSocket).catch((error) => log.error(error));
      }, BROADCAST_VERIFY_RETRY_MS);
    } else {
      releaseSlot();
      if (claimedSlot) announcementFetch.rejected(messageHash);
      log.warn(`Dropping a ${msgObj.data?.type} from ${peerSocket.direction} peer ${peerSocket.key}: the database did not answer within its window`);
    }
  } else if (verifyResult === VerifyResult.OK) {
    const timestampOK = fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msgObj, currentTimeStamp);
    if (timestampOK === true) {
      // A copy that cannot settle the message leaves the node still wanting it.
      if (claimedSlot) {
        if (settles) announcementFetch.delivered(messageHash, peerSocket.key);
        else announcementFetch.rejected(messageHash);
        noteNetworkPath(messageHash, msgObj);
      }
      const handler = handlerFor(msgObj.data.type);
      if (!handler) {
        log.warn(`Unrecognised message type of ${msgObj.data.type}`);
      } else if (isOrdered(msgObj.data.type)) {
        // It reached the wrong pipeline: the socket hands these to the sync dispatcher,
        // so arriving here means nobody asked for it.
        log.warn(`Unsolicited ${msgObj.data.type} from ${peerSocket.direction} peer ${peerSocket.key}`);
      } else if (!wellFormed(msgObj.data)) {
        // Signed, so it says nothing of the peer relaying it.
        log.warn(`Dropping a malformed ${msgObj.data.type} from ${peerSocket.direction} peer ${peerSocket.key}`);
        fluxEventBus.publish('peers:frameDropped', {
          ip: peerSocket.ip, port: peerSocket.port, type: msgObj.data.type, reason: 'malformed',
        });
      } else {
        // A handler that throws and one that rejects are the same failure.
        setImmediate(() => {
          // A copy that cannot settle the message lets the next one in once it is handled.
          Promise.resolve()
            .then(() => handler(msgObj, peerSocket, announcer))
            .catch((e) => log.error(e))
            .finally(() => { if (claimedSlot && !settles) unsettledInHand.delete(messageHash); });
        });
      }
    } else {
      // Signed by a real node and outside the window, which is what a replay looks like.
      releaseSlot();
      if (claimedSlot) announcementFetch.rejected(messageHash);
      peerSocket.sendNak(messageHash, NAK_REASON.STALE);
    }
  } else if (verifyResult === VerifyResult.NODE_NOT_FOUND) {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    // Originator's node is not in the deterministic list — stale list or node went offline.
    // The relay peer is not at fault. Drop the message, don't punish the relay.
    log.warn(`Dropping message from ${peerSocket.direction} peer ${peerSocket.key}: originator pubkey ${pubKey} not found in node list`);
    fluxEventBus.publish('network:originatorNotListed', { type: msgObj.data?.type, pubKey, relay: peerSocket.key });
  } else if (verifyResult === VerifyResult.FROM_FUTURE) {
    // Dated ahead of this node's clock: answered as a broadcast past its window is,
    // and the relay peer is not at fault.
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    peerSocket.sendNak(messageHash, NAK_REASON.STALE);
  } else {
    releaseSlot();
    if (claimedSlot) announcementFetch.rejected(messageHash);
    noteBadMessage(peerSocket, verifyResult);
  }
}

const syncChunkQueues = new Map();

// Verified by dispatchSyncResponse before the chunk was queued, because whether
// a peer signed what it sent is a statement about the peer and the deadline
// waiting on it needs the answer at arrival, not at the back of a queue.
async function processSyncChunk(msgObj, peerSocket) {
  const handler = handlerFor(msgObj.data.type);
  if (!handler) {
    log.warn(`Unknown sync response type: ${msgObj.data.type}`);
    return;
  }
  // Each event in an answer is held to the limit a broadcast is held to. The
  // answer is filtered in place: it is the object its link marked authenticated.
  const { messages } = msgObj.data;
  if (Array.isArray(messages)) {
    const limit = config.get('fluxapps.gossipMessageMaxBytes');
    const within = messages.filter((m) => Buffer.byteLength(JSON.stringify(m) ?? '') <= limit);
    if (within.length !== messages.length) {
      log.warn(`Dropping ${messages.length - within.length} events over ${limit} bytes from a ${msgObj.data.type} from ${peerSocket.key}`);
      fluxEventBus.publish('sync:eventsDropped', { syncType: msgObj.data.type, peer: peerSocket.key, dropped: messages.length - within.length });
      msgObj.data.messages = within;
    }
  }
  await handler(msgObj, peerSocket);
}

/**
 * The envelope check, as a verdict that never rejects.
 *
 * A chunk's verdict is read twice - once by the arrival that queued it and once
 * by whichever arrival is draining - so a rejection would surface in two places
 * and one of them is holding a queue for a peer it does not own. A failure to
 * decide is not a pass: it answers null, which is not OK, and the stream ends
 * on it like any other envelope this node cannot stand behind.
 * @param {object} msgObj
 * @returns {Promise<string|null>}
 */
async function verifySyncEnvelope(msgObj) {
  try {
    const { result } = await fluxCommunicationUtils.verifyFluxBroadcast(msgObj);
    return result;
  } catch (error) {
    log.error(error);
    return null;
  }
}

async function dispatchSyncResponse(msgObj, peerSocket) {
  try {
    const peerKey = peerSocket.key;
    // The reconcile response types ride their own request/response and are gated
    // by the reconcile service's active round, and a message batch by the request
    // it answers (each checked in its handler), not by the requester's
    // isSyncResponseWanted the boot-sync types are gated by.
    const type = msgObj.data?.type;
    const gatedByItsHandler = type === 'fluxappcontentmanifestindex' || type === 'fluxappcontentmanifestsync'
      || type === 'fluxappingressindex' || type === 'fluxappingresssync' || type === 'fluxappmessagesync';
    if (!gatedByItsHandler && (!peerManager.isSyncArrivalWanted(peerSocket)
      || !peerManager.isSyncResponseWanted(peerSocket, msgObj.data?.requestTimestamp))) {
      // No request to this connection is open, so nobody asked for it. Said, because
      // the drop is otherwise silent.
      log.warn(`Unsolicited ${type} from ${peerSocket.direction} peer ${peerKey}`);
      return;
    }

    // THE QUEUE IS THE ORDER, so nothing that can reorder may sit in front of
    // it. Chunks carry meaning by position: `done` is positional, and a stream
    // marked finished early loses whatever was still coming. (The worked example
    // here used to be evictions, which carried no timestamp and so always landed
    // in the first chunk; they are gone, but the rule they illustrated is not.)
    //
    // So the chunk takes its place here, in the same synchronous step as its
    // arrival, and the envelope check is STARTED rather than waited for. Four
    // chunks arriving together are queued in arrival order and their checks
    // race each other with no say in it.
    if (!syncChunkQueues.has(peerKey)) {
      syncChunkQueues.set(peerKey, { queue: [], processing: false });
    }
    const state = syncChunkQueues.get(peerKey);
    const chunk = { msgObj, verdict: verifySyncEnvelope(msgObj) };
    state.queue.push(chunk);
    // Decided here for the same reason: read after an await, two arrivals both
    // find a queue nobody is draining and both start draining it.
    const drainer = !state.processing;
    if (drainer) state.processing = true;

    // WHOSE TIME IT IS. Whether a peer signed what it sent is about the PEER, and
    // the envelope is answered as soon as the check comes back, whatever the queue
    // is doing. Working through what it sent is about US: while its chunks are
    // here no clock runs against it, and its clock restarts when they are done.
    //
    // Unverifiable bytes are not the peer speaking, so they stop no clock, and a
    // peer streaming rubbish does not hold a slot it never answers.
    const verdict = await chunk.verdict;
    if (verdict === fluxCommunicationUtils.VerifyResult.OK && !msgObj?.data?.refused) {
      state.spoke = true;
      appSyncEvents.emit(state.processing ? SYNC_EVENTS.EPHEMERAL_SYNC_BUSY : SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, peerKey);
    }

    if (!drainer) return;

    while (state.queue.length > 0) {
      const next = state.queue.shift();
      const nextVerdict = await next.verdict;
      // A HOLE IS NOT A SURVEY. Stepping over the chunk and carrying on left
      // this node counting a peer as having surveyed the network out of an
      // answer it knows part of is missing - and it cannot know which part,
      // because the chunk it could not attribute is the one it cannot read.
      // The stream ends the way every other failure in this design ends: the
      // request is over, and another peer is asked.
      if (nextVerdict !== fluxCommunicationUtils.VerifyResult.OK) {
        log.warn(`Sync response from ${peerKey} failed envelope verification: ${nextVerdict}, ending its request`);
        syncChunkQueues.delete(peerKey);
        // Only about the connection this drain serves. A backlog left by a
        // connection that has since been replaced still drains, and ending a
        // request on its behalf would close the one belonging to the peer that
        // dialled back in - which has answered nothing wrong.
        if (peerManager.isSyncResponseWanted(peerSocket, next.msgObj?.data?.requestTimestamp)) {
          appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_UNVERIFIED, peerKey);
        }
        return;
      }
      // A chunk this node cannot take is a hole too, and this node's, not the
      // peer's: the request ends without counting against the peer.
      const type = next.msgObj?.data?.type;
      const unmet = unmetNeed(type);
      if (unmet) {
        noteSkipped(type, unmet);
        syncChunkQueues.delete(peerKey);
        if (peerManager.isSyncResponseWanted(peerSocket, next.msgObj?.data?.requestTimestamp)) {
          appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_UNSTORED, peerKey, unmet);
        }
        return;
      }
      await processSyncChunk(next.msgObj, peerSocket);
    }

    state.processing = false;
    syncChunkQueues.delete(peerKey);
    if (state.spoke) appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, peerKey);
  } catch (error) {
    log.error(error);
    syncChunkQueues.delete(peerSocket.key);
    appSyncEvents.emit(SYNC_EVENTS.EPHEMERAL_SYNC_PROGRESS, peerSocket.key);
  }
}

// Register message dispatchers on the peerManager singleton
// Every wire type this node answers, and what its handler reads.
// The handler reads or writes this node's stored records.
const STORED = { needs: ['localDbPrepared'] };
// The handler also judges the message against the app list: whose signature an app
// takes. Only for gossip, which is not offered again once handled; a sync answer
// judged against a list still being built leaves a gap its round asks again for.
const STORED_AND_LISTED = { needs: ['localDbPrepared', 'appRegistryConsistent'] };
const IN_PROCESS = { none: NONE.PROCESS };
// Everything a node tells the network about itself or about an app it saw. One fact
// reaching us by many routes is one fact, and a relayed type must be deduplicated.
// Never the app list: the answers hash sync asks for arrive as these types, and the
// list waits on hash sync.
register(['zelappregister', 'zelappupdate', 'fluxappregister', 'fluxappupdate'],
  (msg, peer) => handleAppMessages(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxapprunning', (msg, peer, announcer) => handleAppRunningMessage(msg, peer.ip, peer.port, announcer), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxipchanged', (msg, peer) => handleIPChangedMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxappremoved', (msg, peer) => handleAppRemovedMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxappinstalling', (msg, peer) => handleAppInstallingMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxappinstallingerror', (msg, peer) => handleAppInstallingErrorMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxlimitcounterrecord', (msg) => limitCounter.acceptRecord(msg.data), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxmasterlease', (msg, peer, announcer) => handleMasterleaseMessage(msg, peer.ip, peer.port, announcer), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxnodedown', (msg, peer) => handleNodeDownMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
// RELEASED-FLEET COMPATIBILITY: delete with appMessaging/releasedFleetSigterm.
// Passed on, never acted on: it carries a stop to the released nodes beyond
// this one, and only within the age a released node accepts.
register('fluxnodesigterm', (msg, peer) => {
  if (!fluxCommunicationUtils.verifyTimestampInFluxBroadcast(msg, Date.now(), releasedFleetSigterm.MAX_AGE_MS)) return;
  announceToPeers(msg, peer.key);
}, ROUTE.GOSSIP, INTENT.ANNOUNCE, IN_PROCESS);
register('fluxnodealive', (msg, peer, announcer) => handleNodeAliveMessage(msg, peer.ip, peer.port, announcer), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxaddressreleased', (msg, peer) => handleAddressReleasedMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
register('fluxgrantgeneration', (msg, peer) => handleGrantGenerationMessage(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED_AND_LISTED);
register('fluxappcontentmanifest', (msg) => contentSlotService.handleIncomingManifest(msg), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED_AND_LISTED);
register('fluxappingress', (msg, peer) => handleIngressAttestation(msg, peer.ip, peer.port), ROUTE.GOSSIP, INTENT.ANNOUNCE, STORED);
// Pushed point to point, but a juror's signed statement: the same bytes twice are one
// verdict, so it is filtered on content like an announcement.
register('fluxnodedownverdict', handleNodeDownVerdictMessage, ROUTE.GOSSIP, INTENT.ANNOUNCE, IN_PROCESS);
// A subject's signed stop, forwarded by one of its jurors to the others: pushed
// point to point like a verdict, and taken from an ephemeral connection only.
register('fluxcourtesynote', handleCourtesyNoteMessage, ROUTE.GOSSIP, INTENT.ANNOUNCE, IN_PROCESS);
// An ask delivered by broadcast. Delivery is not the classifier: it goes to every peer,
// and it is still a question from one node that each of them answers separately.
register('fluxapprequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithAppMessage(msg, peer), ROUTE.GOSSIP, INTENT.ASK, STORED);
register('fluxpolicyrequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithPolicy(msg, peer), ROUTE.GOSSIP, INTENT.ASK, IN_PROCESS);
register('fluxappcontentmanifestindexrequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithManifestIndex(peer), ROUTE.GOSSIP, INTENT.ASK, STORED);
register('fluxappcontentmanifestrequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithContentManifests(msg, peer), ROUTE.GOSSIP, INTENT.ASK, STORED);
register('fluxappingressindexrequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithIngressIndex(peer), ROUTE.GOSSIP, INTENT.ASK, STORED);
register('fluxappingressrequest', (msg, peer) => fluxCommunicationMessagesSender.respondWithIngressAttestations(msg, peer), ROUTE.GOSSIP, INTENT.ASK, STORED);
// The one type sent both ways: news when a node announces what it adopted, an answer when
// it settles a peer's ask. Nothing relays it, which is what makes the marker safe to trust.
// A claim rather than an answer: a number cannot be checked, so it is a prompt to ask.
register('fluxpolicyseq', (msg, peer) => policyStore.notePeerSeq(
  msg.data.seq, peer.key, msg.data.correlationId,
), ROUTE.GOSSIP, INTENT.VARIES, IN_PROCESS);
// Checked against the pinned keys before adoption, so an unsolicited bundle is no more
// dangerous than one this node asked for - and peers announce what they adopt.
register('fluxpolicy', (msg, peer) => policyStore.offerBundle(
  msg.data.bundle, peer.key, msg.data.correlationId,
), ROUTE.GOSSIP, INTENT.ANSWER, IN_PROCESS);

// The Arcane link handshake: point to point, both directions, never relayed.
register(arcaneLink.NONCE_TYPE, (msg, peer) => arcaneLink.handleNonce(msg, peer).catch((error) => log.error(error)), ROUTE.HANDSHAKE, INTENT.VARIES, IN_PROCESS);
register(arcaneLink.CONFIRM_TYPE, (msg, peer) => arcaneLink.handleConfirm(msg, peer), ROUTE.HANDSHAKE, INTENT.VARIES, IN_PROCESS);
peerManager.handshakeFrameVerifier = verifyHandshakeFrame;
peerManager.handshakeFrameDispatcher = (msg, peer) => handlerFor(msg.data.type)(msg, peer);
// A connection between two Arcane nodes joins the peer set once this settles.
peerManager.linkHandshake = (peer) => arcaneLink.startLink(peer);

// Answers to a sync this node asked for, which is why they are ordered.
register('fluxappmessagesync', (msg, peer) => messageBatchRequests.receiveFrame(msg.data, peer.key), ROUTE.ORDERED, INTENT.ANSWER, STORED);
register('fluxapptempsync', handleTempSyncResponse, ROUTE.ORDERED, INTENT.ANSWER, STORED);
register('fluxapprunningsync', handleAppRunningSyncResponse, ROUTE.ORDERED, INTENT.ANSWER, STORED);
register('fluxappinstallingsync', handleAppInstallingSyncResponse, ROUTE.ORDERED, INTENT.ANSWER, STORED);
register('fluxappinstallingerrorssync', handleAppInstallingErrorsSyncResponse, ROUTE.ORDERED, INTENT.ANSWER, STORED);
register('fluxappcontentmanifestindex', (msg, peer) => handleContentManifestIndexResponse(msg, peer.key), ROUTE.ORDERED, INTENT.ANSWER, IN_PROCESS);
register('fluxappcontentmanifestsync', (msg, peer) => handleContentManifestSyncResponse(msg, peer.key), ROUTE.ORDERED, INTENT.ANSWER, STORED);
register('fluxappingressindex', (msg, peer) => handleIngressIndexResponse(msg, peer.key), ROUTE.ORDERED, INTENT.ANSWER, IN_PROCESS);
register('fluxappingresssync', (msg, peer) => handleIngressSyncResponse(msg, peer.key), ROUTE.ORDERED, INTENT.ANSWER, STORED);

peerManager.messageDispatcher = dispatchFluxMessage;
// A link that joins authenticated is marked and told this node's authenticated
// links; a change to them is reported to every authenticated peer, and a lost one
// asks the ring reconciler for a pass.
function onAuthenticatedPeer(key) {
  const peer = peerManager.get(key);
  if (!peer?.link?.authenticated) return;
  networkStateService.markArcane(key, NetworkStateManager.SELF_REPORTED);
  // eslint-disable-next-line no-use-before-define
  reportArcanePeersTo(peer);
  // eslint-disable-next-line no-use-before-define
  scheduleArcaneReport();
}
peerManager.on('peerConnected', onAuthenticatedPeer);
peerManager.on('authenticatedLinkGained', onAuthenticatedPeer);
peerManager.on('authenticatedLinkLost', () => nodeDownService.requestPass('link-lost'));
peerManager.on('authenticatedLinkLost', () => {
  // eslint-disable-next-line no-use-before-define
  scheduleArcaneReport();
});
peerManager.linkMessageDispatcher = dispatchLinkMessage;
announcementFetch.wire({
  request: (peerKey, messageHash) => peerManager.sendHashRequest(peerKey, messageHash),
  latencyOf: (peerKey) => peerManager.get(peerKey)?.latency ?? null,
  seen: (messageHash) => announcementSeen.has(messageHash),
  onMiss: (peerKey) => {
    const peer = peerManager.get(peerKey);
    if (peer) noteFetchMiss(peer);
  },
  onServed: (peerKey) => {
    const peer = peerManager.get(peerKey);
    if (peer) fetchRecordOf(peer).served += 1;
  },
});
peerManager.on('peerDisconnected', (key) => announcementFetch.peerGone(key));
peerManager.syncResponseDispatcher = dispatchSyncResponse;
async function verifySyncRequest(peer, decoded) {
  const { requestTimestamp, pubkey, signature, sinceTimestamp } = decoded;
  const now = Date.now();
  if (Math.abs(now - requestTimestamp) > 120_000) {
    log.warn(`Sync request from ${peer.key} rejected: timestamp too far (${now - requestTimestamp}ms)`);
    return false;
  }
  const nodes = await networkStateService.getFluxnodesByPubkey(pubkey);
  if (!nodes) {
    log.warn(`Sync request from ${peer.key} rejected: pubkey not in node list`);
    return false;
  }
  // Which payload the peer signed is settled by what it advertised at the
  // handshake, not by trying both: a node that claims the domain-separated form
  // is held to it, so the run-together one stops being accepted the moment a
  // peer stops offering it. A peer lying about its capabilities only fails to
  // verify.
  const legacy = !peer.remoteCapabilities?.has('syncSigV2');
  const msg = buildSyncSignatureMessage(decoded.type, sinceTimestamp, requestTimestamp, { legacy });
  if (msg === null) {
    log.warn(`Sync request from ${peer.key} rejected: fields cannot be encoded for signing`);
    return false;
  }
  const verified = await nodeSignatures.verify(msg, pubkey, signature);
  if (!verified) {
    log.warn(`Sync request from ${peer.key} rejected: bad signature`);
    fluxEventBus.count('sync:refused', peer.key, 'badSignature');
    return false;
  }
  return true;
}

/**
 * Distinct requests of one type a peer is answered inside one window. An asker
 * sends, on its own, one ask per record, one re-ask after a crossing, one after
 * a ready, and one pull per re-establishment: four for a join with one
 * crossing. Eight leaves room for a second crossing's re-ask and pull.
 */
const SYNC_RESPONSE_BURST = 8;

/**
 * Answers a peer's state-sync request once per request for its type: a repeat
 * of a request already answered inside the window (the same signed timestamp)
 * is swallowed, a new request is answered, up to SYNC_RESPONSE_BURST of them per
 * window, past which the window swallows. A refusal gives the request back,
 * because a refusal costs nothing and the declined peer asks again the moment
 * this node can answer.
 * @param {object} peer
 * @param {object} decoded The decoded request.
 * @param {string} stampField The peer field holding this type's window.
 * @param {function(object, number, number): Promise<boolean>} respond Answers, false when it refused.
 */
function throttledSyncResponse(peer, decoded, stampField, respond) {
  const now = Date.now();
  const open = peer[stampField] && now - peer[stampField].at < config.get('fluxapps.syncResponseThrottleMs')
    ? peer[stampField] : null;
  const answered = open ? open.requests : [];
  if (answered.includes(decoded.requestTimestamp) || answered.length >= SYNC_RESPONSE_BURST) return;
  const stamp = { at: open ? open.at : now, requests: [...answered, decoded.requestTimestamp] };
  peer[stampField] = stamp;
  setImmediate(async () => {
    if (!await verifySyncRequest(peer, decoded)) return;
    const result = await respond(peer, decoded.sinceTimestamp, decoded.requestTimestamp);
    if (result === false && peer[stampField] === stamp) peer[stampField] = open;
  });
}

peerManager.hashHandlers = {
  handleHashPresent: (peer, hexHash) => {
    const counter = peer.msgMap.get('newHash');
    peer.msgMap.set('newHash', counter + 1);
    setImmediate(() => handleCheckMessageHashPresent(hexHash, peer));
  },
  handleHashRequest: (peer, hexHash) => {
    const counter = peer.msgMap.get('requestHash');
    peer.msgMap.set('requestHash', counter + 1);
    setImmediate(() => handleRequestMessageHash(hexHash, peer));
  },
  handleTempMessagesRequest: (peer, decoded) => throttledSyncResponse(
    peer, decoded, 'lastTempSyncResponse', fluxCommunicationMessagesSender.respondWithTempMessages,
  ),
  handleAppRunningRequest: (peer, decoded) => throttledSyncResponse(
    peer, decoded, 'lastAppRunningSyncResponse', fluxCommunicationMessagesSender.respondWithAppRunningMessages,
  ),
  handleAppInstallingRequest: (peer, decoded) => throttledSyncResponse(
    peer, decoded, 'lastAppInstallingSyncResponse', fluxCommunicationMessagesSender.respondWithAppInstallingMessages,
  ),
  handleAppInstallingErrorsRequest: (peer, decoded) => throttledSyncResponse(
    peer, decoded, 'lastAppInstallingErrorsSyncResponse', fluxCommunicationMessagesSender.respondWithAppInstallingErrorsMessages,
  ),
};

/**
 * To get IP addresses for all outgoing connected peers.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
/**
 * @deprecated Use getPeers with direction=outbound instead.
 */
function connectedPeers(req, res) {
  const connections = [];
  for (const peer of peerManager.outboundValues()) {
    connections.push(peer.ip);
  }
  const message = messageHelper.createDataMessage(connections);
  return res ? res.json(message) : message;
}

/**
 * The peers this node dialled.
 * @returns {object[]}
 */
function connectedPeersInfo() {
  return [...peerManager.outboundValues()].map((p) => p.toPeerInfo());
}

/**
 * GET /flux/connectedpeersinfo
 * @deprecated Use getPeers with direction=outbound instead.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function connectedPeersInfoAPI(req, res) {
  res.json(messageHelper.createDataMessage(connectedPeersInfo()));
}

/**
 * How many peers answered our most recent ping, out of how many we hold.
 *
 * The freshest liveness signal this node has about the network, and the one that
 * tells it whether IT is the thing that has gone quiet. Peer COUNT alone cannot: a
 * socket survives wsMaxMissedPongs rounds before it is dropped, so a node that has
 * just been cut off keeps a full peer list for ~45s and reads as perfectly healthy
 * throughout - after the point a decision gated on two 30s monitor passes could
 * already have been made. missedPongs moves on the first missed round instead
 * (~15s), which lands before that.
 *
 * Reported as a ratio rather than a bare count because the useful question is
 * proportional: one silent peer among many is that peer's problem, while all of
 * them going quiet at once is this node's. An absolute floor would also be a fleet
 * size in disguise - a node configured with two peers can never reach a threshold
 * written for a node with twelve.
 *
 * @returns {{responding: number, total: number}} Peers with no missed pong, and all peers
 */
function peerResponsiveness() {
  let responding = 0;
  let total = 0;
  for (const peer of peerManager.allValues()) {
    total += 1;
    if (peer.missedPongs === 0) responding += 1;
  }
  return { responding, total };
}

/**
 * To keep connections alive by pinging all outgoing and incoming peers.
 */
function keepConnectionsAlive() {
  networkHealthMonitor.setPeerManager(peerManager);
  networkHealthMonitor.setEphemeralDialer(openEphemeralConnection);
  peerManager.networkHealthMonitor = networkHealthMonitor;
  setInterval(() => {
    peerManager.pingAll();
  }, config.get('peers.wsPingIntervalMs'));
}

/**
 * To remove an outgoing peer by specifying the IP address. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function removePeer(req, res) {
  try {
    const { ip } = req.inputs;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));

    if (authorized !== true) {
      const message = messageHelper.errUnauthorizedMessage();
      res.json(message);
      return;
    }

    const parsed = parseSocketAddress(ip);

    if (!parsed) {
      const unparsableError = messageHelper.createErrorMessage(
        'Unparsable `ip` parameter',
      );
      res.json(unparsableError);
      return;
    }

    const response = await fluxNetworkHelper.closeConnection(parsed.ip, parsed.port);

    res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To remove an incoming peer by specifying the IP address. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {object} expressWS Express web socket.
 * @returns {Promise<void>}
 */
async function removeIncomingPeer(req, res) {
  try {
    const { ip } = req.inputs;

    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));

    if (authorized !== true) {
      const message = messageHelper.errUnauthorizedMessage();
      res.json(message);
      return;
    }

    const parsed = parseSocketAddress(ip);

    if (!parsed) {
      const unparsableError = messageHelper.createErrorMessage(
        'Unparsable `ip` parameter',
      );
      res.json(unparsableError);
      return;
    }

    const response = await fluxNetworkHelper.closeIncomingConnection(parsed.ip, parsed.port);
    res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * To initiate and handle a connection. Opens a web socket and handles various events during connection.
 * @param {string} connection IP address (and port if applicable).
 */
let discoveryRunning = false;

/** @type {WeakMap<WebSocket, {ip: string, port: string, source: string}>} */
const wsMetadata = new WeakMap();

function settleOutbound(meta, connected) {
  if (meta.settled) return;
  meta.settled = true;
  if (meta.onSettle) meta.onSettle(connected);
}

function onOutboundError(error) {
  const meta = wsMetadata.get(this);
  if (!meta) return;
  const key = `${meta.ip}:${meta.port}`;
  peerManager.clearPending(key);
  peerManager.recordFailedConnection(meta.ip, meta.port);
  settleOutbound(meta, DIAL_RESULT.FAILED);
  log.error(`Outbound connection to ${key} failed: ${error.message}`);
}

function onOutboundClose() {
  const meta = wsMetadata.get(this);
  if (!meta || meta.settled) return;
  peerManager.clearPending(`${meta.ip}:${meta.port}`);
  settleOutbound(meta, DIAL_RESULT.FAILED);
}

function onOutboundOpen() {
  const meta = wsMetadata.get(this);
  if (!meta) return;
  const key = `${meta.ip}:${meta.port}`;
  const existing = peerManager.connectionTo(key);
  // A connection to this peer is already held: a live one in the same
  // direction stays, and when both ends dialed at once the pair keeps the
  // connection dialed by the lower address (peerManager.resolveCrossing), the
  // same choice the far end makes. Otherwise add() replaces the held one.
  const replaces = !existing || peerManager.resolveCrossing(existing, DIRECTION.OUTBOUND);
  const crossing = Boolean(existing && existing.isAlive && existing.direction === DIRECTION.INBOUND);
  if (!replaces) {
    peerManager.clearPending(key);
    try { this.close(CLOSE_CODES.DUPLICATE_PEER, 'Peer already connected'); } catch (_e) { /* noop */ }
    settleOutbound(meta, DIAL_RESULT.HELD);
    return;
  }
  const peer = peerManager.add(this, meta.ip, meta.port, {
    source: meta.source,
    remoteCapabilities: meta.remoteCapabilities,
    remoteClockOffsetMs: meta.remoteClockOffsetMs,
    remoteVersion: meta.remoteVersion,
    remoteFluxUptime: meta.remoteFluxUptime,
    crossing,
  });
  if (!peer) {
    // the stop began while this dial was in flight: the manager closed it
    // with the stop code, and the duty learned nothing from it
    peerManager.clearPending(key);
    settleOutbound(meta, DIAL_RESULT.NO_DIAL);
    return;
  }
  settleOutbound(meta, DIAL_RESULT.HELD);
}

function onOutboundUpgrade(response) {
  const meta = wsMetadata.get(this);
  if (!meta) return;
  if (response.headers['x-flux-capabilities']) {
    meta.remoteCapabilities = response.headers['x-flux-capabilities'].split(',').map((s) => s.trim()).filter(Boolean);
  }
  const clockHeader = response.headers['x-flux-clock-offset'];
  if (clockHeader !== undefined) {
    meta.remoteClockOffsetMs = Number(clockHeader);
  }
  if (response.headers['x-flux-version']) {
    meta.remoteVersion = response.headers['x-flux-version'];
  }
  if (response.headers['x-flux-uptime']) {
    meta.remoteFluxUptime = Number(response.headers['x-flux-uptime']);
  }
}

async function initiateAndHandleConnection(connection, source = PEER_SOURCE.RANDOM, dialOptions = {}) {
  const ip = extractIp(connection);
  const port = extractPort(connection);
  // onSettle reports how the dial resolved: true connected, false failed,
  // null indeterminate (no dial was made — retry later, no evidence gained).
  // replaceHeld dials a peer held inbound: the crossing then keeps whichever
  // connection the pair's rule names (peerManager.crossingSurvivor).
  const { onSettle, replaceHeld = false } = dialOptions;
  try {
    // Once the stop has begun nothing is dialed: the connection would only
    // land after the held ones were announced, and a duty learns nothing
    // from a socket its subject is about to close.
    if (peerManager.stopping) {
      noDial(ip, port, 'stopping', onSettle);
      return;
    }
    // An unconfirmed node holds no peering, either way: it refuses every
    // inbound upgrade and drops its peers when confirmation is lost, and it
    // dials nobody. A link it opened and answered on would read to the far
    // end's jury as the duty held again, spending the grace an announced
    // stop was given. Dials begin when the door opens (initializeDiscovery).
    if (!peerManager.acceptingConnections) {
      noDial(ip, port, 'unconfirmed', onSettle);
      return;
    }
    // A locked-out node dials nobody: every dialler — the plan, a request to
    // be dialled back, the API — passes here, and its own lockout is read
    // here rather than in each of them.
    if (nodeDownService.isLockedOut()) {
      noDial(ip, port, 'lockedOut', onSettle);
      return;
    }
    const key = `${ip}:${port}`;
    if (peerManager.has(key) && !(replaceHeld && peerManager.get(key)?.direction === DIRECTION.INBOUND)) {
      if (onSettle) onSettle(DIAL_RESULT.HELD);
      return;
    }
    if (peerManager.isPending(key)) {
      noDial(ip, port, 'pending', onSettle);
      return;
    }
    peerManager.markPending(key);

    const localSocketAddr = await localSocketAddress();
    if (!localSocketAddr) {
      peerManager.clearPending(key);
      noDial(ip, port, 'noOwnAddress', onSettle);
      return;
    }
    const localApiPort = extractPort(localSocketAddr);

    // Never ourselves, and refused HERE rather than by each caller: manual,
    // deterministic, reconnect and random dials all arrive through this
    // function, and a re-dial of a held duty in particular does not ask whose
    // address it is. A self-connection is not merely a
    // wasted socket: it occupies a peer slot, is offered back as a peer to
    // gossip and to sync from, and answers every question with what this node
    // already knows.
    if (socketAddressesMatch(key, localSocketAddr)) {
      log.warn(`initiateAndHandleConnection - refusing to connect to ourselves at ${key} (source ${source})`);
      peerManager.clearPending(key);
      noDial(ip, port, 'self', onSettle);
      return;
    }
    const options = {
      handshakeTimeout: config.get('fluxapps.wsHandshakeTimeoutMs'),
      maxPayload: config.get('fluxapps.wsMaxPayloadBytes'),
      perMessageDeflate: {
        zlibDeflateOptions: {
        // See zlib defaults.
          chunkSize: 1024,
          // No-context-takeover resets the stream after every message, so the
          // window only ever matches within one. Gossip messages are a few KB
          // and compress to the same bytes on an 8KB window as on a 32KB one,
          // for a third of the memory - and a context is held per peer socket.
          memLevel: 8,
          level: 9,
        },
        zlibInflateOptions: {
          chunkSize: 10 * 1024,
        },
        // Other options settable:
        clientNoContextTakeover: true, // Defaults to negotiated value.
        serverNoContextTakeover: true, // Defaults to negotiated value.
        // This socket only ever talks to another node, so both directions size
        // down; a peer on an older build negotiates back up to 15.
        serverMaxWindowBits: 13,
        clientMaxWindowBits: 13,
        // Below options specified as default values.
        concurrencyLimit: 2, // Limits zlib concurrency for perf.
        threshold: 128, // Size (in bytes) below which messages
      // should not be compressed if context takeover is disabled.
      },
      headers: {
        'X-Flux-Capabilities': FLUX_CAPABILITIES.join(','),
        'X-Flux-Version': FLUX_VERSION,
        'X-Flux-Uptime': String(Math.floor(process.uptime())),
      },
    };
    const offsetMs = clockDrift.getLocalClockOffsetMs();
    if (offsetMs !== null) {
      options.headers['X-Flux-Clock-Offset'] = String(offsetMs);
    }
    if (source === PEER_SOURCE.RECONNECT) {
      options.headers['X-Flux-Reconnect'] = 'true';
    }
    const wsuri = `ws://${ip}:${port}/ws/flux/${localApiPort}`;
    log.debug(`initiateAndHandleConnection - dialing ${key} (${source})`);
    const websocket = new WebSocket(wsuri, options);
    wsMetadata.set(websocket, {
      ip, port, source, onSettle, settled: false,
    });
    websocket.on('error', onOutboundError);
    websocket.on('close', onOutboundClose);
    websocket.on('upgrade', onOutboundUpgrade);
    websocket.onopen = onOutboundOpen;
  } catch (error) {
    const catchKey = `${ip}:${port}`;
    peerManager.clearPending(catchKey);
    noDial(ip, port, 'threw', onSettle);
    log.error(error);
  }
}

// A dial that was not made says why: the caller's duty stays pending on the
// ring until the dial resolves, and a reason that never resolves is invisible
// without this.
function noDial(ip, port, reason, onSettle) {
  fluxEventBus.count('dial:noDial', reason);
  log.debug(`initiateAndHandleConnection - no dial to ${ip}:${port}: ${reason}`);
  if (onSettle) onSettle(DIAL_RESULT.NO_DIAL);
}

/**
 * This node's own socket address, which every connection it opens names to the
 * far end as the port to reach it back on. Asked of the peer manager, not of
 * benchmark: fluxNetworkHelper pushes every refresh into it (the availability
 * checker and the address-change handler keep it current), whereas benchmark is
 * an uncached RPC that every dial and every ephemeral connection would then
 * depend on. A node not yet told asks once, and the answer fills the peer
 * manager's copy on its way through.
 * @returns {Promise<string|null>} `ip:port`, or null while the node cannot say
 */
async function localSocketAddress() {
  return peerManager.getOwnSocketAddress?.() || await fluxNetworkHelper.getLocalSocketAddress() || null;
}

/**
 * Open an ephemeral connection to a peer. Returns a promise that resolves
 * with the FluxPeerSocket once connected, or null on failure.
 *
 * It carries one question and never joins the peer set, so it offers no link:
 * an Arcane node holds what arrives on a connection offering one until the link
 * settles, and this end never opens it.
 * @param {string} connection - IP or IP:port
 * @returns {Promise<FluxPeerSocket|null>}
 */
async function openEphemeralConnection(connection) {
  const ip = extractIp(connection);
  const port = extractPort(connection);
  const key = `${ip}:${port}`;
  if (peerManager.isPendingEphemeral(key)) {
    log.info(`Ephemeral connection to ${key} skipped: pending`);
    return null;
  }
  peerManager.markPendingEphemeral(key);
  let localSocketAddr;
  try {
    localSocketAddr = await localSocketAddress();
  } catch (error) {
    peerManager.clearPendingEphemeral(key);
    log.error(error);
    return null;
  }
  if (!localSocketAddr) {
    peerManager.clearPendingEphemeral(key);
    log.warn(`Ephemeral connection to ${key} skipped: this node does not know its own address`);
    return null;
  }
  const localApiPort = extractPort(localSocketAddr);
  return new Promise((resolve) => {
    try {
      const options = {
        handshakeTimeout: config.get('fluxapps.wsHandshakeTimeoutMs'),
        maxPayload: config.get('fluxapps.wsMaxPayloadBytes'),
        headers: {
          'X-Flux-Capabilities': FLUX_CAPABILITIES.filter((capability) => capability !== arcaneLink.CAPABILITY).join(','),
          'X-Flux-Version': FLUX_VERSION,
          'X-Flux-Uptime': String(Math.floor(process.uptime())),
          // Tells the far end this is a transient exchange, not a peering
          // bid — without it, a receiver already holding this pair closes
          // the socket as a duplicate without ever attaching a reader.
          'X-Flux-Ephemeral': '1',
        },
      };
      const offsetMs = clockDrift.getLocalClockOffsetMs();
      if (offsetMs !== null) {
        options.headers['X-Flux-Clock-Offset'] = String(offsetMs);
      }
      const wsuri = `ws://${ip}:${port}/ws/flux/${localApiPort}`;
      const websocket = new WebSocket(wsuri, options);
      const meta = { ip, port };
      let settled = false;

      websocket.on('upgrade', (response) => {
        if (response.headers['x-flux-capabilities']) {
          meta.remoteCapabilities = response.headers['x-flux-capabilities'].split(',').map((s) => s.trim()).filter(Boolean);
        }
        const clockHeader = response.headers['x-flux-clock-offset'];
        if (clockHeader !== undefined) {
          meta.remoteClockOffsetMs = Number(clockHeader);
        }
      });

      websocket.on('error', (error) => {
        if (settled) return;
        settled = true;
        peerManager.clearPendingEphemeral(key);
        log.warn(`Ephemeral connection to ${key} failed: ${error.message}`);
        resolve(null);
      });

      websocket.on('close', (code, reason) => {
        if (settled) return;
        settled = true;
        peerManager.clearPendingEphemeral(key);
        log.warn(`Ephemeral connection to ${key} closed before open: ${code} ${reason}`);
        resolve(null);
      });

      websocket.onopen = () => {
        if (settled) return;
        settled = true;
        const peer = peerManager.addEphemeral(websocket, meta.ip, meta.port, {
          remoteCapabilities: meta.remoteCapabilities,
          remoteClockOffsetMs: meta.remoteClockOffsetMs,
        });
        resolve(peer);
      };
    } catch (error) {
      peerManager.clearPendingEphemeral(key);
      log.error(error);
      resolve(null);
    }
  });
}

/**
 * To add a peer by specifying the IP address. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function addPeer(req, res) {
  try {
    const { ip } = req.inputs;

    const authorized = await verificationHelper.verifyPrivilege(
      Privilege.NODE_OPERATOR_OR_FLUX_TEAM,
      authOf(req),
    );

    if (authorized !== true) {
      const message = messageHelper.errUnauthorizedMessage();
      res.json(message);
      return;
    }

    const parsed = parseSocketAddress(ip);

    if (!parsed) {
      const unparsableError = messageHelper.createErrorMessage(
        'Unparsable `ip` parameter',
      );
      res.json(unparsableError);
      return;
    }

    const { ip: peerIp, port: peerPort } = parsed;

    if (peerManager.has(`${peerIp}:${peerPort}`)) {
      const errMessage = messageHelper.createErrorMessage(`Already connected to ${peerIp}:${peerPort}`);
      res.json(errMessage);
      return;
    }

    setImmediate(() => initiateAndHandleConnection(ip, PEER_SOURCE.MANUAL));

    const message = messageHelper.createSuccessMessage(
      `Outgoing connection to ${peerIp}:${peerPort} initiated`,
    );

    res.json(message);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Function to be called by FluxNodes without the minimum Incoming connections.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function addOutgoingPeer(req, res) {
  try {
    if (!nodeConfirmationService.isConfirmed()) {
      const errMessage = messageHelper.createErrorMessage('Node is not confirmed.');
      return res.json(errMessage);
    }
    const { ip } = req.inputs;
    const peerIp = extractIp(ip);
    const peerPort = extractPort(ip);

    const remoteIP = callerAddress(req);

    const remoteIP4 = remoteIP.replace('::ffff:', '');

    if (peerIp !== remoteIP4) {
      const errMessage = messageHelper.createErrorMessage(`Request ip ${remoteIP4} of ${remoteIP} doesn't match the ip: ${peerIp} to connect.`);
      return res.json(errMessage);
    }

    if (peerManager.has(`${peerIp}:${peerPort}`)) {
      const errMessage = messageHelper.createErrorMessage(`Already connected to ${peerIp}:${peerPort}`);
      return res.json(errMessage);
    }

    const nodeList = await fluxCommunicationUtils.deterministicFluxList();
    // A listed node that has moved asks from the address its move leads to, which
    // the list names only once the move is confirmed on chain.
    const fluxNode = nodeList.find((node) => socketAddressesMatch(node.ip, ip))
      ?? await registryManager.listedNodeMovedTo(ip, nodeList);
    if (!fluxNode) {
      const errMessage = messageHelper.createErrorMessage(`FluxNode ${peerIp}:${peerPort} is not confirmed on the network.`);
      return res.json(errMessage);
    }

    // A locked-out node must not get its inbound back by asking for it: the
    // plane answers whether this request may be dialled.
    const dialBack = await nodeDownService.mayDialBack(ip);
    if (!dialBack.allowed) {
      const errMessage = messageHelper.createErrorMessage(`FluxNode ${peerIp}:${peerPort} is held out of the network (${dialBack.reason}); no dial-back.`);
      return res.json(errMessage);
    }

    initiateAndHandleConnection(ip, PEER_SOURCE.DETERMINISTIC);
    const message = messageHelper.createSuccessMessage(`Outgoing connection to ${peerIp}:${peerPort} initiated`);
    return res.json(message);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

// --- Holding authenticated links ---
//
// An Arcane node admits an unpaid app message only while it holds admissionQuorum
// authenticated links on distinct IPs, and takes one only over such a link, so it
// keeps admissionLinkTarget of them. Arcane nodes tell each other, over their
// authenticated links, which of their peers they have authenticated; each node
// marks those listed nodes as Arcane (networkStateManager). The ring reconciler
// holds the links (RingReconciler: dialLink below, and a pass on a lost link or a
// fresh report); a dialled node whose link does not authenticate is closed and
// loses its mark.

const ARCANE_PEERS_TYPE = 'arcanepeers';
// The most addresses one report carries, and so the most nodes one peer marks.
const ARCANE_PEERS_MAX = 32;
// Changes to the authenticated links are reported together, at most this often.
const ARCANE_REPORT_DEBOUNCE_MS = 2000;

let arcaneReportTimer = null;

/**
 * Tell an authenticated peer which other peers this node has authenticated.
 * @param {object} peer
 */
function reportArcanePeersTo(peer) {
  if (!peer?.link?.authenticated) return;
  const peers = peerManager.getAuthenticatedPeers()
    .filter((other) => other.key !== peer.key)
    .slice(0, ARCANE_PEERS_MAX)
    .map((other) => other.key);
  peer.send(JSON.stringify({ type: ARCANE_PEERS_TYPE, version: 1, peers }));
}

function scheduleArcaneReport() {
  if (arcaneReportTimer) return;
  arcaneReportTimer = setTimeout(() => {
    arcaneReportTimer = null;
    peerManager.getAuthenticatedPeers().forEach(reportArcanePeersTo);
  }, ARCANE_REPORT_DEBOUNCE_MS);
}

/**
 * An authenticated peer's report of its authenticated links: it replaces that
 * peer's earlier marks.
 * @param {object} msg
 * @param {object} peer
 */
function takeArcanePeers(msg, peer) {
  if (!globalState.isArcane() || !Array.isArray(msg.peers)) return;
  const own = peerManager.getOwnSocketAddress();
  const reported = msg.peers.slice(0, ARCANE_PEERS_MAX)
    .filter((key) => isValidPeerKey(key) && key !== own);
  networkStateService.replaceArcaneReport(peer.key, reported);
  nodeDownService.requestPass('arcane-report');
}

/**
 * Dial a node for an authenticated link. Resolves when the connection joins the
 * peer set, which it does once its link handshake has settled: true when the link
 * authenticated, false when it did not (a connection opened for it is closed with
 * NOT_ARCANE_LINK) or the connection went, null when no dial was made.
 * @param {string} socketAddress
 * @returns {Promise<boolean|null>}
 */
function dialLink(socketAddress) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      // eslint-disable-next-line no-use-before-define
      peerManager.off('peerConnected', joined);
      // eslint-disable-next-line no-use-before-define
      peerManager.off('peerDisconnected', left);
      resolve(result);
    };
    const judge = (peer) => {
      if (peer.link?.authenticated) {
        finish(true);
        return;
      }
      if (peer.source === PEER_SOURCE.ARCANE) peer.close(CLOSE_CODES.NOT_ARCANE_LINK, 'not an Arcane link');
      finish(false);
    };
    const joined = (key) => {
      if (key !== socketAddress) return;
      const peer = peerManager.get(key);
      if (peer) judge(peer);
      else finish(false);
    };
    const left = (key) => { if (key === socketAddress) finish(false); };
    peerManager.on('peerConnected', joined);
    peerManager.on('peerDisconnected', left);
    // eslint-disable-next-line no-use-before-define
    initiateAndHandleConnection(socketAddress, PEER_SOURCE.ARCANE, {
      onSettle: (result) => {
        if (result === DIAL_RESULT.FAILED) finish(false);
        else if (result === DIAL_RESULT.NO_DIAL) finish(null);
        else {
          // Held: a connection that has joined already is judged now; one still
          // handshaking is judged when it joins.
          const peer = peerManager.get(socketAddress);
          if (peer && !peer.handshaking) judge(peer);
        }
      },
    }).catch(() => finish(false));
  });
}

function startDiscovery() {
  if (discoveryRunning) return;
  discoveryRunning = true;
  fluxEventBus.publish('discovery:started', {});
  nodeDownService.start({
    dial: (socketAddress, { witness, replaceHeld } = {}) => new Promise((resolve) => {
      // Reciprocal duties mean both ends often owe the same pair a dial at
      // the same instant (a fleet boot, a shared drop). A small random
      // delay breaks the symmetry so the crossing race — both connections
      // establishing at once, both losing to the first-wins rule — cannot
      // repeat in lockstep. The reference sim jitters every dial the same
      // way.
      setTimeout(() => {
        initiateAndHandleConnection(
          socketAddress,
          witness ? PEER_SOURCE.DETERMINISTIC : PEER_SOURCE.RANDOM,
          { onSettle: resolve, replaceHeld },
        );
      }, Math.floor(Math.random() * DIAL_JITTER_MS));
    }),
    openEphemeralConnection,
    sendSignedMessage: fluxCommunicationMessagesSender.sendSignedMessage,
    broadcastMessageToAll: fluxCommunicationMessagesSender.broadcastMessageToAll,
    closePeer: (socketAddress, reason) => {
      const peer = peerManager.get(socketAddress);
      if (peer) peer.close(CLOSE_CODES.CLOSED_OUTBOUND, reason);
    },
    peerManager,
    linkTarget: () => (globalState.isArcane() ? config.get('fluxapps.admissionLinkTarget') : 0),
    linkedIps: () => peerManager.getAuthenticatedPeers().map((peer) => peer.ip),
    arcaneCandidate: (avoid) => networkStateService.getRandomArcaneSocketAddress(peerManager.getOwnSocketAddress(), avoid),
    selfReporter: NetworkStateManager.SELF_REPORTED,
    ipGroupOf: (ip) => FluxPeerManager.getIpGroup(ip),
    mayDialLink: (socketAddress) => {
      const own = peerManager.getOwnSocketAddress();
      const myIpGroup = own ? FluxPeerManager.getIpGroup(extractIp(own)) : null;
      return !peerManager.isPending(socketAddress)
        && peerManager.canAcceptPeer(extractIp(socketAddress), extractPort(socketAddress), DIRECTION.OUTBOUND, myIpGroup);
    },
    dialLink,
    unmarkArcane: (socketAddress) => networkStateService.unmarkArcane(socketAddress),
  });
}

async function startDiscoveryApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    if (authorized !== true) {
      return res.json(messageHelper.errUnauthorizedMessage());
    }
    startDiscovery();
    // An operator's word outlives this process: a node that does not start
    // discovery on its own starts it at its next boot once told to.
    await nodeStartupRepository.markDiscoveryStarted();
    return res.json(messageHelper.createSuccessMessage('Discovery started'));
  } catch (error) {
    log.error(error);
    return res.json(messageHelper.createErrorMessage(error.message || error));
  }
}

function initializeDiscovery() {
  // The connection caps are sized from the fleet; read live, so they follow
  // the list rather than a copy taken on some schedule.
  peerManager.setFleetSizeSource(() => networkStateService.nodeCount());
  capabilities.onDown('nodeConfirmed', () => {
    log.info('Confirmation lost, disconnecting all peers');
    peerManager.disconnectAll();
  });
  const openWhenListReady = () => {
    // Confirmed is not the same as ready to peer. Every message an inbound peer
    // sends is checked against the node list, so a peer that arrives before the
    // list does is refused however legitimate it is - there is nothing to
    // validate it against. The two facts come from different calls to the same
    // daemon, one carrying a single record and one carrying every node, so the
    // list lands well after the confirmation and that gap is the whole of the
    // window peers were being turned away in.
    //
    // Only the first open waits: once the list is here isReady() is true and
    // this runs inline, so regaining confirmation reconnects immediately.
    networkStateService.onReady(() => {
      // The wait is not instant, and confirmation can be lost inside it. Without
      // this the callback would re-open the door straight after disconnectAll().
      if (!nodeConfirmationService.isConfirmed()) return;

      peerManager.allowConnections();
      nodeDownService.requestPass('accepting');
    });
  };
  capabilities.onUp('nodeConfirmed', openWhenListReady);
  if (capabilities.isUp('nodeConfirmed')) openWhenListReady();
}

/**
 * Get detailed peer info for a single peer.
 * @param {FluxPeerSocket} peer
 * @returns {object}
 */
function peerToDetailedInfo(peer) {
  return {
    ip: peer.ip,
    port: peer.port,
    direction: peer.direction,
    latency: peer.latency,
    missedPongs: peer.missedPongs,
    lastPingTime: peer.lastPingTime,
    lastPongTime: peer.lastPongTime,
    connectedAt: peer.connectedAt,
    uptime: Date.now() - peer.connectedAt,
    source: peer.source,
    isAlive: peer.isAlive,
    badMessages: peer.badMessageTimestamps.length,
    capabilities: [...peer.remoteCapabilities],
    remoteClockOffsetMs: peer.remoteClockOffsetMs,
    lastTransmissionDelay: peer.lastTransmissionDelay,
    messagesReceived: peer.messagesReceived,
    messagesSent: peer.messagesSent,
    bytesReceived: peer.bytesReceived,
    bytesSent: peer.bytesSent,
    remoteVersion: peer.remoteVersion,
    reconnects: peer.reconnects,
    // Whether the link is an authenticated Arcane link (arcaneLink.js), and why
    // not when its handshake failed; null while it is running or never ran.
    authenticated: Boolean(peer.link?.authenticated),
    linkFailed: peer.link?.failed ?? null,
  };
}

/**
 * Get peers, optionally filtered by direction or specific key.
 * GET /flux/peers — all peers
 * GET /flux/peers/outbound — outbound only
 * GET /flux/peers/inbound — inbound only
 * GET /flux/peers/:ip:port — specific peer detail
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function getPeers(req, res) {
  const { filter } = req.inputs;

  if (filter === 'outbound') {
    const peers = [...peerManager.outboundValues()].map(peerToDetailedInfo);
    return res.json(messageHelper.createDataMessage(peers));
  }

  if (filter === 'inbound') {
    const peers = [...peerManager.inboundValues()].map(peerToDetailedInfo);
    return res.json(messageHelper.createDataMessage(peers));
  }

  if (filter && filter.includes('.')) {
    // Specific peer lookup by ip:port
    const peer = peerManager.get(filter);
    if (!peer) {
      return res.json(messageHelper.createErrorMessage(`Peer ${filter} not found`));
    }
    return res.json(messageHelper.createDataMessage(peerToDetailedInfo(peer)));
  }

  // All peers
  const peers = [...peerManager.allValues()].map(peerToDetailedInfo);
  return res.json(messageHelper.createDataMessage(peers));
}

/**
 * Get list of nodes flagged as unstable (5+ disconnects in 2 hours).
 * GET /flux/unstablenodes
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function getUnstableNodes(req, res) {
  const unstable = [];
  for (const [key, entry] of peerManager.unstableEntries()) {
    if (entry.disconnects >= 5) {
      unstable.push({
        ip: extractIp(key),
        port: String(extractPort(key)),
        disconnects: entry.disconnects,
        firstDisconnect: entry.firstDisconnect,
      });
    }
  }
  return res.json(messageHelper.createDataMessage(unstable));
}

/**
 * Get peer connection history from the ring buffer.
 * GET /flux/peerhistory — all events
 * GET /flux/peerhistory?ip=75.6.52 — filter by IP prefix
 * GET /flux/peerhistory?code=4004 — filter by close code
 * GET /flux/peerhistory?event=disconnected — filter by event type
 * GET /flux/peerhistory?limit=50 — limit results (most recent)
 * GET /flux/peerhistory?since=1773520000000 — events after timestamp
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getPeerHistory(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }
  const { ip, code, event, limit, since } = req.inputs;
  const filters = {};
  if (since) filters.since = since;
  if (ip) filters.ip = ip;
  if (code) filters.code = code;
  if (event) filters.event = event;
  if (limit) filters.limit = limit;
  const events = peerManager.getFilteredHistory(filters);
  return res.json(messageHelper.createDataMessage(events));
}

/**
 * Get peer exchange topology — what peers our peers have reported.
 * GET /flux/topology
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function getTopology(req, res) {
  const topology = {};
  for (const [reporter, entry] of peerManager.topologyEntries()) {
    topology[reporter] = {
      outbound: [...entry.outbound],
      inbound: [...entry.inbound],
    };
  }
  const data = {
    reporters: peerManager.peerTopologySize,
    knownPeers: peerManager.knownPeers.size,
    topology,
  };
  return res.json(messageHelper.createDataMessage(data));
}

/**
 * Get network health status and diagnosis history.
 * GET /flux/networkhealth
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function getNetworkHealth(req, res) {
  const data = {
    status: networkHealthMonitor.getStatus(),
    inSteadyState: networkHealthMonitor.isInSteadyState(),
    history: networkHealthMonitor.getDiagnosisHistory(),
  };
  return res.json(messageHelper.createDataMessage(data));
}

function logSockets() {
  const inboundMessages = { requestHash: 0, newHash: 0 };
  const outboundMessages = { requestHash: 0, newHash: 0 };

  for (const peer of peerManager.inboundValues()) {
    inboundMessages.requestHash += peer.msgMap.get('requestHash');
    inboundMessages.newHash += peer.msgMap.get('newHash');
    peer.msgMap = new Map([['requestHash', 0], ['newHash', 0]]);
  }
  for (const peer of peerManager.outboundValues()) {
    outboundMessages.requestHash += peer.msgMap.get('requestHash');
    outboundMessages.newHash += peer.msgMap.get('newHash');
    peer.msgMap = new Map([['requestHash', 0], ['newHash', 0]]);
  }

  const { requestHash: inboundRequest, newHash: inboundNew } = inboundMessages;
  const { requestHash: outboundRequest, newHash: outboundNew } = outboundMessages;

  log.info('Inbound socket info. Hash Requests: '
    + `${inboundRequest}, New Hashes: ${inboundNew}`);

  log.info('Outbound socket info. Hash Requests: '
    + `${outboundRequest}, New Hashes: ${outboundNew}`);
}

function logSocketsEvery(intervalMs) {
  // do this properly
  setInterval(logSockets, intervalMs);
}

module.exports = {
  handleAppProposal,
  noteFetchMiss,
  getNetworkPaths,
  dispatchLinkMessage,
  announceAppMessage,
  // exported for tests
  handleCheckMessageHashPresent,
  connectedPeers,
  removePeer,
  removeIncomingPeer,
  connectedPeersInfo,
  connectedPeersInfoAPI,
  peerResponsiveness,
  keepConnectionsAlive,
  startDiscovery,
  initializeDiscovery,
  startDiscoveryApi,
  handleAppMessages,
  addPeer,
  logSocketsEvery,
  handleAppRunningMessage,
  handleAppInstallingMessage,
  handleAppInstallingErrorMessage,
  handleGrantGenerationMessage,
  handleMasterleaseMessage,
  handleNodeAliveMessage,
  handleNodeDownMessage,
  handleTempSyncResponse,
  settleHeldAppMessage,
  handleAppRunningSyncResponse,
  handleAppInstallingSyncResponse,
  handleAppInstallingErrorsSyncResponse,
  dispatchSyncResponse,
  handleIPChangedMessage,
  handleAddressReleasedMessage,
  tellAddressReleased,
  recordOwnAddressMove,
  announceOwnAddressMove,
  handleOwnAddressMove,
  announceRecordedOwnMovesWhenConnected,
  noteOwnMoveHeardBack,
  handleAppRemovedMessage,
  initiateAndHandleConnection,
  addOutgoingPeer,
  getPeers,
  getUnstableNodes,
  getPeerHistory,
  getTopology,
  getNetworkHealth,
  openEphemeralConnection,
};
