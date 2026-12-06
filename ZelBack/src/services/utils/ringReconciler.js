'use strict';

const { OUTBOUND_FLOOR, M_OWNERS } = require('./peerRings');
const { DIAL_PLAN } = require('./flapLadder');

const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');
const { extractIp } = require('./socketAddressUtils');
const { DESIGNATED_DIALER } = require('./peerCapabilities');

// The rings maintenance loop: reconcile, do not discover.
// duties(me) is a pure function of the committed list, so there is nothing to
// search for — compare the set that should be held against the set that is,
// and repair the difference. Event-driven: a dropped connection or a list
// change schedules a pass; the periodic sweep is a backstop for a missed
// event, never the mechanism.
//
// Floor accounting: a duty counts
// toward the outbound floor while PENDING (dial in flight) or CONNECTED
// outbound; only a dial that RESOLVED with an error discounts it. No timer
// anywhere — the dial's own resolution is the event. A duty held as inbound
// (the far end won the race) costs no dial and clears no gate. Top-ups are
// ring successors, non-witness by construction, opened below the floor and
// released hysteretically — never the instant the count recovers.

const RELEASE_MARGIN = 2;

// How many failed dials in a row to a duty this node has held are a suspicion:
// its connection can be lost where the juror could not name the node, at an address
// the list has yet to reach, and the dials are then the only trace of it.
const REPEATED_DIAL_FAILURES = 2;

const DUTY_STATE = Object.freeze({
  PENDING: 'pending',
  CONNECTED: 'connected',
  FAILED: 'failed',
  // The network certified this duty down: not dialed, counts for nothing,
  // a substitute covers the slot until the subject returns.
  STOOD_DOWN: 'stood_down',
  // A mutual duty the peer is the designated dialer of, and dials by that rule:
  // not dialed here, counts for nothing toward this node's outbound.
  PEER_DIALS: 'peer_dials',
});


class RingReconciler {
  /** @type {object} */
  #deps;

  /** @type {Map<string, {state: string, socketAddress: string}>} outpoint → duty state */
  #duties = new Map();

  /** @type {Map<string, {state: string, socketAddress: string}>} outpoint → top-up state */
  #topups = new Map();

  /** @type {Set<string>} duties held at any address since this node started */
  #dutiesHeld = new Set();

  /** @type {Map<string, number>} outpoint → failed dials in a row */
  #failedDials = new Map();

  /** @type {Set<string>} mutual duties whose peer advertised DESIGNATED_DIALER while held */
  #followsRule = new Set();

  /** @type {Map<string, {state: string}>} socket address → authenticated-link dial */
  #links = new Map();

  #passRunning = false;

  #passQueued = false;

  #sweepTimer = null;

  #started = false;

  #floor;

  #releaseMargin;

  #askThreshold;

  #heldOut = false;

  /**
   * @param {object} deps every side effect, injected
   * @param {() => object|null} deps.topology the NodeDownTopology, or null before start
   * @param {() => string|null} deps.myOutpoint this node's collateral outpoint
   * @param {(outpoint: string) => string|null} deps.resolveOutpoint outpoint → dialable ip:port
   * @param {(socketAddress: string) => boolean} deps.isHeld a connection exists, either direction
   * @param {(socketAddress: string) => ('outbound'|'inbound'|null)} deps.heldDirection
   * @param {(socketAddress: string) => boolean} deps.mayDial per-target backoff gate
   * @param {(socketAddress: string, opts: {witness: boolean, replaceHeld?: boolean}) => Promise<boolean>} deps.dial
   *   replaceHeld: dial a peer held inbound, for the crossing to keep this
   *   node's connection
   *   resolves true on an established connection, false on a resolved failure
   * @param {(socketAddress: string, reason: string) => void} deps.drop close a held connection
   * @param {(socketAddress: string) => void} deps.ask request an inbound dial-back
   * @param {() => number} deps.inboundCount
   * @param {(outpoint: string) => Promise<boolean>} [deps.stoodDown] the network holds
   *   the node out: certified down, or quarantined past the certificate
   * @param {() => Promise<{lockedOut: boolean, count: number, liftsAt: number|null}>}
   *   [deps.selfLockout] the same reading on THIS node: while it is locked out it
   *   dials nobody and asks nobody, and resumes at the lift its own rows name
   * @param {(outpoint: string) => string} [deps.dialPlan] the mild tier's order for
   *   the duty's dial, a flapLadder DIAL_PLAN; eager when absent
   * @param {(outpoint: string) => void} [deps.noteDutyUnreachable] a duty this node has
   *   held failed REPEATED_DIAL_FAILURES dials or more in a row
   * @param {(outpoint: string) => void} [deps.noteContact] the duty was dialed or is
   *   held this pass — the ladder's clock
   * @param {(socketAddress: string, capability: string) => boolean} [deps.peerAdvertises]
   *   the held peer at the address advertised the capability
   * @param {() => number} [deps.linkTarget] the authenticated links on distinct IPs
   *   this node keeps; 0, or absent, holds none
   * @param {() => string[]} [deps.linkedIps] the IPs this node holds an authenticated link to
   * @param {(avoid: (socketAddress: string, reporter: string) => boolean) =>
   *   Promise<{socketAddress: string, reporter: string}|null>} [deps.arcaneCandidate]
   *   a node marked Arcane, drawn at random from the whole node list, and the peer
   *   that reported it, or null when every marked node is avoided
   * @param {string} [deps.selfReporter] the reporter of a mark this node made itself
   * @param {(ip: string) => string} [deps.ipGroupOf] the IP group an address is in
   * @param {(socketAddress: string) => boolean} [deps.mayDialLink] this node may open an
   *   outbound connection to the address
   * @param {(socketAddress: string) => Promise<boolean|null>} [deps.dialLink] resolves
   *   true when the connection joins authenticated, false when it does not (a joined
   *   connection opened for it is closed), null when no dial was made
   * @param {(socketAddress: string) => void} [deps.unmarkArcane] drop a node's Arcane mark
   * @param {object} [options]
   * @param {number} [options.floor] outbound connection floor
   * @param {number} [options.releaseMargin] hysteresis above the floor
   * @param {number} [options.askThreshold] inbound below which the jury is asked
   * @param {number} [options.sweepIntervalMs] backstop sweep cadence
   */
  constructor(deps, options = {}) {
    this.#deps = deps;
    this.#floor = options.floor ?? OUTBOUND_FLOOR;
    this.#releaseMargin = options.releaseMargin ?? RELEASE_MARGIN;
    this.#askThreshold = options.askThreshold ?? M_OWNERS - 4;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 120_000;
  }

  /** Runs the first pass immediately: a starting node's whole set is missing
   *  at once, and the ask must fire on start, not on a timer. */
  start() {
    if (this.#started) return;
    this.#started = true;
    this.#sweepTimer = setInterval(() => this.schedule('sweep'), this.sweepIntervalMs);
    if (this.#sweepTimer.unref) this.#sweepTimer.unref();
    this.schedule('start');
  }

  stop() {
    this.#started = false;
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    this.#sweepTimer = null;
  }

  /**
   * Request a reconcile pass. Coalesces: a pass already running marks a rerun
   * rather than stacking, so event bursts (a fleet restart, a list change)
   * cost one extra pass, not one per event.
   *
   * @param {string} reason for the journal only
   * @returns {Promise<void>}
   */
  async schedule(reason) {
    if (!this.#started) return;
    if (this.#passRunning) {
      this.#passQueued = true;
      return;
    }
    this.#passRunning = true;
    try {
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RING_BEFORE_PASS);
      await this.#pass(reason);
    } catch (error) {
      log.error(`ringReconciler pass failed: ${error.message}`);
    } finally {
      this.#passRunning = false;
      if (this.#passQueued) {
        this.#passQueued = false;
        setImmediate(() => this.schedule('rerun'));
      }
    }
  }

  /** Pending dials and outbound-labelled connections, duties and top-ups
   *  alike. A written-off target (last dial resolved failed) counts for
   *  nothing even while a retry is in flight — only a success reinstates it,
   *  or a corpse's retries hold the shortfall shut. */
  #outboundStanding() {
    let count = 0;
    const tally = (entry) => {
      if (entry.writtenOff) return;
      if (entry.state === DUTY_STATE.PENDING) count += 1;
      else if (
        entry.state === DUTY_STATE.CONNECTED
        && this.#deps.heldDirection(entry.socketAddress) === 'outbound'
      ) count += 1;
    };
    this.#duties.forEach(tally);
    this.#topups.forEach(tally);
    return count;
  }

  #dialTracked(map, outpoint, socketAddress, witness, writtenOff = false) {
    map.set(outpoint, { state: DUTY_STATE.PENDING, socketAddress, writtenOff });
    const settle = (connected) => {
      const entry = map.get(outpoint);
      if (!entry || entry.socketAddress !== socketAddress) return;
      entry.state = connected ? DUTY_STATE.CONNECTED : DUTY_STATE.FAILED;
      // null = indeterminate (a dial was already in flight): that dial's own
      // resolution is the event; only a resolved dial moves the write-off
      // or runs another pass.
      if (connected !== null) entry.writtenOff = !connected;
      this.#noteDutyDial(outpoint, connected);
      if (connected === false) this.schedule('dial-failed');
    };
    this.#deps.dial(socketAddress, { witness }).then(settle).catch(() => settle(false));
  }

  /** @param {string} outpoint a duty just dialed @param {boolean|null} connected */
  #noteDutyDial(outpoint, connected) {
    if (connected === null) return;
    if (connected) {
      this.#noteDutyHeld(outpoint);
      return;
    }
    if (!this.#dutiesHeld.has(outpoint)) return;
    const failed = (this.#failedDials.get(outpoint) ?? 0) + 1;
    this.#failedDials.set(outpoint, failed);
    if (failed >= REPEATED_DIAL_FAILURES && this.#deps.noteDutyUnreachable) this.#deps.noteDutyUnreachable(outpoint);
  }

  #noteDutyHeld(outpoint) {
    this.#dutiesHeld.add(outpoint);
    this.#failedDials.delete(outpoint);
  }

  /**
   * Authenticated links: an Arcane node keeps linkTarget of them on distinct IPs,
   * dialling nodes its Arcane peers report having authenticated. Short of the
   * target, a pass dials one candidate per missing link, drawn at random from the
   * whole node list so the links stay as mixed as the rest of the peer set: no two
   * on one IP group, none in this node's own, and at most one per reporter, so no
   * peer decides where a node's links go. A dial in flight counts toward the
   * target until it resolves; a node whose link does not authenticate loses its
   * mark. A link is never released for being over the target. A node that is one
   * of this node's duties or top-ups is the ring's to hold, by the ring's rules: a
   * link dialled to it would be one the ring drops.
   */
  async #holdLinks() {
    this.#links.forEach((entry, socketAddress) => {
      if (entry.state !== DUTY_STATE.PENDING) this.#links.delete(socketAddress);
    });
    const target = this.#deps.linkTarget ? this.#deps.linkTarget() : 0;
    if (target <= 0) return;
    const linked = new Set(this.#deps.linkedIps());
    const pending = new Set([...this.#links.keys()].map(extractIp));
    let short = target - linked.size - [...pending].filter((ip) => !linked.has(ip)).length;
    const reporters = new Set();
    const groups = new Set();
    const ring = new Set([...this.#duties.values(), ...this.#topups.values()].map((entry) => entry.socketAddress));
    while (short > 0) {
      // eslint-disable-next-line no-await-in-loop
      const candidate = await this.#deps.arcaneCandidate((socketAddress, reporter) => {
        const ip = extractIp(socketAddress);
        return ring.has(socketAddress) || linked.has(ip) || pending.has(ip)
          || groups.has(this.#deps.ipGroupOf(ip))
          || (reporter !== this.#deps.selfReporter && reporters.has(reporter))
          || this.#deps.isHeld(socketAddress)
          || !this.#deps.mayDial(socketAddress)
          || !this.#deps.mayDialLink(socketAddress);
      });
      if (!candidate) break;
      const ip = extractIp(candidate.socketAddress);
      reporters.add(candidate.reporter);
      groups.add(this.#deps.ipGroupOf(ip));
      pending.add(ip);
      this.#dialLink(candidate.socketAddress);
      short -= 1;
    }
  }

  #dialLink(socketAddress) {
    const entry = { state: DUTY_STATE.PENDING };
    this.#links.set(socketAddress, entry);
    const settle = (authenticated) => {
      entry.state = authenticated ? DUTY_STATE.CONNECTED : DUTY_STATE.FAILED;
      if (authenticated === false) {
        this.#deps.unmarkArcane(socketAddress);
        this.schedule('link-failed');
      }
    };
    this.#deps.dialLink(socketAddress).then(settle).catch(() => settle(false));
  }

  /**
   * One round of top-up dials over the ring successors, then another for
   * every candidate the network holds out — a certified-down or quarantined
   * node is no more a substitute than it is a duty, and the walk must look
   * past it exactly as it looks past a duty. Ends when the slots are covered
   * or the walk runs dry.
   */
  async #openTopUps(topology, myOutpoint, want, exclude) {
    if (want <= 0) return;
    const candidates = topology.ringSuccessors(myOutpoint, want, exclude);
    if (!candidates.length) return;
    candidates.forEach((candidate) => exclude.add(candidate.outpoint));
    const heldOut = await Promise.all(candidates.map(
      (candidate) => (this.#deps.stoodDown ? this.#deps.stoodDown(candidate.outpoint) : false),
    ));
    let skipped = 0;
    candidates.forEach((candidate, i) => {
      if (heldOut[i]) {
        skipped += 1;
        return;
      }
      const socketAddress = this.#deps.resolveOutpoint(candidate.outpoint);
      if (!socketAddress || !this.#deps.mayDial(socketAddress)) return;
      this.#dialTracked(this.#topups, candidate.outpoint, socketAddress, false);
    });
    await this.#openTopUps(topology, myOutpoint, skipped, exclude);
  }

  async #pass(reason) {
    const topology = this.#deps.topology();
    const myOutpoint = this.#deps.myOutpoint();
    if (!topology || !myOutpoint) return;

    // A node the network holds out dials nobody and asks nobody: the
    // starvation is the point, and the lift is a known instant from its own
    // rows, not a wait for information — the next pass after it dials again.
    if (this.#deps.selfLockout) {
      const lockout = await this.#deps.selfLockout();
      if (lockout.lockedOut) {
        if (!this.#heldOut) {
          this.#heldOut = true;
          const lifts = lockout.liftsAt ? new Date(lockout.liftsAt).toISOString() : 'unknown';
          log.warn(`ringReconciler: this node is locked out (${lockout.count} certifications standing) until ${lifts}; dialling nobody`);
        }
        return;
      }
      if (this.#heldOut) {
        this.#heldOut = false;
        log.info('ringReconciler: the lockout has lifted; dialling resumes');
      }
    }

    const duties = topology.duties(myOutpoint);
    if (duties === null) return; // not on the list — nothing is owed by or to us

    // --- duties: reconcile against held PEERS, either direction ---
    // Standing before this pass's own dials: a damped duty takes a slot
    // lazily, only when the floor is covered without it.
    const standingBefore = this.#outboundStanding();
    // While the list names an address this node has left, a peer would dial
    // that: every duty is this node's to dial until the list follows it.
    const listedElsewhere = this.#deps.listedElsewhere ? this.#deps.listedElsewhere() : false;
    const current = new Map();
    const standings = await Promise.all(duties.map(async (duty) => ({
      duty,
      stoodDown: this.#deps.stoodDown ? await this.#deps.stoodDown(duty.outpoint) : false,
    })));
    standings.forEach(({ duty, stoodDown }) => {
      const socketAddress = this.#deps.resolveOutpoint(duty.outpoint);
      if (!socketAddress) return;
      const known = this.#duties.get(duty.outpoint);

      if (stoodDown) {
        current.set(duty.outpoint, { state: DUTY_STATE.STOOD_DOWN, socketAddress, writtenOff: true });
        return;
      }
      // A mutual duty's one connection is its designated dialer's, once the peer
      // has shown it follows that rule; a peer not known to follow it is dialed
      // as any duty is. The peer's: not dialed here, and a connection this node
      // holds stays until the peer's replaces it. This node's: a connection the
      // peer opened is replaced by this node's own, swapped in one step by the
      // crossing (FluxPeerManager.crossingSurvivor), so the pair is never
      // without one.
      const dialer = topology.designatedDialer ? topology.designatedDialer(myOutpoint, duty.outpoint) : null;
      if (dialer !== null && this.#deps.isHeld(socketAddress)) {
        if (this.#deps.peerAdvertises && this.#deps.peerAdvertises(socketAddress, DESIGNATED_DIALER)) {
          this.#followsRule.add(duty.outpoint);
        } else {
          this.#followsRule.delete(duty.outpoint);
        }
      }
      if (this.#followsRule.has(duty.outpoint) && !listedElsewhere) {
        if (dialer === 'peer' && !this.#deps.isHeld(socketAddress)) {
          current.set(duty.outpoint, { state: DUTY_STATE.PEER_DIALS, socketAddress, writtenOff: true });
          return;
        }
        if (dialer === 'self' && this.#deps.isHeld(socketAddress) && this.#deps.heldDirection(socketAddress) === 'inbound') {
          this.#deps.dial(socketAddress, { witness: true, replaceHeld: true }).catch(() => {});
        }
      }
      if (this.#deps.isHeld(socketAddress)) {
        current.set(duty.outpoint, { state: DUTY_STATE.CONNECTED, socketAddress, writtenOff: false });
        this.#noteDutyHeld(duty.outpoint);
        if (this.#deps.noteContact) this.#deps.noteContact(duty.outpoint);
        return;
      }
      if (known && known.socketAddress === socketAddress && known.state === DUTY_STATE.PENDING) {
        current.set(duty.outpoint, known); // dial in flight — its resolution is the event
        return;
      }
      // Damping orders dials, it never excludes a duty: a damped duty waits
      // while the floor is short and a substitute covers its slot, is dialed
      // when the floor is covered without it, and is dialed regardless once
      // a window has passed since its last contact.
      const plan = this.#deps.dialPlan ? this.#deps.dialPlan(duty.outpoint) : DIAL_PLAN.EAGER;
      if (plan === DIAL_PLAN.LAZY && standingBefore < this.#floor) {
        current.set(duty.outpoint, { state: DUTY_STATE.FAILED, socketAddress, writtenOff: true });
        return;
      }
      // Owed to a named node until the list says otherwise: dial whenever the
      // per-target backoff allows. A retry after a resolved failure carries
      // its write-off with it — the floor counts on it again only on success.
      if (this.#deps.mayDial(socketAddress)) {
        this.#dialTracked(
          current,
          duty.outpoint,
          socketAddress,
          true,
          known ? known.writtenOff === true : false,
        );
        if (this.#deps.noteContact) this.#deps.noteContact(duty.outpoint);
      } else {
        current.set(duty.outpoint, { state: DUTY_STATE.FAILED, socketAddress, writtenOff: true });
      }
    });
    this.#duties = current;
    for (const records of [this.#dutiesHeld, this.#failedDials, this.#followsRule]) {
      for (const outpoint of records.keys()) {
        if (!current.has(outpoint)) records.delete(outpoint);
      }
    }

    // --- top-ups: refresh state, then open or release against the band ---
    this.#topups.forEach((entry, outpoint) => {
      if (entry.state === DUTY_STATE.PENDING) return;
      if (!this.#deps.isHeld(entry.socketAddress)) this.#topups.delete(outpoint);
    });

    const shortfall = this.#floor - this.#outboundStanding();
    if (shortfall > 0) {
      // A duty is never a top-up candidate; the walk looks past failures
      // to successors.
      const exclude = new Set([myOutpoint]);
      this.#duties.forEach((entry, outpoint) => exclude.add(outpoint));
      this.#topups.forEach((entry, outpoint) => exclude.add(outpoint));
      await this.#openTopUps(topology, myOutpoint, shortfall, exclude);
    } else {
      // Hysteretic release: a substitute is not torn down the instant
      // the ideal returns — only what stands above floor + margin goes, so a
      // flapping duty costs one idle connection, not two swaps per cycle.
      let excess = this.#outboundStanding() - (this.#floor + this.#releaseMargin);
      for (const [outpoint, entry] of this.#topups) {
        if (excess <= 0) break;
        if (entry.state === DUTY_STATE.CONNECTED) {
          this.#deps.drop(entry.socketAddress, 'topup released above floor');
          this.#topups.delete(outpoint);
          excess -= 1;
        }
      }
    }

    // --- authenticated links: held toward their own target ---
    await this.#holdLinks();

    // --- inbound: ask the jury when short, with margin above the DOS fuse ---
    // Not a juror this node is the designated dialer of a mutual duty with: that
    // connection is this node's to open, and the juror lets go of any it opens
    // itself, so a dial-back it was asked for is dropped and asked for again.
    if (this.#deps.inboundCount() < this.#askThreshold) {
      const jury = topology.jury(myOutpoint) || [];
      jury.forEach((juror) => {
        if (this.#duties.has(juror.outpoint) && topology.designatedDialer
          && topology.designatedDialer(myOutpoint, juror.outpoint) === 'self') return;
        const socketAddress = this.#deps.resolveOutpoint(juror.outpoint);
        if (socketAddress && !this.#deps.isHeld(socketAddress)) {
          this.#deps.ask(socketAddress);
        }
      });
    }

    log.debug(`ringReconciler pass (${reason}): ${this.#duties.size} duties, ${this.#topups.size} topups, outbound standing ${this.#outboundStanding()}`);
    fluxEventBus.count('ringReconciler:pass', reason);
  }

  /** Observability: duty and top-up states by outpoint. */
  snapshot() {
    const dump = (map) => Object.fromEntries(
      [...map.entries()].map(([outpoint, entry]) => [outpoint, entry.state]),
    );
    return {
      duties: dump(this.#duties),
      topups: dump(this.#topups),
      links: dump(this.#links),
      outboundStanding: this.#outboundStanding(),
    };
  }
}

module.exports = {
  RingReconciler,
  DUTY_STATE,
};
