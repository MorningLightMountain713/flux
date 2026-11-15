'use strict';

/* eslint-disable no-underscore-dangle */
const config = require('config');
const hash = require('object-hash');
const log = require('../lib/log');
const serviceHelper = require('./serviceHelper');
const verificationHelper = require('./verificationHelper');
const messageHelper = require('./messageHelper');
const dbHelper = require('./dbHelper');
const appRecords = require('./appDatabase/appRecords');
const { peerManager } = require('./utils/peerState');
const cacheManager = require('./utils/cacheManager').default;
const { serialiseAndSignFluxBroadcast, getFluxMessageSignature } = require('./utils/fluxBroadcastHelper');
const fluxEventBus = require('./utils/fluxEventBus');
const globalState = require('./utils/globalState');
const capabilities = require('./utils/capabilities');
const peerCodec = require('./utils/peerCodec');
const { Privilege, authOf } = require('./utils/privileges');
const { declaredIntent } = require('./utils/messageRoutes');
const { INTENT } = require('./utils/messageIntent');
const bodyLimit = require('./utils/bodyLimit');
const appEventVerifier = require('./appMessaging/appEventVerifier');
const appsRepository = require('./appDatabase/appsRepository');
const manifestStanding = require('./appLifecycle/manifestStanding');
const policyStore = require('./policyStore');
const { MAX_FRAME_BYTES, MAX_REQUEST_HASHES } = require('./appMessaging/messageBatchRequests');

const myMessageCache = cacheManager.tempMessageCache;



/**
 * Sign and send a message to a peer.
 * @param {object} message Message to sign and send.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer Peer to send to.
 * @param {object} [options]
 * @param {boolean} [options.awaitDrain] Resolve once the socket has taken the frame.
 * @param {function(object): Buffer} [options.encode] Puts the signed broadcast into a binary frame.
 */
async function sendSignedMessage(message, peer, options = {}) {
  try {
    const signed = await serialiseAndSignFluxBroadcast(message);
    if (!signed) return;
    const messageSigned = options.encode ? options.encode(JSON.parse(signed)) : signed;
    if (options.awaitDrain) {
      await peer.sendAsync(messageSigned);
    } else {
      peer.send(messageSigned);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Answer a fluxapprequest v3: the contents this node holds of the hashes named,
 * in fluxappmessagesync frames of at most MAX_FRAME_BYTES of messages, each
 * signed once and sent when the last has drained, the last marked done. A hash
 * this node does not hold is left out.
 * @param {{hashes: string[], requestId: string}} message
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer
 * @returns {Promise<void>}
 */
async function respondWithMessageBatch(message, peer) {
  const { hashes, requestId } = message;
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64
    || !Array.isArray(hashes) || hashes.length > MAX_REQUEST_HASHES || hashes.some((hash) => typeof hash !== 'string')) {
    throw new Error('Invalid Flux App Request v3 message');
  }
  const records = await appRecords.messages().byHashes([...new Set(hashes)]);
  let batch = [];
  let bytes = 0;
  let sent = 0;
  const send = async (done) => {
    await sendSignedMessage({
      type: 'fluxappmessagesync', version: 1, requestId, messages: batch, done,
    }, peer, { awaitDrain: true });
    sent += batch.length;
    batch = [];
    bytes = 0;
  };
  for (const record of records) {
    if (!record.isHeld) continue;
    const contents = { ...record.contents, hash: record.hash };
    const size = Buffer.byteLength(JSON.stringify(contents), 'utf8');
    if (batch.length && bytes + size > MAX_FRAME_BYTES) {
      // eslint-disable-next-line no-await-in-loop
      await send(false);
    }
    batch.push(contents);
    bytes += size;
  }
  await send(true);
  fluxEventBus.publish('hashRequest:responded', { peer: peer.key, requested: hashes.length, found: sent });
}

/**
 * To respond with app message.
 * @param {object} msgObj Message object with data.type and hashes.
 * @param {import('./utils/FluxPeerSocket').FluxPeerSocket} peer Peer that requested the message.
 * @returns {void}
 */
async function respondWithAppMessage(msgObj, peer) {
  try {
    // check if we have it database of permanent appMessages
    const appsMessages = [];
    if (!msgObj.data) {
      throw new Error('Invalid Flux App Request message');
    }

    const message = msgObj.data;

    if (message.version === 3) {
      await respondWithMessageBatch(message, peer);
      return;
    }

    if (message.version !== 1 && message.version !== 2) {
      throw new Error(`Invalid Flux App Request message, version ${message.version} not supported`);
    }

    if (message.version === 1) {
      if (typeof message.hash !== 'string') {
        throw new Error('Invalid Flux App Request message, hash propery is mandatory on version 1');
      }
      appsMessages.push(message.hash);
    }

    if (message.version === 2) {
      if (!message.hashes || !Array.isArray(message.hashes) || message.hashes.length > 500) {
        throw new Error('Invalid Flux App Request v2 message');
      }
      for (let i = 0; i < message.hashes.length; i += 1) {
        if (typeof message.hashes[i] !== 'string') {
          throw new Error('Invalid Flux App Request v2 message');
        }
        appsMessages.push(message.hashes[i]);
      }
    }

    fluxEventBus.publish('hashRequest:received', { peer: peer.key, count: appsMessages.length });

    let found = 0;
    // eslint-disable-next-line no-restricted-syntax
    for (const hash of appsMessages) {
      if (myMessageCache.has(hash)) {
        const tempMesResponse = myMessageCache.get(hash);
        if (tempMesResponse) {
          sendSignedMessage(tempMesResponse, peer);
          found += 1;
          // eslint-disable-next-line no-continue
          continue;
        }
      }
      let temporaryAppMessage = null;
      // eslint-disable-next-line no-await-in-loop
      const appMessage = await appsRepository.getPermanentMessage(hash) || await appsRepository.getTempMessage(hash);
      if (appMessage) {
        // The event class owns the wire shape: it round-trips every field the
        // requester's deserialize needs and ignores the row's storage/chain extras.
        // An unpaid message's client tag, the cap a submitter range granted its
        // client, and the signature of the node that admitted it travel beside it.
        try {
          // eslint-disable-next-line no-await-in-loop
          const appEvent = await appEventVerifier.deserializeTempMessage(appMessage);
          temporaryAppMessage = {
            ...appEvent.serialize(),
            ...(appMessage.origin && {
              clientTag: appMessage.clientTag,
              clientTagHeight: appMessage.clientTagHeight,
              ...(Number.isInteger(appMessage.clientTagCap) && { clientTagCap: appMessage.clientTagCap }),
              origin: appMessage.origin,
            }),
          };
          sendSignedMessage(temporaryAppMessage, peer);
          found += 1;
        } catch (error) {
          log.warn(`respondWithAppMessage - stored message ${hash} failed to deserialize, not served: ${error.message}`);
        }
      }
      myMessageCache.set(hash, temporaryAppMessage);
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(150);
    }

    fluxEventBus.publish('hashRequest:responded', { peer: peer.key, requested: appsMessages.length, found });
    // else do nothing. We do not have this message. And this Flux would be requesting it from other peers soon too.
  } catch (error) {
    log.error(error);
  }
}

/**
 * Answer a peer asking for network policy newer than the sequence it holds.
 *
 * EVERY ask is answered, in one of three ways, because a peer that says nothing is
 * indistinguishable from a peer that is not there:
 *
 *   the bundle    this node holds something strictly newer
 *   seq: <mine>   it holds policy and is not ahead of the asker
 *   seq: null     it holds no policy at all
 *
 * Only the first is checkable. The other two are claims the asker cannot verify, and it
 * acts on them anyway - see policyStore.notePeerSeq for exactly what that buys and what it
 * costs. Silence was the older answer here, on the grounds that an unverifiable claim is
 * worth nothing; the reason it was wrong is that it leaves the asker unable to tell "my
 * peers agree I am current" from "my peers are asleep", and a node that cannot tell those
 * apart has no way to know whether the policy it restored from disk is still the
 * network's. A malformed or wrong-version ask is still answered with silence.
 *
 * The bundle is served as the bytes this node verified, not a re-serialisation: the signature
 * covers those bytes and nothing else.
 * @param {object} msgObj The request.
 * @param {object} peer Peer socket to answer on.
 */
async function respondWithPolicy(msgObj, peer) {
  try {
    const message = msgObj.data;
    if (!message || message.version !== 1) return;
    const askerSeq = Number.isInteger(message.seq) ? message.seq : 0;
    // Echoed so the asker can tell which of its asks this settles. A peer that does not
    // send one gets undefined back, and the asker falls back to identifying it by socket.
    const { correlationId } = message;

    // A node with no bundle answers `seq: null` - it says so, rather than saying nothing.
    //
    // It must not answer 0: to an asker at 5 that reads as "you are not behind me", which
    // is true and useless, and the asker would take an empty peer for agreement. But
    // silence is no better, and for the same reason the branch below exists - a peer that
    // says nothing is indistinguishable from a peer that is not there. Three different
    // states, three different answers:
    //
    //   seq >= mine   this peer has policy, and I am not ahead of it
    //   seq null      this peer is alive and has no policy at all
    //   no reply      this peer is not answering
    //
    // The third is the only one that means "ask someone else". The second is what tells a
    // node the NETWORK is empty rather than unreachable, which is the cold-start case.
    const raw = await policyStore.getRawBundle();
    if (!raw) {
      await sendSignedMessage({
        type: 'fluxpolicyseq', version: 1, seq: null, correlationId,
      }, peer);
      return;
    }

    if (policyStore.getSeq() <= askerSeq) {
      // Nothing newer to give - but say so, rather than saying nothing.
      //
      // "I have nothing newer" is a claim the asker cannot check, and it grants nothing:
      // what comes back is a sequence. What it gives the asker is the difference between
      // "my peers agree I am current" and "my peers are asleep", which silence cannot
      // express - and a node that cannot tell those apart has no way to know whether the
      // policy it restored from disk is still the network's.
      //
      // A PEER THAT LIES LOW IS ACTED ON: policyStore.notePeerSeq takes a sequence at or
      // below its own as confirmation, and that opens the acquisition gate. It is safe
      // for a reason that has nothing to do with trusting the claim - a peer that is
      // genuinely ahead does not send one. It sends the BUNDLE, on the line below, which
      // is signed and checked. Being ahead is proven; only being level is asserted.
      //
      // So a liar can bring confirmation forward by however long the real bundle takes to
      // arrive, and nothing else: the ask goes to every peer, and any peer that is ahead
      // answers with the thing that overrules the lie. For the lie to stand, every peer
      // would have to be at or below this node - which is the network being level, and
      // confirmation being correct. A peer that lies high costs one request and a
      // refused bundle.
      await sendSignedMessage({
        type: 'fluxpolicyseq', version: 1, seq: policyStore.getSeq(), correlationId,
      }, peer);
      return;
    }

    await sendSignedMessage({
      type: 'fluxpolicy', version: 1, bundle: raw, correlationId,
    }, peer);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Ask ONE peer, which is the only way this node puts the question: policyStore asks each
 * capable peer as it arrives rather than broadcasting.
 *
 * respondWithPolicy answers a targeted request exactly as it answers a broadcast one, so
 * this needs nothing on the far side.
 * @param {object} peer The peer socket to ask.
 * @param {number} seq What this node holds.
 */
async function requestPolicyFromPeer(peer, seq, correlationId) {
  await sendSignedMessage({
    type: 'fluxpolicyrequest', version: 1, seq, correlationId,
  }, peer);
}

/**
 * Tell direct peers this node has adopted a sequence.
 *
 * Sent ON ADOPTION, never on a timer. That is what keeps it affordable: the traffic is
 * bounded by how often policy changes -- weekly at most -- rather than by how often nodes
 * check, and a periodic announcement would be the same volume forever. Each node that adopts
 * announces to its own peers, so a change spreads outwards in seconds instead of waiting out
 * a refresh interval on every node independently.
 *
 * It carries the sequence only. A peer cannot check a claim about a number, so it is a prompt
 * to ask rather than something to believe -- and what comes back is a signed bundle, which it
 * can check. A peer claiming a sequence it cannot produce costs one request and nothing else.
 * @param {number} seq The sequence just adopted.
 */
async function announcePolicySeq(seq) {
  // To the peers that speak this, rather than to all of them. A peer without the
  // capability has no handler for the type, so the announcement reaches it as an
  // unrecognised-type warning in its log and nothing else - once per adoption, per
  // node, across the fleet.
  //
  // Signed once and sent to each, which is what a broadcast does anyway.
  const peers = peerManager.getPolicyCapablePeers();
  if (!peers.length) return;
  const signed = await serialiseAndSignFluxBroadcast({ type: 'fluxpolicyseq', version: 1, seq });
  if (!signed) return;
  peers.forEach((peer) => peer.send(signed));
}

/**
 * Keep a message this node created, for a peer that received it to ask for it
 * again: a copy that arrives while another is verified is dropped, and its sender
 * is asked if that copy fails.
 * @param {string} serialised The signed broadcast.
 * @returns {object} The signed broadcast, parsed.
 */
function keepOwnBroadcast(serialised) {
  const message = JSON.parse(serialised);
  if (declaredIntent(message.data.type) === INTENT.ANNOUNCE) {
    cacheManager.announcementStore.set(hash(message.data), message);
  }
  return message;
}

/**
 * Relay a message to all connected peers (both directions), excluding the sender.
 * @param {string} data Serialised message data.
 * @param {string} [excludeKey] Peer key (ip:port) to exclude (the sender).
 */
async function relay(data, excludeKey) {
  await peerManager.broadcast(data, { exclude: excludeKey });
}

/**
 * Sign a message this node sends, and keep it for a peer that asks for it again.
 * A caller that records the message signs it, records it, then sends it
 * (sendToAll), so a peer that links while it is being sent finds it in the state
 * sync its link starts.
 * @param {object} dataToBroadcast Data to broadcast.
 * @returns {Promise<{serialised: string, message: object}|null>} null when this
 *   node cannot sign as itself
 */
async function signBroadcast(dataToBroadcast) {
  const serialised = await serialiseAndSignFluxBroadcast(dataToBroadcast);
  if (!serialised) return null;
  return { serialised, message: keepOwnBroadcast(serialised) };
}

/**
 * Send a message signBroadcast signed to all connected peers (both directions).
 * @param {string} serialised The signed broadcast.
 * @param {object} [options]
 * @param {string} [options.requireCapability] Only send to peers advertising this capability.
 * @param {string} [options.excludeCapability] Skip peers advertising this capability.
 * @returns {Promise<void>}
 */
async function sendToAll(serialised, { requireCapability, excludeCapability } = {}) {
  await peerManager.broadcast(serialised, { requireCapability, excludeCapability });
}

/**
 * Sign once, send to all connected peers (both directions).
 * @param {object} dataToBroadcast Data to broadcast.
 * @param {object} [options]
 * @param {string} [options.requireCapability] Only send to peers advertising this capability.
 * @param {string} [options.excludeCapability] Skip peers advertising this capability.
 * @returns {Promise<object|null>} The signed broadcast, null when this node cannot sign
 */
async function broadcastMessageToAll(dataToBroadcast, options = {}) {
  const signed = await signBroadcast(dataToBroadcast);
  if (!signed) return null;
  await sendToAll(signed.serialised, options);
  return signed.message;
}

/**
 * Sign and send to one random held peer — direction-free, because the
 * outbound label is a dial-race outcome and a node that lost its races is
 * fully peered. Randomness over all held peers is what spreads load.
 * @param {object} dataToBroadcast Data to broadcast.
 */
async function broadcastMessageToRandomPeer(dataToBroadcast) {
  const serialisedData = await serialiseAndSignFluxBroadcast(dataToBroadcast);
  if (!serialisedData) return;
  keepOwnBroadcast(serialisedData);
  const peer = peerManager.getRandomPeer();
  if (peer) peer.send(serialisedData);
}

/**
 * @deprecated Use broadcastMessageFromUser instead. Sends to all peers.
 */
async function broadcastMessageToOutgoingFromUser(req, res) {
  log.warn('broadcastMessageToOutgoingFromUser is deprecated, use broadcastMessageFromUser');
  return broadcastMessageFromUser(req, res);
}

/**
 * @deprecated Use broadcastMessageFromUserPost instead. Sends to all peers.
 */
async function broadcastMessageToOutgoingFromUserPost(req, res) {
  log.warn('broadcastMessageToOutgoingFromUserPost is deprecated, use broadcastMessageFromUserPost');
  return broadcastMessageFromUserPost(req, res);
}

/**
 * @deprecated Use broadcastMessageFromUser instead. Sends to all peers.
 */
async function broadcastMessageToIncomingFromUser(req, res) {
  log.warn('broadcastMessageToIncomingFromUser is deprecated, use broadcastMessageFromUser');
  return broadcastMessageFromUser(req, res);
}

/**
 * @deprecated Use broadcastMessageFromUserPost instead. Sends to all peers.
 */
async function broadcastMessageToIncomingFromUserPost(req, res) {
  log.warn('broadcastMessageToIncomingFromUserPost is deprecated, use broadcastMessageFromUserPost');
  return broadcastMessageFromUserPost(req, res);
}

/**
 * To broadcast message from user. Handles messages to outgoing and incoming peers. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function broadcastMessageFromUser(req, res) {
  try {
    let { data } = req?.params || {};
    data = data || req?.query?.data;
    if (data === undefined || data === null) {
      throw new Error('No message to broadcast attached.');
    }
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));

    let message;

    if (authorized === true) {
      await broadcastMessageToAll(data);
      message = messageHelper.createSuccessMessage('Message successfully broadcasted to Flux network');
    } else {
      message = messageHelper.errUnauthorizedMessage();
    }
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
 * To broadcast message from user after data is processed. Handles messages to outgoing and incoming peers. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function broadcastMessageFromUserPost(req, res) {
  let body = '';
  req.on('data', (data) => {
    body += data;
    bodyLimit.refuseIfTooLarge(req, res, body);
  });
  req.on('end', async () => {
    try {
      if (body === undefined || body === '') {
        throw new Error('No message to broadcast attached.');
      }
      const processedBody = serviceHelper.ensureObject(body);
      const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));

      let message;

      if (authorized === true) {
        await broadcastMessageToAll(processedBody);
        message = messageHelper.createSuccessMessage('Message successfully broadcasted to Flux network');
      } else {
        message = messageHelper.errUnauthorizedMessage();
      }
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
  });
}

/**
 * Sends a sync answer as it is read: messages of at most syncAnswerBatchSize
 * events and syncAnswerBatchBytes bytes of events, the last marked done. An event
 * over gossipMessageMaxBytes is not sent: no node takes one.
 * @param {object} peer
 * @param {function(Array, boolean): Promise<void>} send Sends one message.
 * @param {string} label For the log.
 * @returns {{add: function(object): Promise<void>, finish: function(): Promise<void>}}
 */
function syncAnswerBatches(peer, send, label) {
  const maxCount = config.get('fluxapps.syncAnswerBatchSize');
  const maxBytes = config.get('fluxapps.syncAnswerBatchBytes');
  const maxEventBytes = config.get('fluxapps.gossipMessageMaxBytes');
  let batch = [];
  let bytes = 0;
  let total = 0;
  const flush = async (done) => {
    log.info(`${label} - Sending ${done ? 'final' : 'chunk of'} ${batch.length} to ${peer.key}${done ? ` (total: ${total + batch.length})` : ''}`);
    await send(batch, done);
    total += batch.length;
    batch = [];
    bytes = 0;
  };
  return {
    async add(event) {
      const eventBytes = Buffer.byteLength(JSON.stringify(event));
      if (eventBytes > maxEventBytes) {
        log.warn(`${label} - Not sending a ${eventBytes} byte event to ${peer.key}: over ${maxEventBytes} bytes`);
        return;
      }
      if (batch.length && bytes + eventBytes > maxBytes) await flush(false);
      batch.push(event);
      bytes += eventBytes;
      if (batch.length >= maxCount) await flush(false);
    },
    finish: () => flush(true),
  };
}

/**
 * Broadcast a node's ingress attestation (where a register/update entered the
 * network). The inner attestation is already signed by the ingress node; the
 * outer broadcast envelope is re-signed by each relaying node as usual.
 * @param {object} record - IngressAttestation.serialize() output
 */
async function broadcastIngressAttestation(record) {
  await broadcastMessageToAll({ type: 'fluxappingress', version: 1, ...record });
}

/**
 * Step 1 of the two-step ingress-attestation reconcile: serve this node's K bucket
 * digests of its confirmed attestation set (setReconciler) — fixed size regardless of
 * set size, so a catching-up peer can diff digests and fetch only the buckets that differ.
 */
async function respondWithIngressIndex(peer) {
  try {
    const digests = await appsRepository.listIngressAttestationDigests();
    await sendSignedMessage({ type: 'fluxappingressindex', digests, done: true }, peer, { awaitDrain: true });
  } catch (error) {
    log.error(error);
  }
}

/**
 * Step 2 of the two-step ingress-attestation reconcile: serve the full attestation
 * records that fall in the buckets a peer asked for (`msgObj.data.buckets`). Each record
 * carries its own node signature, verified by the requester in the fluxappingresssync
 * receive path — no rebroadcast, this is a targeted backfill.
 */
async function respondWithIngressAttestations(msgObj, peer) {
  try {
    const buckets = msgObj && msgObj.data && msgObj.data.buckets;
    if (!Array.isArray(buckets) || buckets.length === 0 || buckets.length > 256) {
      await sendSignedMessage({ type: 'fluxappingresssync', messages: [], done: true }, peer, { awaitDrain: true });
      return;
    }
    const records = await appsRepository.listIngressAttestationsForBuckets(buckets);

    const batchSize = 2000;
    if (records.length === 0) {
      await sendSignedMessage({ type: 'fluxappingresssync', messages: [], done: true }, peer, { awaitDrain: true });
      return;
    }
    for (let i = 0; i < records.length; i += batchSize) {
      const batch = records.slice(i, i + batchSize);
      const done = i + batchSize >= records.length;
      // eslint-disable-next-line no-await-in-loop
      await sendSignedMessage({ type: 'fluxappingresssync', messages: batch, done }, peer, { awaitDrain: true });
    }
  } catch (error) {
    log.error(error);
  }
}

// The peers this node declined a state-sync request while its own app state was not
// authoritative, by key. Each is told once, on the connection it asked on, when this node
// can answer; a peer that reconnected in between asks afresh on its own.
const declinedStateSyncAskers = new Map();

// A pooled message's storage-only fields, which a temp sync answer leaves out.
const POOL_ONLY_FIELDS = new Set(['receivedAt', 'payableUntil', 'windowClosedAt']);

/**
 * Remember a peer this node just declined, when it can be told later.
 * @param {object} peer FluxPeerSocket
 */
function rememberDeclinedAsker(peer) {
  if (!peer.remoteCapabilities?.has('appStateSyncReady')) return;
  declinedStateSyncAskers.set(peer.key, peer);
}

/**
 * Tell every peer this node declined that it can answer now (stateSyncReady). A
 * connection that has closed since takes nothing. Run on every up edge of
 * appStateSynced, which is up exactly when this node answers a state-sync request
 * rather than declining it.
 */
function tellDeclinedAskersStateSyncReady() {
  const declined = [...declinedStateSyncAskers.values()];
  declinedStateSyncAskers.clear();
  const message = peerCodec.encodeStateSyncReady();
  declined.forEach((peer) => {
    if (peer.send(message)) log.info(`stateSyncReady - told ${peer.key} this node can answer its state-sync request`);
  });
}

/**
 * Every frame of a state-sync answer, the refusal included, names the request
 * it answers by the request's signed timestamp, so the asker credits it to that
 * question and to no other.
 *
 * @returns {Promise<boolean>} false when this node refused the request because
 *   its app state is not authoritative yet, true otherwise
 */
async function respondWithTempMessages(peer, sinceTimestamp = 0, requestTimestamp = null) {
  try {
    // THE SAME INCOMPLETENESS, ON A DIFFERENT COLLECTION. A node still catching
    // up holds SOME of the network's pending registrations and cannot say which
    // ones it is missing, so handing them over is exactly the partial answer the
    // three app-state types refuse to give: the asker has no way to tell a short
    // set from the whole one, and every message in it verifying says nothing
    // about the ones that are absent.
    //
    // Refusing costs a booting fleet nothing it was going to get: a node
    // refuses all four streams or none, so a peer that would have been credited
    // for this one was never going to be credited for the other three either,
    // and readiness still arrives by the block fallback exactly as before.
    if (!capabilities.isUp('appStateSynced') && !globalState.appStateSyncDeadlinePassed) {
      log.info(`respondWithTempMessages - Refusing ${peer.key}: this node's app state is not authoritative yet`);
      await sendSignedMessage({
        type: 'fluxapptempsync', version: 1, messages: [], done: true, refused: true, requestTimestamp,
      }, peer, { awaitDrain: true });
      rememberDeclinedAsker(peer);
      fluxEventBus.publish('sync:refused', { syncType: 'fluxapptempsync', peer: peer.key });
      return false;
    }

    const pooled = await appRecords.messages().pool({ receivedAfter: sinceTimestamp > 0 ? new Date(sinceTimestamp) : null });

    const answer = syncAnswerBatches(
      peer,
      (messages, done) => sendSignedMessage({
        type: 'fluxapptempsync', version: 1, messages, done, requestTimestamp,
      }, peer, { awaitDrain: true }),
      'respondWithTempMessages',
    );
    for (const record of pooled) {
      // The contents as they were signed, with the hash they state and an unpaid
      // message's admission fields; the pool's storage-only fields stay here.
      const wire = Object.fromEntries(
        Object.entries(record.temporaryForm()).filter(([field]) => !POOL_ONLY_FIELDS.has(field)),
      );
      await answer.add(wire);
    }
    fluxEventBus.count('sync:answered', peer.key);
    await answer.finish();
  } catch (error) {
    log.error(error);
  }
  return true;
}

/**
 * @returns {Promise<boolean>} false when this node refused the request because
 *   its app state is not authoritative yet, true otherwise
 */
async function streamBatchedSync(peer, {
  sinceTimestamp, requestTimestamp = null, collectionName, validityMs, query, projection, messageType, label,
}) {
  try {
    // A NODE THAT DOES NOT KNOW YET SAYS SO, rather than sending what it
    // happens to hold. An empty response and a complete one are the same three
    // fields on the wire, so the asker counted a booting node's nothing as one
    // of the three surveys it needs - and three booting nodes could tell it the
    // network was empty without one of them saying anything false.
    //
    // Refusing is cheaper than answering badly and it is decided here, at the
    // moment of asking, so there is nothing cached to go stale. Older nodes
    // send no such field, which reads as a refusal of nothing and leaves them
    // behaving exactly as they do now.
    if (!capabilities.isUp('appStateSynced') && !globalState.appStateSyncDeadlinePassed) {
      log.info(`${label} - Refusing ${peer.key}: this node's app state is not authoritative yet`);
      await sendSignedMessage({
        type: messageType, messages: [], done: true, refused: true, requestTimestamp,
      }, peer, { awaitDrain: true });
      rememberDeclinedAsker(peer);
      fluxEventBus.publish('sync:refused', { syncType: messageType, peer: peer.key });
      return false;
    }

    const db = dbHelper.databaseConnection();
    const database = db.db(config.get('database.appsglobal.database'));

    const adjustedTimestamp = sinceTimestamp > 0
      ? new Date(sinceTimestamp - (peer.remoteClockOffsetMs || 0))
      : new Date(0);
    const validAfter = new Date(Date.now() - validityMs);
    const minTimestamp = adjustedTimestamp > validAfter ? adjustedTimestamp : validAfter;

    const finalQuery = query ? query(minTimestamp) : { broadcastedAt: { $gt: minTimestamp } };
    const finalProjection = projection ?? { _id: 0, expireAt: 0 };
    const cursor = database.collection(collectionName)
      .find(finalQuery, { projection: finalProjection })
      .sort({ broadcastedAt: 1 });

    const answer = syncAnswerBatches(
      peer,
      (messages, done) => sendSignedMessage({
        type: messageType, messages, done, requestTimestamp,
      }, peer, { awaitDrain: true }),
      label,
    );
    for await (const doc of cursor) {
      await answer.add(doc);
    }
    fluxEventBus.count('sync:answered', peer.key);
    await answer.finish();
  } catch (error) {
    log.error(error);
  }
  return true;
}

async function respondWithAppRunningMessages(peer, sinceTimestamp = 0, requestTimestamp = null) {
  return streamBatchedSync(peer, {
    sinceTimestamp,
    requestTimestamp,
    collectionName: config.get('database.appsglobal.collections.appStateEvents'),
    validityMs: 125 * 60 * 1000,
    // The freshness floor fits the hourly apprunning gossip; masterlease and
    // grantgeneration records are DURABLE and published once (change-driven),
    // so a floor that ages them out would silently exclude exactly the rows a
    // rejoining node can never re-receive any other way — the record of any
    // term older than two hours would be unsyncable forever. One row per
    // app/role bounds the unconditional stream. A nodedown certificate stands
    // for six hours and is broadcast once per incident, so the floor would
    // blind a booting node to any certificate older than the floor; the
    // record TTL bounds those rows, and the intake refuses a lapsed one the
    // TTL sweep has not yet deleted.
    // A nodealive row refutes those certificates and is served on the same
    // terms, one row per node.
    query: (min) => ({
      $or: [
        { broadcastedAt: { $gt: min } },
        { createdAt: { $gt: min } },
        { type: { $in: ['masterlease', 'grantgeneration', 'nodedown', 'nodealive'] } },
      ],
    }),
    projection: { _id: 0, expireAt: 0 },
    messageType: 'fluxapprunningsync',
    label: 'respondWithAppRunningMessages',
  });
}

async function respondWithAppInstallingMessages(peer, sinceTimestamp = 0, requestTimestamp = null) {
  return streamBatchedSync(peer, {
    sinceTimestamp,
    requestTimestamp,
    collectionName: config.get('database.appsglobal.collections.appsInstallingBroadcasts'),
    validityMs: 15 * 60 * 1000,
    messageType: 'fluxappinstallingsync',
    label: 'respondWithAppInstallingMessages',
  });
}

async function respondWithAppInstallingErrorsMessages(peer, sinceTimestamp = 0, requestTimestamp = null) {
  return streamBatchedSync(peer, {
    sinceTimestamp,
    requestTimestamp,
    collectionName: config.get('database.appsglobal.collections.appsInstallingErrorsBroadcasts'),
    validityMs: 24 * 60 * 60 * 1000,
    projection: { _id: 0 },
    messageType: 'fluxappinstallingerrorssync',
    label: 'respondWithAppInstallingErrorsMessages',
  });
}

/**
 * Step 1 of the two-step manifest reconcile: serve this node's index of the
 * manifest each app stands on, as (identity, version, ownedFrom) — cheap (no
 * bodies), so a requester can fan out to several peers, union the indexes by
 * rank, and pull only the bodies it is missing or behind on.
 */
async function respondWithManifestIndex(peer) {
  try {
    const index = await manifestStanding.standingIndex();
    await sendSignedMessage({ type: 'fluxappcontentmanifestindex', index, done: true }, peer, { awaitDrain: true });
  } catch (error) {
    log.error(error);
  }
}

/**
 * Step 2 of the two-step manifest reconcile: serve the re-servable signed broadcasts of
 * every resolved manifest held for the apps a peer asked for (`msgObj.data.identities`),
 * so a peer behind the chain still serves the one a new row names. Only rows carrying a
 * node `envelope` are servable — re-served as { ...envelope, data } so the requester
 * verifies with batchVerifyBroadcasts on top of the manifest's intrinsic owner signature.
 */
async function respondWithContentManifests(msgObj, peer) {
  try {
    const identities = msgObj && msgObj.data && msgObj.data.identities;
    if (!Array.isArray(identities) || identities.length === 0 || identities.length > 5000) {
      await sendSignedMessage({ type: 'fluxappcontentmanifestsync', messages: [], done: true }, peer, { awaitDrain: true });
      return;
    }
    const broadcasts = await appRecords.manifests().broadcasts(identities);

    const batchSize = 2000;
    if (broadcasts.length === 0) {
      await sendSignedMessage({ type: 'fluxappcontentmanifestsync', messages: [], done: true }, peer, { awaitDrain: true });
      return;
    }
    for (let i = 0; i < broadcasts.length; i += batchSize) {
      const batch = broadcasts.slice(i, i + batchSize);
      const done = i + batchSize >= broadcasts.length;
      log.info(`respondWithContentManifests - Sending ${batch.length} to ${peer.key} (done: ${done})`);
      // eslint-disable-next-line no-await-in-loop
      await sendSignedMessage({ type: 'fluxappcontentmanifestsync', messages: batch, done }, peer, { awaitDrain: true });
    }
  } catch (error) {
    log.error(error);
  }
}

module.exports = {
  relay,
  tellDeclinedAskersStateSyncReady,
  announcePolicySeq,
  requestPolicyFromPeer,
  respondWithPolicy,
  sendSignedMessage,
  respondWithAppMessage,
  respondWithTempMessages,
  respondWithAppRunningMessages,
  respondWithAppInstallingMessages,
  respondWithAppInstallingErrorsMessages,
  respondWithManifestIndex,
  respondWithContentManifests,
  serialiseAndSignFluxBroadcast,
  getFluxMessageSignature,
  broadcastMessageToOutgoingFromUser,
  broadcastMessageToOutgoingFromUserPost,
  broadcastMessageToIncomingFromUser,
  broadcastMessageToIncomingFromUserPost,
  broadcastMessageToAll,
  signBroadcast,
  sendToAll,
  broadcastMessageFromUser,
  broadcastMessageFromUserPost,
  broadcastIngressAttestation,
  respondWithIngressIndex,
  respondWithIngressAttestations,
  broadcastMessageToRandomPeer,
};
