'use strict';

const { EventEmitter } = require('node:events');
const config = require('config');
const { FluxController } = require('./fluxController');
const { MembershipHistory } = require('./membershipHistory');
const { normalizeSocketAddress, ipsMatch, extractPort } = require('./socketAddressUtils');

const log = require('../../lib/log');

/**
 * The Fluxnode as returned by fluxd
 * @typedef {{
 *   collateral: string,
 *   txhash: string,
 *   outidx: number,
 *   ip: string,
 *   network: string,
 *   added_height: number,
 *   confirmed_height: number,
 *   last_confirmed_height: number,
 *   last_paid_height: number,
 *   tier: string,
 *   payment_address: string,
 *   pubkey: string,
 *   activesince: string,
 *   lastpaid: string,
 *   amount: string,
 *   rank: number
 * }} Fluxnode
 */

class NetworkStateManager extends EventEmitter {
  // Under the block time. A fetch finishes a moment after its block, so the next block
  // arrives a moment under a block time later, and a floor of a whole block time would
  // skip every other block.
  static #minFetchIntervalMs = config.get('networkState.minFetchIntervalMs');

  // The reporter of a link this node authenticated itself.
  static SELF_REPORTED = 'self';

  /**
   * @type {Array<Fluxnode>}
   */
  #state = [];

  #pubkeyIndex = new Map();

  #socketAddressIndex = new Map();

  // Which nodes are known to be Arcane, held against the node entries
  // themselves: by the key of the peer that reported the node as one of its
  // authenticated links, or SELF_REPORTED for a link this node authenticated.
  // A mark is bounded by the node list and leaves with its node; a rebuild
  // carries each over by address.
  #arcaneReporter = new WeakMap();
  // Keyed `txhash:outidx`. A delta identifies nodes by outpoint, so without this an
  // apply would be a linear scan of ~13k entries per changed node.
  #outpointIndex = new Map();

  // What the list WAS, provable for a bounded window — the committee-pinning
  // basis the quorum-grant plane verifies against. Fed on every state
  // transition, snapshot and delta alike.
  #membershipHistory = new MembershipHistory();

  /**
   * The transition this state was last brought to, as {height, hash}. Deltas chain by
   * hash, so this is what the next delta's `fromHash` must match. Null until a
   * snapshot anchors it.
   * @type {{height: number, hash: string} | null}
   */
  #chainAnchor = null;

  #controller = new FluxController();

  #started = false;

  // Counts the calls to stop(): a fetch or a start() that began before a stop
  // populates and arms nothing.
  #stops = 0;

  #fetchQueued = false;

  #lastFetchTime = BigInt(0);

  /**
   * @type {(() => Promise) | null}
   */
  #onStartComplete = null;

  /**
   * @type {Promise<void>}
   */
  waitStarted = new Promise((resolve) => {
    if (this.#onStartComplete) {
      resolve();
      return;
    }

    this.#onStartComplete = () => {
      resolve();
      this.#onStartComplete = () => Promise.resolve();
    };
  });

  /**
   * Whether a fetch has completed, so that what the indexes hold is what this
   * node knows about the fleet - as distinct from having populated them, which
   * an empty fleet never does.
   */
  #answerable = false;

  /**
   * @type {(() => void) | null}
   */
  #onAnswerable = null;

  /**
   * @type {Promise<void>}
   */
  #answerableWait = new Promise((resolve) => {
    this.#onAnswerable = () => {
      resolve();
      this.#onAnswerable = () => {};
    };
  });

  /**
   * @type { "polling" | "subscription" }
   */
  #updateTrigger = 'subscription';

  /**
   * @type {()=>Promise<Array<Fluxnode>>}
   */
  #stateFetcher;

  /**
   * @type {EventEmitter | nulll}
   */
  #stateEmitter = null;

  /**
   * @type {()=>Promise<void> | null}
   */
  #boundEventHandler = null;

  /**
   * Until we get onto NodeJS > 17.0.0 - we need this. I.e. we have no
   * structured clone
   */
  static deepClone(target) {
    function replacer(_key, value) {
      if (value instanceof Map) {
        return {
          dataType: 'Map',
          payload: Array.from(value.entries()),
        };
      }
      return value;
    }
    function reviver(_key, value) {
      if (typeof value === 'object' && value !== null) {
        if (value.dataType === 'Map') {
          return new Map(value.payload);
        }
      }
      return value;
    }

    const asString = JSON.stringify(target, replacer);
    const clone = JSON.parse(asString, reviver);

    return clone;
  }

  /**
   *
   * @param {()=>Promise<Array<Fluxnode>>} stateFetcher
   * @param {{intervalMs?: number}} options
   */
  constructor(stateFetcher, options = {}) {
    super();

    if (!stateFetcher || typeof stateFetcher !== 'function') {
      throw new Error('State fetcher function is mandatory');
    }

    this.#stateFetcher = stateFetcher;
    this.intervalMs = options.intervalMs || 120_000;
    this.stateEvent = options.stateEvent || null;
    this.progressEvent = options.progressEvent || null;
    this.#stateEmitter = options.stateEmitter || null;

    if (this.#stateEmitter && !this.stateEvent) {
      throw new Error('The State Event is mandatory when state emitter is used');
    }

    this.#controller.addLock('fetcher');
  }

  get lastFetchElapsedMs() {
    const now = process.hrtime.bigint();

    const elapsedMs = Number(now - this.#lastFetchTime) / 1_000_000;

    return elapsedMs;
  }

  get canFetch() {
    const canFetch = this.lastFetchElapsedMs > NetworkStateManager.#minFetchIntervalMs;

    return canFetch;
  }

  get remainingFetchSeconds() {
    const remainingSec = (NetworkStateManager.#minFetchIntervalMs - this.lastFetchElapsedMs)
      / 1000;

    const rounded = Math.round((remainingSec + Number.EPSILON) * 100) / 100;

    return rounded;
  }

  get updateTrigger() {
    return this.#updateTrigger;
  }

  get indexesReady() {
    return !this.#controller.lock.locked;
  }

  get waitIndexesReady() {
    return this.#controller.lock.waitReady();
  }

  /**
   * Resolves once a lookup can be answered truthfully.
   *
   * A node list has three conditions, not two. Never fetched: the node cannot
   * answer, and the indexing lock is free at that point, so waiting on that
   * alone reads an empty index and reports every node absent - the answer a
   * node gives about a peer it has simply not heard of yet. Fetched and empty:
   * it can answer, and "absent" is the truth. Fetched and populated: it answers
   * from the index. Only the first of those waits.
   *
   * The indexing wait then still earns its place: mid-rebuild it costs ~10ms
   * and returns the newer state.
   * @returns {Promise<void>}
   */
  async #waitAnswerable() {
    if (!this.#answerable) await this.#answerableWait;

    await this.waitIndexesReady;
  }

  /**
   * Marks the node able to answer questions about the fleet: a fetch has come
   * back and the indexes hold what it returned.
   * @returns {void}
   */
  #markAnswerable() {
    this.#answerable = true;

    if (this.#onAnswerable) this.#onAnswerable();
  }

  /**
   * Releases anything waiting to be able to answer. Called when the manager
   * stops, where no fetch is coming and a waiter would never return.
   * @returns {void}
   */
  #releaseWaiters() {
    if (this.#onStartComplete) this.#onStartComplete();

    this.#markAnswerable();
  }

  get nodeCount() {
    return this.#state.length;
  }

  get started() {
    return this.#started;
  }

  get fetchRunning() {
    const fetchLock = this.#controller.getLock('fetcher');

    return fetchLock.locked;
  }

  get fetchQueued() {
    return this.#fetchQueued;
  }

  get waitFetchComplete() {
    const fetchLock = this.#controller.getLock('fetcher');

    return fetchLock.waitReady({ waitAll: true });
  }

  /**
   * Index map. Has to be a getter and not a field, as the field doesn't update
   * the reference.
   */
  get #indexes() {
    return {
      pubkey: this.#pubkeyIndex,
      socketAddress: this.#socketAddressIndex,
    };
  }

  #setIndexes(pubkeyIndex, socketAddressIndex, outpointIndex) {
    this.#pubkeyIndex = pubkeyIndex;
    this.#socketAddressIndex = socketAddressIndex;
    this.#outpointIndex = outpointIndex;
  }

  /**
   * The key a delta identifies a node by.
   * @param {{txhash: string, outidx: number|string}} node Node or outpoint.
   * @returns {string} Outpoint key.
   */
  static outpointKey(node) {
    return `${node.txhash}:${node.outidx}`;
  }

  #indexNode(node) {
    const nodesByPubkey = this.#pubkeyIndex.get(node.pubkey)
      || this.#pubkeyIndex.set(node.pubkey, new Map()).get(node.pubkey);

    nodesByPubkey.set(node.ip, node);
    this.#socketAddressIndex.set(normalizeSocketAddress(node.ip), node);
    this.#outpointIndex.set(NetworkStateManager.outpointKey(node), node);
  }

  #deindexNode(node) {
    const nodesByPubkey = this.#pubkeyIndex.get(node.pubkey);
    if (nodesByPubkey) {
      nodesByPubkey.delete(node.ip);
      if (!nodesByPubkey.size) this.#pubkeyIndex.delete(node.pubkey);
    }

    const socketAddress = normalizeSocketAddress(node.ip);
    // Only clear the entry if it still points at this node; an ip that has moved to
    // another node must not have the new owner's entry deleted underneath it.
    if (this.#socketAddressIndex.get(socketAddress) === node) {
      this.#socketAddressIndex.delete(socketAddress);
    }

    this.#outpointIndex.delete(NetworkStateManager.outpointKey(node));
  }

  async #buildIndexes(nodes) {
    // if we are building an index already, just wait for it to finish.
    // maybe look at cancelling it in future.
    const release = await this.#controller.lock.acquire({ label: 'networkState:buildIndexes' });

    const nodeCount = nodes.length;

    const pubkeyIndex = new Map();
    const socketAddressIndex = new Map();
    const previousIndex = this.#socketAddressIndex;
    const arcaneReporter = this.#arcaneReporter;
    const outpointIndex = new Map();

    function iterIndexes(startIndex, callback) {
      const endIndex = startIndex + 1000;
      const chunk = nodes.slice(startIndex, endIndex);

      chunk.forEach((node) => {
        const nodesByPubkey = pubkeyIndex.get(node.pubkey)
          || pubkeyIndex.set(node.pubkey, new Map()).get(node.pubkey);

        nodesByPubkey.set(node.ip, node);
        // Canonicalise the socketAddress key: the daemon list may carry a
        // default-port node as either "ip" or "ip:16127". normalizeSocketAddress
        // appends the default port only to a bare ip; explicit (UPnP) ports pass
        // through unchanged. Lookups normalize the same way, so both forms resolve.
        const socketAddress = normalizeSocketAddress(node.ip);
        socketAddressIndex.set(socketAddress, node);
        outpointIndex.set(NetworkStateManager.outpointKey(node), node);
        const previous = previousIndex.get(socketAddress);
        const reporter = previous && arcaneReporter.get(previous);
        if (reporter) arcaneReporter.set(node, reporter);
      });

      if (endIndex >= nodeCount) {
        callback();
        return;
      }

      setImmediate(iterIndexes.bind(this, endIndex, callback));
    }

    // Yield to the event queue here, this way we are only ever doing O(1000),
    // instead of O(n). With around 13k nodes, this was taking on average 8ms.
    // I.e. the event queue was blocked for 8ms. Now we yield. I was using a
    // worker here, but overkill for what we are doing.

    return new Promise((resolve) => {
      iterIndexes(0, () => {
        this.#setIndexes(pubkeyIndex, socketAddressIndex, outpointIndex);
        release();
        resolve();
      });
    });
  }

  /**
   * Walks the socketAddress index from a random offset and answers with the
   * first node the rule accepts, or null when none does.
   *
   * One walk, because the two questions callers ask differ only in what they
   * exclude: "another node", and "a node that can see me from outside". When we
   * build the indexes we could also store the keys in an array, but that is
   * another array to keep in memory - O(n) here against O(1) for an array index
   * is probably the right trade.
   *
   * It answers null rather than reaching for a neighbouring entry when nothing
   * qualifies. The previous form took "the one before, or else the next" without
   * checking either existed, so a single-node fleet threw where it should have
   * said absent - and absent is a case every caller already handles, because an
   * empty index has always returned it.
   *
   * @param {(socketAddress: string, node: object) => boolean} acceptable
   * @returns {Promise<string | null>} A random socketAddress from the map
   */
  async #randomSocketAddressWhere(acceptable) {
    await this.#waitAnswerable();

    const indexSize = this.#socketAddressIndex.size;

    if (!indexSize) return null;

    const offset = Math.floor(Math.random() * indexSize);

    let position = 0;
    let firstAcceptable = null;

    // eslint-disable-next-line no-restricted-syntax
    for (const node of this.#socketAddressIndex.values()) {
      const { ip: socketAddress } = node;

      if (acceptable(socketAddress, node)) {
        if (position >= offset) return socketAddress;
        if (firstAcceptable === null) firstAcceptable = socketAddress;
      }

      position += 1;
    }

    // Everything acceptable sat before the offset, so wrap to the first of them.
    return firstAcceptable;
  }

  /**
   * A random node that is not this one.
   *
   * For talking to a peer or fetching from one, where a Flux node behind our own
   * router is a perfectly good answer.
   *
   * @param {string} localSocketAddress The ip:port of this node
   * @returns {Promise<string | null>} A random socketAddress from the map
   */
  async getRandomSocketAddress(localSocketAddress) {
    return this.#randomSocketAddressWhere(
      (socketAddress) => socketAddress !== localSocketAddress,
    );
  }

  /**
   * A random node that can observe this one from OUTSIDE its address.
   *
   * For asking a peer what our address looks like from where it stands. A node
   * sharing our public address is not outside it - its packets never leave the
   * router - so whatever it can or cannot reach says nothing about what the
   * internet can reach, which is the only question being asked. That holds
   * however the router behaves; it is not a claim about hairpinning.
   * Excluded here rather than at each caller, because the callers that need it
   * are not the only ones drawing a peer and one of them already had to write
   * the check by hand.
   *
   * Answers null when every other node shares our address, which is the honest
   * answer: there is nobody who could tell us. The caller decides what that
   * means; for the port test it means nothing was learned.
   *
   * `exclude` is how a caller asks for ANOTHER observer rather than another
   * draw: a redraw that can return the peer just asked is not a second opinion,
   * and a caller counting distinct witnesses would never reach two.
   *
   * `port` restricts the draw to nodes whose API listens on that port.
   *
   * @param {string} localSocketAddress The ip:port of this node
   * @param {{exclude?: Array<string>, port?: number}} [options] Addresses
   *   already asked, and the API port the observer must have
   * @returns {Promise<string | null>} A random socketAddress from the map
   */
  async getRandomExternalObserver(localSocketAddress, { exclude = [], port = null } = {}) {
    return this.#randomSocketAddressWhere(
      (socketAddress) => !ipsMatch(socketAddress, localSocketAddress)
        && !exclude.some((asked) => ipsMatch(socketAddress, asked))
        && (port === null || extractPort(socketAddress) === port),
    );
  }

  /**
   * Mark a listed node as Arcane, as reported by `reporter`. A node already
   * marked keeps its mark, except that this node's own authenticated link
   * replaces another's report.
   * @param {string} socketAddress
   * @param {string} reporter The reporting peer's key, or SELF_REPORTED.
   * @returns {boolean} Whether the node is listed.
   */
  markArcane(socketAddress, reporter) {
    const node = this.#socketAddressIndex.get(normalizeSocketAddress(socketAddress));
    if (!node) return false;
    if (!this.#arcaneReporter.has(node) || reporter === NetworkStateManager.SELF_REPORTED) {
      this.#arcaneReporter.set(node, reporter);
    }
    return true;
  }

  /**
   * Take a listed node's Arcane mark away: its link did not authenticate.
   * @param {string} socketAddress
   */
  unmarkArcane(socketAddress) {
    const node = this.#socketAddressIndex.get(normalizeSocketAddress(socketAddress));
    if (node) this.#arcaneReporter.delete(node);
  }

  /**
   * A peer's report of its authenticated links replaces its previous one: its
   * earlier marks go, and the listed nodes it names now are marked.
   * @param {string} reporter
   * @param {string[]} socketAddresses
   * @returns {number} How many of them are listed and now carry a mark.
   */
  replaceArcaneReport(reporter, socketAddresses) {
    // eslint-disable-next-line no-restricted-syntax
    for (const node of this.#socketAddressIndex.values()) {
      if (this.#arcaneReporter.get(node) === reporter) this.#arcaneReporter.delete(node);
    }
    return socketAddresses.filter((socketAddress) => this.markArcane(socketAddress, reporter)).length;
  }

  /**
   * A random listed node marked Arcane, other than this one.
   * @param {string} localSocketAddress
   * @param {(socketAddress: string, reporter: string) => boolean} [avoid]
   * @returns {Promise<{socketAddress: string, reporter: string}|null>}
   */
  async getRandomArcaneSocketAddress(localSocketAddress, avoid = () => false) {
    const socketAddress = await this.#randomSocketAddressWhere((candidate, node) => {
      const reporter = this.#arcaneReporter.get(node);
      return Boolean(reporter) && candidate !== localSocketAddress && !avoid(candidate, reporter);
    });
    if (!socketAddress) return null;
    const node = this.#socketAddressIndex.get(normalizeSocketAddress(socketAddress));
    return { socketAddress, reporter: this.#arcaneReporter.get(node) };
  }

  /**
   * Returns up to `count` random socket addresses from the network state.
   *   options.excludeSocketAddress - never return this address, nor any address that
   *     shares its prefix.
   *   options.distinctPrefixes - returned addresses each have a distinct prefix, so a
   *     caller needing independent observers (e.g. the port-reachability probe) does
   *     not get same-subnet, shared-fate peers.
   *   options.prefixLength - bits of IP prefix (whole octets, default 16) defining
   *     "same network" for both exclusion and distinctness.
   * Fewer than `count` may be returned if the filtered pool is smaller.
   * @param {number} count
   * @param {{excludeSocketAddress?: string, distinctPrefixes?: boolean, prefixLength?: number}} options
   * @returns {Promise<string[]>}
   */
  async getRandomSocketAddressSample(count, options = {}) {
    await this.waitIndexesReady;

    const indexSize = this.#socketAddressIndex.size;
    if (!indexSize || count <= 0) return [];

    const { excludeSocketAddress = null, distinctPrefixes = false, prefixLength = 16 } = options;
    const excludePrefix = excludeSocketAddress ? ipPrefix(excludeSocketAddress, prefixLength) : null;

    // Walk the index from a random offset, collecting addresses that pass the filters
    // until we have `count`. Single pass, O(indexSize) worst case.
    const nodes = Array.from(this.#socketAddressIndex.values());
    const start = Math.floor(Math.random() * indexSize);
    const seenPrefixes = new Set();
    const picked = [];

    for (let n = 0; n < indexSize && picked.length < count; n += 1) {
      const { ip: socketAddress } = nodes[(start + n) % indexSize];
      if (excludeSocketAddress && socketAddress === excludeSocketAddress) {
        // eslint-disable-next-line no-continue
        continue;
      }
      const prefix = ipPrefix(socketAddress, prefixLength);
      if (excludePrefix && prefix === excludePrefix) {
        // eslint-disable-next-line no-continue
        continue;
      }
      if (distinctPrefixes) {
        if (seenPrefixes.has(prefix)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        seenPrefixes.add(prefix);
      }
      picked.push(socketAddress);
    }

    return picked;
  }

  /**
   *
   * @param {{sort?: boolean}} options
   */
  state(options = {}) {
    const sort = options.sort || false;

    const clone = Array.from(this.#state);

    if (!sort) return clone;

    // A total order: ascending by the block a node joined in, then descending
    // by txhash, then ascending by output index, for collaterals one transaction
    // funded. Nodes that joined in the same block must come out in the same
    // order on every call, or the deterministic peers drawn from this list move
    // between them on each discovery pass.
    clone.sort((a, b) => {
      if (a.added_height > b.added_height) return 1;
      if (b.added_height > a.added_height) return -1;
      if (b.txhash > a.txhash) return 1;
      if (a.txhash > b.txhash) return -1;
      return Number(a.outidx) - Number(b.outidx);
    });

    return clone;
  }

  /**
   * Replaces the held state with an atomic snapshot and anchors it to that block.
   *
   * The snapshot RPC returns height, blockhash and nodes under one lock, which is why
   * it is used rather than the plain list: an anchor taken from a separate call could
   * name a block the node set never matched.
   *
   * @param {Array<Fluxnode>} nodes The snapshot's node list.
   * @param {number} height Snapshot height.
   * @param {string} hash Snapshot block hash.
   * @returns {Promise<void>} Resolves once indexes are rebuilt.
   */
  async applySnapshot(nodes, height, hash) {
    if (!Array.isArray(nodes) || !nodes.length) {
      throw new Error('Refusing to replace network state with an empty snapshot');
    }

    const populated = Boolean(this.#state.length);

    this.#state = nodes;
    await this.#buildIndexes(this.#state);
    // A snapshot is a population: lookups answer from it. After the build,
    // never before it, so a waiter cannot read the empty index.
    this.#markAnswerable();
    this.#chainAnchor = { height, hash };
    this.#membershipHistory.record(this.#state, this.#chainAnchor);

    log.info(`Network state snapshot applied at ${height}: ${nodes.length} nodes`);

    if (!populated) {
      this.emit('populated');
      if (this.#onStartComplete) this.#onStartComplete();
      this.#started = true;
    }

    this.emit('updated');
  }

  /**
   * The transition this state currently sits at, or null if unanchored.
   * @returns {{height: number, hash: string} | null} Anchor.
   */
  get chainAnchor() {
    return this.#chainAnchor ? { ...this.#chainAnchor } : null;
  }

  /**
   * Anchors the state to a block, so subsequent deltas can be chained onto it. Set
   * from the snapshot that produced the state.
   * @param {number} height Snapshot height.
   * @param {string} hash Snapshot block hash.
   * @returns {void}
   */
  setChainAnchor(height, hash) {
    this.#chainAnchor = hash ? { height, hash } : null;
  }

  /**
   * Applies one fluxnodelistdelta to the held state.
   *
   * Deltas are final state rather than an event log: a node that was added, removed
   * and re-added inside one block arrives as a single update, so every entry is
   * applied as an overwrite and never replayed.
   *
   * Rejected rather than force-applied when it does not chain onto what we hold — the
   * caller's repair is a full snapshot, because a delta stream has no replay. Height
   * is not the test: after a reorg it can go backwards or repeat, so the hash is what
   * decides.
   *
   * @param {object} delta Decoded fluxnodelistdelta.
   * @param {(outpoints: Array<object>) => Promise<Array<object>>} resolveAdded Called
   *   with the outpoints of added nodes, returns their full records. Adds carry fewer
   *   fields on the wire than the list exposes — `added_height` and `payment_address`
   *   are not in the delta — and both have consumers.
   * @returns {Promise<{applied: boolean, code?: string, reason?: string}>} Outcome.
   *   `code` is the stable token to branch on; `reason` carries the detail for a log.
   */
  async applyDelta(delta, resolveAdded) {
    if (!this.#chainAnchor) {
      return { applied: false, code: 'not_anchored', reason: 'state is not anchored to a block' };
    }

    if (delta.fromHash !== this.#chainAnchor.hash) {
      return {
        applied: false,
        code: 'chain_mismatch',
        reason: `delta starts at ${delta.fromHash.slice(0, 16)} but state is at ${this.#chainAnchor.hash.slice(0, 16)}`,
      };
    }

    let added = [];
    if (delta.added.length) {
      added = await resolveAdded(delta.added);

      if (added.length !== delta.added.length) {
        return {
          applied: false,
          code: 'unresolved_additions',
          reason: `resolved ${added.length} of ${delta.added.length} added nodes`,
        };
      }
    }

    const removedKeys = new Set(
      delta.removed.map((outpoint) => `${outpoint.txid}:${outpoint.index}`),
    );

    removedKeys.forEach((key) => {
      const node = this.#outpointIndex.get(key);
      if (node) this.#deindexNode(node);
    });

    delta.updated.forEach((entry) => {
      const key = NetworkStateManager.outpointKey(entry);
      const existing = this.#outpointIndex.get(key);

      // An update for a node we never held cannot be merged onto anything. Rather
      // than invent a partial record, let it surface as a mismatch at the next
      // snapshot comparison.
      if (!existing) return;

      // The ip is an index key, so a move has to be re-keyed rather than overwritten
      // in place.
      const ipChanged = existing.ip !== entry.ip;
      if (ipChanged) this.#deindexNode(existing);

      existing.ip = entry.ip;
      existing.tier = entry.tier;
      existing.confirmed_height = entry.confirmedHeight;
      existing.last_paid_height = entry.lastPaidHeight;
      existing.pubkey = entry.pubkey;

      if (ipChanged) this.#indexNode(existing);
    });

    if (removedKeys.size) {
      this.#state = this.#state.filter(
        (node) => !removedKeys.has(NetworkStateManager.outpointKey(node)),
      );
    }

    added.forEach((node) => {
      const key = NetworkStateManager.outpointKey(node);
      if (this.#outpointIndex.has(key)) return;

      this.#state.push(node);
      this.#indexNode(node);
    });

    this.#chainAnchor = { height: delta.toHeight, hash: delta.toHash };
    this.#membershipHistory.record(this.#state, this.#chainAnchor);

    log.info(
      `Network state delta ${delta.fromHeight}->${delta.toHeight}: `
      + `+${added.length} -${removedKeys.size} ~${delta.updated.length} (total: ${this.#state.length})`,
    );

    this.emit('updated');
    return { applied: true };
  }

  /**
   * The membership history the state transitions have fed — fingerprints,
   * reconstruction, and the height resolver, for the committee-pinning
   * consumers.
   * @returns {MembershipHistory}
   */
  get membershipHistory() {
    return this.#membershipHistory;
  }

  reset() {
    this.#stateEmitter = null;
    this.#pubkeyIndex = new Map();
    this.#socketAddressIndex = new Map();
    this.#outpointIndex = new Map();
    this.#chainAnchor = null;
    this.#state = [];
    // Back to un-started, which is the whole point of this method: the indexes
    // above are empty again, so the manager must not go on saying it can answer
    // from them. stop() releases anyone already waiting before it gets here, so
    // rewinding cannot strand them - it only means the next start() has to
    // fetch before anyone is answered, exactly as a freshly built one does.
    this.#answerable = false;
    this.#answerableWait = new Promise((resolve) => {
      this.#onAnswerable = () => {
        resolve();
        this.#onAnswerable = () => {};
      };
    });
    this.#started = false;
    this.#membershipHistory.reset();
  }

  /**
   *
   * @param {number?} blockHeight Just for logging (from event emitter)
   * @returns {Promise<void>}
   */
  async fetchNetworkState(blockHeight = null) {
    // always use monotonic clock for any elapsed times
    const start = process.hrtime.bigint();
    const stops = this.#stops;
    const populated = Boolean(this.#state.length);

    let state = [];

    // on start, we loop until we have started. Then we only try fetch
    // once - if it fails, we give up (and let it retry on the next block)

    do {
      if (this.#controller.aborted) break;

      const fetchStart = process.hrtime.bigint();
      const fetchLock = this.#controller.getLock('fetcher');

      // eslint-disable-next-line no-await-in-loop
      const releaseFetch = await fetchLock.acquire({ label: 'networkState:fetcher' });
      try {
        // eslint-disable-next-line no-await-in-loop
        state = await this.#stateFetcher().catch((err) => {
          log.warn(`Network state fetcher error: ${err.message}`);
          return [];
        });
      } finally {
        releaseFetch();
      }

      const fetchEnd = process.hrtime.bigint();

      this.#lastFetchTime = fetchEnd;

      const fetchElapsed = Number(fetchEnd - fetchStart) / 1_000_000;

      const rounded = Math.round((fetchElapsed + Number.EPSILON) * 100) / 100;

      const elapsedMsg = `Network state fetch finished, elapsed: ${rounded} ms`;
      // We run first time without a blockheight, only on events do we get the height
      const blockMsg = blockHeight ? `. Block height: ${blockHeight}` : '';
      log.info(elapsedMsg + blockMsg);

      if (!state.length) {
        // An empty list is an answer, so lookups stop waiting here even though
        // the loop keeps asking - it retries for a fleet, not for the ability
        // to say there isn't one.
        this.#markAnswerable();
        // eslint-disable-next-line no-await-in-loop
        await this.#controller.sleep(15_000);
      }
    } while (!populated && !state.length);

    if (state.length && this.#stops === stops) {
      this.#state = state;

      const indexStart = process.hrtime.bigint();

      await this.#buildIndexes(this.#state);

      const indexElapsed = Number(process.hrtime.bigint() - indexStart) / 1_000_000;

      const rounded = Math.round((indexElapsed + Number.EPSILON) * 100) / 100;

      const pubkeySize = this.#pubkeyIndex.size;
      const socketAddressSize = this.#socketAddressIndex.size;

      log.info(
        'Network State Indexes created, nodes found: '
        + `${state.length}, elapsed: ${rounded} ms`,
      );

      log.info(
        `pubkeyIndexSize: ${pubkeySize}, socketAddressSize: ${socketAddressSize}`,
      );

      // after the build, never before it: between the fetch returning and the
      // indexes being swapped in, the index a waiter would read is still empty
      this.#markAnswerable();

      if (!populated) {
        this.emit('populated');
        if (this.#onStartComplete) this.#onStartComplete();
        this.#started = true;
      }

      this.emit('updated');
    }

    const elapsed = Number(process.hrtime.bigint() - start) / 1_000_000;

    // min sleep period is 1s
    const sleepMs = Math.max(1000, this.intervalMs - elapsed);
    return sleepMs;
  }

  #startPolling() {
    this.#controller.startLoop(this.fetchNetworkState.bind(this));
  }

  #startEventEmitter() {
    const handler = async (blockHeight) => {
      if (!this.canFetch) {
        log.info(
          'Throttling networkUpdate - using cached nodelist '
          + `(${this.nodeCount} nodes). Next call allowed in ${this.remainingFetchSeconds}s`,
        );

        return;
      }

      if (this.#fetchQueued) {
        log.info(
          `Block ${blockHeight} received but a fetch `
          + 'is already queued... skipping',
        );

        return;
      }

      if (this.fetchRunning) {
        log.info(
          // eslint-disable-next-line no-useless-concat
          'Block received but fetching in progress... ' + 'queueing next fetch',
        );

        this.#fetchQueued = true;
        await this.waitFetchComplete;
        this.#fetchQueued = false;
      }

      await this.fetchNetworkState(blockHeight);
    };

    this.#boundEventHandler = handler;

    this.#stateEmitter.on(this.stateEvent, handler);
    if (this.progressEvent) {
      this.#stateEmitter.on(this.progressEvent, handler);
    }
  }

  async start() {
    const stops = this.#stops;
    await this.fetchNetworkState();
    await this.waitStarted;

    // Only a manager that got its list, and has not been stopped since this
    // start began, runs a loop to keep it fresh. The abort flag cannot be read
    // for it: abort() installs a fresh AbortController on its way out.
    if (this.#stops !== stops || !this.#started) return;

    const updater = this.#stateEmitter && this.stateEvent
      ? this.#startEventEmitter
      : this.#startPolling;

    updater.bind(this)();
  }

  async stop() {
    this.#stops += 1;
    await this.#controller.abort();

    this.#releaseWaiters();

    if (this.#stateEmitter && this.#boundEventHandler) {
      this.#stateEmitter.removeListener(this.stateEvent, this.#boundEventHandler);
      if (this.progressEvent) {
        this.#stateEmitter.removeListener(this.progressEvent, this.#boundEventHandler);
      }
      this.#boundEventHandler = null;
    }

    this.reset();
  }

  /**
   * Find node(s) in the fluxnode network state by either pubkey or socketAddress
   *
   * @param {string} filter pubkey or socketAddress (ip:port)
   * @param {"pubkey" | "socketAddress"} type
   * @returns {Promise<Map<string, Fluxnode>> | Fluxnode | null>} Clone of the state
   */
  async search(filter, type) {
    const invalidInput = !filter || typeof filter !== 'string' || typeof type !== 'string';

    if (invalidInput) return null;

    if (!Object.keys(this.#indexes).includes(type)) return null;

    await this.#waitAnswerable();

    const key = type === 'socketAddress' ? normalizeSocketAddress(filter) : filter;
    const cached = this.#indexes[type].get(key);
    const clone = cached ? NetworkStateManager.deepClone(cached) : null;

    return clone;
  }

  /**
   * Verify if node is in network state. Filter by either pubkey or socketAddress
   *
   * @param {string} filter pubkey or socketAddress (ip:port)
   * @param {"pubkey" | "socketAddress"} type
   * @returns {Promise<boolean>} If the target exists in the state
   */
  async includes(filter, type) {
    if (!filter) return false;
    if (!Object.keys(this.#indexes).includes(type)) return false;

    await this.#waitAnswerable();

    const key = type === 'socketAddress' ? normalizeSocketAddress(filter) : filter;
    const found = this.#indexes[type].has(key);

    return found;
  }
}

async function main() {
  // eslint-disable-next-line global-require
  const daemonServiceFluxnodeRpcs = require('../daemonService/daemonServiceFluxnodeRpcs');

  const fetcher = async (filter = null) => {
    const options = { params: { filter }, query: { filter: null } };

    const res = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(options);

    if (res.status === 'success') {
      return res.data;
    }
    console.log('fetcher says no');
    return [];
  };

  const network = new NetworkStateManager(fetcher, { intervalMs: 120_000, zmqEndpoint: 'tcp://127.0.0.1:28332' });
  network.on('updated', () => {
    console.log('received updated event');
  });
  network.on('populated', async () => {
    console.log('received populated event');
    console.log('Search result populated:', await network.search('212.71.244.159:16137', 'socketAddress'));
  });
  network.start();
  setInterval(async () => {
    // await network.search('212.71.244.159:16137', 'socketAddress');
    console.log('Search pubkey:', await network.search('045ae66321cfc172086d79252323b6cd4b83460e580e88f220582affda8a83b3ec68078ad80f7e465c42c3ef9bc01b912b3663e2ba09057bc43fbedf0afa9f3864', 'pubkey'));
  }, 5000);
}

if (require.main === module) {
  main();
}

/**
 * The network prefix of a socketAddress ('ip:port' or 'ip') at the given bit
 * length, in whole octets (16 -> first two octets, 24 -> three, 32 -> full IP).
 * Used to keep randomly-sampled peers in distinct networks - same-prefix nodes
 * share routing fate, so their port-reachability verdicts are not independent.
 * @param {string} socketAddress
 * @param {number} prefixLength - bits (16/24/32)
 * @returns {string}
 */
function ipPrefix(socketAddress, prefixLength) {
  const ip = socketAddress.includes(':') ? socketAddress.slice(0, socketAddress.indexOf(':')) : socketAddress;
  const octets = Math.max(1, Math.min(4, Math.floor(prefixLength / 8)));
  const parts = ip.split('.');
  if (parts.length !== 4) return ip;
  const prefix = parts.slice(0, octets).join('.');
  return prefix;
}

module.exports = { NetworkStateManager };

// interesting stuff:

// 6 nodes with no ip address

// ~ 420ms fetch time (on localhost) ~ 8.2Mb i/o. Not sure if this is time for fluxd
// to generate the list, or for the actual i/o on localhost.

// ~ 20ms to build cache. This was 8ms under no load, so obviously, yielding
// to the event queue is a good thing as there is other work to be done.

// if we need to search... we wait for indexes. What about if fetching?
// do we try for a search without waiting, then if a cache miss, we wait for
// the search to finish?

// fetching state
// Fetch finished, elapsed ms: 418.639369
// Nodes found: 13047
// Setting state and indexes
// pubkeyIndexSize: 3011
// socketAddressIndexSize: 13041
// Indexes created, elapsed ms: 18.25089
// New Flux App Removed message received.
