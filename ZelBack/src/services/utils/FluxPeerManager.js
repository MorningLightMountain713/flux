'use strict';

const WebSocket = require('ws');
const { EventEmitter } = require('events');
const config = require('config');
const log = require('../../lib/log');
const { callerAddress } = require('./apiSocket');
const serviceHelper = require('../serviceHelper');
const { FluxPeerSocket, CLOSE_CODES, PEER_SOURCE, DIRECTION, FLUX_VERSION } = require('./FluxPeerSocket');
const { compareSocketAddresses } = require('./socketAddressUtils');
const peerCodec = require('./peerCodec');
const fluxEventBus = require('./fluxEventBus');
const capabilities = require('./capabilities');
const { appSyncEvents, EVENTS } = require('./appSyncEvents');

const UNSTABLE_DISCONNECT_THRESHOLD = 5;
const UNSTABLE_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const HISTORY_BUFFER_SIZE = 1000;
const PEER_EXCHANGE_MAX_PEERS = 60;
const PEER_TOPOLOGY_MAX_REPORTERS = 100;
const PEER_UPDATE_DEBOUNCE_MS = 2000;
const allowedPortsSet = new Set(config.get('server.allowedPorts'));

function isValidPeerKey(key) {
  if (typeof key !== 'string') return false;
  const colon = key.lastIndexOf(':');
  if (colon === -1) return false;
  if (!allowedPortsSet.has(+key.substring(colon + 1))) return false;
  return !serviceHelper.isNonRoutableAddress(key.substring(0, colon));
}

// Reverse lookup: code number → enum name
const CLOSE_CODE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(CLOSE_CODES).map(([name, code]) => [code, name])),
);

// Only for peers whose build cannot refuse a sync request. Deleted with the
// last of them, along with the branch in getEligibleSyncPeers.
const LEGACY_MIN_PEER_UPTIME_SECONDS = config.get('fluxapps.appSyncMinPeerUptime');

// Inbound ephemeral acceptance bounds. An ephemeral connection is transient
// by contract — the dialer closes it after one exchange — so nothing else
// polices these sockets: without a count cap a burst of dialers exhausts
// descriptors, and without a lifetime a dialer that vanished mid-exchange
// (a partition is exactly when verdicts fly) leaks its socket forever.
const INBOUND_EPHEMERAL_MAX_TOTAL = 32;
const INBOUND_EPHEMERAL_MAX_PER_IP = 4;
const INBOUND_EPHEMERAL_LIFETIME_MS = 120_000;

class FluxPeerManager extends EventEmitter {
  // Keyed by CONNECTION, not by ip:port. A peer that reconnects keeps its
  // ip:port while becoming a different connection, so a response arriving on the
  // new one would otherwise answer a request written into the old one - and the
  // node would count a stale view as this round's completion.
  static CONNECTION_BACKOFF_MS = config.get('fluxapps.connectionBackoffMs');

  /** @type {Map<string, FluxPeerSocket>} */
  #peers = new Map();
  /** @type {Map<string, FluxPeerSocket>} */
  #ephemeralPeers = new Map();
  /** Uniquifies ephemeral map keys: both ends of a pair push to each other
   *  at once (reciprocal duties make that the common case), and a plain
   *  ip:port key would let the two entries clobber each other. */
  #ephemeralSeq = 0;
  /** @type {Set<string>} */
  #inboundKeys = new Set();
  /** @type {Set<string>} */
  #outboundKeys = new Set();
  /** @type {Map<string, {disconnects: number, firstDisconnect: number}>} */
  #unstableNodes = new Map();

  /** Fleet size, or the source it is read from once one is set. */
  #numberOfFluxNodes = 0;

  #fleetSizeSource = null;
  /**
   * When each lost peer key was removed. Feeds the peerReestablished event: a
   * re-established connection is the one observable trigger that this node may
   * have missed one-shot broadcasts while the link was down (fluxModels
   * formal/record-convergence — mechanism B).
   * @type {Map<string, number>}
   */
  #lastLostAt = new Map();
  /** @type {Map<string, number>} "outbound:192.168" → count */
  #ipGroupCounts = new Map();
  /** @type {Map<string, number>} "outbound:10.0.0.1" → count */
  #uniqueIps = new Map();
  /** @type {Map<string, {attempts: number, lastAttempt: number}>} */
  #failedConnections = new Map();
  /** @type {Map<string, Function>} per peer key, the reconnect dial awaiting that peer's verdict: called to abandon it */
  #awaitingVerdict = new Map();

  /**
   * The stop code once the stop has begun, null before. A stopping process
   * adds no peering: a newcomer — a dial that completes after the held
   * connections were closed, an upgrade that arrives during the flush — is
   * closed with the same code, so no juror sees this stop end in an
   * unannounced drop on a socket it held for a moment. Never cleared: the
   * process exits.
   * @type {number|null}
   */
  #stopCode = null;

  #stopRefusalLogged = false;

  /**
   * Inbound sockets admitted at the upgrade and not yet decided: awaiting a
   * deferred refusal (over capacity, a duplicate) or a liveness verdict on
   * the connection they would replace. The far end holds each of them as a
   * peer until the answer lands, so the stop closes them with its code too.
   * @type {Map<WebSocket, NodeJS.Timeout|null>}
   */
  #undecided = new Map();

  /**
   * Peering inbounds open at the socket and still at the inbound gate, by peer key.
   * @type {Map<string, number>}
   */
  #atGate = new Map();

  /**
   * Outbound peers the far end closed as a duplicate while its own connection to
   * this node was at the gate, by key. Each stays counted until that gate answers.
   * @type {Map<string, FluxPeerSocket>}
   */
  #heldForGate = new Map();

  /** The node-down plane's peering gate, installed at its start; see setInboundGate. */
  #inboundGate = null;

  /** subjects refused with their rows handed over, for the once-per-run line */
  #refusedTold = new Set();

  /** Inbound ephemerals refused at the caps since start, and when that was last logged. */
  #ephemeralRefusals = 0;

  #ephemeralRefusalLoggedAt = 0;
  /** @type {Set<string>} keys of outbound connections currently being established */
  #pendingConnections = new Set();
  /**
   * Connections whose Arcane link handshake has not settled, by key. Not peers
   * yet: not counted, not broadcast to, no peerConnected. Each is still the
   * connection to its key for every duplicate decision.
   * @type {Map<string, FluxPeerSocket>}
   */
  #handshaking = new Map();
  /**
   * The deadline each handshaking connection joins at if its link has not settled.
   * @type {Map<FluxPeerSocket, NodeJS.Timeout>}
   */
  #handshakeDeadlines = new Map();
  #pendingEphemerals = new Set();
  /** @type {Map<string, number>} reconnect count per peer key, persists across connection cycles */
  #reconnectCounts = new Map();
  /** @type {number} peer count threshold for app sync readiness */
  #syncPeerThreshold;
  /** @type {number} peer count threshold for degraded state */
  #syncDegradedThreshold;
  /** @type {boolean} true when peer count is above syncPeerThreshold */
  #aboveThreshold;
  /**
   * Whether THIS NODE is the reason the peer set is emptying.
   *
   * disconnectAll() drops every peer when confirmation is lost, which crosses
   * the degraded threshold exactly as a network failure does and is not one.
   * The distinction cannot be inferred from acceptingConnections, which is also
   * false before the node has ever been confirmed; it has to be stated. Read by
   * the fall edge below, so a consumer counting peer-set collapses does not
   * count this node's own teardown as one.
   */
  #deliberateTeardown = false;

  /** @type {((peerKey: string) => ('self'|'peer'|null))|null} the pair owner rule (setPairOwner) */
  #pairOwner = null;

  /** @type {boolean} true while at least one peer can actually serve a sync */
  #syncPeersAvailable = false;
  /** @type {Map<string, Set<string>>} reporter key → their peer keys */
  #peerTopology = new Map();
  /** @type {Array<function>} topology change listeners */
  #peerExchangeListeners = [];
  /** @type {{ outbound: Set<string>, inbound: Set<string> }} peers added since last update */
  #pendingAdds = { outbound: new Set(), inbound: new Set() };
  /** @type {Set<string>} peers removed since last peerUpdate broadcast */
  #pendingRemoves = new Set();

  /**
   * Whether an arriving app-state sync response is still wanted, asked of
   * whoever owns the outstanding requests.
   *
   * A function rather than a set of keys kept here. The orchestrator issues
   * the requests and holds their deadlines, so it is the only thing that knows
   * whether one is still open; a copy of that here would be a second record of
   * the same fact, maintained by different code and cleared by a different
   * rule. Registered by serviceManager once the orchestrator exists.
   * @type {((peerSocket: FluxPeerSocket) => boolean)|null}
   */
  syncResponseWanted = null;

  syncArrivalWanted = null;

  #ownSocketAddress = null;
  /** @type {ReturnType<typeof setTimeout>|null} debounce timer */
  #peerUpdateTimer = null;
  /** @type {Array<object>} Circular buffer of peer lifecycle events */
  #history = new Array(HISTORY_BUFFER_SIZE); // HISTORY_BUFFER_SIZE
  /** @type {number} Next write position in the ring buffer */
  #historyIndex = 0;
  /** @type {number} Total events recorded (used to know if buffer has wrapped) */
  #historyCount = 0;

  constructor() {
    super();

    this.#syncPeerThreshold = config.get('fluxapps.appSyncPeerThreshold');
    this.#syncDegradedThreshold = config.get('fluxapps.appSyncDegradedThreshold');
    // A threshold of zero asks for no peers, so it holds before the first.
    this.#aboveThreshold = this.#syncPeerThreshold === 0;
    if (this.#aboveThreshold) {
      capabilities.claim('peersAboveFloor', 'FluxPeerManager').raise('no peers asked for, threshold 0');
    }

    /**
     * Hash message handlers — set by fluxCommunication.js to break circular dependency.
     * @type {{ handleHashPresent: function, handleHashRequest: function }|null}
     */
    this.hashHandlers = null;

    /**
     * Network health monitor — set by fluxCommunication.js to break circular dependency.
     * @type {import('./NetworkHealthMonitor').NetworkHealthMonitor|null}
     */
    this.networkHealthMonitor = null;

    /**
     * Message dispatch callback — set by fluxCommunication.js to break circular dependency.
     * @type {function(object, FluxPeerSocket)|null}
     */
    this.messageDispatcher = null;

    /**
     * Sync response dispatch callback — set by fluxCommunication.js.
     * Routes sync response messages directly, bypassing the gossip pipeline.
     * @type {function(object, FluxPeerSocket)|null}
     */
    this.syncResponseDispatcher = null;

    /**
     * Link message dispatch callback - set by fluxCommunication.js. Takes the
     * admission protocol's messages, which arrive only in a frame carrying a
     * valid link MAC.
     * @type {function(object, FluxPeerSocket)|null}
     */
    this.linkMessageDispatcher = null;
    // Whether a link handshake frame verifies, and who takes one that did.
    this.handshakeFrameVerifier = null;
    this.handshakeFrameDispatcher = null;

    /**
     * Starts a connection's Arcane link handshake - set by fluxCommunication.js.
     * Answers a promise that settles when the link authenticates or fails, or
     * null when no handshake applies and the connection joins at once.
     * @type {function(FluxPeerSocket): (Promise<void>|null)|null}
     */
    this.linkHandshake = null;

    this.acceptingConnections = false;
  }

  /**
   * Number of flux nodes in the network. Read live from the source when one is
   * set, so the connection caps follow the list rather than a copy of it.
   * @type {number}
   */
  get numberOfFluxNodes() {
    return this.#fleetSizeSource ? this.#fleetSizeSource() : this.#numberOfFluxNodes;
  }

  set numberOfFluxNodes(value) {
    this.#numberOfFluxNodes = value;
  }

  /**
   * @param {() => number} source answers the current fleet size
   */
  setFleetSizeSource(source) {
    this.#fleetSizeSource = source;
  }

  /**
   * Resolves true as soon as this node holds a peer, false once `timeoutMs`
   * passes with none held.
   * @param {number} timeoutMs
   * @returns {Promise<boolean>}
   */
  waitForPeers(timeoutMs) {
    if (this.#peers.size > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer = null;
      const onAdded = () => {
        clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        this.off('peer:added', onAdded);
        resolve(false);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.once('peer:added', onAdded);
    });
  }

  // --- Core CRUD ---

  /**
   * Add a peer connection.
   * @param {WebSocket} ws
   * @param {string} ip
   * @param {string} port
   * @param {object} [options]
   * @param {string} [options.source] - PEER_SOURCE value
   * @param {string[]} [options.remoteCapabilities] - Capabilities advertised by remote
   * @param {number} [options.remoteClockOffsetMs] - Remote clock offset in ms
   * @param {boolean} [options.crossing] - The held connection is replaced as the
   *   losing half of a crossing pair: both are live, and this one is the pair's
   *   survivor
   * @returns {FluxPeerSocket|null} null once the stop has begun: the socket
   *   was closed with the stop code and nothing was added
   */
  add(ws, ip, port, options = {}) {
    const key = `${ip}:${String(port)}`;
    if (this.#stopCode !== null) {
      this.#refuseForStop(ws, key);
      return null;
    }
    const existing = this.#peers.get(key);
    if (existing) {
      log.warn(`Replacing existing ${existing.direction} peer ${key}`);
      // Detach old handlers so its onclose doesn't remove the new peer
      existing.detachHandlers();
      try { existing.ws.close(CLOSE_CODES.DUPLICATE_PEER, 'replaced'); } catch (_e) { /* noop */ }
      this.#removeTracking(existing);
      // A replacement IS a reconnection of the pair: the old socket may have
      // stalled long before this dial arrived, and nothing else records the
      // loss (remove() never ran for it). A crossing is not one: both halves
      // are live and the pair lost no link, so there is no gap to pull.
      if (!options.crossing) this.#stampLoss(existing);
      // A CONNECTION ENDED HERE, and it used to end in silence. The address
      // stays in the map and the count does not move, so nothing that watches
      // membership can see it - but a request written into that socket is as
      // dead as one whose peer went away, and the only thing that told anyone
      // was a sweep looking for connection ids that had changed underneath it.
      // A crossing says so: the peer is still connected, over this connection.
      this.emit('peerDisconnected', existing.key, existing.connectionId, { crossing: options.crossing === true });
    }
    const peer = new FluxPeerSocket(ws, ip, String(port), this);
    peer.source = options.source || PEER_SOURCE.INBOUND;
    if (Array.isArray(options.remoteCapabilities) && options.remoteCapabilities.length) {
      peer.remoteCapabilities = new Set(options.remoteCapabilities);
      log.info(`Peer ${peer.key} capabilities: ${options.remoteCapabilities.join(', ')}`);
    }
    if (typeof options.remoteClockOffsetMs === 'number' && !Number.isNaN(options.remoteClockOffsetMs)) {
      peer.remoteClockOffsetMs = options.remoteClockOffsetMs;
    }
    if (typeof options.remoteVersion === 'string' && options.remoteVersion) {
      peer.remoteVersion = options.remoteVersion;
    }
    if (typeof options.remoteFluxUptime === 'number' && !Number.isNaN(options.remoteFluxUptime)) {
      peer.remoteFluxUptime = options.remoteFluxUptime;
    }
    const handshaking = this.#handshaking.get(key);
    if (handshaking) this.#dropHandshaking(handshaking, CLOSE_CODES.DUPLICATE_PEER, 'replaced');

    // Between two Arcane nodes a connection joins once its link handshake has
    // settled, so nothing that acts on a peer joining sees a link whose trust is
    // not yet known. A failed or timed-out handshake joins it unauthenticated.
    const settled = this.linkHandshake?.(peer) ?? null;
    if (!settled) return this.#register(peer, Boolean(existing), options.source);
    peer.handshaking = true;
    this.#handshaking.set(key, peer);
    this.#handshakeDeadlines.set(peer, setTimeout(() => this.#settleHandshake(peer, Boolean(existing), options.source), config.get('fluxapps.linkHandshakeDeadlineMs')));
    settled.catch((error) => log.error(error)).finally(() => {
      this.#settleHandshake(peer, Boolean(existing), options.source);
    });
    return peer;
  }

  /**
   * A handshaking connection's link has settled, or its deadline passed: it joins.
   * @param {FluxPeerSocket} peer
   * @param {boolean} replaced Whether it replaced a connection to its key.
   * @param {string} [source]
   * @private
   */
  #settleHandshake(peer, replaced, source) {
    this.#clearHandshakeDeadline(peer);
    if (this.#handshaking.get(peer.key) !== peer) return;
    this.#handshaking.delete(peer.key);
    peer.handshaking = false;
    this.#register(peer, replaced, source);
    peer.flushQueuedFrames();
  }

  /**
   * @param {FluxPeerSocket} peer
   * @private
   */
  #clearHandshakeDeadline(peer) {
    clearTimeout(this.#handshakeDeadlines.get(peer));
    this.#handshakeDeadlines.delete(peer);
  }

  /**
   * Close a handshaking connection that never joined: nothing to untrack, no
   * event, no reconnect.
   * @param {FluxPeerSocket} peer
   * @param {number} code
   * @param {string} reason
   * @private
   */
  #dropHandshaking(peer, code, reason) {
    this.#clearHandshakeDeadline(peer);
    this.#handshaking.delete(peer.key);
    peer.detachHandlers();
    try { peer.ws.close(code, reason); } catch (_e) { /* noop */ }
  }

  /**
   * Inbound connections whose link handshake has not settled.
   * @returns {number}
   * @private
   */
  #handshakingInboundCount() {
    let count = 0;
    this.#handshaking.forEach((peer) => { if (peer.direction === DIRECTION.INBOUND) count += 1; });
    return count;
  }

  /**
   * A handshaking connection closed before it joined.
   * @param {FluxPeerSocket} peer
   */
  removeHandshaking(peer) {
    this.#clearHandshakeDeadline(peer);
    if (this.#handshaking.get(peer.key) === peer) this.#handshaking.delete(peer.key);
  }

  /**
   * The connection held to a key, joined or still handshaking - what every
   * duplicate decision weighs a new connection against.
   * @param {string} key
   * @returns {FluxPeerSocket|undefined}
   */
  connectionTo(key) {
    return this.#peers.get(key) ?? this.#handshaking.get(key);
  }

  /**
   * Join a connection to the peer set.
   * @param {FluxPeerSocket} peer
   * @param {boolean} replaced Whether it replaced a connection to its key.
   * @param {string} [source]
   * @returns {FluxPeerSocket}
   * @private
   */
  #register(peer, replaced, source) {
    const { key, ip, port } = peer;
    if (replaced || source === PEER_SOURCE.RECONNECT) {
      this.#reconnectCounts.set(key, (this.#reconnectCounts.get(key) || 0) + 1);
    }
    const { direction } = peer;
    this.#peers.set(peer.key, peer);
    if (direction === DIRECTION.INBOUND) {
      this.#inboundKeys.add(peer.key);
    } else {
      this.#outboundKeys.add(peer.key);
    }
    // Track IP group and unique IP for diversity checks
    const groupKey = `${direction}:${FluxPeerManager.getIpGroup(ip)}`;
    this.#ipGroupCounts.set(groupKey, (this.#ipGroupCounts.get(groupKey) || 0) + 1);
    const ipKey = `${direction}:${ip}`;
    this.#uniqueIps.set(ipKey, (this.#uniqueIps.get(ipKey) || 0) + 1);
    // Successful connection — clear from failed connections and pending
    this.#failedConnections.delete(peer.key);
    this.#pendingConnections.delete(peer.key);
    this.#recordEvent({
      event: 'connected',
      ip,
      port: String(port),
      direction,
      source: peer.source,
    });
    // Peer exchange: send our full list to new peer, notify others about the addition.
    // A peer that dialed this one as a reconnect takes this node's first frame on
    // the connection as its word that it kept the dial (#awaitReconnectVerdict):
    // this one when the connection joins at once, the link nonce when it
    // handshakes first.
    this.sendPeerExchange(peer);
    const dirSet = peer.direction === DIRECTION.OUTBOUND ? this.#pendingAdds.outbound : this.#pendingAdds.inbound;
    dirSet.add(peer.key);
    this.#pendingRemoves.delete(peer.key);
    this.#schedulePeerUpdate();
    if (this.networkHealthMonitor) this.networkHealthMonitor.recordConnect();
    // Direct emitter event: the bus below is harness observability only and
    // never fires on a real node.
    this.emit('peer:added', { ip, port: String(port), direction });
    fluxEventBus.publish('peers:added', { ip, port: String(port), direction, outbound: this.#outboundKeys.size, inbound: this.#inboundKeys.size, total: this.#peers.size });
    const lostAtMs = this.#lastLostAt.get(peer.key);
    if (lostAtMs !== undefined) {
      this.#lastLostAt.delete(peer.key);
      this.emit('peerReestablished', { key: peer.key, lostAtMs });
    }
    // Every connection, not just the one that crosses the threshold. The
    // threshold is a latched edge and is cleared only below the DEGRADED level,
    // so once it has fired it says nothing further about a pool that has since
    // lost a member. A listener that has to top a pool of peers back up needs
    // to hear about the peer that could fill it.
    //
    // Named for what it is. This fires for every connection established,
    // including one replacing a dead socket at an address already held - where
    // no peer was added and the count did not move. Its counterpart is
    // peerDisconnected, and both name the connection rather than the address,
    // because a request lives in a connection.
    //
    // BEFORE the threshold edge below, so a listener reacting to the edge sees a
    // set whose newest member has already been handled. The reverse order says
    // "your peer set is complete" while withholding the peer that completed it,
    // and a listener that starts work per connection then has one connection's
    // worth of it unstarted at the moment it is told the set is full.
    this.emit('peerConnected', peer.key, peer.connectionId);
    if (!this.#aboveThreshold && this.#peers.size >= this.#syncPeerThreshold) {
      this.#aboveThreshold = true;
      capabilities.claim('peersAboveFloor', 'FluxPeerManager').raise(`${this.#peers.size} peers, threshold ${this.#syncPeerThreshold}`);
      this.emit('peerThresholdReached', this.#peers.size);
      fluxEventBus.publish('peers:thresholdReached', { count: this.#peers.size, threshold: this.#syncPeerThreshold });
    }
    // Additive, not an alternative: peerConnected says a connection exists,
    // this says whether anything is ASKABLE. A peer is counted the moment it
    // connects but is not a candidate until it has reported its uptime.
    this.refreshSyncAvailability();
    return peer;
  }

  /**
   * Remove a peer by key. Single cleanup path.
   * @param {string} key - ip:port
   * @param {number} [closeCode] - WebSocket close code, used to decide reconnect behavior
   * @returns {FluxPeerSocket|null}
   */
  remove(key, closeCode) {
    const peer = this.#peers.get(key);
    if (!peer) return null;

    // The far end closes this dial as a duplicate because it holds the pair's
    // other connection, and that connection is open here, still at the inbound
    // gate: the peer is not lost. The entry stays counted until the gate
    // answers; the inbound replaces it there, or the gate's end removes it.
    if (closeCode === CLOSE_CODES.DUPLICATE_PEER && peer.direction === DIRECTION.OUTBOUND
      && this.#atGate.has(key)) {
      this.#heldForGate.set(key, peer);
      log.info(`Outgoing connection ${key} closed as a duplicate; held while the peer's own connection is at the inbound gate`);
      return null;
    }

    this.#removeTracking(peer);

    // Clean up peer exchange topology and notify others
    this.#peerTopology.delete(key);
    this.#pendingRemoves.add(key);
    this.#pendingAdds.outbound.delete(key);
    this.#pendingAdds.inbound.delete(key);
    this.#schedulePeerUpdate();

    // Track disconnect for unstable node detection and network health. A link
    // closed for not being an Arcane one says nothing about either.
    if (closeCode !== CLOSE_CODES.NOT_ARCANE_LINK) {
      this.trackDisconnect(peer.ip, peer.port);
      this.#stampLoss(peer);
      // A peer that closed us with a policy code — locked out, unconfirmed,
      // duplicate — or for its inbound cap refuses the next dial too: back
      // the target off so the duty is re-dialed on the ladder rather than on
      // every pass (a pass runs on every removal; a full peer closes every
      // accept within a second and an open-then-refuse records no failure),
      // and picked back up the moment the refusal lifts.
      if (peer.direction === 'outbound'
        && (!FluxPeerManager.shouldReconnect(closeCode) || closeCode === CLOSE_CODES.MAX_CONNECTIONS)) {
        this.recordFailedConnection(peer.ip, peer.port, { answered: true });
      }
      if (this.networkHealthMonitor) this.networkHealthMonitor.recordDisconnect(peer.connectedAt, closeCode);
    }
    if (peer.link?.authenticated) this.noteAuthenticatedLinkLost(key);

    const now = Date.now();
    this.#recordEvent({
      event: 'disconnected',
      ip: peer.ip,
      port: peer.port,
      direction: peer.direction,
      source: peer.source,
      closeCode: closeCode || null,
      closeCodeName: CLOSE_CODE_NAMES[closeCode] || null,
      duration: now - peer.connectedAt,
      latency: peer.latency,
      missedPongs: peer.missedPongs,
      messagesReceived: peer.messagesReceived,
      messagesSent: peer.messagesSent,
      bytesReceived: peer.bytesReceived,
      bytesSent: peer.bytesSent,
    });

    log.info(`Connection ${key} removed from peerManager (${peer.direction}, code: ${closeCode})`);
    // Direct emitter event: the bus below is harness observability only and
    // never fires on a real node.
    this.emit('peer:removed', {
      ip: peer.ip,
      port: peer.port,
      direction: peer.direction,
      closeCode: closeCode || null,
      stopStatement: peer.stopStatement ?? null,
    });
    fluxEventBus.publish('peers:removed', { ip: peer.ip, port: peer.port, direction: peer.direction, closeCode: closeCode || null, outbound: this.#outboundKeys.size, inbound: this.#inboundKeys.size, total: this.#peers.size });
    if (this.#aboveThreshold && this.#peers.size < this.#syncDegradedThreshold) {
      this.#aboveThreshold = false;
      capabilities.claim('peersAboveFloor', 'FluxPeerManager').lower(`${this.#peers.size} peers, below ${this.#syncDegradedThreshold}`);
      // WHY it fell, not only that it did. Every listener needs the edge - the
      // orchestrator's readiness budget has to reset whatever emptied the set -
      // but a listener judging the node's stability must not count a teardown
      // this node performed on itself.
      this.emit('peersBelowThreshold', this.#peers.size, { deliberate: this.#deliberateTeardown });
      fluxEventBus.publish('peers:belowThreshold', {
        count: this.#peers.size,
        threshold: this.#syncDegradedThreshold,
        deliberate: this.#deliberateTeardown,
      });
    }
    // The counterpart of peerConnected, announced after all cleanup (and after
    // any degraded transition, which resets the sync round and makes the loss
    // moot). A listener waiting on this peer for an answer now knows the answer
    // is never coming, which is a fact rather than something to be inferred
    // from a deadline passing.
    //
    // The connection, not just the address: a listener compares it against the
    // one it asked on, so a loss announced for a connection it has already
    // replaced cannot cancel the live request. That comparison is the
    // listener's, against its own record of what it asked - this manager once
    // made it here too, from a second copy of that record, and stayed silent
    // when the copy disagreed.
    this.emit('peerDisconnected', key, peer.connectionId);
    this.refreshSyncAvailability();
    return peer;
  }

  /**
   * Remove tracking data for a peer without triggering reconnect logic.
   * Used by both remove() and add() (when replacing an existing peer).
   * @param {FluxPeerSocket} peer
   * @private
   */
  #removeTracking(peer) {
    this.#peers.delete(peer.key);
    this.#inboundKeys.delete(peer.key);
    this.#outboundKeys.delete(peer.key);
    // A reconnect dial awaiting its verdict contests this connection, and goes with it.
    this.#awaitingVerdict.get(peer.key)?.(CLOSE_CODES.DEAD_CONNECTION, 'The connection it contested is gone');

    // Decrement IP group and unique IP tracking
    const groupKey = `${peer.direction}:${FluxPeerManager.getIpGroup(peer.ip)}`;
    const groupCount = (this.#ipGroupCounts.get(groupKey) || 1) - 1;
    if (groupCount <= 0) this.#ipGroupCounts.delete(groupKey);
    else this.#ipGroupCounts.set(groupKey, groupCount);
    const ipKey = `${peer.direction}:${peer.ip}`;
    const ipCount = (this.#uniqueIps.get(ipKey) || 1) - 1;
    if (ipCount <= 0) this.#uniqueIps.delete(ipKey);
    else this.#uniqueIps.set(ipKey, ipCount);
  }

  /**
   * Retire a peer this node has decided to drop.
   *
   * Membership of the peer map is this node's own account of who it peers with, so a
   * decision to drop a peer takes effect here rather than when the remote gets round to
   * answering. The close frame still goes out first, because the code it carries is what
   * tells the remote whether to reconnect; the socket then finishes closing, or not, on
   * its own time with nothing depending on it.
   *
   * The alternative - waiting for onclose - makes the count that drives the degraded
   * threshold a function of the remote's cooperation. A peer that never answers stays
   * counted until ws destroys the socket 30 seconds later, and neither route out of the
   * map can reach it in the meantime: onclose has not fired, and ping() skips a socket
   * that is not OPEN, so the missed-pong path cannot fire either.
   *
   * @param {string} key
   * @param {number} [closeCode]
   * @param {string} [reason]
   * @returns {FluxPeerSocket|null} the peer removed, or null if it was not held
   */
  evict(key, closeCode, reason) {
    const peer = this.#peers.get(key);
    if (!peer) return null;
    try { peer.close(closeCode, reason); } catch (_e) { /* noop */ }
    // After this the socket can neither deliver a frame nor call remove() a second time.
    peer.detachHandlers();
    return this.remove(key, closeCode);
  }

  disconnectAll() {
    this.acceptingConnections = false;
    const count = this.#evictAll(CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');
    log.info(`Disconnected all ${count} peers, no longer accepting connections`);
  }

  /**
   * Drop every connection and go on accepting new ones: the teardown for a node
   * whose public address moved. Every connection it holds was made to its old
   * address and carries nothing now, but each would otherwise stay counted until
   * its pings go unanswered. Emptying the set also re-arms peerThresholdReached,
   * so the edge next fires on peers that reached this node where it is now.
   * @returns {number} how many peers were dropped
   */
  dropAllConnections() {
    const count = this.#evictAll(CLOSE_CODES.DEAD_CONNECTION, 'address moved');
    log.info(`Dropped all ${count} peers, still accepting connections`);
    return count;
  }

  /**
   * Drops the peers this node dialled, so they re-dial it and learn its new port. Inbound peers
   * reached a port that is still served.
   * @returns {number} how many peers were dropped
   */
  dropOutboundConnections() {
    const keys = [...this.#outboundKeys];
    keys.forEach((key) => this.evict(key, CLOSE_CODES.DEAD_CONNECTION, 'port moved'));
    log.info(`Dropped ${keys.length} dialled peers after a port move`);
    return keys.length;
  }

  /**
   * Evict every peer, and abandon every dial awaiting a verdict, with one close
   * code, as a teardown this node made itself.
   * @param {number} closeCode
   * @param {string} reason
   * @returns {number} how many peers were evicted
   */
  #evictAll(closeCode, reason) {
    const count = this.#peers.size;
    // Held across the whole loop, because the fall edge fires from inside it -
    // on whichever eviction takes the count below the degraded threshold - and
    // a flag set only around that one eviction would have to know which it is.
    this.#deliberateTeardown = true;
    try {
      // First, so a waiting dial is told why: an eviction would close it as
      // contesting a connection that is gone.
      for (const abandon of [...this.#awaitingVerdict.values()]) {
        abandon(closeCode, reason);
      }
      // Snapshot the keys: evict() deletes from the map being walked.
      for (const key of [...this.#peers.keys()]) {
        this.evict(key, closeCode, reason);
      }
    } finally {
      this.#deliberateTeardown = false;
    }
    return count;
  }

  allowConnections() {
    this.acceptingConnections = true;
    log.info('Now accepting peer connections');
    fluxEventBus.publish('peers:accepting', {});
  }

  /**
   * Add an ephemeral peer. Used for short-lived connections that request
   * specific data and disconnect. Not included in broadcasts, peer exchange,
   * connection limits, or reconnection logic.
   * @param {WebSocket} ws
   * @param {string} ip
   * @param {string} port
   * @param {object} [options]
   * @returns {FluxPeerSocket}
   */
  addEphemeral(ws, ip, port, options = {}) {
    const peer = new FluxPeerSocket(ws, ip, String(port), this);
    peer.source = PEER_SOURCE.EPHEMERAL;
    if (Array.isArray(options.remoteCapabilities) && options.remoteCapabilities.length) {
      peer.remoteCapabilities = new Set(options.remoteCapabilities);
    }
    if (typeof options.remoteClockOffsetMs === 'number' && !Number.isNaN(options.remoteClockOffsetMs)) {
      peer.remoteClockOffsetMs = options.remoteClockOffsetMs;
    }
    this.#ephemeralSeq += 1;
    peer.ephemeralKey = `${peer.key}#e${this.#ephemeralSeq}`;
    this.#ephemeralPeers.set(peer.ephemeralKey, peer);
    this.#pendingEphemerals.delete(peer.key);
    log.info(`Ephemeral connection ${options.inbound ? 'from' : 'to'} ${peer.key} ${options.inbound ? 'accepted' : 'established'}`);
    return peer;
  }

  /**
   * Remove an ephemeral peer. No reconnection, no tracking, no threshold events.
   * @param {string} key ephemeralKey, or a plain ip:port (first match wins)
   * @returns {FluxPeerSocket|null}
   */
  removeEphemeral(key) {
    let mapKey = key;
    let peer = this.#ephemeralPeers.get(key);
    if (!peer) {
      for (const [candidateKey, candidate] of this.#ephemeralPeers) {
        if (candidate.key === key) {
          mapKey = candidateKey;
          peer = candidate;
          break;
        }
      }
    }
    if (!peer) return null;
    this.#ephemeralPeers.delete(mapKey);
    if (peer.lifetimeTimer) clearTimeout(peer.lifetimeTimer);
    log.info(`Ephemeral connection ${peer.key} removed`);
    return peer;
  }

  /**
   * Accept an inbound ephemeral connection — the receiving half of
   * openEphemeralConnection. The dialer declared itself transient
   * (X-Flux-Ephemeral), so this connection is not a peering bid: it never
   * competes with a held pair for the ip:port key, never registers as a
   * peer, and never moves any peer count a gate reads. Without this path,
   * a message pushed over an ephemeral connection to an already-held peer
   * is closed as a duplicate with no reader ever attached — dropped
   * unread, unlogged at both ends.
   * @param {WebSocket} ws
   * @param {string} ip
   * @param {string} port
   * @param {object} [metadata]
   * @returns {FluxPeerSocket|null}
   */
  addInboundEphemeral(ws, ip, port, metadata = {}) {
    let fromSameIp = 0;
    this.#ephemeralPeers.forEach((peer) => {
      if (peer.ip === ip) fromSameIp += 1;
    });
    if (this.#ephemeralPeers.size >= INBOUND_EPHEMERAL_MAX_TOTAL
      || fromSameIp >= INBOUND_EPHEMERAL_MAX_PER_IP) {
      this.#noteEphemeralRefusal(ip, fromSameIp);
      try {
        ws.close(CLOSE_CODES.MAX_CONNECTIONS, 'ephemeral capacity reached');
      } catch (error) {
        log.error(error);
      }
      return null;
    }
    const peer = this.addEphemeral(ws, ip, port, { ...metadata, inbound: true });
    peer.lifetimeTimer = setTimeout(() => {
      try {
        peer.close(CLOSE_CODES.EPHEMERAL_DONE, 'ephemeral lifetime over');
      } catch (error) { /* already gone */ }
    }, INBOUND_EPHEMERAL_LIFETIME_MS);
    return peer;
  }

  /**
   * A refusal at the ephemeral caps is counted, published, and logged at
   * most once a minute — the caps exist for bursts, and a burst must not
   * become a log flood. The count is what says whether 32 / 4 / 120 s is
   * tight in production; nothing observed it beyond sixteen-node fleets.
   */
  #noteEphemeralRefusal(ip, fromSameIp) {
    this.#ephemeralRefusals += 1;
    fluxEventBus.publish('peers:ephemeralRefused', {
      ip, fromSameIp, total: this.#ephemeralPeers.size, refusals: this.#ephemeralRefusals,
    });
    const now = Date.now();
    if (now - this.#ephemeralRefusalLoggedAt < 60_000) return;
    this.#ephemeralRefusalLoggedAt = now;
    log.warn(`Inbound ephemeral refused at capacity (${this.#ephemeralPeers.size} held, ${fromSameIp} from ${ip}); ${this.#ephemeralRefusals} refusals since start`);
  }

  /**
   * Settle a reconnect dial from a peer this node already holds on the peer's
   * own verdict on that dial.
   *
   * Called when an inbound duplicate arrives with the X-Flux-Reconnect header.
   * The peer dialed holding no connection to this node, and when its dial opens
   * it keeps it or closes it; a node keeping a connection sends a peer exchange
   * on it at once (add). Settled by the first of:
   * - a message on the new socket: the peer kept it, so it replaces the
   *   existing connection, which the peer does not hold;
   * - the new socket closing: the peer did not keep it, as when it holds the
   *   existing connection and the two are a crossing (resolveCrossing), and the
   *   existing one stays;
   * - the existing connection ending: the dial is closed with it, as what it
   *   contested is gone, and the peer dials again.
   * No clock decides it: a slow link or a stalled peer delays the verdict and
   * cannot change it. One dial per peer awaits its verdict: a newer reconnect
   * dial from the same peer closes the one before it.
   *
   * @param {FluxPeerSocket} existing - The current peer connection
   * @param {WebSocket} ws - The new inbound WebSocket
   * @param {string} ip
   * @param {string} port
   * @param {object} metadata - Peer metadata from upgrade headers
   * @private
   */
  #awaitReconnectVerdict(existing, ws, ip, port, metadata) {
    const { key } = existing;
    this.#awaitingVerdict.get(key)?.(CLOSE_CODES.DUPLICATE_PEER, 'Superseded by a newer reconnect');
    this.#undecided.set(ws, null);

    let abandon;
    let rejected;
    const settle = () => {
      ws.removeListener('close', rejected);
      ws.onmessage = null;
      this.#undecided.delete(ws);
      if (this.#awaitingVerdict.get(key) === abandon) this.#awaitingVerdict.delete(key);
    };

    abandon = (code, reason) => {
      settle();
      try { ws.close(code, reason); } catch (_e) { /* noop */ }
    };

    rejected = () => {
      settle();
      if (this.get(existing.key) === existing && existing.isAlive
        && existing.direction === DIRECTION.OUTBOUND) {
        this.#reportCrossing(existing, DIRECTION.OUTBOUND);
      }
      log.info(`Reconnect from ${existing.key}: the peer closed its new connection and kept the existing one`);
    };

    const kept = (evt) => {
      settle();
      log.info(`Reconnect from ${existing.key}: the peer kept its new connection, replacing the existing one`);
      const peer = this.add(ws, ip, port, { source: PEER_SOURCE.INBOUND, ...metadata });
      peer.ws.onmessage(evt);
    };

    this.#awaitingVerdict.set(key, abandon);
    ws.onmessage = kept;
    ws.once('close', rejected);
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this.#peers.has(key);
  }

  /**
   * @param {string} key
   * @returns {FluxPeerSocket|undefined}
   */
  get(key) {
    return this.#peers.get(key);
  }

  // --- Iteration ---

  * outboundValues() {
    for (const key of this.#outboundKeys) {
      const peer = this.#peers.get(key);
      if (peer) yield peer;
    }
  }

  /** The connections whose link handshake has not settled. */
  * handshakingValues() {
    yield* this.#handshaking.values();
  }

  * inboundValues() {
    for (const key of this.#inboundKeys) {
      const peer = this.#peers.get(key);
      if (peer) yield peer;
    }
  }

  * allValues() {
    yield* this.#peers.values();
  }

  // --- Counts ---

  // Level accessor for the latched peerThresholdReached edge: a subscriber that
  // attaches after the threshold was crossed never sees the event, so it must
  // be able to read the current state.
  //
  // A BOOLEAN, because that is the question every caller asks. A count that
  // reported the size above the threshold and 0 below it would mean "no peers"
  // and "eleven peers" with the same value, and a reader could not tell which.
  // Anything wanting the number calls getNumberOfPeers.
  isAboveThreshold() {
    return this.#aboveThreshold;
  }

  get outboundCount() {
    return this.#outboundKeys.size;
  }

  get inboundCount() {
    return this.#inboundKeys.size;
  }

  getNumberOfPeers() {
    return this.#peers.size;
  }

  /**
   * This node's own socket address, so it can be told apart from a peer.
   *
   * Set rather than derived here: this class is deliberately free of the
   * network helpers, and the address is known by the time peering starts.
   */
  setOwnSocketAddress(socketAddress) {
    this.#ownSocketAddress = socketAddress;
  }

  /**
   * This node's own socket address, as last learned.
   *
   * Answered from here rather than fetched, because this is where the fact
   * already lives: fluxNetworkHelper pushes every refresh in through
   * setOwnSocketAddress, from the one place the node learns what it is. The
   * alternative - asking benchmark - is an RPC with no cache behind it, and the
   * dial path needs this on every attempt.
   *
   * @returns {string|null} ip:port, or null while the node has not been told
   */
  getOwnSocketAddress() {
    return this.#ownSocketAddress;
  }

  /**
   * The owner of the one connection of a pair with this peer, by a rule both
   * ends compute alike: (peerKey) => 'self' | 'peer' | null, null when the rule
   * names no owner for the pair. Set by whoever holds the rule.
   * @param {((peerKey: string) => ('self'|'peer'|null))|null} rule
   */
  setPairOwner(rule) {
    this.#pairOwner = rule;
  }

  /**
   * Which connection a pair with this peer keeps, and why: the owner's, when
   * the pair owner rule names one; else the one dialed by the lower of the two
   * socket addresses. Both ends compute the same answer, so they agree whatever
   * order the connections established in at either end. The direction is null
   * while this node does not know its own address, or when the two cannot be
   * ordered; the connection already held then stays.
   * @param {string} peerKey The peer's ip:port.
   * @returns {{direction: string|null, why: string}}
   * @private
   */
  #survivorOf(peerKey) {
    const owner = this.#pairOwner ? this.#pairOwner(peerKey) : null;
    if (owner === 'self') return { direction: DIRECTION.OUTBOUND, why: 'dialed by its owner, this node' };
    if (owner === 'peer') return { direction: DIRECTION.INBOUND, why: 'dialed by its owner, the peer' };
    const order = compareSocketAddresses(this.#ownSocketAddress, peerKey);
    if (!order) return { direction: null, why: 'held, as this node does not know its own address' };
    return { direction: order < 0 ? DIRECTION.OUTBOUND : DIRECTION.INBOUND, why: 'dialed by the lower address' };
  }

  /**
   * Which of a crossing pair's two connections this node keeps (#survivorOf).
   * @param {string} peerKey The peer's ip:port.
   * @returns {string|null} DIRECTION.OUTBOUND, DIRECTION.INBOUND or null.
   */
  crossingSurvivor(peerKey) {
    return this.#survivorOf(peerKey).direction;
  }

  /**
   * Whether a connection just established to a peer this node already holds
   * replaces the held one. A held connection that is no longer alive is always
   * replaced. A live one is never replaced by another in the same direction.
   * Two live connections in opposite directions are a crossing, and the
   * survivor is crossingSurvivor's.
   * @param {object} existing The held peer.
   * @param {string} direction The newcomer's DIRECTION.
   * @returns {boolean}
   */
  newcomerReplaces(existing, direction) {
    if (!existing.isAlive) return true;
    if (existing.direction === direction) return false;
    return this.crossingSurvivor(existing.key) === direction;
  }

  /**
   * newcomerReplaces, for a connection just established to a peer this node
   * already holds, reporting the crossing when the two are live and opposite.
   * The one exception is an inbound reconnect dial the held outbound would
   * outlive: the held one may be dead, so the peer's verdict on its dial
   * reports it.
   * @param {object} existing The held peer.
   * @param {string} direction The newcomer's DIRECTION.
   * @returns {boolean} Whether the newcomer replaces the held peer.
   */
  resolveCrossing(existing, direction) {
    const replaces = this.newcomerReplaces(existing, direction);
    if (existing.isAlive && existing.direction !== direction) {
      this.#reportCrossing(existing, replaces ? direction : existing.direction);
    }
    return replaces;
  }

  /**
   * Log and count a crossing with the held peer, and which of its two
   * connections the pair keeps.
   * @param {object} existing The held peer.
   * @param {string} kept The DIRECTION of the connection kept.
   * @private
   */
  #reportCrossing(existing, kept) {
    const { why } = this.#survivorOf(existing.key);
    log.info(`Crossing connections with ${existing.key}: keeping the ${kept} one, ${why}`);
    fluxEventBus.count('peers:crossing', kept);
  }

  getPeerFluxUptime(key) {
    const peer = this.#peers.get(key);
    if (!peer || peer.remoteFluxUptime === null) return null;
    return peer.remoteFluxUptime + (Date.now() - peer.connectedAt) / 1000;
  }

  // Can this peer serve a sync request at all. Development's rule, expressed once:
  // it speaks the protocol, it is answering us, and - if it is an older build that
  // cannot refuse - it clears the legacy uptime bar. Factored out of
  // getEligibleSyncPeers so the availability edge below and selection ask the same
  // question; they must never drift apart.
  #isSyncCandidate(peer) {
    if (peer.missedPongs !== 0) return false;
    if (!peer.remoteCapabilities.has('appStateSync')) return false;
    // A peer that can refuse is asked whatever its uptime, because it answers the
    // question the uptime was standing in for.
    if (peer.remoteCapabilities.has('appStateSyncRefusal')) return true;
    const uptime = this.getPeerFluxUptime(peer.key);
    return uptime !== null && uptime >= LEGACY_MIN_PEER_UPTIME_SECONDS;
  }

  hasSyncCandidate() {
    for (const peer of this.#peers.values()) {
      if (this.#isSyncCandidate(peer)) return true;
    }
    return false;
  }

  // Announce the 0 -> at-least-one edge for peers that can serve a sync.
  //
  // A consumer needs a peer it can ASK, and peer count crossing a threshold is
  // not that: a freshly reconnected peer is counted immediately but is not a
  // candidate until it has reported its uptime, and pingAll() takes every peer
  // out of candidacy at once until its pong returns. A sync round landing in
  // either window contacts nobody, and peerThresholdReached is latched, so it
  // does not fire again to retry. This edge is the signal that gap needs.
  refreshSyncAvailability() {
    const available = this.hasSyncCandidate();
    if (available === this.#syncPeersAvailable) return;
    this.#syncPeersAvailable = available;
    if (available) this.emit('syncPeersAvailable');
  }

  /**
   * Peers worth asking for app state.
   *
   * A peer that can refuse is asked whatever its uptime, because it answers the
   * question the uptime was standing in for. The bar was 7500 seconds and the
   * block fallback is 125 minutes, which is the same 7500 seconds, so it only
   * ever admitted peers that had already become authoritative by the slow road
   * - and it was self-reported, read from a header the peer sets on its own
   * upgrade response, so it excluded honest young nodes and no dishonest one.
   *
   * A peer that CANNOT refuse still has the bar, and this is the whole reason
   * the capability exists rather than the bar simply being deleted. An older
   * build answers a request it cannot serve with an empty batch, which is
   * indistinguishable from a complete survey of an empty network - so dropping
   * the bar for those would put the original defect back during exactly the
   * window that makes it likely, a rolling upgrade with many young nodes.
   *
   * The branch retires with the last build that cannot refuse, and the bar and
   * getPeerFluxUptime go with it.
   * @param {number} [count] Cap on how many to return.
   * @returns {Array} peers, shuffled.
   */
  getEligibleSyncPeers(count) {
    const eligible = [];
    const ownKey = this.#ownSocketAddress;
    for (const peer of this.#peers.values()) {
      // Never ourselves. A node that syncs from itself learns nothing it does
      // not already hold, and this asks for a fixed small number of peers - so
      // drawing self spends one of very few attempts on a guaranteed
      // non-answer, and on a small fleet that is the difference between the
      // spawner starting and never starting at all. Observed doing exactly
      // that: a node asked its own address, timed out at zero completions, and
      // never raised spawnerReady.
      if (ownKey && peer.key === ownKey) continue;
      if (!this.#isSyncCandidate(peer)) continue;
      eligible.push(peer);
    }
    for (let i = eligible.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
    }
    return count ? eligible.slice(0, count) : eligible;
  }

  /**
   * The peers that speak the policy bundle protocol.
   *
   * A peer without the capability is not silent, it is not listening: it has no handler
   * for fluxpolicyrequest, so an ask to it can only end on its deadline, and an adoption
   * announcement reaches it as an unrecognised type. Both are answered by not asking.
   *
   * THE EMPTY ANSWER IS MEANINGFUL AND IS NOT "the network holds nothing". It is this node
   * having nobody to ask, which during a rollout is the ordinary state of the first node
   * to upgrade - see policyStore.considerBackstopFetch, which treats the two differently.
   * @returns {Array} peers.
   */
  getPolicyCapablePeers() {
    const capable = [];
    const ownKey = this.#ownSocketAddress;
    for (const peer of this.#peers.values()) {
      if (ownKey && peer.key === ownKey) continue;
      if (!peer.remoteCapabilities.has('policyBundle')) continue;
      capable.push(peer);
    }
    return capable;
  }

  /**
   * The peers whose link has authenticated as Arcane (services/arcaneLink.js).
   * @returns {FluxPeerSocket[]}
   */
  getAuthenticatedPeers() {
    const authenticated = [];
    for (const peer of this.#peers.values()) {
      if (peer.link?.authenticated) authenticated.push(peer);
    }
    return authenticated;
  }

  /**
   * The peers whose link has not authenticated.
   * @returns {FluxPeerSocket[]}
   */
  getUnauthenticatedPeers() {
    const unauthenticated = [];
    for (const peer of this.#peers.values()) {
      if (!peer.link?.authenticated) unauthenticated.push(peer);
    }
    return unauthenticated;
  }

  /**
   * An authenticated link stopped being one: its connection closed, or its peer
   * gave up on it. Listeners learn it through `authenticatedLinkLost`.
   * @param {string} key
   */
  noteAuthenticatedLinkLost(key) {
    this.emit('authenticatedLinkLost', key);
  }

  /**
   * A joined connection's link authenticated. Listeners learn it through
   * `authenticatedLinkGained`.
   * @param {string} key
   */
  noteAuthenticatedLinkGained(key) {
    this.emit('authenticatedLinkGained', key);
  }

  /**
   * How many distinct IPs this node holds an authenticated link to.
   * @returns {number}
   */
  authenticatedIpCount() {
    return new Set(this.getAuthenticatedPeers().map((peer) => peer.ip)).size;
  }

  /**
   * Whether a sync response arriving on this connection is still wanted.
   *
   * Asked with the socket rather than the address because the two are not the
   * same thing: a peer that reconnects keeps its `ip:port` while becoming a
   * different connection, and nothing arriving on the new one is an answer to
   * a request written into the old one.
   *
   * Closed by default. An unsolicited sync response is dropped, which is what
   * happens before anything registers an answer here.
   * @param {FluxPeerSocket} peerSocket
   * @param {number|null} [requestTimestamp] the request the response names, when it names one
   * @returns {boolean}
   */
  isSyncResponseWanted(peerSocket, requestTimestamp = null) {
    if (!this.syncResponseWanted) return false;
    return this.syncResponseWanted(peerSocket, requestTimestamp);
  }

  /**
   * Whether a sync response arriving now is taken. Narrower than isSyncResponseWanted,
   * which also holds while work already received is finished.
   * @param {object} peerSocket
   * @returns {boolean}
   */
  isSyncArrivalWanted(peerSocket) {
    if (!this.syncArrivalWanted) return false;
    return this.syncArrivalWanted(peerSocket);
  }

  // --- Liveness ---

  /**
   * Ping all connected peers.
   */
  pingAll() {
    for (const peer of this.#peers.values()) {
      peer.ping();
    }
  }

  // --- Unstable node tracking ---

  /**
   * Track a disconnect for unstable node detection.
   * @param {string} ip
   * @param {string} port
   */
  /**
   * Record when a peer's link was lost, for the peerReestablished pull. The
   * stamp is the last moment the link PROVABLY worked — the last pong, or the
   * connect time for a link that never proved itself — never the detection
   * time: the link may have stalled long before the ping timeout noticed, and
   * everything sent into the stalled socket since then is what the pull must
   * cover. Pings run every wsPingIntervalMs (15s), so on a healthy link this
   * stamp trails the true stall start by at most one interval.
   * @param {FluxPeerSocket} peer the lost or replaced socket
   */
  #stampLoss(peer) {
    this.#lastLostAt.set(peer.key, peer.lastPongTime ?? peer.connectedAt);
    if (this.#lastLostAt.size > 2000) {
      // insertion-ordered: the oldest loss is the least likely to return
      this.#lastLostAt.delete(this.#lastLostAt.keys().next().value);
    }
  }

  trackDisconnect(ip, port) {
    const key = `${ip}:${port}`;
    const now = Date.now();
    const entry = this.#unstableNodes.get(key);
    if (entry) {
      if (now - entry.firstDisconnect > UNSTABLE_WINDOW_MS) {
        // Window expired, reset
        this.#unstableNodes.set(key, { disconnects: 1, firstDisconnect: now });
      } else {
        entry.disconnects += 1;
      }
    } else {
      this.#unstableNodes.set(key, { disconnects: 1, firstDisconnect: now });
    }
  }

  /**
   * Check if a node is considered unstable.
   * @param {string} ip
   * @param {string} port
   * @returns {boolean}
   */
  isUnstable(ip, port) {
    const key = `${ip}:${port}`;
    const entry = this.#unstableNodes.get(key);
    if (!entry) return false;
    if (Date.now() - entry.firstDisconnect > UNSTABLE_WINDOW_MS) {
      this.#unstableNodes.delete(key);
      return false;
    }
    return entry.disconnects >= UNSTABLE_DISCONNECT_THRESHOLD;
  }


  // --- Close code classification ---

  /**
   * How many inbound connections a node takes: it grows with the network, within
   * four and nine times the inbound minimum, and never falls below the network's floor.
   * @param {number} numberOfFluxNodes
   * @returns {number}
   */
  static incomingCap(numberOfFluxNodes) {
    const minIncoming = config.get('fluxapps.minIncoming');
    return Math.max(4 * minIncoming, Math.min(numberOfFluxNodes / 160, 9 * minIncoming), config.get('fluxapps.incomingCapFloor'));
  }

  /**
   * Did the peer go away UNEXPECTEDLY? Pure close-code classifier — it drives
   * no dialing (the ring reconciler is the only engine that initiates
   * connections and re-dials its own duties). Consumed by the node-down
   * suspicion filter: only an unexpected loss may accuse a peer, never our
   * own deliberate closes (policy, auth, admin close, duplicate).
   * @param {number} [closeCode]
   * @returns {boolean}
   */
  static shouldReconnect(closeCode) {
    // No close code = unexpected disconnect (network failure, crash)
    if (!closeCode) return true;
    // Standard WebSocket codes (1000-1015): normal close, going away, abnormal — worth retrying
    if (closeCode <= 1015) return true;
    // Dead connection: peer stopped responding, worth retrying
    if (closeCode === CLOSE_CODES.DEAD_CONNECTION) return true;
    // Max connections: remote is full, try again on the backoff ladder
    if (closeCode === CLOSE_CODES.MAX_CONNECTIONS) return true;
    // Node unconfirmed: the remote is still booting and has not opened its
    // application gate yet - a statement about when, not about us. It is the
    // one refusal that is certain to stop applying, and on the fleet the same
    // node dialled back 150ms later. A build that refuses the upgrade never
    // gets this far, but the network is mixed and older nodes still close with
    // it after the handshake.
    if (closeCode === CLOSE_CODES.NODE_UNCONFIRMED) return true;
    // A stopping process said so: it is coming back, dial it again as normal
    if (closeCode === CLOSE_CODES.SHUTTING_DOWN || closeCode === CLOSE_CODES.RESTARTING) return true;
    // Everything else: policy violation, auth failure, admin close, duplicate — don't retry
    return false;
  }

  /**
   * A stopping process closes every held connection with its reason, so the
   * jurors holding them read the drop as announced. Resolves once every
   * close frame has gone out (each socket's close event) or at the bound,
   * whichever is first: an exit must not wait on a peer that never answers.
   * Ephemeral connections are not held ones and are left to their own
   * lifetime.
   *
   * The signed stop statement goes out on each held connection whose peer
   * advertises `processStop`, immediately before that connection's close
   * frame: one socket carries both in order, so a juror holds the statement
   * when it reads the code, and honours the code only with it.
   *
   * @param {number} code CLOSE_CODES.SHUTTING_DOWN or CLOSE_CODES.RESTARTING
   * @param {object} [options]
   * @param {number} [options.flushMs] the bound, default 2 s
   * @param {string|null} [options.statement] this process's signed stop statement
   * @returns {Promise<number>} how many held connections were closed
   */
  async closeAllForStop(code, { flushMs = 2000, statement = null } = {}) {
    this.#stopCode = code;
    const name = CLOSE_CODE_NAMES[code] || 'stopping';
    const peers = [...this.#peers.values()];
    const flushed = peers.map((peer) => new Promise((resolve) => {
      peer.ws.once('close', resolve);
      try {
        if (statement && peer.remoteCapabilities.has('processStop')) peer.send(statement);
        peer.close(code, name);
      } catch (_e) {
        resolve();
      }
    }));
    // The undecided inbound sockets are the far end's held connections too:
    // closed with the code now, or they die with the process before their
    // refusal lands, and their holder reads an unannounced drop.
    this.#undecided.forEach((timer, ws) => {
      if (timer) clearTimeout(timer);
      flushed.push(new Promise((resolve) => {
        ws.once('close', resolve);
        try {
          ws.close(code, name);
        } catch (_e) {
          resolve();
        }
      }));
    });
    this.#undecided.clear();
    let timer;
    await Promise.race([
      Promise.all(flushed),
      new Promise((resolve) => { timer = setTimeout(resolve, flushMs); }),
    ]);
    clearTimeout(timer);
    return peers.length;
  }

  /** @returns {boolean} the stop has begun: nothing is added or dialed */
  get stopping() {
    return this.#stopCode !== null;
  }

  /**
   * A peering that arrives after the stop began is closed with the stop
   * code — said once per stop, on the first.
   * @param {WebSocket} ws
   * @param {string} what the key, or what the socket was
   */
  #refuseForStop(ws, what) {
    const name = CLOSE_CODE_NAMES[this.#stopCode] || String(this.#stopCode);
    if (!this.#stopRefusalLogged) {
      this.#stopRefusalLogged = true;
      log.info(`${what} arrived after the stop began, closed with ${name}`);
    }
    try { ws.close(this.#stopCode, name); } catch (_e) { /* noop */ }
  }

  // --- Network state ---

  /**
   * @returns {boolean} true if no peers connected
   */
  allPeersDown() {
    return this.#peers.size === 0;
  }

  // --- Utility ---

  /**
   * Get a random held peer. Deliberately direction-free: duty pairs are
   * reciprocal and which end wears the outbound label is a dial-race
   * outcome, so selecting by direction starves a node that lost its races
   * while meaning nothing about the peer reached. Ephemeral connections
   * live outside the peer map and are never returned.
   * @returns {FluxPeerSocket|null}
   */
  getRandomPeer() {
    if (this.#peers.size === 0) return null;
    const arr = [...this.#peers.keys()];
    const randomKey = arr[Math.floor(Math.random() * arr.length)];
    return this.#peers.get(randomKey) || null;
  }

  /**
   * Find peers by IP, optionally filtered by direction.
   * @param {string} ip
   * @param {'inbound'|'outbound'} [direction]
   * @returns {FluxPeerSocket[]}
   */
  findByIp(ip, direction) {
    const results = [];
    const iter = direction
      ? (direction === DIRECTION.INBOUND ? this.inboundValues() : this.outboundValues())
      : this.allValues();
    for (const peer of iter) {
      if (peer.ip === ip) results.push(peer);
    }
    return results;
  }

  // --- Pending connections ---

  /**
   * Mark an outbound connection as in progress (prevents race conditions).
   * @param {string} key - ip:port
   */
  markPending(key) { this.#pendingConnections.add(key); }

  /**
   * Clear a pending connection marker.
   * @param {string} key - ip:port
   */
  clearPending(key) { this.#pendingConnections.delete(key); }

  /**
   * Check if an outbound connection is currently being established.
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  isPending(key) { return this.#pendingConnections.has(key) || this.#handshaking.has(key); }

  // An ephemeral connection and a standing dial to the same peer are different
  // things, and each guards against its own duplicate only: a juror's probe in
  // flight must not refuse the duty dial the same drop owes, nor the reverse.

  /** @param {string} key - ip:port */
  markPendingEphemeral(key) { this.#pendingEphemerals.add(key); }

  /** @param {string} key - ip:port */
  clearPendingEphemeral(key) { this.#pendingEphemerals.delete(key); }

  /**
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  isPendingEphemeral(key) { return this.#pendingEphemerals.has(key); }

  // --- Broadcast ---

  /**
   * Send data to every connected peer, or to the peers of one direction, skipping one.
   * The peers are taken once, both directions together: a peer that links while the
   * sends are under way is not among them, and learns what was sent from the state
   * sync its link starts, which serves what this node recorded before sending.
   * @param {string|Buffer} data
   * @param {object} [options]
   * @param {string} [options.direction] - DIRECTION.INBOUND or DIRECTION.OUTBOUND
   * @param {string} [options.exclude] - peer key to skip
   * @param {number} [options.delayMs=25] - delay between sends
   * @param {string} [options.requireCapability] - only send to peers advertising this capability
   * @param {string} [options.excludeCapability] - skip peers advertising this capability, so a
   *   message and its capability-gated replacement can be sent to disjoint sets
   */
  async broadcast(data, options = {}) {
    const {
      direction, exclude, delayMs = 25, requireCapability, excludeCapability,
    } = options;
    // The keys are taken once, and each is looked up again at the moment it is
    // sent to. This loop awaits between sends, so the peer map is free to change
    // under it - a peer dropped by the monitor, a peer this loop evicts itself -
    // and a live iterator would make the result depend on when that happened.
    // Looking the key up again keeps the one behaviour that matters: a peer that
    // has gone while we were delaying is skipped rather than sent to.
    const outbound = direction === DIRECTION.INBOUND ? [] : [...this.#outboundKeys];
    const inbound = direction === DIRECTION.OUTBOUND ? [] : [...this.#inboundKeys];
    for (const key of [...outbound, ...inbound]) {
      if (exclude && key === exclude) continue;
      const peer = this.#peers.get(key);
      if (!peer) continue;
      if (requireCapability && !peer.remoteCapabilities.has(requireCapability)) continue;
      // The negative gate. A peer that can read the replacement must not also be
      // sent the thing it replaces: two messages for one fact, converging only by
      // a timestamp offset arranged for that purpose.
      if (excludeCapability && peer.remoteCapabilities.has(excludeCapability)) continue;
      try {
        await serviceHelper.delay(delayMs);
        if (!peer.send(data)) {
          throw new Error(`Connection to ${peer.key} is not open`);
        }
      } catch (e) {
        try {
          const code = peer.direction === DIRECTION.OUTBOUND ? CLOSE_CODES.CLOSED_OUTBOUND : CLOSE_CODES.CLOSED_INBOUND;
          // Evicted, not closed. send() returns false only when the socket is
          // already not open, so this path is reached exactly when close() can
          // achieve nothing: no frame goes out, onclose has been and gone or
          // will never come, and ping() skips a non-open socket so the missed
          // pong that would eventually terminate it is never counted. The peer
          // would sit in the map holding a place no reconnect is dialled for
          // and offering itself as a sync source, until ws times the close out.
          this.evict(peer.key, code, 'send failure');
        } catch (err) {
          log.error(err);
        }
      }
    }
  }

  // --- IP group tracking ---

  /**
   * Groups IPs by their /16 prefix (first two octets).
   * Heuristic for "same hosting provider" — not a real CIDR calculation,
   * but sufficient for peer diversity across datacenters.
   * @param {string} ip
   * @returns {string}
   */
  static getIpGroup(ip) {
    const parts = ip.split('.');
    return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : ip;
  }

  /**
   * Check if a given IP group already has a connected peer in a direction.
   * @param {string} ipGroup - /16 prefix e.g. "192.168"
   * @param {'inbound'|'outbound'} direction
   * @returns {boolean}
   */
  isIpGroupConnected(ipGroup, direction) {
    return (this.#ipGroupCounts.get(`${direction}:${ipGroup}`) || 0) > 0;
  }

  /**
   * Get the number of unique IPs connected in a direction.
   * @param {'inbound'|'outbound'} direction
   * @returns {number}
   */
  getUniqueIpCount(direction) {
    let count = 0;
    for (const [key] of this.#uniqueIps) {
      if (key.startsWith(`${direction}:`)) count += 1;
    }
    return count;
  }

  /**
   * Get the set of connected IP groups for a direction.
   * @param {'inbound'|'outbound'} direction
   * @returns {Set<string>}
   */
  getConnectedIpGroups(direction) {
    const groups = new Set();
    const prefix = `${direction}:`;
    for (const [key] of this.#ipGroupCounts) {
      if (key.startsWith(prefix)) {
        groups.add(key.substring(prefix.length));
      }
    }
    return groups;
  }

  /**
   * Check if more peers are needed in a given direction.
   * @param {'inbound'|'outbound'} direction
   * @param {object} [thresholds]
   * @param {number} [thresholds.maxCount] - max peer count
   * @param {number} [thresholds.minUniqueIps] - min unique IPs
   * @returns {boolean}
   */
  needsMorePeers(direction, thresholds = {}) {
    const defaults = direction === DIRECTION.OUTBOUND
      ? { maxCount: 14, minUniqueIps: 9 }
      : { maxCount: 12, minUniqueIps: 5 };
    const { maxCount = defaults.maxCount, minUniqueIps = defaults.minUniqueIps } = thresholds;
    const count = direction === DIRECTION.OUTBOUND ? this.outboundCount : this.inboundCount;
    const uniqueIps = this.getUniqueIpCount(direction);
    return count < maxCount || uniqueIps < minUniqueIps;
  }

  /**
   * Check if a peer can be accepted for connection.
   * @param {string} ip
   * @param {string} port
   * @param {'inbound'|'outbound'} direction
   * @param {string} myIpGroup - our own IP group
   * @returns {boolean}
   */
  canAcceptPeer(ip, port, direction, myIpGroup) {
    const key = `${ip}:${port}`;
    if (this.has(key)) return false;
    const peerIpGroup = FluxPeerManager.getIpGroup(ip);
    if (peerIpGroup === myIpGroup) return false;
    if (this.isIpGroupConnected(peerIpGroup, direction)) return false;
    return true;
  }

  // --- Inbound connection validation ---

  /**
   * Validate and add an inbound WebSocket connection.
   * Handles max connections, IPv4 extraction, private IP rejection, and duplicate checks.
   * Extracts remote peer metadata (capabilities, clock offset) from the HTTP upgrade request headers.
   *
   * Called by socketServer route matching for `/ws/flux/:port`.
   *
   * @param {WebSocket} ws
   * @param {string} port - the API port the dialling node named in the route
   * @param {object} request - HTTP upgrade request (carries headers for metadata extraction)
   */
  validateAndAddInbound(ws, port, request) {
    if (this.#stopCode !== null) {
      this.#refuseForStop(ws, 'an inbound upgrade');
      return;
    }
    if (!this.acceptingConnections) {
      ws.close(CLOSE_CODES.NODE_UNCONFIRMED, 'node not confirmed');
      return;
    }
    // The path port is the caller's to choose, and a connection is one per
    // ip:port: held to the ports a node can serve on, one address holds at most
    // as many connections as there are of them.
    if (typeof port !== 'string' || !allowedPortsSet.has(Number(port)) || String(Number(port)) !== port) {
      ws.close(CLOSE_CODES.PORT_NOT_ALLOWED, 'port not allowed');
      return;
    }
    try {
      // Extract remote peer metadata from upgrade request headers
      const metadata = {};
      if (request && request.headers) {
        if (request.headers['x-flux-capabilities']) {
          metadata.remoteCapabilities = request.headers['x-flux-capabilities']
            .split(',').map((s) => s.trim()).filter(Boolean);
        }
        const clockHeader = request.headers['x-flux-clock-offset'];
        if (clockHeader !== undefined) {
          metadata.remoteClockOffsetMs = Number(clockHeader);
        }
        if (request.headers['x-flux-version']) {
          metadata.remoteVersion = request.headers['x-flux-version'];
        }
        if (request.headers['x-flux-uptime']) {
          metadata.remoteFluxUptime = Number(request.headers['x-flux-uptime']);
        }
      }
      let ipv4Peer;
      try {
        ipv4Peer = (callerAddress(request) || '').replace('::ffff:', '');
      } catch (error) {
        log.error(error);
        return;
      }
      if (!ipv4Peer) {
        log.error('validateAndAddInbound: could not determine remote IP');
        return;
      }

      if (serviceHelper.isNonRoutableAddress(ipv4Peer)) {
        setTimeout(() => {
          ws.close(CLOSE_CODES.PRIVATE_IP, 'Peer received is using internal IP');
        }, 1000);
        log.error(`Incoming connection of peer from internal IP not allowed: ${ipv4Peer}`);
        return;
      }

      // The dialer declared this connection transient (openEphemeralConnection
      // at the far end): it is here to exchange a message and go, not to bid
      // for the pair's peering. The pair being held is the NORMAL case for a
      // push between watchers, so it must bypass the duplicate-peer policy
      // below, and it is bounded by its own caps rather than the peering
      // limits. It also never meets the peering gate: a quarantined juror's
      // verdict must still reach the pile, since quarantine never feeds the
      // jury math.
      if (request && request.headers && request.headers['x-flux-ephemeral']) {
        this.addInboundEphemeral(ws, ipv4Peer, port, metadata);
        return;
      }

      if (this.#inboundGate) {
        this.#admitInboundThroughGate(ws, ipv4Peer, port, metadata, request);
        return;
      }
      this.#admitInbound(ws, ipv4Peer, port, metadata, request);
    } catch (error) {
      log.error(error);
    }
  }

  /**
   * The node-down plane's peering gate: asked, with the dialer's ip:port,
   * whether a peering inbound may register. Answers {admitted, reason} and,
   * when refusing, the subject held out. Null while the plane is not started.
   * @param {((socketAddress: string) => Promise<{admitted: boolean, reason: string, subject?: string}>)|null} gate
   */
  setInboundGate(gate) {
    this.#inboundGate = gate;
  }

  async #admitInboundThroughGate(ws, ipv4Peer, port, metadata, req) {
    const key = `${ipv4Peer}:${port}`;
    this.#atGate.set(key, (this.#atGate.get(key) || 0) + 1);
    try {
      await this.#passInboundGate(ws, ipv4Peer, port, metadata, req);
    } finally {
      const left = this.#atGate.get(key) - 1;
      if (left > 0) {
        this.#atGate.set(key, left);
      } else {
        this.#atGate.delete(key);
        // A held dial the inbound did not replace is lost after all.
        const held = this.#heldForGate.get(key);
        this.#heldForGate.delete(key);
        if (held && this.#peers.get(key) === held) this.remove(key, CLOSE_CODES.DUPLICATE_PEER);
      }
    }
  }

  async #passInboundGate(ws, ipv4Peer, port, metadata, req) {
    let answer;
    try {
      answer = await this.#inboundGate(`${ipv4Peer}:${port}`);
    } catch (error) {
      // An unknown answer must not starve this node of its inbound.
      log.error(`Inbound gate failed for ${ipv4Peer}:${port}, admitting: ${error.message}`);
      answer = { admitted: true, reason: 'gate_error' };
    }
    if (!answer.admitted) {
      const written = await this.#tellThenClose(ws, answer.tell, CLOSE_CODES.LOCKED_OUT, `Peering refused: ${answer.reason}`);
      // Said once per subject per refusal run: the first door it knocks on
      // names what it was handed, and the line re-arms once it is admitted.
      const subject = answer.subject ?? `${ipv4Peer}:${port}`;
      if (!this.#refusedTold.has(subject)) {
        this.#refusedTold.add(subject);
        log.info(`Refused ${ipv4Peer}:${port} (${answer.reason}, subject ${subject}): handed over ${written.sent} of ${written.offered} frame(s) before the close${written.failed ? `, ${written.failed} failed to write` : ''}`);
      }
      return;
    }
    if (answer.subject && this.#refusedTold.delete(answer.subject)) {
      log.info(`Admitted ${ipv4Peer}:${port} again (${answer.reason}, subject ${answer.subject})`);
    }
    try {
      this.#admitInbound(ws, ipv4Peer, port, metadata, req, { juror: answer.juror === true });
    } catch (error) {
      log.error(error);
    }
  }

  /**
   * A refusal that carries its evidence: the frames the gate hands over are
   * written first, each flushed before the next, and the close follows, so
   * the far end reads the rows behind the refusal before it reads the code.
   * The socket was never admitted, so nothing registers and nothing is
   * counted; the dialer's own intake verifies what it is told.
   *
   * @param {WebSocket} ws
   * @param {string[]|undefined} frames serialised, signed messages
   * @param {number} code close code
   * @param {string} reason close reason
   */
  async #tellThenClose(ws, frames, code, reason) {
    const offered = (frames ?? []).length;
    let sent = 0;
    let failed = 0;
    try {
      for (const frame of frames ?? []) {
        // eslint-disable-next-line no-await-in-loop
        const ok = await new Promise((resolve) => {
          if (ws.readyState !== WebSocket.OPEN) { resolve(false); return; }
          ws.send(frame, (error) => resolve(!error));
        });
        if (ok) sent += 1; else failed += 1;
      }
      ws.close(code, reason);
    } catch (error) {
      log.error(error);
    }
    return { offered, sent, failed };
  }

  /**
   * Capacity, then the duplicate-peer policy, then registration. The cap does
   * not apply to one of this node's own jurors (the gate's `juror`): its
   * peering is this node's guaranteed inbound, and a juror held off cannot
   * watch.
   */
  #admitInbound(ws, ipv4Peer, port, metadata, req, { juror = false } = {}) {
    const maxCon = FluxPeerManager.incomingCap(this.numberOfFluxNodes);
    // An inbound connection still in its link handshake holds a socket and
    // its queued frames as surely as one that has joined. A juror of this node
    // is admitted past the cap.
    if (!juror && this.inboundCount + this.#handshakingInboundCount() > maxCon) {
      this.#deferRefusal(ws, CLOSE_CODES.MAX_CONNECTIONS, `Max number of incomming connections ${maxCon} reached`);
      return;
    }

    const key = `${ipv4Peer}:${port}`;
    // A connection still in its link handshake is held as much as a joined one:
    // a crossing pair is resolved by the same rule at both ends either way.
    const existing = this.connectionTo(key);
    if (existing) {
      if (!existing.isAlive) {
        log.info(`Replacing stale ${existing.direction} connection ${key}`);
        this.add(ws, ipv4Peer, port, { source: PEER_SOURCE.INBOUND, ...metadata });
        return;
      }
      const isReconnect = req && req.headers && req.headers['x-flux-reconnect'];
      // Both ends dialed at once: this inbound is the pair's other connection.
      // A reconnect dial says the held one may be dead, so when the held one
      // would stay, the peer's verdict on its dial decides whether the two crossed.
      if (existing && existing.direction === DIRECTION.OUTBOUND) {
        const heldMayBeDead = isReconnect && !this.newcomerReplaces(existing, DIRECTION.INBOUND);
        if (!heldMayBeDead && this.resolveCrossing(existing, DIRECTION.INBOUND)) {
          this.add(ws, ipv4Peer, port, { source: PEER_SOURCE.INBOUND, ...metadata, crossing: existing.isAlive });
          return;
        }
      }
      // The remote holds no connection to this node, or did when it dialed:
      // whether its dial replaces the existing one is the remote's to say.
      if (isReconnect && existing) {
        this.#awaitReconnectVerdict(existing, ws, ipv4Peer, port, metadata);
        return;
      }
      this.#deferRefusal(ws, CLOSE_CODES.DUPLICATE_PEER, 'Peer already connected');
      return;
    }

    this.add(ws, ipv4Peer, port, { source: PEER_SOURCE.INBOUND, ...metadata });
  }

  /**
   * Refuse an inbound socket after a second: a dialer closed at once
   * redials at once, and the pause is what keeps a refused pair from
   * spinning. Until the close lands the socket is the far end's held
   * connection, so it is tracked, and a stop that begins first closes it
   * with the stop code instead.
   * @param {WebSocket} ws
   * @param {number} code
   * @param {string} reason
   */
  #deferRefusal(ws, code, reason) {
    const timer = setTimeout(() => {
      this.#undecided.delete(ws);
      ws.close(code, reason);
    }, 1000);
    this.#undecided.set(ws, timer);
  }

  // --- Failed connection tracking ---

  /**
   * Record a failed connection attempt for backoff tracking. A refusal is a
   * fact about the target whoever heard it. Silence is a fact about the
   * target only as heard from a connected node: a node holding no peer at
   * all is the dark one, its silences measure its own darkness, and it
   * records none of them, so it keeps knocking and a heal is seen the moment
   * a target answers.
   * @param {string} ip
   * @param {string} port
   * @param {object} [options]
   * @param {boolean} [options.answered] the target spoke and refused
   */
  recordFailedConnection(ip, port, { answered = false } = {}) {
    if (!answered && this.#peers.size === 0) return;
    const key = `${ip}:${port}`;
    const entry = this.#failedConnections.get(key);
    if (entry) {
      entry.attempts += 1;
      entry.lastAttempt = Date.now();
    } else {
      this.#failedConnections.set(key, { attempts: 1, lastAttempt: Date.now() });
    }
  }

  /**
   * Check if a connection attempt should be made (respects backoff).
   * @param {string} ip
   * @param {string} port
   * @returns {boolean}
   */
  shouldAttemptConnection(ip, port) {
    const key = `${ip}:${port}`;
    if (this.has(key)) return false;
    const entry = this.#failedConnections.get(key);
    if (!entry) return true;
    const backoffIdx = Math.min(entry.attempts - 1, FluxPeerManager.CONNECTION_BACKOFF_MS.length - 1);
    const backoffMs = FluxPeerManager.CONNECTION_BACKOFF_MS[backoffIdx];
    return (Date.now() - entry.lastAttempt) >= backoffMs;
  }

  // --- Diagnostics ---

  getStats() {
    let dead = 0;
    for (const peer of this.#peers.values()) {
      if (!peer.isAlive) dead += 1;
    }
    return {
      inbound: this.#inboundKeys.size,
      outbound: this.#outboundKeys.size,
      total: this.#peers.size,
      dead,
      unstable: this.#unstableNodes.size,
      ephemeralRefusals: this.#ephemeralRefusals,
      peerTopology: this.#peerTopology.size,
    };
  }

  // --- History ---

  /**
   * Record a peer lifecycle event to the ring buffer.
   * @param {object} data Event data (event, ip, port, direction, etc.)
   * @private
   */
  #recordEvent(data) {
    this.#history[this.#historyIndex] = { timestamp: Date.now(), ...data };
    this.#historyIndex = (this.#historyIndex + 1) % HISTORY_BUFFER_SIZE;
    this.#historyCount += 1;
  }

  /**
   * Get peer history events in chronological order.
   * @returns {Array<object>}
   */
  getHistory() {
    const count = Math.min(this.#historyCount, HISTORY_BUFFER_SIZE);
    if (count === 0) return [];
    if (this.#historyCount <= HISTORY_BUFFER_SIZE) {
      // Buffer hasn't wrapped yet
      return this.#history.slice(0, count);
    }
    // Buffer has wrapped — oldest is at #historyIndex, newest is at #historyIndex - 1
    return [
      ...this.#history.slice(this.#historyIndex),
      ...this.#history.slice(0, this.#historyIndex),
    ];
  }

  /**
   * Get filtered peer history events.
   * @param {object} [filters]
   * @param {string} [filters.ip] IP prefix to match
   * @param {number} [filters.code] Close code to match
   * @param {string} [filters.event] Event type to match
   * @param {number} [filters.since] Only events after this timestamp
   * @param {number} [filters.limit] Max number of most recent events
   * @returns {Array<object>}
   */
  getFilteredHistory(filters = {}) {
    let events = this.getHistory();
    const { ip, code, event, since, limit } = filters;
    if (since) events = events.filter((e) => e.timestamp >= since);
    if (ip) events = events.filter((e) => e.ip.startsWith(ip));
    if (code) events = events.filter((e) => e.closeCode === code);
    if (event) events = events.filter((e) => e.event === event);
    if (limit && limit > 0) events = events.slice(-limit);
    return events;
  }

  // --- Binary message dispatch ---

  /**
   * Handle an incoming binary WebSocket frame.
   * @param {FluxPeerSocket} peer
   * @param {Buffer} buf
   */
  handleBinaryMessage(peer, buf) {
    if (buf.length < 1) return;
    try {
      const type = buf[0];
      switch (type) {
        case peerCodec.MSG_TYPE.HASH_PRESENT: {
          if (buf.length < 21) return;
          const { hash } = peerCodec.decodeHashPresent(buf);
          if (this.hashHandlers) this.hashHandlers.handleHashPresent(peer, hash);
          break;
        }
        case peerCodec.MSG_TYPE.HASH_REQUEST: {
          if (buf.length < 21) return;
          const { hash } = peerCodec.decodeHashRequest(buf);
          if (this.hashHandlers) this.hashHandlers.handleHashRequest(peer, hash);
          break;
        }
        case peerCodec.MSG_TYPE.NAK: {
          if (buf.length < 22) return;
          const nak = peerCodec.decodeNak(buf);
          peer.onNakReceived(nak.hash, nak.reason);
          break;
        }
        case peerCodec.MSG_TYPE.PEER_EXCHANGE: {
          if (!peer.remoteCapabilities.has('peerExchange')) return;
          if (buf.length < 5) return;
          const { outbound, inbound } = peerCodec.decodePeerExchange(buf);
          this.handlePeerExchange(peer, outbound, inbound);
          break;
        }
        case peerCodec.MSG_TYPE.PEER_UPDATE: {
          if (!peer.remoteCapabilities.has('peerExchange')) return;
          if (buf.length < 7) return;
          const { addOutbound, addInbound, rm } = peerCodec.decodePeerUpdate(buf);
          this.handlePeerUpdate(peer, addOutbound, addInbound, rm);
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_TEMP_MESSAGES: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleTempMessagesRequest) {
            this.hashHandlers.handleTempMessagesRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_APP_RUNNING: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleAppRunningRequest) {
            this.hashHandlers.handleAppRunningRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleAppInstallingRequest) {
            this.hashHandlers.handleAppInstallingRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING_ERRORS: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleAppInstallingErrorsRequest) {
            this.hashHandlers.handleAppInstallingErrorsRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.STATE_SYNC_READY: {
          if (!peer.remoteCapabilities.has('appStateSyncReady')) return;
          appSyncEvents.emit(EVENTS.PEER_STATE_SYNC_READY, peer.key, peer.connectionId ?? null);
          break;
        }
        default:
          // Unknown type — ignore for forward compatibility
          break;
      }
    } catch (e) {
      log.error(`Binary message decode error from ${peer.key}: ${e.message}`);
    }
  }

  // --- Peer exchange ---

  /**
   * Send our full peer list to a newly connected peer.
   * @param {FluxPeerSocket} peer
   */
  sendPeerExchange(peer) {
    if (!peer.remoteCapabilities.has('peerExchange')) return;
    const outbound = [];
    const inbound = [];
    for (const p of this.#peers.values()) {
      if (p.key === peer.key) continue;
      if (p.direction === DIRECTION.OUTBOUND) outbound.push(p.key);
      else inbound.push(p.key);
    }
    if (peer.remoteCapabilities.has('binaryMessages')) {
      peer.send(peerCodec.encodePeerExchange(outbound, inbound));
    } else {
      peer.send(JSON.stringify({ type: 'peerExchange', outbound, inbound }));
    }
  }

  /**
   * Schedule a debounced peerUpdate broadcast to all capable peers.
   * @private
   */
  #schedulePeerUpdate() {
    if (this.#peerUpdateTimer) return;
    this.#peerUpdateTimer = setTimeout(() => {
      this.#peerUpdateTimer = null;
      // Net adds and removes — if a key appears in both, they cancel out
      const netAddOut = [...this.#pendingAdds.outbound].filter((k) => !this.#pendingRemoves.has(k));
      const netAddIn = [...this.#pendingAdds.inbound].filter((k) => !this.#pendingRemoves.has(k));
      const allAdds = new Set([...this.#pendingAdds.outbound, ...this.#pendingAdds.inbound]);
      const netRm = [...this.#pendingRemoves].filter((k) => !allAdds.has(k));
      this.#pendingAdds.outbound.clear();
      this.#pendingAdds.inbound.clear();
      this.#pendingRemoves.clear();
      if (netAddOut.length === 0 && netAddIn.length === 0 && netRm.length === 0) return;
      const binBuf = peerCodec.encodePeerUpdate(netAddOut, netAddIn, netRm);
      const jsonStr = JSON.stringify({
        type: 'peerUpdate',
        ...(netAddOut.length ? { addOutbound: netAddOut } : {}),
        ...(netAddIn.length ? { addInbound: netAddIn } : {}),
        ...(netRm.length ? { rm: netRm } : {}),
      });
      for (const peer of this.#peers.values()) {
        if (!peer.remoteCapabilities.has('peerExchange')) continue;
        if (peer.remoteCapabilities.has('binaryMessages')) {
          peer.send(binBuf);
        } else {
          peer.send(jsonStr);
        }
      }
    }, PEER_UPDATE_DEBOUNCE_MS);
  }

  /**
   * Handle incoming full peer exchange from a remote peer.
   * @param {FluxPeerSocket} peer
   * @param {string[]} outbound Remote's outbound peer keys
   * @param {string[]} inbound Remote's inbound peer keys
   */
  handlePeerExchange(peer, outbound, inbound) {
    if (!Array.isArray(outbound) || !Array.isArray(inbound)) return;
    if (this.#peerTopology.size >= PEER_TOPOLOGY_MAX_REPORTERS && !this.#peerTopology.has(peer.key)) return;
    const outSet = new Set();
    const inSet = new Set();
    const outLimit = Math.min(outbound.length, PEER_EXCHANGE_MAX_PEERS);
    for (let i = 0; i < outLimit; i++) {
      if (isValidPeerKey(outbound[i])) outSet.add(outbound[i]);
    }
    const inLimit = Math.min(inbound.length, PEER_EXCHANGE_MAX_PEERS);
    for (let i = 0; i < inLimit; i++) {
      if (isValidPeerKey(inbound[i])) inSet.add(inbound[i]);
    }
    const entry = { outbound: outSet, inbound: inSet };
    this.#peerTopology.set(peer.key, entry);
    this.#notifyListeners({ type: 'exchange', reporter: peer.key, outbound: [...outSet], inbound: [...inSet] });
  }

  /**
   * Handle incoming incremental peer update from a remote peer.
   * @param {FluxPeerSocket} peer
   * @param {string[]} addOutbound Outbound peers added
   * @param {string[]} addInbound Inbound peers added
   * @param {string[]} rm Peers removed
   */
  handlePeerUpdate(peer, addOutbound, addInbound, rm) {
    const existing = this.#peerTopology.get(peer.key);
    if (!existing) return; // ignore without prior full exchange
    const maxPeers = PEER_EXCHANGE_MAX_PEERS * 2;
    if (Array.isArray(addOutbound)) {
      for (const p of addOutbound) {
        if (existing.outbound.size + existing.inbound.size >= maxPeers) break;
        if (isValidPeerKey(p)) existing.outbound.add(p);
      }
    }
    if (Array.isArray(addInbound)) {
      for (const p of addInbound) {
        if (existing.outbound.size + existing.inbound.size >= maxPeers) break;
        if (isValidPeerKey(p)) existing.inbound.add(p);
      }
    }
    if (Array.isArray(rm)) {
      for (const p of rm) {
        existing.outbound.delete(p);
        existing.inbound.delete(p);
      }
    }
    // each is whatever the peer sent: only an array is read as one
    const allAdds = [
      ...(Array.isArray(addOutbound) ? addOutbound : []),
      ...(Array.isArray(addInbound) ? addInbound : []),
    ].filter((p) => typeof p === 'string');
    if (allAdds.length) {
      this.#notifyListeners({ type: 'add', reporter: peer.key, peers: allAdds });
    }
    if (Array.isArray(rm) && rm.length) {
      this.#notifyListeners({ type: 'remove', reporter: peer.key, peers: rm.filter((p) => typeof p === 'string') });
    }
  }

  /**
   * Register a listener for peer topology changes.
   * @param {function} callback Called with {type, reporter, peers}
   * @returns {function} Unsubscribe function
   */
  onPeerTopologyChange(callback) {
    this.#peerExchangeListeners.push(callback);
    return () => {
      const idx = this.#peerExchangeListeners.indexOf(callback);
      if (idx !== -1) this.#peerExchangeListeners.splice(idx, 1);
    };
  }

  /**
   * Notify topology change listeners.
   * @param {object} event
   * @private
   */
  #notifyListeners(event) {
    for (const fn of this.#peerExchangeListeners) {
      try { fn(event); } catch (e) { log.error(e); }
    }
  }

  /**
   * Compute the union of all reported peer sets on demand.
   * @returns {Set<string>}
   */
  get knownPeers() {
    const union = new Set();
    for (const entry of this.#peerTopology.values()) {
      for (const p of entry.outbound) union.add(p);
      for (const p of entry.inbound) union.add(p);
    }
    return union;
  }

  get peerTopologySize() {
    return this.#peerTopology.size;
  }

  /**
   * Get a specific reporter's topology entry.
   * @param {string} key - reporter peer key
   * @returns {{ outbound: Set<string>, inbound: Set<string> }|undefined}
   */
  getTopologyEntry(key) {
    return this.#peerTopology.get(key);
  }

  /**
   * Iterate over all unstable node entries.
   * @returns {IterableIterator<[string, {disconnects: number, firstDisconnect: number}]>}
   */
  unstableEntries() {
    return this.#unstableNodes.entries();
  }

  /**
   * Iterate over all peer topology entries.
   * @returns {IterableIterator<[string, {outbound: Set<string>, inbound: Set<string>}]>}
   */
  topologyEntries() {
    return this.#peerTopology.entries();
  }

  // --- Hash broadcast ---

  /**
   * Broadcast a messageHashPresent to all peers, using binary for capable peers.
   * @param {string} hexHash 40-char hex hash
   * @param {string} [excludeKey] Peer key to exclude
   */
  broadcastHash(hexHash, excludeKey, skip) {
    const binBuf = peerCodec.encodeHashPresent(hexHash);
    const jsonStr = JSON.stringify({ messageHashPresent: hexHash });
    for (const peer of this.#peers.values()) {
      if (excludeKey && peer.key === excludeKey) continue;
      if (skip?.has(peer.key)) continue;
      if (peer.remoteCapabilities.has('binaryMessages')) {
        peer.send(binBuf);
      } else {
        peer.send(jsonStr);
      }
    }
  }

  /**
   * Send a requestMessageHash to a specific peer, using binary if capable.
   * @param {string} peerKey ip:port
   * @param {string} hexHash 40-char hex hash
   */
  sendHashRequest(peerKey, hexHash) {
    const peer = this.#peers.get(peerKey);
    if (!peer) return;
    if (peer.remoteCapabilities.has('binaryMessages')) {
      peer.send(peerCodec.encodeHashRequest(hexHash));
    } else {
      peer.send(JSON.stringify({ requestMessageHash: hexHash }));
    }
  }

  /**
   * Get the reconnect count for a peer key.
   * @param {string} key - ip:port
   * @returns {number}
   */
  getReconnectCount(key) {
    return this.#reconnectCounts.get(key) || 0;
  }

  /**
   * Get the number of unstable node entries.
   * @returns {number}
   */
  get unstableCount() {
    return this.#unstableNodes.size;
  }

  /**
   * Get an unstable node entry by key.
   * @param {string} key - ip:port
   * @returns {{disconnects: number, firstDisconnect: number}|undefined}
   */
  getUnstableEntry(key) {
    return this.#unstableNodes.get(key);
  }

  /**
   * Set an unstable node entry directly (for testing).
   * @param {string} key - ip:port
   * @param {{disconnects: number, firstDisconnect: number}} entry
   */
  setUnstableEntry(key, entry) {
    this.#unstableNodes.set(key, entry);
  }

  /**
   * Check if an unstable node entry exists.
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  hasUnstableEntry(key) {
    return this.#unstableNodes.has(key);
  }

  /**
   * Get a failed connection entry by key.
   * @param {string} key - ip:port
   * @returns {{attempts: number, lastAttempt: number}|undefined}
   */
  getFailedConnection(key) {
    return this.#failedConnections.get(key);
  }

  /**
   * Check if a failed connection entry exists.
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  hasFailedConnection(key) {
    return this.#failedConnections.has(key);
  }

  /**
   * Check if a topology entry exists for a reporter.
   * @param {string} key - reporter peer key
   * @returns {boolean}
   */
  hasTopologyEntry(key) {
    return this.#peerTopology.has(key);
  }

  /**
   * Get the number of reconnect count entries.
   * @returns {number}
   */
  get reconnectCountsSize() {
    return this.#reconnectCounts.size;
  }

  /**
   * Get the number of registered peer exchange listeners.
   * @returns {number}
   */
  get peerExchangeListenerCount() {
    return this.#peerExchangeListeners.length;
  }

  /**
   * Get the pending adds/removes state — for testing debounce logic.
   * @returns {{ pendingAddsOutboundSize: number, pendingAddsInboundSize: number, pendingRemovesSize: number, hasPeerUpdateTimer: boolean }}
   */
  getPendingUpdateState() {
    return {
      pendingAddsOutboundSize: this.#pendingAdds.outbound.size,
      pendingAddsInboundSize: this.#pendingAdds.inbound.size,
      pendingRemovesSize: this.#pendingRemoves.size,
      hasPeerUpdateTimer: this.#peerUpdateTimer !== null,
    };
  }

  /**
   * Cancel the pending peer update timer and clear pending state — for testing.
   */
  cancelPendingUpdate() {
    if (this.#peerUpdateTimer) { clearTimeout(this.#peerUpdateTimer); this.#peerUpdateTimer = null; }
    this.#pendingAdds.outbound.clear();
    this.#pendingAdds.inbound.clear();
    this.#pendingRemoves.clear();
  }

  /**
   * Inject pending adds/removes and trigger the debounce timer — for testing.
   * @param {string[]} addOutbound
   * @param {string[]} addInbound
   * @param {string[]} removes
   */
  injectPendingUpdate(addOutbound, addInbound, removes) {
    for (const k of addOutbound) this.#pendingAdds.outbound.add(k);
    for (const k of addInbound) this.#pendingAdds.inbound.add(k);
    for (const k of removes) this.#pendingRemoves.add(k);
    this.#schedulePeerUpdate();
  }

  /**
   * Clear all peers — for testing only.
   */
  reset() {
    this.#handshaking.forEach((peer) => this.#dropHandshaking(peer, CLOSE_CODES.DUPLICATE_PEER, 'reset'));
    this.#peers.clear();
    this.#inboundKeys.clear();
    this.#outboundKeys.clear();
    this.#unstableNodes.clear();
    this.#ipGroupCounts.clear();
    this.#uniqueIps.clear();
    this.#failedConnections.clear();
    this.#stopCode = null;
    this.#stopRefusalLogged = false;
    this.#undecided.forEach((timer) => { if (timer) clearTimeout(timer); });
    this.#undecided.clear();
    this.#pendingConnections.clear();
    this.#awaitingVerdict.clear();
    this.#pendingEphemerals.clear();
    [...this.#ephemeralPeers.keys()].forEach((key) => this.removeEphemeral(key));
    this.#reconnectCounts.clear();
    this.#peerTopology.clear();
    this.#peerExchangeListeners.length = 0;
    this.#pendingAdds.outbound.clear();
    this.#pendingAdds.inbound.clear();
    this.#pendingRemoves.clear();
    if (this.#peerUpdateTimer) { clearTimeout(this.#peerUpdateTimer); this.#peerUpdateTimer = null; }
    if (this.networkHealthMonitor) this.networkHealthMonitor.reset();
    this.#history = new Array(HISTORY_BUFFER_SIZE);
    this.#historyIndex = 0;
    this.#historyCount = 0;
  }

  // --- Liveness ---

}

// Singleton export
const peerManager = new FluxPeerManager();

// The connections this node holds right now, by direction, and the address it
// knows itself by - harness-only, see fluxEventBus.js.
fluxEventBus.snapshot('peers', () => {
  const describe = (peer) => ({
    ip: peer.ip,
    port: String(peer.port),
    source: peer.source,
    alive: peer.isAlive,
    connectedAt: peer.connectedAt,
    connectionId: peer.connectionId,
    authenticated: Boolean(peer.link?.authenticated),
    linkFailed: peer.link?.failed ?? null,
    handshaking: peer.handshaking,
  });
  // A connection whose link handshake has not settled is held, by direction,
  // though it has not joined the peer set.
  const handshaking = [...peerManager.handshakingValues()];
  return {
    self: peerManager.getOwnSocketAddress(),
    outbound: [...peerManager.outboundValues(), ...handshaking.filter((p) => p.direction === DIRECTION.OUTBOUND)].map(describe),
    inbound: [...peerManager.inboundValues(), ...handshaking.filter((p) => p.direction === DIRECTION.INBOUND)].map(describe),
  };
});

module.exports = {
  FluxPeerManager, peerManager, CLOSE_CODES, PEER_SOURCE, DIRECTION, FLUX_VERSION, isValidPeerKey,
};
