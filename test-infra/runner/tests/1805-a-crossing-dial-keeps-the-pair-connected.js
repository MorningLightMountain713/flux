// fleet: 3
/*
 * Two nodes dial each other at once, and the pair keeps the connection its owner
 * dialed - at both ends, in every order the two dials can meet. Every pair of a
 * small fleet is a mutual duty, and its owner is its designated dialer (the
 * rings' rule, read from the node's pairOwners state), whichever address is
 * lower.
 *
 * Call the owner O and the other P, O's dial X and P's dial Y. A crossing
 * reaches each end in one of three orders, and this suite forces each with
 * packet holds rather than waiting for the network to produce it:
 *
 *   1. X completes at both ends before Y opens. O holds X when Y arrives (the
 *      inbound path decides); P holds X when Y opens (the outbound path).
 *   2. Y completes at both ends before X opens - the mirror.
 *   3. Both dials reach their servers before either dialer hears back, and each
 *      end decides while still holding the other's dial, before it hears the
 *      other end's verdict. This is the order in which a rule each end applies
 *      to the order IT saw - keeping whichever connection established first -
 *      has O and P each keep a different connection and close the one the
 *      other kept, leaving the pair with nothing.
 *
 * (The fourth combination - O holding X first while P holds Y first - needs
 * each dial to complete before the other began, which cannot happen.)
 *
 * Every case must end with O holding X as its outbound connection and P holding
 * it as inbound, alive and alone, after longer than the inbound path's deferred
 * duplicate refusal takes to land; and each node's `peers:crossing` counter must
 * show the decisions the case forces, so a case that never crossed cannot pass.
 *
 * Both openings are held before either node is asked to dial, so no
 * connection can form until both have initiated theirs, whichever request
 * reached its node first; each case then releases them in the order it tests.
 * The peer rings connect every pair of a small fleet, and the ring reconciler
 * re-dials a pair it owes a connection. Each case holds both nodes' ring passes
 * (ringReconciler:beforePass) before it parts the pair, and waits for each pass
 * to park, so no ring dial is in flight while it dials; a link target of 0 opens
 * no authenticated link either. Every case asserts that each connection the pair
 * holds is one it dialed by hand, so the only dials between O and P are the
 * ones it makes.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { fluxTeamKey } from '../framework/keys.js';
import { hold, release, releaseAll } from '../framework/packet-hold.js';
import { authenticate } from '../auth.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const API_PORT = 16127;
const RING_PASS = 'ringReconciler:beforePass';
// Longer than the inbound path's deferred duplicate refusal (1s) plus the close
// handshake, so a connection that is going to be dropped has been dropped.
const SETTLE_MS = 2500;
// A held opening is retransmitted at 1s and then 3s after the dial began, inside
// the harness's 5s handshake timeout; every wait on a held dial fits in that.
const HOLD_BUDGET_MS = 4000;

describe('a crossing dial keeps the connection the pair\'s owner dialed', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let owner;
  let other;
  const auth = new Map();

  const call = async (client, path) => {
    const res = await fetch(`${client.url}${path}`, { headers: { zelidauth: auth.get(client) } });
    return res.json();
  };
  // What `client` holds with `other`: its entries for that address, by direction.
  const heldWith = async (client, other) => {
    const { outbound, inbound } = await client.getTestState('peers');
    return {
      outbound: outbound.filter((p) => p.ip === other.ip),
      inbound: inbound.filter((p) => p.ip === other.ip),
    };
  };
  const holdsAs = async (client, other, direction) => (await heldWith(client, other))[direction]
    .some((p) => p.alive);
  const crossings = async (client) => ({ ...((await client.getTestCounters())['peers:crossing'] ?? {}) });
  const delta = (after, before) => Object.fromEntries(Object.keys({ ...after, ...before })
    .map((k) => [k, (after[k] ?? 0) - (before[k] ?? 0)])
    .filter(([, n]) => n !== 0));
  const decisions = (d) => Object.values(d).reduce((sum, n) => sum + n, 0);
  // Every connection either end dialed to the other: the case's, by hand.
  const dialedByHand = async () => {
    const [ownerHeld, otherHeld] = [await heldWith(owner, other), await heldWith(other, owner)];
    return [...ownerHeld.outbound, ...otherHeld.outbound].every((p) => p.source === 'manual');
  };

  // Holds both nodes' ring passes, parts the pair, and waits for the pass the
  // parting schedules to park at each end.
  async function disconnectPair() {
    const anchors = [owner.getLastEventId(), other.getLastEventId()];
    await Promise.all([owner.holdCheckpoint(RING_PASS), other.holdCheckpoint(RING_PASS)]);
    await Promise.all([
      call(owner, `/flux/removepeer/${other.ip}:${API_PORT}`),
      call(owner, `/flux/removeincomingpeer/${other.ip}:${API_PORT}`),
      call(other, `/flux/removepeer/${owner.ip}:${API_PORT}`),
      call(other, `/flux/removeincomingpeer/${owner.ip}:${API_PORT}`),
    ]);
    await waitFor(async () => {
      const [ownerHeld, otherHeld] = [await heldWith(owner, other), await heldWith(other, owner)];
      return !ownerHeld.outbound.length && !ownerHeld.inbound.length && !otherHeld.outbound.length && !otherHeld.inbound.length;
    }, { timeout: 15000, interval: 200, label: 'the pair holds no connection' });
    await Promise.all([owner, other].map((client, i) => client.waitForEvent('checkpoint:held', (d) => d.name === RING_PASS, 30000, { afterId: anchors[i] })));
  }

  // Both nodes initiate their dial while both openings are held, so neither dial
  // can complete before the other has been made. Returns the two holds: X's
  // opening (held at P) and Y's (held at O).
  async function dialBothHeld() {
    const holds = await Promise.all([
      hold(other, { from: owner.ip, dport: API_PORT, syn: true }),
      hold(owner, { from: other.ip, dport: API_PORT, syn: true }),
    ]);
    await dialBoth();
    return { xOpening: holds[0], yOpening: holds[1] };
  }

  async function dialBoth() {
    const [fromOwner, fromOther] = await Promise.all([
      call(owner, `/flux/addpeer/${other.ip}:${API_PORT}`),
      call(other, `/flux/addpeer/${owner.ip}:${API_PORT}`),
    ]);
    expect(fromOwner.status, `O initiates its dial: ${JSON.stringify(fromOwner)}`).to.equal('success');
    expect(fromOther.status, `P initiates its dial: ${JSON.stringify(fromOther)}`).to.equal('success');
  }

  // The one outcome every order must reach: X, alone and alive, at both ends.
  async function expectXHeld() {
    await waitFor(async () => (await holdsAs(owner, other, 'outbound')) && (await holdsAs(other, owner, 'inbound')),
      { timeout: 10000, interval: 200, label: "O's dial held at both ends" });
    await new Promise((resolve) => { setTimeout(resolve, SETTLE_MS); });
    const [ownerHeld, otherHeld] = [await heldWith(owner, other), await heldWith(other, owner)];
    expect(ownerHeld.inbound, 'O holds no connection P dialed').to.deep.equal([]);
    expect(otherHeld.outbound, 'P holds no connection it dialed').to.deep.equal([]);
    expect(ownerHeld.outbound.map((p) => p.alive), 'O holds exactly its own dial, alive').to.deep.equal([true]);
    expect(otherHeld.inbound.map((p) => p.alive), "P holds exactly O's dial, alive").to.deep.equal([true]);
    expect(await dialedByHand(), 'a connection between the pair was dialed by something other than the case').to.equal(true);
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      // No authenticated link: with the rings held, every dial between O and P is
      // one a case made.
      configOverrides: { fluxapps: { admissionLinkTarget: 0 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    const [a, b] = env.clients;
    // The pair's owner, by the rings both nodes hold.
    const owns = (await a.getTestState('pairOwners'))[`${b.ip}:${API_PORT}`];
    expect(owns, 'the pair is a mutual duty with a designated dialer').to.be.oneOf(['self', 'peer']);
    [owner, other] = owns === 'self' ? [a, b] : [b, a];
    for (const client of [owner, other]) {
      // eslint-disable-next-line no-await-in-loop
      auth.set(client, (await authenticate(client.url, fluxTeamKey())).zelidauth);
    }
    // A pair's connections are told apart by the addresses the nodes know themselves by.
    await waitFor(async () => (await owner.getTestState('peers')).self === `${owner.ip}:${API_PORT}`
      && (await other.getTestState('peers')).self === `${other.ip}:${API_PORT}`,
    { timeout: 60000, interval: 1000, label: 'both nodes know their own address' });
  });

  afterEach(async function () {
    this.timeout(30000);
    if (owner && other) {
      await Promise.all([releaseAll(owner), releaseAll(other)]);
      await Promise.all([owner.releaseCheckpoint(RING_PASS), other.releaseCheckpoint(RING_PASS)]);
    }
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it("keeps O's dial when it completes at both ends before P's opens", async function () {
    this.timeout(120000);
    await disconnectPair();
    const [ownerBefore, otherBefore] = [await crossings(owner), await crossings(other)];
    const { xOpening, yOpening } = await dialBothHeld();
    await release(xOpening);
    await waitFor(async () => (await holdsAs(owner, other, 'outbound')) && (await holdsAs(other, owner, 'inbound')),
      { timeout: HOLD_BUDGET_MS, interval: 50, label: 'X up at both ends while Y is held' });
    await release(yOpening);

    await expectXHeld();
    expect(delta(await crossings(owner), ownerBefore), 'O met Y holding X, and kept X').to.deep.equal({ outbound: 1 });
    expect(decisions(delta(await crossings(other), otherBefore)), 'P decided at most once').to.be.at.most(1);
  });

  it("keeps O's dial when P's completes at both ends first", async function () {
    this.timeout(120000);
    await disconnectPair();
    const [ownerBefore, otherBefore] = [await crossings(owner), await crossings(other)];
    const { xOpening, yOpening } = await dialBothHeld();
    await release(yOpening);
    await waitFor(async () => (await holdsAs(other, owner, 'outbound')) && (await holdsAs(owner, other, 'inbound')),
      { timeout: HOLD_BUDGET_MS, interval: 50, label: 'Y up at both ends while X is held' });
    await release(xOpening);

    await expectXHeld();
    // X completes at its dialer first: O meets it holding Y and closes Y, so P holds
    // no Y by the time it takes X.
    expect(delta(await crossings(owner), ownerBefore), 'O met X holding Y, and kept X').to.deep.equal({ outbound: 1 });
    expect(decisions(delta(await crossings(other), otherBefore)), 'P decided at most once').to.be.at.most(1);
  });

  it("keeps O's dial when both ends decide before hearing the other's verdict", async function () {
    this.timeout(120000);
    await disconnectPair();
    const [ownerBefore, otherBefore] = [await crossings(owner), await crossings(other)];
    // Each server's reply to the other's dial, held, so both servers accept
    // before either dialer opens.
    const xReply = await hold(owner, { from: other.ip, sport: API_PORT, syn: false });
    const yReply = await hold(other, { from: owner.ip, sport: API_PORT, syn: false });
    const { xOpening, yOpening } = await dialBothHeld();
    await Promise.all([release(xOpening), release(yOpening)]);
    await waitFor(async () => (await holdsAs(owner, other, 'inbound')) && (await holdsAs(other, owner, 'inbound')),
      { timeout: HOLD_BUDGET_MS, interval: 50, label: "both servers hold the other's dial" });
    // Each dialer's frames toward the other's server, held, so neither end hears
    // the other close anything until both have decided.
    await Promise.all([
      hold(other, { from: owner.ip, dport: API_PORT, syn: false }),
      hold(owner, { from: other.ip, dport: API_PORT, syn: false }),
    ]);
    await Promise.all([release(xReply), release(yReply)]);
    await waitFor(async () => decisions(delta(await crossings(owner), ownerBefore)) > 0
      && decisions(delta(await crossings(other), otherBefore)) > 0,
    { timeout: HOLD_BUDGET_MS, interval: 50, label: "each end decides while holding the other's dial" });
    await Promise.all([releaseAll(owner), releaseAll(other)]);

    await expectXHeld();
    expect(delta(await crossings(owner), ownerBefore), 'O kept its own dial').to.deep.equal({ outbound: 1 });
    expect(delta(await crossings(other), otherBefore), "P kept O's dial").to.deep.equal({ inbound: 1 });
  });
});
