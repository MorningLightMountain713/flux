'use strict';

const fs = require('fs').promises;
const config = require('config');
const log = require('../../lib/log');
const nodeStartupRepository = require('../appDatabase/nodeStartupRepository');
const appHashSyncService = require('./appHashSyncService');
const contentManifestSyncService = require('./contentManifestSyncService');
const ingressAttestationSyncService = require('./ingressAttestationSyncService');
const peerNotification = require('./peerNotification');
const tempMessageHold = require('./tempMessageHold');
const globalState = require('../utils/globalState');
const capabilities = require('../utils/capabilities');
const peerCodec = require('../utils/peerCodec');
const { PeerRequests } = require('../utils/peerRequests');
const { nodeSigner } = require('../utils/nodeSigner');
const { appSyncEvents, EVENTS } = require('../utils/appSyncEvents');
const fluxEventBus = require('../utils/fluxEventBus');


const STATES = Object.freeze({
  INITIALIZING: 'INITIALIZING',
  SYNCING: 'SYNCING',
  READY: 'READY',
  DEGRADED: 'DEGRADED',
  RESYNCING: 'RESYNCING',
});

const MIN_SYNC_COMPLETIONS = config.get('fluxapps.appSyncMinCompletions');
// The state-sync budget: how long an attempt may spend gathering answers before
// the block fallback is what carries the node to readiness.
const SYNC_TIMEOUT_MS = config.get('fluxapps.syncTimeoutMs');
const FALLBACK_MINUTES = config.get('fluxapps.appSyncFallbackMinutes');
// A chain fact, not a policy: blocks are 30 seconds past the Proof of Node
// upgrade on every chain this node runs, so two a minute. Not a knob - a node that
// disagrees with the chain about this converts appSyncFallbackMinutes into the
// wrong number of blocks and waits the wrong length of time in silence.
const BLOCKS_PER_MINUTE = 2;
// THE TWO WAYS A PEER CAN BE QUIET, and they mean different things.
//
// A slot must be able to fail and its replacement still finish inside the
// budget, so with S as a healthy peer's completion time - about a minute on our
// fleet - both of these have to satisfy `deadline + S <= SYNC_TIMEOUT_MS`.
//
// FIRST_RESPONSE is "never spoke". The only work between our send and the peer's
// first batch is a signature check, one indexed query and serialising 2000
// documents, so a twelfth of the budget is about an order of magnitude more than
// it needs - and a peer that has sent NOTHING is unambiguous, because a peer
// with nothing to report still sends an empty final batch.
//
// STALL is "spoke, then stopped", which needs more room because a peer may
// legitimately be working between batches. A quarter caps what a stalled peer
// can spend.
//
// Each is a timer on the request's record, cleared when the request ends and
// when the orchestrator stops.
// The ephemeral sync streams — each gates boot readiness, temp messages
// included. A node that starts placing apps while blind to the registrations
// already in flight is making its decisions on a view it knows is short, and
// the peer that would have told it was asked and never waited for.
//
// The content manifest is NOT here: it is permanent data reconciled on its own
// plane (a two-step in-band exchange via contentManifestSyncService) and gated
// by #manifestSyncComplete, parallel to the permanent-message hash sync.
//
// Order is the order they go out on the wire.
const SYNC_TYPES = Object.freeze(['apptemp', 'apprunning', 'appinstalling', 'apperrors']);

// The orchestrator that is started, for the test-state snapshot.
let running = null;

/**
 * A fresh record of WHICH peers have answered which stream.
 *
 * One place, because the tally is built twice - at construction and again
 * whenever a sync starts over - and a stream present in one copy and not the
 * other reads as a stream nobody has answered, forever. Built FROM SYNC_TYPES
 * rather than listed again, for the same reason.
 *
 * @returns {{[syncType: string]: Set<string>}}
 */
function freshSyncCompletions() {
  return Object.fromEntries(SYNC_TYPES.map((type) => [type, new Set()]));
}

const FIRST_RESPONSE_MS = Math.max(1, Math.floor(SYNC_TIMEOUT_MS / 12));
const STALL_MS = Math.max(1, Math.floor(SYNC_TIMEOUT_MS / 4));
// What every answer this node asks peers for is stored in: nothing is asked for
// while it is down.
const STORE_CAPABILITY = 'localDbPrepared';
const MIN_UPTIME_SECONDS = config.get('fluxapps.appSyncMinPeerUptime');
// A failed hash-sync pass is retried after this long, doubling each time up to
// the cap, and never given up: whatever made it fail has no event to announce
// it is fixed, apart from MongoDB coming back, which retries at once.
const HASH_SYNC_RETRY_MIN_MS = config.get('fluxapps.hashSyncRetryMinMs');
const HASH_SYNC_RETRY_MAX_MS = config.get('fluxapps.hashSyncRetryMaxMs');
const FALLBACK_RECHECK_BLOCKS = config.get('fluxapps.hashSyncFallbackRecheckBlocks');
// Steady-state manifest anti-entropy: how often a READY node re-checks its content register
// against a few peers, and how many it samples. Bounds how long a node that silently missed
// an update (a partial partition above the degrade floor) can serve stale content.
const MANIFEST_REFRESH_BLOCKS = config.get('fluxapps.manifestRefreshBlocks');
const MANIFEST_REFRESH_PEERS = config.get('fluxapps.manifestRefreshPeers');
// The refresh's own peer-uptime floor, deliberately far below the boot hash sync's
// MIN_UPTIME_SECONDS anti-flap gate: manifests are owner-signed and the register only
// moves to a higher signed version, so a young peer can at worst waste one tiny
// round-trip — while the node that most needs the backstop (just healed from a
// partition) is exactly the one whose connections are freshest. The 2h gate would
// blind the refresh to every peer for hours after a heal, quietly stretching the
// backstop's staleness ceiling from ~50 min to ~2.5 h. The token floor only skips
// sockets still mid-handshake or dying instantly.
const MANIFEST_REFRESH_MIN_PEER_UPTIME_SECONDS = config.get('fluxapps.manifestRefreshMinPeerUptime');

// Steady-state ingress-attestation anti-entropy, on its own (slower) cadence. Attestations
// are a forensic backstop — live gossip is the fast path and nothing is served from them —
// so a looser convergence ceiling is fine and roughly halves the index traffic vs the
// manifest cadence. NOTE: like the manifest reconcile this exchanges the FULL index each
// round (O(set size)); fine at current scale, a shared bucketed-digest reconcile is the
// planned upgrade for both once the confirmed set grows large. Reuses the manifest refresh's
// peer count and uptime floor.
const INGRESS_REFRESH_BLOCKS = config.get('fluxapps.ingressRefreshBlocks');

// Mechanism B's slack (fluxModels formal/record-convergence): how far before
// the observed loss the scoped reconnect pull reaches back, covering
// publishes in flight either side of the drop.
const RECONNECT_SYNC_SLACK_MS = config.get('fluxapps.reconnectSyncSlackMs');


class AppSyncOrchestrator {
  #state = STATES.INITIALIZING;
  #blockEmitter = null;
  #getEligibleSyncPeers = null;
  #getPeerByKey = null;
  #onPeerEvent = null;
  #offPeerEvent = null;
  #isEnterprise = null;
  #waitForNetworkState = null;
  #networkReady = false;
  #peersAtFloor = false;
  // Epoch-scoped fact, not a remembered edge: did the peer floor get attained
  // since this sync epoch (SYNCING/RESYNCING entry) began. Discriminates the
  // two below-floor worlds in the rule table: losing a network you had is an
  // incident; never finding one is a startup condition the timer may release.
  #floorAttainedThisEpoch = false;
  #evaluating = false;
  #reevaluate = false;
  #explorerSynced = false;
  #hashSyncComplete = false;
  /**
   * The initial hash sync failed every attempt it gets. Block-driven hash
   * retries run once the initial sync has completed or given up.
   * @type {boolean}
   */
  #hashSyncGaveUp = false;
  #blocksSinceSyncStarted = 0;

  /**
   * Whether the readiness budget is standing still for want of peers. Carried so
   * the condition is announced on its edges rather than on every block: a node
   * that never reaches the threshold fires neither peer event and would otherwise
   * simply never accrue, with nothing anywhere saying so.
   * @type {boolean}
   */
  #budgetStalled = false;
  #blockReceivedHandler = null;
  #peerThresholdHandler = null;
  #peersBelowHandler = null;
  #ephemeralSyncHandler = null;
  #hashUnresolvedHandler = null;
  #hashCheckRequestedHandler = null;
  // An operator's check of every missing app message, waiting for the node.
  #hashCheckRequested = false;
  #broadcastStarted = null;
  #started = false;
  #syncInProgress = false;
  /**
   * The requests this node has outstanding, and how each ended.
   *
   * ONE record. The deadline hangs off it, the pool counts it, the candidate filter
   * reads it, and the response path asks it whether an arriving answer is still wanted.
   *
   * A record stands after it ends - a peer that has answered or been set aside is not a
   * candidate - until the attempt that opened it starts over.
   */
  #requests = new PeerRequests();
  /**
   * Whether this node has spent its state-sync budget.
   *
   * The budget bounds THE attempt, not one round inside an open-ended series of
   * them: when it runs out the attempt is over, the block fallback is what
   * carries the node to readiness, and nothing asks anyone anything until the
   * sync genuinely starts again - a drop below the peer floor and a recovery, or
   * a restart.
   */
  #syncBudgetSpent = false;
  // Peers whose chunks this node is working through, so no clock runs against them.
  #workingOn = new Set();
  // A block timer that has run out grants authority once what was held is checked.
  #timerHoldChecked = false;
  #syncTimeout = null;
  // WHICH peers answered, not how many answers arrived. Three responses from one
  // peer are one peer's view of the network, and counting them as three
  // satisfied the requirement without ever asking anyone else - which is the
  // whole thing the minimum exists to prevent.
  #syncCompletions = freshSyncCompletions();
  // A completed sync paused at the authority checkpoint, so later answers do
  // not pause a second completion behind it.
  #completionHeld = false;
  #manifestSyncComplete = false;
  /** The outcome of the last manifest round this node awaited, so a round joined by
   *  several wake-ups is reported once. */
  #lastManifestRoundResult = null;
  #ingressSyncComplete = false;
  #stateSyncComplete = false;
  #askInFlight = false;
  #askDirty = false;
  #peerDisconnectedHandler = null;
  #peerConnectedHandler = null;
  #ephemeralRefusedHandler = null;
  #peerStateSyncReadyHandler = null;
  #ephemeralUnverifiedHandler = null;
  #ephemeralUnstoredHandler = null;
  #ephemeralWriteFailedHandler = null;
  #ephemeralProgressHandler = null;
  #ephemeralBusyHandler = null;
  #syncPeersAvailableHandler = null;
  #peerReestablishedHandler = null;
  // Peers with a scoped reconnect pull in flight, each with the loss its pull
  // covers: their completion is the pull's, never the round's - a scoped
  // answer must not stand in for a full one. A round that asks such a peer
  // reclaims it (round membership wins). A pull whose socket dies unanswered
  // hands its loss back to the credits.
  #reconnectPulls = new Map();

  /** The timestamp the last request this node signed was named by. */
  #lastRequestTs = 0;
  // Reconnect credits not yet spent: key -> earliest lostAtMs. The
  // re-establishment event is one-shot but the credit it grants is DURABLE
  // until a pull is sent or a round covers the peer at since=0 - a transient
  // gate (message capability lost while the healed side's chain catches up)
  // must delay the pull, never destroy it.
  #pendingReconnectPulls = new Map();
  #hashSyncAttempts = 0;
  #hashSyncRetryTimer = null;
  #offMongoUp = null;
  #offExplorerSynced = null;
  #offStoreUp = null;
  #getScannedHeight = async () => 0;

  // The daemon's tip, read when a sync epoch starts: blocks the chain held
  // then are catch-up, blocks mined after are the budget's clock.
  #getDaemonHeight = () => null;

  #tipAtSyncStart = 0;

  // The highest scanned height the budget has accounted for, charged or not.
  #chargedHeight = 0;
  #nextHashRetryHeight = 0;
  #lastBlockHeight = 0;
  #fluxVersion = null;

  // Whether this version's once-per-upgrade hash retry reset has run, or was
  // already recorded as run. The version marker is written only once it has.
  #upgradeResetDone = false;
  #heartbeatInterval = null;
  #bootContext = null;
  #canSendMessages = false;
  #isAboveThreshold = () => false;
  #catchUpRunningContent = async () => {};
  #nextManifestRefreshHeight = 0;
  #manifestRefreshInProgress = false;
  #nextIngressRefreshHeight = 0;
  #ingressRefreshInProgress = false;

  constructor(options = {}) {
    this.#blockEmitter = options.blockEmitter;
    this.#getEligibleSyncPeers = options.getEligibleSyncPeers;
    this.#getPeerByKey = options.getPeerByKey ?? (() => null);
    this.#onPeerEvent = options.onPeerEvent;
    this.#offPeerEvent = options.offPeerEvent;
    this.#isEnterprise = options.isEnterprise ?? (() => false);
    this.#isAboveThreshold = options.isAboveThreshold ?? (() => false);
    this.#catchUpRunningContent = options.catchUpRunningContent ?? (async () => {});
    this.#waitForNetworkState = options.networkStateReady ?? null;
    this.#fluxVersion = options.fluxVersion ?? null;
    // The last block the chain scan has written: the height the first sync
    // epoch starts from when no block has been processed since start.
    this.#getScannedHeight = options.getScannedHeight ?? (async () => 0);
    this.#getDaemonHeight = options.getDaemonHeight ?? (() => null);
  }

  get state() {
    return this.#state;
  }

  /**
   * Whether a sync response arriving on this connection is still wanted.
   *
   * The round's own record answers it. What this node asked for, and of which
   * CONNECTION, is written here when the request goes out and unwritten when
   * the request ends - by a completion, a refusal, an unverifiable chunk, a
   * deadline or the socket closing. A second copy of that record elsewhere is
   * a second answer to one question, and the two disagree exactly where it
   * matters: on the peer that dropped and came back.
   *
   * Per connection, not per address. A peer that reconnects keeps its ip:port,
   * so a response on the new socket would otherwise be accepted against a
   * request written into the old one - a stale view counted as this round's
   * survey.
   *
   * @param {{key: string, connectionId?: number|null}} peer the socket a response arrived on
   * @returns {boolean}
   */
  isSyncResponseWanted(peer, requestTimestamp = null) {
    if (!peer || !peer.key) return false;
    const id = requestTimestamp == null ? null : String(requestTimestamp);
    // A reconnect pull is wanted in any state - the degraded window is its
    // whole point - and there is one outstanding per address, answered on the
    // socket that came back. A response that names a request is the pull's only
    // when it names the pull.
    const pull = this.#reconnectPulls.get(peer.key);
    if (pull && (id === null || pull.id === id)) return true;
    if (this.#stateSyncComplete) return false;
    // The request record answers it, so the gate that admits a response and the
    // deadline that gives up on one read the same fact. A peer that has answered
    // every stream has its request closed, so it is not waited on any more. A
    // response that names its request is admitted for that request alone; one
    // from a peer that names nothing is admitted on the socket it was asked on.
    const channel = peer.connectionId ?? null;
    return this.#requests.isOpen(peer.key, id === null ? { channel } : { channel, id });
  }

  /**
   * Whether a sync response arriving now is taken. A request finishing work already
   * received takes nothing further, so no peer holds an attempt open past its budget.
   * @param {{key: string, connectionId?: number|null}} peer the socket a response arrived on
   * @returns {boolean}
   */
  isSyncArrivalWanted(peer) {
    return this.isSyncResponseWanted(peer) && !this.#requests.isFinishingWork(peer.key);
  }

  #setState(newState) {
    const prevState = this.#state;
    if (prevState === newState) return;
    this.#state = newState;
    globalState.appSyncState = newState;
    fluxEventBus.publish('orchestrator:stateChanged', { from: prevState, to: newState });
    fluxEventBus.count('orchestrator:transition', prevState, newState);
    if (prevState === STATES.READY && newState !== STATES.READY) {
      capabilities.claim('spawnerReady', 'appSyncOrchestrator').lower(`orchestrator ${newState}`);
    }
    if (newState === STATES.READY && prevState !== STATES.READY) {
      capabilities.claim('spawnerReady', 'appSyncOrchestrator').raise('orchestrator READY');
    }
  }

  /**
   * Where this node's state-sync attempt stands. While it is `open` the node
   * asks each peer that connects for its app state; `complete` and
   * `budgetSpent` ask nobody until the attempt starts again.
   * @returns {'open'|'complete'|'budgetSpent'}
   */
  syncAttempt() {
    if (this.#stateSyncComplete) return 'complete';
    if (this.#syncBudgetSpent) return 'budgetSpent';
    return 'open';
  }

  async start(bootContext) {
    if (this.#started) return;
    this.#started = true;
    running = this;
    log.info(`AppSyncOrchestrator - Starting in state ${this.#state}`);

    this.#bootContext = bootContext;
    this.#startHeartbeat();

    // count comes from the edge, which carries the size that crossed it. The level read
    // below has no count to report, so it says which of the two paths got here instead.
    this.#peerThresholdHandler = (count) => {
      log.info(`AppSyncOrchestrator - Peer threshold reached (${count === undefined ? 'already above it at start' : `${count} peers`})`);
      this.#peersAtFloor = true;
      this.#floorAttainedThisEpoch = true;
      this.#own(this.#onPeersReady());
    };
    this.#peersBelowHandler = (count) => {
      log.info(`AppSyncOrchestrator - Peers below threshold (${count} peers)`);
      // A downward crossing proves the floor WAS attained - the edge carries
      // the level's history, covering an upward edge this instance never saw
      // (raced the subscription or the startup seed).
      this.#floorAttainedThisEpoch = true;
      this.#peersAtFloor = false;
      this.#own(this.#evaluate());
    };
    // A CONNECTION ENDING is the announcement, not the manager's opinion about
    // whether a sync was riding on it. `syncPeerLost` was that opinion, read off
    // a SECOND copy of the asked-peer record kept inside FluxPeerManager - and
    // it is not emitted at all when a peer re-dials under the same key, where
    // the manager's own comment says a request written into that socket is as
    // dead as one whose peer went away. The orchestrator holds the record that
    // decides, and #onSyncPeerLost already ignores a connection it was not
    // waiting on, so it takes the unfiltered event and answers for itself.
    this.#peerDisconnectedHandler = (key, connectionId = null, { crossing = false } = {}) => this.#onSyncPeerLost({ key, connectionId, crossing });
    // The counterpart, and the only thing that completes a round the fleet was
    // too small to fill when it opened. The peer threshold is an edge and fires
    // once, so without this a part-filled pool stays part-filled however many
    // peers arrive afterwards.
    this.#peerConnectedHandler = () => this.#own(this.#onPeersReady());
    this.#syncPeersAvailableHandler = () => this.#onSyncPeersAvailable();
    this.#peerReestablishedHandler = (info) => {
      this.#onPeerReestablished(info).catch((error) => {
        log.error(`AppSyncOrchestrator - reconnect sync failed: ${error.message}`);
      });
    };
    this.#onPeerEvent('peerThresholdReached', this.#peerThresholdHandler);
    this.#onPeerEvent('peersBelowThreshold', this.#peersBelowHandler);
    this.#onPeerEvent('peerDisconnected', this.#peerDisconnectedHandler);
    this.#onPeerEvent('peerConnected', this.#peerConnectedHandler);
    this.#onPeerEvent('syncPeersAvailable', this.#syncPeersAvailableHandler);
    this.#onPeerEvent('peerReestablished', this.#peerReestablishedHandler);

    // peerThresholdReached is edge-triggered and latched in FluxPeerManager:
    // if peers connected fast enough that the threshold was crossed BEFORE the
    // subscriptions above (e.g. inbound reconnects racing a restart), the edge
    // has already fired and never re-fires, which would leave #peersReady
    // false and stall ephemeral state sync until the block timer. Read the
    // level after subscribing to the edge.
    if (this.#isAboveThreshold() && !this.#peersAtFloor) {
      this.#peerThresholdHandler();
    }

    this.#ephemeralSyncHandler = (syncType, peerKey, requestTimestamp) => this.#onEphemeralSyncComplete(syncType, peerKey, requestTimestamp);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_COMPLETE, this.#ephemeralSyncHandler);

    // The other three answers a peer can give. fluxCommunication has always
    // emitted them - a refusal, an unverifiable response, and any sign of life
    // mid-answer - and nothing listened, so the round waited out the full
    // deadline on a peer that had already said no.
    this.#ephemeralRefusedHandler = (syncType, peerKey, requestTimestamp) => this.#onEphemeralSyncRefused(syncType, peerKey, requestTimestamp);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_REFUSED, this.#ephemeralRefusedHandler);

    this.#peerStateSyncReadyHandler = (peerKey, channel) => this.#onPeerStateSyncReady(peerKey, channel);
    appSyncEvents.on(EVENTS.PEER_STATE_SYNC_READY, this.#peerStateSyncReadyHandler);

    this.#ephemeralUnverifiedHandler = (peerKey) => this.#onEphemeralSyncUnverified(peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_UNVERIFIED, this.#ephemeralUnverifiedHandler);

    this.#ephemeralUnstoredHandler = (peerKey, capability) => this.#onEphemeralSyncUnstored(peerKey, capability);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_UNSTORED, this.#ephemeralUnstoredHandler);

    this.#ephemeralWriteFailedHandler = (peerKey) => this.#onEphemeralSyncWriteFailed(peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, this.#ephemeralWriteFailedHandler);

    this.#ephemeralProgressHandler = (peerKey) => this.#onEphemeralSyncProgress(peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_PROGRESS, this.#ephemeralProgressHandler);

    this.#ephemeralBusyHandler = (peerKey) => this.#onEphemeralSyncBusy(peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_BUSY, this.#ephemeralBusyHandler);

    this.#hashUnresolvedHandler = () => this.#onHashUnresolved();
    appSyncEvents.on(EVENTS.HASH_UNRESOLVED, this.#hashUnresolvedHandler);

    this.#hashCheckRequestedHandler = () => {
      this.#hashCheckRequested = true;
      this.#own(this.#runRequestedHashCheck());
    };
    appSyncEvents.on(EVENTS.HASH_CHECK_REQUESTED, this.#hashCheckRequestedHandler);

    this.#blockReceivedHandler = (blockHeight) => {
      this.#onBlocksProcessed(blockHeight);
    };
    this.#blockEmitter.on('blocksProcessed', this.#blockReceivedHandler);
    this.#offMongoUp = capabilities.onUp('mongoReachable', () => this.#retryHashSyncNow());
    this.#offExplorerSynced = capabilities.onUp('explorerSynced', () => this.#onExplorerSynced());
    this.#offStoreUp = capabilities.onUp(STORE_CAPABILITY, () => this.#onStoreUp());
    if (capabilities.isUp('explorerSynced')) this.#onExplorerSynced();


    fluxEventBus.publish('orchestrator:started', { state: this.#state, bootContext });

    // SAY WHAT THIS NODE CAN ANSWER, FROM THE MOMENT IT CAN ANSWER IT. The
    // verdict is knowable here - the block budget is configured and none of it
    // has been spent - but the only publications were on a block arriving and
    // on peers reaching the floor, so a node whose budget is zero sat at
    // globalState's initial false and refused every sync request it was asked
    // until one of those happened. On a fleet where every node is still
    // starting, that is every node declining every other.
    this.#publishStateSyncAuthority();

    if (this.#waitForNetworkState) {
      await this.#waitForNetworkState();
      this.#networkReady = true;
      log.info('AppSyncOrchestrator - Network state ready');
    } else {
      this.#networkReady = true;
    }
    // The floor may already be attained here (live edge during the
    // network-state wait, or the latched-level check above), so always attempt
    // the start.
    this.#own(this.#onPeersReady());
  }

  /**
   * Whether one peer has delivered every stream it was asked for.
   *
   * Read off the tally rather than named stream by stream, so a stream added to
   * SYNC_TYPES is one a peer has to be seen answering.
   * @param {string} peerKey ip:port
   * @returns {boolean}
   */
  #peerAnswered(peerKey) {
    return SYNC_TYPES.every((type) => this.#syncCompletions[type].has(peerKey));
  }

  /**
   * How many peers have answered every stream. One set is enough to walk: a peer
   * that answered everything is in all of them.
   * @returns {number}
   */
  #completedPeerCount() {
    let complete = 0;
    for (const peerKey of this.#syncCompletions[SYNC_TYPES[0]]) {
      if (this.#peerAnswered(peerKey)) complete += 1;
    }
    return complete;
  }

  /**
   * How many peers have answered each stream, for a log line or an event.
   * @returns {{[syncType: string]: number}}
   */
  #completionCounts() {
    return Object.fromEntries(
      Object.entries(this.#syncCompletions).map(([type, peers]) => [type, peers.size]),
    );
  }

  /**
   * Start waiting on a peer, on the connection it was asked on, with a deadline
   * for it saying anything at all.
   * @param {{key: string, connectionId?: number}} peer
   */
  #openRequest(peer, requestTs) {
    this.#requests.open(peer.key, {
      id: String(requestTs),
      channel: peer.connectionId ?? null,
      timeoutMs: FIRST_RESPONSE_MS,
      onTimeout: (peerKey) => this.#onRequestDeadline(peerKey, 'said nothing'),
    });
  }

  /**
   * The name of the next request this node signs: its timestamp, kept strictly
   * increasing so that no two questions this node asks one peer share a name.
   * @returns {number}
   */
  #nextRequestTs() {
    this.#lastRequestTs = Math.max(Date.now(), this.#lastRequestTs + 1);
    return this.#lastRequestTs;
  }

  /**
   * End one peer's request without counting it, and get the pool refilled.
   *
   * The record STANDS with its outcome: a peer that declined or could not be
   * verified has had its turn in this attempt. The deficit decides whether
   * anyone is asked, so the pass runs whether or not this call ended anything -
   * a pool that is already whole asks nobody.
   *
   * @param {string} peerKey ip:port
   * @param {string} outcome declined | unverified
   * @param {string} why for the log
   * @returns {boolean} whether this call was the one that ended it
   */
  #endRequest(peerKey, outcome, why) {
    const ended = this.#requests.settle(peerKey, outcome);
    if (ended) log.info(`AppSyncOrchestrator - ${peerKey} ${why}, asking another peer`);
    this.#own(this.#runRequestPass());
    return ended;
  }

  /**
   * A peer answered by DECLINING, which is not a completion.
   *
   * A node whose own app state is not authoritative yet says so rather than
   * sending a fraction of the network's view. Its request ends here, so it
   * stops being a candidate and the pool shows a deficit the next pass fills
   * from a peer that may actually know something.
   *
   * A peer refuses all four streams when it refuses any, and only the first of
   * those closes the request - so the log says once what happened once.
   *
   * A refusal that names the pull ends the pull: a peer that cannot answer has
   * nothing to pull, and the ready it owes is for the round's ask. One that
   * names a request this round is not waiting on answers a question already
   * over.
   *
   * @param {string} syncType apptemp | apprunning | appinstalling | apperrors
   * @param {string} peerKey ip:port of the peer that declined
   * @param {number|null} [requestTimestamp] the request the refusal names, when it names one
   */
  #onEphemeralSyncRefused(syncType, peerKey, requestTimestamp = null) {
    const id = requestTimestamp == null ? null : String(requestTimestamp);
    const pull = peerKey ? this.#reconnectPulls.get(peerKey) : undefined;
    if (pull && id !== null && pull.id === id) {
      this.#reconnectPulls.delete(peerKey);
      return;
    }
    if (this.#stateSyncComplete) return;
    if (!peerKey) {
      log.error(`AppSyncOrchestrator - ${syncType} sync declined with no peer, cannot replace it`);
      return;
    }
    if (id !== null && !this.#requests.isOpen(peerKey, { id })) return;
    this.#endRequest(peerKey, 'declined', `declined the ${syncType} sync`);
  }

  /**
   * A peer that declined this node's request says it can answer now.
   *
   * Its decline meant "not yet": its own app state was not authoritative. Its
   * record is dropped, which makes it a candidate again on the connection it
   * declined on - once per decline - and the next pass asks it if the attempt is
   * still running: the pass asks nobody once the sync is complete or the budget
   * is spent.
   *
   * @param {string} peerKey ip:port of the peer that is ready
   * @param {*} channel the connection it said so on
   */
  #onPeerStateSyncReady(peerKey, channel) {
    if (this.#requests.outcomeOf(peerKey, { channel }) !== 'declined') return;
    this.#requests.discard(peerKey);
    log.info(`AppSyncOrchestrator - ${peerKey} can answer the state sync it declined`);
    this.#own(this.#runRequestPass());
  }

  /**
   * A peer sent something this node cannot attribute to it.
   *
   * Its request ends here rather than on a deadline, because the answer is
   * already known: a stream with a hole in it is not a survey, and waiting the
   * peer out would spend one of very few slots on an answer that cannot be
   * counted whatever else arrives.
   *
   * @param {string} peerKey ip:port of the peer whose response failed
   */
  #onEphemeralSyncUnverified(peerKey) {
    if (this.#stateSyncComplete) return;
    if (!peerKey) {
      log.error('AppSyncOrchestrator - An unverifiable sync response named no peer, cannot replace it');
      return;
    }
    if (this.#endRequest(peerKey, 'unverified', 'sent a response this node could not verify')) {
      fluxEventBus.publish('ephemeralSync:peerUnverified', { peer: peerKey });
    }
  }

  /**
   * A peer's message could not be recorded.
   *
   * A peer answers in several messages and only the last says done, so a
   * message whose writes failed ends the request there, as an unverifiable one
   * does: the rest of its answer is not taken, it is never credited, and
   * another peer is asked.
   *
   * @param {string} peerKey ip:port of the peer whose message was not recorded
   */
  #onEphemeralSyncWriteFailed(peerKey) {
    if (this.#stateSyncComplete) return;
    if (!peerKey) {
      log.error('AppSyncOrchestrator - A sync response that could not be recorded named no peer, cannot replace it');
      return;
    }
    if (this.#endRequest(peerKey, 'writeFailed', 'sent a response this node could not record')) {
      fluxEventBus.publish('ephemeralSync:peerWriteFailed', { peer: peerKey });
    }
  }

  /**
   * The answers this node asks for can be stored again: whatever was held back
   * while they could not is asked for now. A refresh that came due meanwhile runs
   * on the next block.
   */
  #onStoreUp() {
    this.#own(this.#advanceSync());
    if (!this.#stateSyncComplete) this.#own(this.#runRequestPass());
    this.#drainReconnectPulls().catch((error) => {
      log.error(`AppSyncOrchestrator - reconnect pull drain failed: ${error.message}`);
    });
  }

  /**
   * A peer answered while this node could not take the answer.
   *
   * A stream with a hole in it is not a survey, so the request ends as an
   * unverifiable one does; the hole is this node's, so nothing is said against
   * the peer.
   *
   * @param {string} peerKey ip:port of the peer whose answer was skipped
   * @param {string} capability the capability that was down
   */
  #onEphemeralSyncUnstored(peerKey, capability) {
    if (this.#stateSyncComplete) return;
    this.#endRequest(peerKey, 'unstored', `answered while ${capability} was not up`);
  }

  /**
   * Anything arriving from a peer proves it is working, so its clock restarts.
   *
   * The first arrival moves it off the short "never spoke" deadline and onto the
   * longer stall one, because a peer part-way through a large answer is doing
   * exactly what was asked and may legitimately pause between batches. Which
   * stream it arrived on does not matter - the question this answers is whether
   * the peer is still there.
   *
   * @param {string} peerKey ip:port
   */
  #onEphemeralSyncProgress(peerKey) {
    this.#workingOn.delete(peerKey);
    if (this.#requests.isFinishingWork(peerKey)) {
      this.#requests.settle(peerKey, 'timedOut');
      return;
    }
    this.#requests.note(peerKey, {
      timeoutMs: STALL_MS,
      onTimeout: (key) => this.#onRequestDeadline(key, 'stopped mid-answer'),
    });
  }

  /**
   * This node is working through what a peer sent, so the peer is not being waited on.
   * @param {string} peerKey ip:port
   */
  #onEphemeralSyncBusy(peerKey) {
    this.#workingOn.add(peerKey);
    this.#requests.note(peerKey);
  }

  #onEphemeralSyncComplete(syncType, peerKey, requestTimestamp = null) {
    const id = requestTimestamp == null ? null : String(requestTimestamp);
    // A scoped reconnect pull completing is the pull's own business - it
    // answered from a since bound, not the round's since=0. It is announced:
    // a node back from unreachability runs its placement check on it. A
    // completion that names its request is the pull's only when it names the
    // pull; one that names nothing is the pull's when it is the pull's stream.
    const pull = peerKey ? this.#reconnectPulls.get(peerKey) : undefined;
    if (pull && (id === null ? syncType === 'apprunning' : pull.id === id)) {
      this.#reconnectPulls.delete(peerKey);
      appSyncEvents.emit(EVENTS.RECONNECT_SYNC_COMPLETE, peerKey);
      return;
    }
    if (this.#stateSyncComplete) return;
    // A completion is a PEER. The response handlers have the key and always had
    // it, so one arriving without it means that path stopped saying - and
    // banking it anyway is how the count went back to being a tally of answers,
    // which one peer answering three times satisfies.
    if (!peerKey) {
      log.error(`AppSyncOrchestrator - ${syncType} sync completed with no peer, refusing to count it`);
      return;
    }
    if (this.#syncCompletions[syncType] === undefined) return;
    // A completion counts only while its request is open: one that arrives after
    // it ended (its deadline, or an answer that could not be verified or
    // recorded), or that names a request this round is not waiting on, answers a
    // question already over.
    if (!this.#requests.isOpen(peerKey, id === null ? {} : { id })) {
      log.info(`AppSyncOrchestrator - ${syncType} sync complete from ${peerKey} after its request ended, not counted`);
      return;
    }
    this.#syncCompletions[syncType].add(peerKey);
    // Its whole answer is in, so it is no longer being waited on. The record
    // stands as answered: a peer that has given its whole view must not be
    // asked again.
    if (this.#peerAnswered(peerKey)) this.#requests.settle(peerKey, 'answered');
    log.info(`AppSyncOrchestrator - ${syncType} sync complete from ${peerKey} (${this.#syncCompletions[syncType].size}/${MIN_SYNC_COMPLETIONS} peers)`);
    fluxEventBus.publish('ephemeralSync:peerComplete', {
      syncType,
      peer: peerKey,
      completions: this.#syncCompletions[syncType].size,
      required: MIN_SYNC_COMPLETIONS,
    });
    if (this.#completionHeld) return;
    if (!Object.values(this.#syncCompletions).every((peers) => peers.size >= MIN_SYNC_COMPLETIONS)) return;
    this.#own(this.#completeStateSyncOnceChecked());
  }

  /**
   * Complete the sync once every message taken as it arrived has been checked
   * (tempMessageHold), and on release of the authority checkpoint.
   *
   * Released into a reset or a stop, it completes nothing: the answers it was
   * holding belong to an attempt that has ended.
   * @returns {Promise<void>}
   */
  async #completeStateSyncOnceChecked() {
    const attempt = this.#syncCompletions;
    this.#completionHeld = true;
    // The answers are in: the budget no longer bounds this attempt.
    if (this.#syncTimeout) {
      clearTimeout(this.#syncTimeout);
      this.#syncTimeout = null;
    }
    try {
      // The messages taken as they arrived are checked before the sync counts.
      await tempMessageHold.drained();
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPSYNC_BEFORE_AUTHORITATIVE);
    } finally {
      this.#completionHeld = false;
    }
    if (!this.#started || this.#stateSyncComplete || this.#syncCompletions !== attempt) return;
    this.#completeStateSync();
  }

  #completeStateSync() {
    this.#stateSyncComplete = true;
    this.#publishStateSyncAuthority();
    if (this.#syncTimeout) {
      clearTimeout(this.#syncTimeout);
      this.#syncTimeout = null;
    }
    this.#closeRound('the sync completed');
    log.info('AppSyncOrchestrator - All state syncs complete');
    fluxEventBus.publish('ephemeralSync:allComplete', this.#completionCounts());
    this.#own(this.#evaluate());
  }

  // A permanent-plane round that found no askable peer leaves its step incomplete
  // and has already consumed the peer-threshold edge, which is latched and does not
  // re-fire. Peers becoming askable is the level that round actually waited on, so
  // it is what resumes the work - no timer, and a step that has latched complete is
  // never re-run.
  #onSyncPeersAvailable() {
    if (!this.#permanentStepsOwed()) return;
    this.#own(this.#advanceSync());
  }

  /**
   * A peer whose connection ended can never answer it, so its request ends too.
   *
   * A peer gets ONE attempt per sync. Its connection dying is its answer to this
   * attempt, so the record closes and stands: a peer that dials back in is one
   * already tried. Told about the CONNECTION - a peer that reconnects keeps its
   * ip:port, and an announcement about a connection this request was not
   * written into says nothing about it.
   *
   * A crossing is not the peer's answer. This node closed the connection as the
   * losing half of a pair whose other half stays, so the peer is still
   * connected: its request goes, and the next pass asks it over the kept
   * connection.
   * @param {{key: string, connectionId?: number|null, crossing?: boolean}} lost
   */
  #onSyncPeerLost({ key, connectionId = null, crossing = false }) {
    // The permanent-plane rounds ask on connections too: an index or digest ask
    // written into this one is dead, and each round re-asks over the kept socket
    // or stops waiting for the peer.
    contentManifestSyncService.peerConnectionEnded(key, { connectionId, crossing });
    ingressAttestationSyncService.peerConnectionEnded(key, { connectionId, crossing });
    // A scoped pull that dies with its socket was never answered: its loss
    // goes back to the credits, so the next re-establishment pulls from the
    // earliest gap and not from the connect time of a socket the far end
    // refused (a peer at its inbound cap closes every accept within a
    // second, and each accept is a re-establishment). A pull on another socket
    // of the pair is still being answered, and stands.
    const pull = this.#reconnectPulls.get(key);
    if (pull && (connectionId === null || pull.channel === null || pull.channel === connectionId)) {
      this.#reconnectPulls.delete(key);
      const existing = this.#pendingReconnectPulls.get(key);
      this.#pendingReconnectPulls.set(key, existing === undefined ? pull.lostAtMs : Math.min(existing, pull.lostAtMs));
    }
    // A record declined on the socket that went is dropped with it: the ready
    // the peer owes can only come on a socket that exists, so the peer is a
    // candidate again on the one kept, or on the one that comes back.
    if (this.#requests.outcomeOf(key, { channel: connectionId ?? null }) === 'declined') {
      this.#requests.discard(key);
      if (!this.#stateSyncComplete) this.#own(this.#runRequestPass());
    }
    if (crossing) {
      if (!this.#requests.isOpen(key, { channel: connectionId ?? null })) return;
      this.#requests.discard(key);
      if (this.#stateSyncComplete) return;
      log.info(`AppSyncOrchestrator - Sync peer ${key} crossed with a sync outstanding, asking it again over the kept connection`);
      fluxEventBus.publish('ephemeralSync:peerCrossed', { peer: key, connectionId: connectionId ?? null });
      this.#own(this.#runRequestPass());
      return;
    }
    if (!this.#requests.settle(key, 'disconnected', { channel: connectionId ?? null })) return;
    if (this.#stateSyncComplete) return;
    log.warn(`AppSyncOrchestrator - Sync peer ${key} went away with a sync outstanding, asking another peer`);
    fluxEventBus.publish('ephemeralSync:peerDisconnected', { peer: key, connectionId: connectionId ?? null });
    this.#own(this.#runRequestPass());
  }

  /**
   * A peer that is still connected and is not talking.
   *
   * The only case a deadline is for: a closed socket ends its request the moment
   * it closes, a refusal ends it on the answer, and the attempt ending ends every
   * one of them. So reaching here means the peer is still there and has nothing
   * to show for the time.
   * @param {string} peerKey ip:port
   * @param {string} why What the peer did, for the log.
   */
  #onRequestDeadline(peerKey, why) {
    if (!this.#requests.settle(peerKey, 'timedOut')) return;
    if (this.#stateSyncComplete) return;
    log.warn(`AppSyncOrchestrator - ${peerKey} ${why} within its deadline, asking another peer`);
    fluxEventBus.publish('ephemeralSync:peerTimedOut', { peer: peerKey, reason: why });
    this.#own(this.#runRequestPass());
  }

  /**
   * End every request still outstanding, because the attempt they belong to has.
   *
   * Closing them is what stops their answers being accepted, so the response gate
   * and the deadlines read one fact. A peer that was mid-answer when the budget
   * ran out is recorded as having run out of time, which is what happened.
   * @param {string} why For the log.
   * @returns {number} how many were still outstanding.
   */
  #closeRound(why) {
    const outstanding = this.#requests.settleAll('timedOut');
    if (outstanding) {
      log.info(`AppSyncOrchestrator - ${outstanding} state-sync ${outstanding === 1 ? 'request was' : 'requests were'} still outstanding when ${why}`);
    }
    return outstanding;
  }

  /**
   * #closeRound, sparing the requests finishing work already received.
   * @param {string} why For the log.
   * @returns {number} how many were closed.
   */
  #closeUnfinishedRound(why) {
    let outstanding = 0;
    this.#requests.keys().forEach((peerKey) => {
      if (!this.#requests.isFinishingWork(peerKey) && this.#requests.settle(peerKey, 'timedOut')) outstanding += 1;
    });
    if (outstanding) {
      log.info(`AppSyncOrchestrator - ${outstanding} state-sync ${outstanding === 1 ? 'request was' : 'requests were'} still outstanding when ${why}`);
    }
    return outstanding;
  }

  /**
   * OWN THE PROMISE.
   *
   * Every trigger this orchestrator has calls a pass and returns - a block
   * arriving, a peer joining, a peer going, a retry timer - so a throw inside
   * one is a rejection nobody is holding. node raises those to apiServer's
   * process handler, and that handler answers by exiting: one reconcile pass
   * that could not read the peer list takes the node down with it.
   *
   * A pass that could not run is a pass that did not run. It is reported, and
   * the state it was going to change is left exactly as it was - so the next
   * trigger runs it again, which is what the passes that already return early
   * depend on.
   *
   * @param {Promise<*>} pass
   */
  #own(pass) {
    Promise.resolve(pass).catch((error) => {
      log.error(`AppSyncOrchestrator - Reconcile pass failed: ${error.message}`);
    });
  }

  async #onPeersReady() {
    if (!this.#networkReady || !this.#peersAtFloor) return;
    // The transition (DEGRADED -> RESYNCING, or nothing) belongs to the rule
    // table; this handler only wakes the I/O that peers arriving unblocks.
    await this.#evaluate();

    this.#own(this.#startAppRunningBroadcast());
    // Awaited, so a failure inside it is this pass's failure and not an
    // orphaned rejection thrown after the pass has already returned.
    await this.#runRequestPass();

    // Peers arriving is the wake-up that starts the permanent-plane syncs, which
    // wait for a peer set to ask, and recovery needs a real peer set to resync
    // against. A step runs until it latches, in READY as well: readiness
    // on the block fallback releases the spawner and does not end the catch-up,
    // and a node that promoted that way still owes the register its gap.
    if (this.#permanentStepsOwed()) {
      await this.#advanceSync();
    }
  }

  /**
   * Whether a permanent-plane step (the hash sync, the manifest reconcile) has
   * yet to latch in a state where it can run. INITIALIZING has no chain feed to
   * verify against and DEGRADED has no peer set to ask.
   * @returns {boolean}
   */
  #permanentStepsOwed() {
    if (this.#hashSyncComplete && this.#manifestSyncComplete) return false;
    return this.#state === STATES.SYNCING || this.#state === STATES.RESYNCING || this.#state === STATES.READY;
  }

  /**
   * ONE PASS AT A TIME, AND ONE MORE IF THE TABLE MOVED UNDER IT.
   *
   * A pass counts the deficit, then awaits this node's signing key before it
   * can reserve anything. Two things go wrong in that window.
   *
   * A second trigger admitted into it counts the SAME deficit and fills it
   * twice, so the pool overshoots its cap - and on a boot every peer arriving
   * is a trigger, so the burst also fetches the key once per arrival. The
   * guard holds both: one arrival, one key.
   *
   * And the table can change while the pass is held: a deadline firing or a
   * peer leaving closes a request and widens the deficit the pass already
   * counted. Those triggers mark it dirty rather than acting, and this re-runs
   * for the shortfall they left. Without the re-run the peer that went is not
   * replaced until something else happens to trigger, which on a quiet fleet
   * is the block timer - 125 minutes.
   */
  async #runRequestPass() {
    if (this.#askInFlight) { this.#askDirty = true; return; }
    this.#askInFlight = true;
    try {
      do {
        this.#askDirty = false;
        // eslint-disable-next-line no-await-in-loop
        await this.#requestSyncs();
      } while (this.#askDirty);
    } finally {
      this.#askInFlight = false;
    }
  }

  /**
   * How many more peers have to be asked for the sync to be able to complete.
   *
   * Completion needs MIN_SYNC_COMPLETIONS peers to have answered in full, so that
   * many requests are outstanding at once - no more, which is what stops a boot
   * becoming a round for every peer that arrives, and no fewer, which is what
   * leaves one waiting on a peer that is never going to reply.
   * @returns {number}
   */
  #syncDeficit() {
    return MIN_SYNC_COMPLETIONS - this.#completedPeerCount() - this.#requests.openCount();
  }

  async #requestSyncs() {
    if (this.#stateSyncComplete) return;
    if (this.#syncBudgetSpent) return;
    // Only while the peer set is up. Below the floor this node has judged its own
    // gossip unreliable, and a survey gathered from what it has left is not one to
    // complete a sync on.
    if (!this.#networkReady || !this.#peersAtFloor) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;

    // Counted once, before the key fetch, and it can only be too LOW by the time
    // that returns: nothing opens a request but this pass, and #runRequestPass
    // admits one at a time. Anything that closes one in the meantime marks the
    // pass dirty, so the re-run asks for whatever this one left behind.
    const open = this.#syncDeficit();
    if (open <= 0) return;

    const codecs = {
      apptemp: { msgType: peerCodec.MSG_TYPE.REQUEST_TEMP_MESSAGES, encode: peerCodec.encodeRequestTempMessages },
      apprunning: { msgType: peerCodec.MSG_TYPE.REQUEST_APP_RUNNING, encode: peerCodec.encodeRequestAppRunning },
      appinstalling: { msgType: peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING, encode: peerCodec.encodeRequestAppInstalling },
      apperrors: { msgType: peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING_ERRORS, encode: peerCodec.encodeRequestAppInstallingErrors },
    };

    // EVERY SIGNATURE IS IN HAND BEFORE THE FIRST RECORD OPENS. Signing answers
    // null rather than throwing, and a record opened ahead of one is a peer marked
    // asked with a deadline armed against a request that was never sent.
    // Through nodeSigner, which is the one place that asks whether this node can
    // speak as itself.
    let signer;
    let requestTs;
    let messages;
    try {
      signer = await nodeSigner();
      if (!signer) throw new Error('this node cannot sign as itself');
      requestTs = this.#nextRequestTs();
      // Both forms are signed once per pass rather than once per peer: which one a
      // peer is sent is settled by its handshake capability.
      messages = SYNC_TYPES.map((type) => {
        const { msgType, encode } = codecs[type];
        const sig = signer.sign(peerCodec.buildSyncSignatureMessage(msgType, 0, requestTs));
        const legacySig = signer.sign(
          peerCodec.buildSyncSignatureMessage(msgType, 0, requestTs, { legacy: true }),
        );
        return { type, sig, legacySig, encode };
      });
    } catch (error) {
      log.error(`AppSyncOrchestrator - Failed to sign sync requests: ${error.message}`);
      return;
    }
    if (messages.some(({ sig, legacySig }) => !sig || !legacySig)) {
      log.error('AppSyncOrchestrator - Failed to sign sync requests: a signature could not be made');
      return;
    }

    // A peer with any record has had its turn in this attempt, whether it
    // answered, declined, ran out of time or dropped. A record is only dropped
    // when the whole attempt restarts.
    const peersToAsk = this.#getEligibleSyncPeers(MIN_UPTIME_SECONDS)
      .filter((peer) => !this.#requests.has(peer.key))
      .slice(0, open);
    if (!peersToAsk.length) {
      log.info(`AppSyncOrchestrator - No peer left to ask, ${open} state-sync ${open === 1 ? 'answer is' : 'answers are'} still needed`);
      return;
    }

    for (const peer of peersToAsk) {
      this.#openRequest(peer, requestTs);
      // round membership wins: this peer's next completion is the round's
      this.#reconnectPulls.delete(peer.key);
    }

    const v2Peers = peersToAsk.filter((peer) => peer.remoteCapabilities?.has('syncSigV2'));
    const legacyPeers = peersToAsk.filter((peer) => !peer.remoteCapabilities?.has('syncSigV2'));
    messages.forEach(({ type, sig, legacySig, encode }) => {
      if (v2Peers.length) {
        this.#sendRequests(v2Peers, type, encode(0, requestTs, signer.pubKey, sig));
      }
      if (legacyPeers.length) {
        this.#sendRequests(legacyPeers, type, encode(0, requestTs, signer.pubKey, legacySig));
      }
    });
    // OUTSTANDING IS THE POOL CAP ITSELF, and it is published because nothing
    // outside can work it out: a decline is answered here without reaching the
    // event stream, so the peers named across events cannot be added up into
    // the number of requests open at any moment.
    fluxEventBus.publish('ephemeralSync:requested', {
      peerCount: peersToAsk.length,
      peers: peersToAsk.map((peer) => peer.key),
      outstanding: this.#requests.openCount(),
    });

    if (!this.#syncTimeout) {
      // Held at the checkpoint the attempt stays open and goes on asking; a
      // reset meanwhile gives the next attempt its own budget, and this one
      // then ends neither.
      const budget = setTimeout(async () => {
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPSYNC_BEFORE_BUDGET_SPENT);
        if (this.#syncTimeout !== budget) return;
        this.#syncTimeout = null;
        if (this.#stateSyncComplete) return;
        // A peer whose chunks this node is still working through keeps its request
        // for that work and takes nothing further.
        this.#workingOn.forEach((peerKey) => this.#requests.finishWork(peerKey));
        this.#closeUnfinishedRound('the budget ran out');
        this.#syncBudgetSpent = true;
        this.#requests.discardAllButFinishing();
        const counts = this.#completionCounts();
        const answered = Object.entries(counts).map(([type, count]) => `${type}=${count}`).join(' ');
        log.warn(`AppSyncOrchestrator - Sync budget spent, peers answered: ${answered}`);
        fluxEventBus.publish('ephemeralSync:budgetSpent', { answered: counts });
      }, SYNC_TIMEOUT_MS);
      this.#syncTimeout = budget;
    }
  }

  #sendRequests(peers, label, message) {
    const peerKeys = peers.map((p) => p.key).join(', ');
    log.info(`AppSyncOrchestrator - Requesting ${label} sync from ${peers.length} peers: ${peerKeys}`);
    for (const peer of peers) {
      try {
        peer.send(message);
      } catch (error) {
        log.error(`AppSyncOrchestrator - Failed to request ${label} from ${peer.key}: ${error.message}`);
      }
    }
  }

  // Mechanism B (fluxModels formal/record-convergence): durable records are
  // published once, the boot sync runs at boot, and the degrade resync needs
  // the peer set to collapse below the floor — a re-established connection is
  // the one observable trigger that a RUNNING node may have missed one-shot
  // broadcasts. One scoped apprunning pull per re-establishment (that stream
  // carries the durable types unconditionally), reaching back to the moment
  // the peer was lost less the slack; the responder's per-peer throttle
  // bounds a flapping peer.
  async #onPeerReestablished({ key, lostAtMs }) {
    // ANY state: the node that most needs the pull is one inside a degraded
    // window whose resync round burned against its own side of a partition
    // (1216 run five). The credit is stashed first - repeated losses keep the
    // EARLIEST gap - and drained now if nothing gates it.
    const existing = this.#pendingReconnectPulls.get(key);
    this.#pendingReconnectPulls.set(key, existing === undefined ? lostAtMs : Math.min(existing, lostAtMs));
    await this.#drainReconnectPulls();
  }

  async #drainReconnectPulls() {
    if (!this.#canSendMessages) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    for (const [key, lostAtMs] of [...this.#pendingReconnectPulls]) {
      // A peer the active round is asking at since=0 right now is covered
      // outright. One that has already answered or dropped is not: the gap
      // after its answer is exactly what the pull is for.
      if (this.#requests.isOpen(key)) {
        this.#pendingReconnectPulls.delete(key);
        continue;
      }
      // Addressed BY KEY, never filtered by sync candidacy: a fresh inbound
      // accept has no reported uptime at add() time, so an eligibility lookup
      // misses the very peer the event names (outbound redials pulled,
      // inbound accepts never did - the second 1216 gate red). A peer gone
      // right now keeps its credit: its return re-fires the event.
      const peer = this.#getPeerByKey(key);
      if (!peer) continue;
      const sinceTs = Math.max(0, lostAtMs - RECONNECT_SYNC_SLACK_MS);
      // Through nodeSigner, as the round signs: a node that cannot speak as itself
      // sends nothing and the peer keeps its credit for the next drain.
      // eslint-disable-next-line no-await-in-loop
      const signer = await nodeSigner();
      const requestTs = this.#nextRequestTs();
      const sig = signer && signer.sign(peerCodec.buildSyncSignatureMessage(
        peerCodec.MSG_TYPE.REQUEST_APP_RUNNING, sinceTs, requestTs,
        { legacy: !peer.remoteCapabilities?.has('syncSigV2') },
      ));
      if (!sig) {
        log.error(`AppSyncOrchestrator - reconnect pull to ${key} not sent: this node cannot sign as itself`);
        return;
      }
      this.#pendingReconnectPulls.delete(key);
      this.#reconnectPulls.set(key, { lostAtMs, id: String(requestTs), channel: peer.connectionId ?? null });
      this.#sendRequests([peer], 'apprunning (reconnect)', peerCodec.encodeRequestAppRunning(sinceTs, requestTs, signer.pubKey, sig));
      fluxEventBus.publish('ephemeralSync:reconnectRequested', { peer: key, sinceTimestamp: sinceTs });
    }
  }

  #enterDegraded() {
    this.#setState(STATES.DEGRADED);
    // The resync repeats the hash sync. appMessagesSynced and
    // appRegistryConsistent stay as they are: a peer dip changes neither the chain
    // nor the stored messages the list is derived from.
    this.#hashSyncComplete = false;
    this.#resetSyncState();
    log.warn('AppSyncOrchestrator - Degraded, pausing spawner');
  }

  #resetSyncState() {
    // Everything asked in the attempt that is ending is forgotten outright: the
    // sync starts over, so a peer already tried is a peer to try again.
    this.#requests.discardAll();
    this.#workingOn.clear();
    this.#timerHoldChecked = false;
    this.#syncBudgetSpent = false;
    if (this.#syncTimeout) {
      clearTimeout(this.#syncTimeout);
      this.#syncTimeout = null;
    }
    // The block timer is EPOCH state: it backstops the sync that is starting,
    // and one carried over from before the degrade is already expired — which
    // would promote the recovery straight to READY without a sync running.
    this.#startBudgetClock();
    this.#syncCompletions = freshSyncCompletions();
    this.#manifestSyncComplete = false;
    this.#stateSyncComplete = false;
    this.#publishStateSyncAuthority();
    this.#hashSyncAttempts = 0;
    this.#hashSyncGaveUp = false;
    if (this.#hashSyncRetryTimer) {
      clearTimeout(this.#hashSyncRetryTimer);
      this.#hashSyncRetryTimer = null;
    }
  }

  // The first time the scan is near the daemon's tip starts the first sync
  // epoch, from the scan's height when no block has arrived since start.
  // Latched: the scan falling behind later does not return the machine to
  // INITIALIZING.
  #onExplorerSynced() {
    if (this.#explorerSynced) return;
    this.#explorerSynced = true;
    this.#own(this.#startFirstEpoch());
  }

  async #startFirstEpoch() {
    if (this.#lastBlockHeight === 0) {
      const scanned = await this.#getScannedHeight();
      if (this.#lastBlockHeight === 0) this.#lastBlockHeight = scanned;
    }
    log.info(`AppSyncOrchestrator - Explorer synced at block ${this.#lastBlockHeight}`);
    if (this.#state === STATES.INITIALIZING) {
      this.#own(this.#evaluate());
      this.#own(this.#advanceSync());
    }
  }

  // The budget's clock starts at the chain's tip as it stands when the epoch
  // starts: what the chain already holds is this node's catch-up, not time it
  // waited. A tip nothing has reported yet is taken from the first block the
  // scan reports, which then counts as the first block waited.
  #startBudgetClock() {
    this.#blocksSinceSyncStarted = 0;
    this.#tipAtSyncStart = Math.max(this.#getDaemonHeight() ?? 0, this.#lastBlockHeight);
    this.#chargedHeight = this.#tipAtSyncStart;
  }

  #onBlocksProcessed(blockHeight) {
    this.#lastBlockHeight = blockHeight;
    if (this.#chargedHeight === 0) this.#chargedHeight = blockHeight - 1;
    // The fallback is a bound on a sync attempt that is not finishing, so it is
    // time spent WITH peers: blocks mined since the epoch started, whatever
    // batches the scan reports them in, and never a block the chain already
    // held when it started, which is catch-up. A block that arrives while the
    // peer set is below the floor counts for nothing, and a node that never
    // reaches the floor cannot reach READY on the budget. The floor's edges
    // are announced.
    if (this.#state !== STATES.INITIALIZING) {
      const mined = Math.max(0, blockHeight - Math.max(this.#chargedHeight, this.#tipAtSyncStart));
      this.#chargedHeight = Math.max(this.#chargedHeight, blockHeight);
      if (this.#peersAtFloor) {
        this.#blocksSinceSyncStarted += mined;
        if (this.#budgetStalled) {
          this.#budgetStalled = false;
          log.info('AppSyncOrchestrator - Peer threshold met, the readiness budget is advancing again');
        }
      } else if (!this.#budgetStalled) {
        this.#budgetStalled = true;
        log.warn('AppSyncOrchestrator - Readiness budget not advancing: the peer set is below appSyncPeerThreshold, so this node cannot reach READY');
      }
    }
    if (this.#state === STATES.SYNCING || this.#state === STATES.READY || this.#state === STATES.RESYNCING) {
      this.#own(this.#evaluate());
      this.#own(this.#checkHashRetry(blockHeight));
      this.#own(this.#checkManifestRefresh(blockHeight));
      this.#own(this.#checkIngressRefresh(blockHeight));
      // A permanent-plane step that has not latched gets another go on the next
      // block. Its own wake-ups are edges — peers crossing the threshold, peers
      // becoming askable — and a round that reached peers and simply got no index
      // back consumes one without changing anything, so there may be no further
      // edge to wait for. Retrying per block bounds that stall to one block
      // instead of hours; the rounds themselves are cheap and idempotent, and a
      // step that has latched is skipped. READY is no exception: a node that
      // promoted on the block fallback still owes the register its gap, and the
      // steady-state refresh is a period away.
      if (this.#permanentStepsOwed()) {
        this.#own(this.#advanceSync());
      }
    }
    this.#own(this.#runRequestedHashCheck());
  }

  /**
   * Runs the check an operator asked for, once no hash sync holds the node; a
   * request made while one runs waits for a later block. One hash sync at a time:
   * a second beside it is skipped by syncMissingHashes and answers as if nothing
   * were missing.
   * @returns {Promise<void>}
   */
  async #runRequestedHashCheck() {
    if (!this.#hashCheckRequested || this.#syncInProgress) return;
    this.#hashCheckRequested = false;
    this.#syncInProgress = true;
    try {
      await appHashSyncService.syncMissingHashes({ force: true, currentHeight: this.#lastBlockHeight });
    } catch (error) {
      log.error(`AppSyncOrchestrator - Requested hash check failed: ${error.message}`);
    } finally {
      this.#syncInProgress = false;
    }
  }

  #onHashUnresolved() {
    if (!this.#hashSyncComplete && !this.#hashSyncGaveUp) return;
    // New unresolved hash — schedule immediate check on next block
    this.#nextHashRetryHeight = 0;
  }

  async #checkHashRetry(blockHeight) {
    if (!this.#hashSyncComplete && !this.#hashSyncGaveUp) return;
    if (!this.#canSendMessages) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    if (this.#syncInProgress) return;
    if (blockHeight < this.#nextHashRetryHeight) return;

    this.#syncInProgress = true;
    try {
      if (!this.#upgradeResetDone) {
        await this.#checkVersionUpgrade();
        await this.#writeVersionMarker();
      }
      const result = await appHashSyncService.syncMissingHashes({ currentHeight: this.#lastBlockHeight });
      this.#nextHashRetryHeight = result.nextRetryHeight ?? (this.#lastBlockHeight + FALLBACK_RECHECK_BLOCKS);
      fluxEventBus.count('hashSync:retry', result.missing > 0 ? 'missingRemain' : 'clear');
      if (result.missing > 0) {
        log.info(`AppSyncOrchestrator - Hash retry: ${result.resolved} resolved, ${result.missing} remaining, next check at block ${this.#nextHashRetryHeight}`);
      }
    } catch (error) {
      log.error(`AppSyncOrchestrator - Hash retry failed: ${error.message}`);
      this.#nextHashRetryHeight = this.#lastBlockHeight + FALLBACK_RECHECK_BLOCKS;
    } finally {
      this.#syncInProgress = false;
    }
  }

  // The single driver for the permanent-plane syncs (hash then manifest). Every
  // wake-up — explorer synced, message-capability gained, peers ready — funnels
  // through here rather than each one hand-picking which step to run off a flag
  // proxy, so no interleaving of the three signals can leave a step un-run. Each
  // step self-guards on its own completion latch: one that already succeeded is
  // skipped, one that never truly ran is retried by whichever signal arrives next.
  // Deferred until the node can verify against synced specs (explorer), send
  // requests (capability) and has a peer set to ask (the level the state sync
  // reads): a pass that asked nobody would latch on what this node already held.
  // Peers reaching the floor is the wake-up that starts it; the block timer
  // stays the terminal readiness backstop.
  async #advanceSync() {
    if (this.#syncInProgress) return;
    if (!this.#explorerSynced || !this.#canSendMessages || !this.#networkReady || !this.#peersAtFloor) {
      log.info(`AppSyncOrchestrator - Sync deferred (explorerSynced=${this.#explorerSynced}, canSendMessages=${this.#canSendMessages}, peersAtFloor=${this.#peersAtFloor})`);
      return;
    }
    // Both permanent-plane steps already converged — nothing to run, just re-evaluate.
    if (this.#hashSyncComplete && this.#manifestSyncComplete) {
      this.#own(this.#evaluate());
      return;
    }
    log.info('AppSyncOrchestrator - Sync started');
    // A pass waiting out its backoff is not run again on the block.
    if (!this.#hashSyncComplete && !this.#hashSyncRetryTimer) {
      await this.#runHashSync();
    }
    await this.#runManifestSync();
    // Best-effort, never gates readiness — attribution metadata, not operational state.
    await this.#runIngressSync();
    this.#own(this.#evaluate());
  }

  async #checkVersionUpgrade() {
    if (!this.#fluxVersion) return;
    try {
      const marker = await nodeStartupRepository.getHashSyncVersionMarker();
      if (!marker || marker.version !== this.#fluxVersion) {
        const resetCount = await appHashSyncService.resetHashSyncForUpgrade(this.#lastBlockHeight);
        log.info(`AppSyncOrchestrator - Version upgrade to ${this.#fluxVersion}, reset ${resetCount} hash sync entries`);
      }
      this.#upgradeResetDone = true;
    } catch (error) {
      log.error(`AppSyncOrchestrator - Version upgrade check failed: ${error.message}`);
    }
  }

  async #writeVersionMarker() {
    if (!this.#fluxVersion || !this.#upgradeResetDone) return;
    try {
      await nodeStartupRepository.setHashSyncVersionMarker(this.#fluxVersion);
    } catch (error) {
      log.error(`AppSyncOrchestrator - Failed to update hashSyncVersion marker: ${error.message}`);
    }
  }

  /**
   * Run a hash-sync pass now if none has completed: MongoDB, the one known cause
   * of a failed pass, is back.
   */
  #retryHashSyncNow() {
    if (this.#hashSyncComplete || !this.#started) return;
    if (this.#hashSyncRetryTimer) {
      clearTimeout(this.#hashSyncRetryTimer);
      this.#hashSyncRetryTimer = null;
    }
    this.#own(this.#runHashSync().then(() => this.#evaluate()));
  }

  async #runHashSync() {
    if (this.#syncInProgress) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    this.#syncInProgress = true;
    try {
      this.#hashSyncAttempts += 1;
      if (!this.#upgradeResetDone) await this.#checkVersionUpgrade();
      const result = await appHashSyncService.syncMissingHashes({ currentHeight: this.#lastBlockHeight });
      if (result.missing > 0) {
        log.warn(`AppSyncOrchestrator - Hash sync has ${result.missing} unresolvable hashes, proceeding`);
      } else {
        log.info('AppSyncOrchestrator - Hash sync complete');
      }
      this.#hashSyncComplete = true;
      capabilities.claim('appMessagesSynced', 'appSyncOrchestrator').raise(`hash sync ran, ${result.missing} unresolved`);
      this.#nextHashRetryHeight = result.nextRetryHeight ?? (this.#lastBlockHeight + FALLBACK_RECHECK_BLOCKS);
      await this.#writeVersionMarker();
      fluxEventBus.publish('hashSync:complete', { attempt: this.#hashSyncAttempts, missing: result.missing });
    } catch (error) {
      const retryInMs = Math.min(HASH_SYNC_RETRY_MAX_MS, HASH_SYNC_RETRY_MIN_MS * (2 ** (this.#hashSyncAttempts - 1)));
      log.error(`AppSyncOrchestrator - Hash sync failed (attempt ${this.#hashSyncAttempts}), retrying in ${retryInMs / 1000}s: ${error.message}`);
      capabilities.claim('appMessagesSynced', 'appSyncOrchestrator').lower(`hash sync failed: ${error.message}`);
      fluxEventBus.publish('hashSync:failed', { attempt: this.#hashSyncAttempts, retryInMs, error: error.message });
      if (this.#hashSyncRetryTimer) clearTimeout(this.#hashSyncRetryTimer);
      this.#hashSyncRetryTimer = setTimeout(() => {
        this.#hashSyncRetryTimer = null;
        this.#own(this.#runHashSync().then(() => this.#evaluate()));
      }, retryInMs);
    } finally {
      this.#syncInProgress = false;
    }
  }

  // Reconcile the permanent content-manifest register off the ephemeral plane (two-step
  // in-band exchange). Gates readiness like the hash sync, so the spawner waits on the
  // manifest view converging before it starts a slot app — but best-effort and bounded,
  // so slow/absent peers fall back to the block timer rather than stalling boot. Run
  // after the hash sync so the global specs the manifests verify against are present.
  async #runManifestSync() {
    if (this.#manifestSyncComplete) return;
    if (!this.#canSendMessages) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    fluxEventBus.publish('content:manifestSyncStarted', {});
    try {
      const peers = this.#getEligibleSyncPeers(MIN_UPTIME_SECONDS);
      const result = await contentManifestSyncService.reconcile(peers, {
        // The round selects its peers up front but can send seconds later, by which time a
        // socket may be closed or replaced by a reconnect on the same address. Re-resolving
        // by key is how the reconnect pull already addresses a peer at the moment it uses it.
        resolvePeer: (key, captured) => this.#getPeerByKey(key) ?? captured,
      });
      // Every wake-up that lands while a round is in flight joins it and is handed the
      // same outcome; one round is one outcome, latched, logged and announced once.
      if (result === this.#lastManifestRoundResult) return;
      this.#lastManifestRoundResult = result;
      // Latch complete only on evidence the register was actually compared against a peer
      // (>=1 index received) AND that the gap the comparison found was closed. A vacuous
      // round — no eligible peers, a single-flight collision, a silent index timeout — has
      // asked nobody; a round that identified manifests and fetched none of them has asked
      // and failed. Both must stay incomplete so a later wake-up retries: the per-block
      // retry skips a step already marked complete, so latching either one leaves the
      // steady-state refresh a full period away as the only remaining attempt, with the
      // node live and serving content it already knows has been superseded.
      const outstanding = result.requested ?? 0;
      if (result.indexesReceived >= 1 && result.fetched >= outstanding) {
        this.#manifestSyncComplete = true;
        log.info(`AppSyncOrchestrator - Manifest reconcile complete (peers=${result.peers}, indexes=${result.indexesReceived}, fetched=${result.fetched ?? 0})`);
        fluxEventBus.publish('content:manifestSyncComplete', result);
      } else if (result.indexesReceived >= 1) {
        // Named, not counted: an operator asking why a node is holding needs to know which
        // apps it is behind on, and a count cannot answer that.
        const behind = (result.remaining ?? []).join(', ') || 'unknown';
        log.warn(`AppSyncOrchestrator - Manifest reconcile fetched ${result.fetched} of ${outstanding} (still behind on ${behind}), will retry`);
      } else {
        log.info(`AppSyncOrchestrator - Manifest reconcile made no peer contact (peers=${result.peers}), will retry`);
      }
    } catch (error) {
      log.error(`AppSyncOrchestrator - Manifest reconcile failed: ${error.message}`);
      // Leave incomplete; the block timer releases readiness, gossip + per-app catch-up backfill.
    }
  }

  // Backfill ingress attestations missed while offline. Best-effort and never gates
  // readiness; steady-state catch-up rides the manifest refresh cadence below.
  async #runIngressSync() {
    if (this.#ingressSyncComplete) return;
    if (!this.#canSendMessages) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    try {
      const peers = this.#getEligibleSyncPeers(MIN_UPTIME_SECONDS);
      const result = await ingressAttestationSyncService.reconcile(peers, {
        resolvePeer: (key, captured) => this.#getPeerByKey(key) ?? captured,
      });
      if (result.indexesReceived >= 1) {
        this.#ingressSyncComplete = true;
        log.info(`AppSyncOrchestrator - Ingress attestation reconcile complete (peers=${result.peers}, indexes=${result.indexesReceived}, fetched=${result.fetched ?? 0})`);
      }
    } catch (error) {
      log.error(`AppSyncOrchestrator - Ingress attestation reconcile failed: ${error.message}`);
    }
  }

  // ONE NUMBER, and it is not a preference. FALLBACK_MINUTES is the lifetime of
  // a running-app location record, so it is the point at which every holder has
  // had to announce itself at least once: wait it out and what this node holds
  // is a full view, whether or not a sync ever completed.
  //
  // It was 125 hardcoded, times a hardcoded 2 - the same 250 blocks whatever
  // config said, so appSyncFallbackMinutes had no reader at all and the harness
  // set it to 5 and to 0 and was ignored both times.
  //
  // There used to be a second, shorter value for enterprise nodes, halved in the
  // manner of the spawner's enterprise deferrals. Those are a PRIORITY - how
  // long before a node may compete for an app - and halving one grants an
  // advantage. This is not that: it is how long before a node assumes it knows
  // what the network looks like, and there is no advantage in assuming it
  // sooner. A node can be given priority; it cannot be given information it has
  // not received.
  #isBlockTimerExpired() {
    return this.#blocksSinceSyncStarted >= FALLBACK_MINUTES * BLOCKS_PER_MINUTE;
  }

  /**
   * Publish whether this node's ephemeral app state is worth another node's
   * survey, and its own callers' reads: `appStateSynced` once its own state sync
   * completed or it has spent the block timer taking live broadcasts and checked
   * what it held (tempMessageHold), and, for the sync responder's deadline,
   * whether the block timer has run out with what it held checked. Called
   * wherever either input moves. A peer asking for app state is refused while
   * neither holds, because an empty answer from a node that does not yet know is
   * indistinguishable from an empty answer from one that does, and the asker
   * counts both as a completed survey.
   * @returns {void}
   */
  #publishStateSyncAuthority() {
    const synced = capabilities.claim('appStateSynced', 'appSyncOrchestrator');
    const deadlinePassed = this.#isBlockTimerExpired() && this.#isStateSyncReady();
    if (this.#stateSyncComplete) synced.raise('ephemeral state sync complete');
    else if (deadlinePassed) synced.raise('block fallback elapsed taking live broadcasts');
    else synced.lower('ephemeral state sync not complete');
    globalState.appStateSyncDeadlinePassed = deadlinePassed;
  }

  #isStateSyncReady() {
    if (this.#stateSyncComplete) return true;
    if (!this.#isBlockTimerExpired()) return false;
    this.#timerHoldChecked ||= tempMessageHold.isEmpty();
    return this.#timerHoldChecked;
  }

  // The state is a pure function of the LEVELS; events only update a level and
  // call #evaluate(). Entry actions run on the transition. The table:
  //
  // | levels                                                   | state             |
  // |----------------------------------------------------------|-------------------|
  // | chain feed never seen                                     | INITIALIZING      |
  // | floor attained this sync epoch, now below it              | DEGRADED          |
  // | DEGRADED and the floor re-attained                        | RESYNCING (new epoch) |
  // | READY and the message capability lost                     | SYNCING           |
  // | below floor, never attained this epoch, timer not expired | SYNCING/RESYNCING (hold) |
  // | below floor, never attained this epoch, timer expired     | READY (lone-node backstop) |
  // | at floor, readiness levels incomplete                     | SYNCING/RESYNCING (hold) |
  // | at floor, readiness levels met (or timer-backstopped)     | READY             |
  //
  // "Floor attained this epoch, now lost" outranks everything below it: losing
  // a network you had is an incident; never finding one is a startup condition
  // the timer may release.
  async #evaluate() {
    if (this.#evaluating) {
      this.#reevaluate = true;
      return;
    }
    this.#evaluating = true;
    try {
      do {
        this.#reevaluate = false;
        // eslint-disable-next-line no-await-in-loop
        await this.#evaluateOnce();
      } while (this.#reevaluate);
    } catch (error) {
      log.error(`AppSyncOrchestrator - evaluate failed: ${error.message}`);
    } finally {
      this.#evaluating = false;
    }
  }

  async #evaluateOnce() {
    // INITIALIZING holds until the scan is first near the daemon's tip.
    if (!this.#explorerSynced) return;
    if (this.#state === STATES.INITIALIZING) {
      this.#startBudgetClock();
      this.#setState(STATES.SYNCING);
    }

    // An attained-then-lost floor is an incident, whatever the machine was doing.
    if (this.#floorAttainedThisEpoch && !this.#peersAtFloor) {
      if (this.#state !== STATES.DEGRADED) this.#enterDegraded();
      return;
    }

    // DEGRADED leaves only by re-attaining the floor - a new sync epoch.
    if (this.#state === STATES.DEGRADED) {
      if (!this.#peersAtFloor) return;
      this.#setState(STATES.RESYNCING);
      this.#floorAttainedThisEpoch = true;
      log.info('AppSyncOrchestrator - Peers recovered, resyncing');
    }

    // READY holds only while its levels hold.
    if (this.#state === STATES.READY) {
      if (!this.#canSendMessages) {
        this.#setState(STATES.SYNCING);
        log.warn('AppSyncOrchestrator - Readiness lost (message capability), pausing spawner');
      }
      return;
    }

    await this.#tryPromoteReady();
  }

  async #tryPromoteReady() {
    if (this.#state !== STATES.SYNCING && this.#state !== STATES.RESYNCING) return;

    const blockTimerExpired = this.#isBlockTimerExpired();
    // The timer is the other input to the rule: once it has expired this node
    // answers from what it has rather than refusing forever.
    this.#publishStateSyncAuthority();
    if (!this.#hashSyncComplete && !blockTimerExpired) return;
    // The permanent manifest register must converge before the spawner starts a slot app
    // (parallel to the hash-sync gate); the block timer is the same backstop.
    if (!this.#manifestSyncComplete && !blockTimerExpired) return;

    if (!this.#isStateSyncReady()) return;

    if (!this.#canSendMessages) return;

    this.#setState(STATES.READY);
    // First steady-state refresh one period out — boot/recovery just reconciled, so there is
    // nothing to re-check immediately.
    this.#nextManifestRefreshHeight = this.#lastBlockHeight + MANIFEST_REFRESH_BLOCKS;
    this.#nextIngressRefreshHeight = this.#lastBlockHeight + INGRESS_REFRESH_BLOCKS;
    log.info('AppSyncOrchestrator - All readiness conditions met');
  }

  // Steady-state anti-entropy for the permanent content-manifest register. Change-only
  // gossip misses a node cut off by a partial partition (one that stays above the degrade
  // floor, so it never resyncs), and the boot/recovery reconcile only fires on (re)join —
  // so a READY node can silently serve stale content indefinitely. A low-frequency pull
  // against a few random peers bounds that to one refresh period: reconcile the register
  // (fetch any newer manifest), then catch up the running containers whose register advanced.
  async #checkManifestRefresh(blockHeight) {
    if (this.#state !== STATES.READY) return;
    if (!this.#canSendMessages) return;
    if (this.#manifestRefreshInProgress) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    if (blockHeight < this.#nextManifestRefreshHeight) return;
    this.#nextManifestRefreshHeight = blockHeight + MANIFEST_REFRESH_BLOCKS;

    // The refresh's own (token) uptime floor, NOT the boot sync's anti-flap gate —
    // see MANIFEST_REFRESH_MIN_PEER_UPTIME_SECONDS.
    const eligible = this.#getEligibleSyncPeers(MANIFEST_REFRESH_MIN_PEER_UPTIME_SECONDS);
    if (eligible.length === 0) return;
    const sample = this.#samplePeers(eligible, MANIFEST_REFRESH_PEERS);

    this.#manifestRefreshInProgress = true;
    try {
      const result = await contentManifestSyncService.reconcile(sample);
      if (result.fetched > 0) {
        log.info(`AppSyncOrchestrator - Manifest refresh pulled ${result.fetched} update(s) from ${result.peers} peer(s)`);
      }
      await this.#catchUpRunningContent();
    } catch (error) {
      log.error(`AppSyncOrchestrator - Manifest refresh failed: ${error.message}`);
    } finally {
      this.#manifestRefreshInProgress = false;
    }
  }

  // Steady-state ingress-attestation anti-entropy on its own slower cadence — a permanent
  // off-chain set like the manifest, best-effort and never readiness-gating.
  async #checkIngressRefresh(blockHeight) {
    if (this.#state !== STATES.READY) return;
    if (!this.#canSendMessages) return;
    if (this.#ingressRefreshInProgress) return;
    if (!capabilities.isUp(STORE_CAPABILITY)) return;
    if (blockHeight < this.#nextIngressRefreshHeight) return;
    this.#nextIngressRefreshHeight = blockHeight + INGRESS_REFRESH_BLOCKS;

    const eligible = this.#getEligibleSyncPeers(MANIFEST_REFRESH_MIN_PEER_UPTIME_SECONDS);
    if (eligible.length === 0) return;
    const sample = this.#samplePeers(eligible, MANIFEST_REFRESH_PEERS);

    this.#ingressRefreshInProgress = true;
    try {
      const result = await ingressAttestationSyncService.reconcile(sample);
      if (result.fetched > 0) {
        log.info(`AppSyncOrchestrator - Ingress attestation refresh pulled ${result.fetched} record(s) from ${result.peers} peer(s)`);
      }
    } catch (error) {
      log.error(`AppSyncOrchestrator - Ingress attestation refresh failed: ${error.message}`);
    } finally {
      this.#ingressRefreshInProgress = false;
    }
  }

  // A small random subset: steady-state convergence needs only a few peers (any few will
  // almost surely carry an update the rest of the network already has), and random spreads
  // the tiny load rather than always hitting the same peers.
  #samplePeers(peers, n) {
    if (peers.length <= n) return peers;
    const pool = [...peers];
    const picked = [];
    for (let i = 0; i < n; i += 1) {
      const idx = Math.floor(Math.random() * pool.length);
      picked.push(pool.splice(idx, 1)[0]);
    }
    return picked;
  }

  onMessageCapabilityChange(capable) {
    const prev = this.#canSendMessages;
    this.#canSendMessages = capable;
    if (prev === capable) return;
    // READY needs the capability, so either edge can change the state.
    this.#own(this.#evaluate());
    if (capable) {
      log.info('AppSyncOrchestrator - Message capability gained');
      // Re-run whatever is still incomplete (hash and/or manifest), not just when
      // hash is unfinished: on a peers-first recovery the RESYNCING pass completes
      // the hash sync but leaves the manifest un-reconciled, and keying the retry on
      // #hashSyncComplete alone would skip it forever.
      this.#own(this.#advanceSync());
      // Reconnect credits stashed while incapable are spent now - the heal's
      // reconnection wave lands while the healed side's chain is still
      // catching up, before capability returns.
      this.#drainReconnectPulls().catch((error) => {
        log.error(`AppSyncOrchestrator - reconnect pull drain failed: ${error.message}`);
      });
    } else {
      log.info('AppSyncOrchestrator - Message capability lost');
    }
  }

  async #startAppRunningBroadcast() {
    if (this.#broadcastStarted) return;
    this.#broadcastStarted = true;
    log.info('AppSyncOrchestrator - App running broadcast started');
    await capabilities.whenUp('bootReconcileDecided');
    // startBroadcasting, not one bare broadcast: it sets peerNotification's
    // `broadcasting` flag, which is what arms the recurring cycle and what the
    // message-capability-regained handler checks before re-triggering.
    peerNotification.startBroadcasting();
  }

  get bootContext() {
    return this.#bootContext;
  }

  set bootContext(ctx) {
    this.#bootContext = ctx;
  }

  static async readBootContext() {
    try {
      const heartbeat = await nodeStartupRepository.getHeartbeat();

      let currentBootId = null;
      try {
        const bootIdPath = config.get('system.bootIdPath');
        currentBootId = (await fs.readFile(bootIdPath, 'utf8')).trim();
      } catch (err) {
        log.warn(`Failed to read boot_id: ${err.message}, assuming machine rebooted`);
      }

      const machineRebooted = !currentBootId || !heartbeat || heartbeat.machineBootId !== currentBootId;
      const downtimeMs = heartbeat ? Date.now() - heartbeat.lastAlive : Infinity;
      const cleanShutdown = heartbeat?.shutdownReason === 'sigterm';

      // lastAlive is the drop: the stopped process stamped it as it closed its
      // connections, or its last tick if it crashed. This process writes its
      // own heartbeat from start, so a check made later in the boot measures
      // from here, never from the collection.
      const ctx = {
        machineRebooted,
        downtimeMs,
        lastAlive: heartbeat ? heartbeat.lastAlive : null,
        cleanShutdown,
        currentBootId,
        firstBoot: !heartbeat,
      };

      log.info(`Boot context: machineRebooted=${machineRebooted} downtime=${Math.round(downtimeMs / 1000)}s cleanShutdown=${cleanShutdown} firstBoot=${!heartbeat}`);
      return ctx;
    } catch (error) {
      // Unread is neither a first boot nor a long absence: how long the node was down is
      // unknown, so whether its locations expired is decided app by app.
      log.error(`Failed to read boot context: ${error.message}`);
      return {
        unreadable: true, machineRebooted: true, downtimeMs: null, lastAlive: null, cleanShutdown: false, currentBootId: null, firstBoot: false,
      };
    }
  }

  #startHeartbeat() {
    // The reason the previous process stopped is its own: cleared by the first heartbeat
    // that lands, so a crash of this one never reads as that stop.
    let shutdownReasonCleared = false;
    const writeHeartbeat = async () => {
      try {
        await nodeStartupRepository.writeHeartbeat({
          lastAlive: Date.now(),
          machineBootId: this.#bootContext?.currentBootId,
          clearShutdownReason: !shutdownReasonCleared,
        });
        shutdownReasonCleared = true;
      } catch (error) {
        log.error(`Heartbeat write failed: ${error.message}`);
      }
    };
    writeHeartbeat();
    this.#heartbeatInterval = setInterval(writeHeartbeat, config.get('system.heartbeatIntervalMs'));
  }

  /**
   * Records why this process is stopping, for the next boot to read. Made on the
   * quick client, so a stalled database holds the shutdown for at most
   * config.database.quickCallTimeoutMs.
   * @param {string} reason
   * @returns {Promise<void>}
   */
  static async writeShutdownReason(reason) {
    try {
      await nodeStartupRepository.setShutdownReason(reason);
    } catch (error) {
      log.error(`Failed to write shutdown reason: ${error.message}`);
    }
  }

  async stop() {
    this.#started = false;
    if (running === this) running = null;
    // A stopped orchestrator is not authoritative about anything. Left true, a
    // node mid-shutdown goes on answering surveys from a view it is no longer
    // maintaining.
    capabilities.claim('appStateSynced', 'appSyncOrchestrator').lower('orchestrator stopped');
    globalState.appStateSyncDeadlinePassed = false;
    if (this.#heartbeatInterval) {
      clearInterval(this.#heartbeatInterval);
      this.#heartbeatInterval = null;
    }
    if (this.#ephemeralSyncHandler) {
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_COMPLETE, this.#ephemeralSyncHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_REFUSED, this.#ephemeralRefusedHandler);
      appSyncEvents.removeListener(EVENTS.PEER_STATE_SYNC_READY, this.#peerStateSyncReadyHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_UNVERIFIED, this.#ephemeralUnverifiedHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_UNSTORED, this.#ephemeralUnstoredHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, this.#ephemeralWriteFailedHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_PROGRESS, this.#ephemeralProgressHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_BUSY, this.#ephemeralBusyHandler);
    }
    if (this.#hashUnresolvedHandler) {
      appSyncEvents.removeListener(EVENTS.HASH_UNRESOLVED, this.#hashUnresolvedHandler);
    }
    if (this.#hashCheckRequestedHandler) {
      appSyncEvents.removeListener(EVENTS.HASH_CHECK_REQUESTED, this.#hashCheckRequestedHandler);
    }
    if (this.#blockReceivedHandler) {
      this.#blockEmitter.removeListener('blocksProcessed', this.#blockReceivedHandler);
      if (this.#offMongoUp) this.#offMongoUp();
      this.#offMongoUp = null;
      if (this.#offExplorerSynced) this.#offExplorerSynced();
      this.#offExplorerSynced = null;
      if (this.#offStoreUp) this.#offStoreUp();
      this.#offStoreUp = null;
    }
    if (this.#peerThresholdHandler) {
      this.#offPeerEvent('peerThresholdReached', this.#peerThresholdHandler);
    }
    if (this.#peersBelowHandler) {
      this.#offPeerEvent('peersBelowThreshold', this.#peersBelowHandler);
    }
    if (this.#peerDisconnectedHandler) {
      this.#offPeerEvent('peerDisconnected', this.#peerDisconnectedHandler);
    }
    if (this.#peerConnectedHandler) {
      this.#offPeerEvent('peerConnected', this.#peerConnectedHandler);
    }
    if (this.#syncPeersAvailableHandler) {
      this.#offPeerEvent('syncPeersAvailable', this.#syncPeersAvailableHandler);
    }
    if (this.#peerReestablishedHandler) {
      this.#offPeerEvent('peerReestablished', this.#peerReestablishedHandler);
    }
    this.#requests.discardAll();
    if (this.#syncTimeout) {
      clearTimeout(this.#syncTimeout);
      this.#syncTimeout = null;
    }
    await peerNotification.stopBroadcasting();
    this.#broadcastStarted = null;
    if (this.#hashSyncRetryTimer) {
      clearTimeout(this.#hashSyncRetryTimer);
      this.#hashSyncRetryTimer = null;
    }
  }
}

fluxEventBus.snapshot('orchestrator', () => ({ state: globalState.appSyncState, attempt: running?.syncAttempt() ?? null }));

module.exports = { AppSyncOrchestrator, STATES };
