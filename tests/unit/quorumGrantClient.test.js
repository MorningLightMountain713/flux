'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const secp256k1 = require('secp256k1');
const bs58check = require('bs58check').default;

const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const nodeConfirmationService = require('../../ZelBack/src/services/nodeConfirmationService');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const foundingCommittee = require('../../ZelBack/src/services/appMesh/foundingCommittee');

const FOUNDER_KEY = `myapp/founder-${foundingCommittee.founderToken('myapp', 'db')}@500000`;
const grantClient = require('../../ZelBack/src/services/quorumGrant/grantClient');
const downCertificates = require('../../ZelBack/src/services/quorumGrant/downCertificates');
const registerCore = require('../../ZelBack/src/services/quorumGrant/grantRegisterCore');
const rosterOverlay = require('../../ZelBack/src/services/quorumGrant/rosterOverlay');
const signedEnvelope = require('../../ZelBack/src/services/quorumGrant/signedEnvelope');
const masterleasePublisher = require('../../ZelBack/src/services/quorumGrant/masterleasePublisher');
const core = require('../../ZelBack/src/services/quorumGrant/grantClientCore');
const { selectCommittee } = require('../../ZelBack/src/services/utils/committeeSelector');
const verifyPool = require('../../ZelBack/src/services/utils/verifyPool');

// The client against a fake fleet whose grantors run the REAL register core —
// the protocol exercised end to end with only the network stubbed out. The
// clock and the renewal scheduler are injected, so every timing rule is
// driven by arithmetic, not by waiting. Every peer carries a real keypair:
// roster acceptances are signed and verified through the true crypto path,
// because the holder's quorum counting is exactly a security property.

const WIF = '5JTeg79dTLzzHXoJPALMWuoGDM8QmLj4n5f6MeFjx8dzsirvjAh';
// chosen so the walk seats a full nine-committee that includes neither this
// node nor the standby — asserted below, never assumed
const SELF_TXHASH = 'e'.repeat(64);
const SELF = `${SELF_TXHASH}:0`;
const SELF_HOST = '203.0.113.5';
const KEY = 'myapp/master';
const TTL = 60_000;
const COMMITTEE_SIZE = 9;
const REGISTER_TUNABLES = { lockDelayMs: 30_000, maxTtlMs: 300_000 };

const peerKeypairs = new Map();

function keypairFor(index) {
  if (!peerKeypairs.has(index)) {
    const priv = Buffer.alloc(32);
    priv.writeUInt32BE(index + 1, 28);
    peerKeypairs.set(index, {
      wif: bs58check.encode(Buffer.concat([Buffer.from([0x80]), priv])),
      pubkey: Buffer.from(secp256k1.publicKeyCreate(priv, false)).toString('hex'),
    });
  }
  return peerKeypairs.get(index);
}

function membershipFixture() {
  const peers = Array.from({ length: 13 }, (unused, i) => ({
    // zero-padded so every outpoint is distinct — repeat-and-slice spells
    // the same txhash for peers 1 and 11, and two seats sharing an outpoint
    // collapse into one reply
    txhash: String(i + 1).padStart(2, '0').repeat(32),
    outidx: 0,
    pubkey: keypairFor(i + 1).pubkey,
    ip: `10.${i + 1}.0.1:16127`,
  }));
  const self = {
    txhash: SELF_TXHASH, outidx: 0, pubkey: 'owner-self', ip: `${SELF_HOST}:16127`,
  };
  return [...peers, self];
}

describe('quorumGrant grantClient', () => {
  const membership = membershipFixture();
  const fingerprint = 'd'.repeat(64);

  // the same walk the client runs, so the test always knows who the referees
  // are — and the standby is picked OFF the committee by construction, so
  // "the committee is unreachable" never silently cuts the standby too
  const committee = selectCommittee(membership, rosterOverlay.walkKeyFor(KEY, 0), { size: COMMITTEE_SIZE });
  const committeeHosts = committee.members.map((node) => node.ip.split(':')[0]);
  const founderCommittee = selectCommittee(membership, 'quorumgrant|myapp/founder', { size: COMMITTEE_SIZE });
  const standbyNode = membership.find(
    (node) => !committeeHosts.includes(node.ip.split(':')[0]) && node.txhash !== SELF_TXHASH,
  );
  const STANDBY_HOST = standbyNode.ip.split(':')[0];

  // a describe may widen the world (step-across needs committees that share
  // fewer than a quorum of cells); the fake and the stubs read the active one
  let activeMembership = membership;
  const hostNodes = new Map(membership.map((node) => [node.ip.split(':')[0], node]));
  const hostWifs = new Map(membership.map((node, i) => [
    node.ip.split(':')[0],
    node.txhash === SELF_TXHASH ? WIF : keypairFor(i + 1).wif,
  ]));

  it('fixture: a full nine-committee seats, and neither this node nor the standby is on it', () => {
    expect(committee.members).to.have.length(COMMITTEE_SIZE);
    expect(committee.quorum).to.equal(5);
    expect(committeeHosts).to.not.include(SELF_HOST);
    expect(committeeHosts).to.not.include(STANDBY_HOST);
  });

  let registers; // host -> Map<key, record> — each fake grantor's disk
  let unreachable; // hosts that direct asks from this node cannot reach
  let dark; // hosts that answer nobody at all — not even a carrier
  let relayDelivers; // whether a reachable carrier can itself reach the committee
  let witnessReplies; // host -> reply for /witness
  let clockNow;
  let readCostMs; // what each record read costs this node on its OWN clock
  let refereeingAnswer; // record reads carry it when set; undefined = old node
  let servingAnswer; // record reads carry it when set; undefined = a node without the word
  let seatsAnswer; // record reads naming a candidate carry it when set; undefined = a node without the verdict
  let readCandidates; // the candidate each record read named
  let acceptanceOnAccept; // false = the referees withhold the term acceptance on accept (delivered on renew)
  let freshSeats; // true = the referees first served the re-rolled generation just now (a stranger waits); false = long ago
  let refuseAccept; // true = every referee answers accept with a refusal
  let teaching; // hosts refusing every ask under a newer world, and teaching it
  let taughtRecord; // the standing generation record those refusals and every record read carry
  let draining; // hosts refusing every ask under the standing generation as draining
  let ownership; // who holds the app and from which height, as this node's chain has it
  let cellWorld; // the world the cells stand in when it is not the taught record's: {generation, height}
  let predecessorWorld; // the world the cells prove a credential against; undefined = the registration's, below a first re-roll
  // the world the cells stand in: their own, else the taught record's, else the registration's
  const standingGen = () => cellWorld?.generation ?? taughtRecord?.generation ?? 0;
  const cellsHeight = () => (cellWorld ? cellWorld.height : (taughtRecord?.height ?? null));
  // the height the cells' drain lifts at, as their refusals name it
  const liftHeight = () => (cellsHeight() ?? 0) + 3;
  let onAsk; // (type, host) => void: runs as each cell receives an ask, before it answers
  let askGate; // (type) => a promise that ask's answer waits on, or null
  let teachCalls; // every courier delivery this node made: { host, record }
  let teachAcks; // host -> the generation an instance answers a delivery with (default: the carried one)

  function clock() {
    return clockNow;
  }

  async function dispatchToGrantor(host, type, ask) {
    if (!registers.has(host)) registers.set(host, new Map()); // a cell of a widened world
    const store = registers.get(host);
    const record = store.get(ask.key) ?? null;
    const request = {
      epoch: ask.epoch,
      candidate: ask.candidate,
      grantee: ask.candidate,
      mode: ask.mode,
      ttlMs: ask.ttlMs,
      generation: ask.generation,
      fingerprint: ask.fingerprint,
    };

    if (type === 'roster') {
      // the grantor half of a heal, exactly as the controller runs it:
      // verify any carried chain, let the real core judge, sign the
      // acceptance with this grantor's own key. Driven by the injected
      // clock so the rate window is test arithmetic, not wall time.
      let verifiedCarriedChain;
      if (Array.isArray(ask.chain) && ask.chain.length) {
        const verified = await rosterOverlay.verifyChain(
          membership, ask.key, ask.fingerprint, ask.generation, COMMITTEE_SIZE, ask.chain,
        );
        if (!verified) return { ok: false, code: 'bad_chain' };
        verifiedCarriedChain = ask.chain;
      }
      const outcome = registerCore.onRoster(record, {
        epoch: ask.epoch,
        candidate: ask.candidate,
        remove: ask.remove,
        add: ask.add,
        seq: ask.seq,
        generation: ask.generation,
        fingerprint: ask.fingerprint,
        at: ask.at,
      }, clockNow, REGISTER_TUNABLES, {
        key: ask.key, membership, committeeSize: COMMITTEE_SIZE, verifiedCarriedChain,
      });
      if (outcome.record) store.set(ask.key, outcome.record);
      if (!outcome.reply.ok) return outcome.reply;
      const node = hostNodes.get(host);
      const fields = signedEnvelope.fieldsFor('rosteraccept', {
        key: ask.key,
        fingerprint: ask.fingerprint,
        generation: ask.generation,
        seq: ask.seq,
        remove: ask.remove,
        add: ask.add,
      });
      const signed = signedEnvelope.sign('rosteraccept', fields, hostWifs.get(host));
      return {
        ...outcome.reply,
        acceptance: { grantor: `${node.txhash}:${node.outidx}`, signature: signed.signature },
      };
    }

    // the term acceptance the controller signs on accept and renew
    // (STEP_ACROSS_DESIGN D1), with this grantor's own key
    const termAcceptance = (outcome) => {
      if (!outcome.reply.ok) return outcome;
      if (type === 'accept' && !acceptanceOnAccept) return outcome;
      const node = hostNodes.get(host);
      const fields = signedEnvelope.fieldsFor('termaccept', {
        key: ask.key, fingerprint: ask.fingerprint, generation: ask.generation, generationHeight: ask.generationHeight, epoch: ask.epoch, grantee: ask.candidate,
      });
      const signed = signedEnvelope.sign('termaccept', fields, hostWifs.get(host));
      return {
        ...outcome,
        reply: { ...outcome.reply, acceptance: { grantor: `${node.txhash}:${node.outidx}`, signature: signed.signature } },
      };
    };
    // the controller's empty-seat rule for a re-rolled world (STEP_ACROSS_DESIGN
    // D2/D3): this cell first serves the new generation NOW, so a stranger waits
    // one lock-delay and only a candidate carrying the retired committee's
    // signed acceptances, verified here with real signatures, is let in at once
    const seatTunables = async () => {
      if ((ask.generation ?? 0) < 1 && !freshSeats) return REGISTER_TUNABLES;
      const expected = predecessorWorld === undefined ? { generation: 0, height: null } : predecessorWorld;
      const carriedIncumbent = ask.carried && expected !== null
        ? await rosterOverlay.verifyTermCredential(activeMembership, ask.key, ask.carried, {
          committeeSize: COMMITTEE_SIZE, candidate: ask.candidate, expectedWorld: expected,
        })
        : null;
      const servingSinceMs = freshSeats ? Date.now() : Date.now() - REGISTER_TUNABLES.lockDelayMs - 1;
      // as the controller says: a world with a takeover height drained
      return {
        ...REGISTER_TUNABLES, servingSinceMs, carriedIncumbent, worldDrained: cellsHeight() !== null,
      };
    };
    const handlers = {
      probe: async () => ({ reply: registerCore.onProbe(record, request, Date.now(), await seatTunables()), record: null }),
      prepare: async () => registerCore.onPrepare(record, request, Date.now(), await seatTunables()),
      accept: async () => (refuseAccept
        ? { reply: { ok: false, code: 'unavailable' }, record: null }
        : termAcceptance(registerCore.onAccept(record, request, Date.now(), await seatTunables()))),
      renew: () => termAcceptance(registerCore.onRenew(record, request, Date.now(), REGISTER_TUNABLES)),
      // the controller's role rule: only an ordinal row may be given back
      release: () => registerCore.onRelease(record, {
        ...request, ...(/\/ordinal-\d+@/.test(ask.key) ? { allowOneshot: true } : {}),
      }, Date.now()),
      // the controller verifies the certificate through the node-down seam;
      // here a certificate whose token says so stands
      vacate: () => (ask.cert?.token === 'standing'
        ? registerCore.onVacate(record, { subject: ask.cert.subject }, Date.now())
        : { reply: { ok: false, code: 'bad_certificate' }, record: null }),
    };
    const outcome = await handlers[type]();
    if (outcome.record) store.set(ask.key, outcome.record);
    return outcome.reply;
  }

  // A grantor refusing at its door, exactly as the controller answers it: an
  // HTTP 409 whose error payload carries the standing record.
  function doorRefusal(message, extra = {}) {
    const error = new Error('Request failed with status code 409');
    error.response = {
      status: 409,
      data: {
        status: 'error',
        data: {
          name: 'Error',
          message,
          generation: standingGen(),
          height: cellsHeight(),
          generationRecord: taughtRecord,
          ...extra,
        },
      },
    };
    return error;
  }
  const taughtRefusal = (asked) => doorRefusal(`ask names generation ${asked}, current is ${standingGen()}`);
  const drainingRefusal = () => doorRefusal(`generation ${standingGen()} is draining until height ${liftHeight()}`);

  async function fakePost(url, body) {
    const [, host, path] = url.match(/^http:\/\/([^:]+):\d+(\/.*)$/);

    if (path === '/flux/quorumgrant/relay') {
      if (unreachable.has(host) || dark.has(host)) throw new Error('unreachable');
      if (!relayDelivers) {
        // the carrier answered but could not reach the committee either —
        // the honest shape of a partition that isolates the whole app side
        return { data: { status: 'success', data: { replies: [] } } };
      }
      const replies = await Promise.all(committee.members
        .filter((member) => !dark.has(member.ip.split(':')[0]))
        .map(async (member) => ({
          member: `${member.txhash}:${member.outidx}`,
          reply: await dispatchToGrantor(member.ip.split(':')[0], body.type, body.ask),
        })));
      return { data: { status: 'success', data: { replies } } };
    }

    if (path === '/flux/quorumgrant/teach') {
      // the attempt is recorded before the wire answers, as a real one is made
      teachCalls.push({ host, record: body.record });
      if (unreachable.has(host) || dark.has(host)) throw new Error('unreachable');
      const generation = teachAcks.has(host) ? teachAcks.get(host) : body.record.generation;
      return { data: { status: 'success', data: { identity: body.record.identity, role: body.record.role, generation } } };
    }

    if (path === '/flux/quorumgrant/witness') {
      if (unreachable.has(host) || dark.has(host)) throw new Error('unreachable');
      // a function fixture answers at the moment of the poll, so a test can
      // move the world between a pass's earlier asks and its witness poll
      const fixture = witnessReplies.get(host);
      const reply = typeof fixture === 'function' ? fixture() : fixture;
      if (!reply) throw new Error('no witness fixture');
      return { data: { status: 'success', data: reply } };
    }

    const type = path.split('/').pop();
    if (onAsk) onAsk(type, host);
    const gate = askGate ? askGate(type) : null;
    if (gate) await gate;
    if (unreachable.has(host) || dark.has(host)) throw new Error('unreachable');
    // a teaching cell refuses an ask naming any generation but the standing
    // one (the controller's "ask names generation X, current is Y"); the
    // standing one is served — a re-rolled committee shares cells with the old one
    if (teaching.has(host) && (body?.generation ?? 0) !== standingGen()) throw taughtRefusal(body?.generation ?? 0);
    // a draining cell refuses every ask under the standing generation until
    // the drain lifts (the controller's "generation X is draining until height Y")
    if (draining.has(host) && (body?.generation ?? 0) === standingGen()) throw drainingRefusal();
    return { data: { status: 'success', data: await dispatchToGrantor(host, type, body) } };
  }

  beforeEach(() => {
    grantClient.resetForTests();
    registers = new Map(membership.map((node) => [node.ip.split(':')[0], new Map()]));
    unreachable = new Set();
    dark = new Set();
    relayDelivers = true;
    witnessReplies = new Map();
    clockNow = 1_000_000;
    readCostMs = 0;
    refereeingAnswer = undefined;
    servingAnswer = undefined;
    seatsAnswer = undefined;
    readCandidates = [];
    acceptanceOnAccept = true;
    freshSeats = false;
    refuseAccept = false;
    activeMembership = membership;
    teaching = new Set();
    taughtRecord = null;
    draining = new Set();
    ownership = { owner: 'owner', from: 100, transferred: false };
    cellWorld = null;
    predecessorWorld = undefined;
    teachCalls = [];
    teachAcks = new Map();
    onAsk = null;
    askGate = null;

    sinon.stub(serviceHelper, 'axiosPost').callsFake(async (url, body) => fakePost(url, body));
    sinon.stub(serviceHelper, 'axiosGet').callsFake(async (url) => {
      const [, host] = url.match(/^http:\/\/([^:]+):/);
      if (unreachable.has(host) || dark.has(host)) throw new Error('unreachable');
      // the record read, served off this grantor's own register and THROUGH
      // its drain - a read contradicts nothing, which is the whole reason
      // re-learning works exactly when acquisition is refused. It answers a
      // DURATION on this grantor's clock, never its expiresAt.
      const [, path, query] = url.match(/^http:\/\/[^:]+:\d+([^?]+)\??(.*)$/);
      if (path === '/flux/quorumgrant/record') {
        clockNow += readCostMs;
        const params = new URLSearchParams(query);
        const key = params.get('key');
        readCandidates.push(params.get('candidate'));
        const stored = registers.get(host)?.get(key) ?? null;
        const expiresAt = stored?.accepted?.expiresAt;
        return {
          data: {
            status: 'success',
            data: {
              key,
              promisedEpoch: stored?.promisedEpoch ?? 0,
              accepted: stored?.accepted ?? null,
              remainingMs: Number.isFinite(expiresAt) ? Math.max(0, expiresAt - Date.now()) : null,
              roster: stored?.roster ?? null,
              ...(refereeingAnswer !== undefined ? { refereeing: refereeingAnswer } : {}),
              ...(servingAnswer !== undefined ? { serving: servingAnswer } : {}),
              ...(seatsAnswer !== undefined && params.get('candidate') ? { seats: seatsAnswer } : {}),
              ...(taughtRecord || cellWorld
                ? { generation: standingGen(), height: cellsHeight(), generationRecord: taughtRecord }
                : {}),
            },
          },
        };
      }
      return { data: { status: 'success', data: {} } };
    });
    sinon.stub(nodeConfirmationService, 'ownCollateral').resolves({
      txhash: SELF_TXHASH, txindex: 0,
    });
    sinon.stub(fluxNetworkHelper, 'getFluxNodePrivateKey').resolves(WIF);
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(`${SELF_HOST}:16127`);
    sinon.stub(messageStore, 'appRunningBroadcastOf').resolves(null);
    sinon.stub(networkStateService, 'membershipFingerprint').returns(fingerprint);
    sinon.stub(networkStateService, 'membershipAt').callsFake(() => activeMembership);
    sinon.stub(registryManager, 'appLocationOf').resolves([
      { ip: `${SELF_HOST}:16127` },
      { ip: `${STANDBY_HOST}:16127` },
    ]);
    sinon.stub(masterleasePublisher, 'publishMasterlease').resolves(true);
    sinon.stub(messageStore, 'getMasterleaseRecord').resolves(null);
    sinon.stub(messageStore, 'getGrantGenerationRecord').resolves(null);
    // the standing a node derives: the record a test sets, signed by the listed
    // owner unless the test says otherwise, under the ownership the test sets
    sinon.stub(messageStore, 'standingGeneration').callsFake(async (identity, role) => {
      const record = await messageStore.getGrantGenerationRecord(identity, role);
      return {
        record: record ? { signer: ownership.owner, ...record } : null,
        aside: false,
        ownership,
      };
    });
    // the founding record's committee happens to sit at the current basis in
    // this fixture; the basis-divergence case asserts its own fingerprint
    sinon.stub(foundingCommittee, 'refereeCommittee').resolves({
      repinned: false,
      generation: 0,
      anchor: 500_000,
      fingerprint,
      quorum: founderCommittee.quorum,
      members: founderCommittee.members,
    });
  });

  afterEach(() => {
    grantClient.resetForTests();
    downCertificates.resetForTests();
    sinon.restore();
  });

  function holderOptions(overrides = {}) {
    return {
      mode: 'held',
      ttlMs: TTL,
      clock,
      schedule: () => null,
      cancel: () => {},
      ...overrides,
    };
  }

  function seedRecord(record) {
    committeeHosts.forEach((host) => {
      registers.get(host).set(KEY, JSON.parse(JSON.stringify(record)));
    });
  }

  // A standby pursues a seat only one lock-delay after its node first stood
  // the key in the world it pursues in: its witness answers name that world
  // from the same moment, so a holder coasting on another world's vouch reads
  // them and stops inside the wait.
  describe('the wait from this node\'s receipt of a key\'s world', () => {
    const LOCK_DELAY = REGISTER_TUNABLES.lockDelayMs;
    let monotonic;
    beforeEach(() => {
      monotonic = 5_000_000n;
      sinon.stub(process.hrtime, 'bigint').callsFake(() => monotonic * 1_000_000n);
    });
    const advance = (ms) => { monotonic += BigInt(ms); };

    it('waits one lock-delay from the moment the world was first seen, counting down', async () => {
      expect(await grantClient.worldReceiptWaitMs(KEY)).to.equal(LOCK_DELAY);
      advance(LOCK_DELAY - 1);
      expect(await grantClient.worldReceiptWaitMs(KEY)).to.equal(1);
      advance(1);
      expect(await grantClient.worldReceiptWaitMs(KEY)).to.equal(0);
    });

    it('a new world starts the wait again; the same world read again does not', async () => {
      await grantClient.worldReceiptWaitMs(KEY);
      advance(LOCK_DELAY);
      expect(await grantClient.worldReceiptWaitMs(KEY), 'the same world').to.equal(0);
      ownership = { owner: 'buyer', from: 500, transferred: true };
      expect(await grantClient.worldReceiptWaitMs(KEY), 'a sale\'s world, just received').to.equal(LOCK_DELAY);
    });

    it('a world this node cannot read waits the whole lock-delay', async () => {
      messageStore.standingGeneration.rejects(new Error('db down'));
      expect(await grantClient.worldReceiptWaitMs(KEY)).to.equal(LOCK_DELAY);
    });
  });

  describe('the rest check', () => {
    it('a live incumbent anywhere keeps the rest', async () => {
      seedRecord({
        promisedEpoch: 2,
        accepted: {
          epoch: 2, grantee: 'other:0', mode: 'held', expiresAt: Date.now() + TTL, released: false,
        },
      });
      expect(await grantClient.termLapsed(KEY)).to.equal(false);
    });

    it('a provably lapsed term opens the pursuit', async () => {
      seedRecord({
        promisedEpoch: 2,
        accepted: {
          epoch: 2, grantee: 'other:0', mode: 'held', expiresAt: Date.now() - TTL, released: false,
        },
      });
      expect(await grantClient.termLapsed(KEY)).to.equal(true);
    });

    it('total silence keeps the rest — pursuing on silence is what broke the coast vouch', async () => {
      committeeHosts.forEach((host) => unreachable.add(host));
      expect(await grantClient.termLapsed(KEY)).to.equal(false);
    });
  });

  describe('acquisition', () => {
    it('acquires a held grant: probe, prepare, accept, quorum recorded on the registers', async () => {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      expect(outcome.holder.state).to.equal('held');

      const recorded = committeeHosts
        .map((host) => registers.get(host).get(KEY))
        .filter((record) => record?.accepted?.grantee === SELF);
      expect(recorded.length).to.equal(COMMITTEE_SIZE);
      expect(outcome.holder.safeUntil()).to.equal(clockNow + TTL);

      // §4 step 4: the winner published
      expect(masterleasePublisher.publishMasterlease.calledOnce).to.equal(true);
      const published = masterleasePublisher.publishMasterlease.firstCall.args[0];
      expect(published.key).to.equal(KEY);
      expect(published.grantee).to.equal(SELF);
      expect(published.mode).to.equal('held');
      expect(published.ttlMs).to.equal(TTL);
    });

    it('walks away from a live incumbent without burning an epoch', async () => {
      seedRecord({
        promisedEpoch: 4,
        accepted: {
          epoch: 4, grantee: 'other:0', mode: 'held', expiresAt: Date.now() + TTL, released: false,
        },
      });
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(false);
      expect(outcome.incumbent.grantee).to.equal('other:0');
      committeeHosts.forEach((host) => {
        expect(registers.get(host).get(KEY).promisedEpoch).to.equal(4);
      });
    });

    it('reports the lock-delay a lapsed record still carries', async () => {
      seedRecord({
        promisedEpoch: 4,
        accepted: {
          epoch: 4, grantee: 'other:0', mode: 'held', expiresAt: Date.now() - 1000, released: false,
        },
      });
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(false);
      expect(outcome.retryAfterMs).to.be.greaterThan(0);
    });

    // The running node's attempt inside the activation window
    // (ACTIVATION_CROSSING_DESIGN.md §2.5): a probe that prepares only on an
    // open quorum, so a refused node burns no epoch against a committee that
    // could not have promised, and learns the figure a quorum opens at.
    it('prepareOnlyIfOpen: no open quorum means no prepare at all, and nothing taught means a re-probe', async () => {
      // five of nine dark: four answer, the quorum is five
      committeeHosts.slice(0, 5).forEach((host) => dark.add(host));
      const outcome = await grantClient.acquire(KEY, holderOptions({ prepareOnlyIfOpen: true }));
      expect(outcome.granted).to.equal(false);
      expect(outcome.reason).to.equal('no open quorum');
      expect(outcome.retryAfterMs).to.equal(0);
      const prepares = serviceHelper.axiosPost.getCalls().filter((c) => String(c.args[0]).endsWith('/prepare'));
      expect(prepares, 'no prepare went out').to.have.length(0);
      committeeHosts.forEach((host) => {
        expect(registers.get(host).get(KEY)?.promisedEpoch ?? 0, 'no epoch burnt').to.equal(0);
      });
    });

    it('prepareOnlyIfOpen: a lapsed record\'s lock-delay is the taught figure, and still no prepare', async () => {
      seedRecord({
        promisedEpoch: 4,
        accepted: {
          epoch: 4, grantee: 'other:0', mode: 'held', expiresAt: Date.now() - 1000, released: false,
        },
      });
      const outcome = await grantClient.acquire(KEY, holderOptions({ prepareOnlyIfOpen: true }));
      expect(outcome.granted).to.equal(false);
      expect(outcome.retryAfterMs).to.be.greaterThan(0);
      const prepares = serviceHelper.axiosPost.getCalls().filter((c) => String(c.args[0]).endsWith('/prepare'));
      expect(prepares).to.have.length(0);
    });

    it('prepareOnlyIfOpen: an open quorum acquires exactly as the built pursuit does', async () => {
      const outcome = await grantClient.acquire(KEY, holderOptions({ prepareOnlyIfOpen: true }));
      expect(outcome.granted).to.equal(true);
      expect(outcome.holder.state).to.equal('held');
    });

    it('founds once, and the second founder learns who was first', async () => {
      const founding = await grantClient.acquire(FOUNDER_KEY, holderOptions({ mode: 'oneshot' }));
      expect(founding.granted).to.equal(true);
      expect(founding.founder).to.equal(SELF);
      const published = masterleasePublisher.publishMasterlease.firstCall.args[0];
      expect(published.mode).to.equal('oneshot');
      expect(published.ttlMs).to.equal(undefined);

      // the same node re-asking converges on its own record
      const again = await grantClient.acquire(FOUNDER_KEY, holderOptions({ mode: 'oneshot' }));
      expect(again.granted).to.equal(true);
      expect(again.founder).to.equal(SELF);
    });

    it('adopts a foreign founding record instead of contesting it', async () => {
      const foreignCommittee = selectCommittee(membership, 'quorumgrant|myapp/founder', { size: 9 });
      foreignCommittee.members.forEach((member) => {
        registers.get(member.ip.split(':')[0]).set(FOUNDER_KEY, {
          promisedEpoch: 1,
          accepted: {
            epoch: 1, grantee: 'other:0', mode: 'oneshot', expiresAt: null, released: false,
          },
        });
      });
      const outcome = await grantClient.acquire(FOUNDER_KEY, holderOptions({ mode: 'oneshot' }));
      expect(outcome.granted).to.equal(false);
      expect(outcome.founder).to.equal('other:0');
    });

    it('oneshot asks carry the founding record basis, not the current list', async () => {
      const photoFp = 'a'.repeat(64);
      foundingCommittee.refereeCommittee.resolves({
        repinned: false,
        generation: 2,
        anchor: 500_000,
        fingerprint: photoFp,
        quorum: founderCommittee.quorum,
        members: founderCommittee.members,
      });
      const outcome = await grantClient.acquire(FOUNDER_KEY, holderOptions({ mode: 'oneshot' }));
      expect(outcome.granted).to.equal(true);
      expect(foundingCommittee.refereeCommittee.calledWith('myapp', 500_000)).to.equal(true);
      const published = masterleasePublisher.publishMasterlease.firstCall.args[0];
      expect(published.fingerprint).to.equal(photoFp);
      expect(published.generation).to.equal(2);
    });

    it('no founding record means no committee — wait, never a minted basis', async () => {
      foundingCommittee.refereeCommittee.resolves(null);
      const outcome = await grantClient.acquire(FOUNDER_KEY, holderOptions({ mode: 'oneshot' }));
      expect(outcome.granted).to.equal(false);
      expect(outcome.reason).to.contain('committee unavailable');
    });

    it('an already-resolved committee is used as given, and its basis rides the asks', async () => {
      const override = {
        members: founderCommittee.members,
        quorum: founderCommittee.quorum,
        fingerprint: 'f'.repeat(64),
        generation: 3,
      };
      const outcome = await grantClient.acquire(FOUNDER_KEY, holderOptions({ mode: 'oneshot', committee: override }));
      expect(outcome.granted).to.equal(true);
      expect(foundingCommittee.refereeCommittee.called).to.equal(false);
      const published = masterleasePublisher.publishMasterlease.firstCall.args[0];
      expect(published.fingerprint).to.equal('f'.repeat(64));
      expect(published.generation).to.equal(3);
    });
  });

  describe('the asks a referee answers only to a holder carry this node\'s own announcement', () => {
    const announcement = {
      version: 1,
      timestamp: 7,
      pubKey: 'pk',
      signature: 'sig',
      data: {
        type: 'fluxapprunning', version: 2, ip: `${SELF_HOST}:16127`, broadcastedAt: 7, apps: [{ name: 'app' }],
      },
    };

    function bodiesTo(suffix) {
      return serviceHelper.axiosPost.getCalls()
        .filter((call) => String(call.args[0]).endsWith(suffix))
        .map((call) => call.args[1]);
    }

    it('prepare, accept and renew carry it; probe does not', async () => {
      messageStore.appRunningBroadcastOf.resolves(announcement);
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      await outcome.holder.renewOnce();
      ['/prepare', '/accept', '/renew'].forEach((suffix) => {
        const bodies = bodiesTo(suffix);
        expect(bodies.length, suffix).to.be.greaterThan(0);
        bodies.forEach((body) => expect(body.announcement, suffix).to.deep.equal(announcement));
      });
      const probes = bodiesTo('/probe');
      expect(probes.length).to.be.greaterThan(0);
      probes.forEach((body) => expect(body).to.not.have.property('announcement'));
      expect(messageStore.appRunningBroadcastOf.firstCall.args[0]).to.equal(`${SELF_HOST}:16127`);
      outcome.holder.stop();
    });

    it('a node that has not announced yet attaches nothing', async () => {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      ['/prepare', '/accept'].forEach((suffix) => {
        bodiesTo(suffix).forEach((body) => expect(body).to.not.have.property('announcement'));
      });
      outcome.holder.stop();
    });

    it('a node whose own address is unresolved attaches nothing', async () => {
      fluxNetworkHelper.getLocalSocketAddress.resolves(null);
      messageStore.appRunningBroadcastOf.resolves(announcement);
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      expect(messageStore.appRunningBroadcastOf.called).to.equal(false);
      bodiesTo('/accept').forEach((body) => expect(body).to.not.have.property('announcement'));
      outcome.holder.stop();
    });
  });

  describe('the holder', () => {
    async function acquireHolder() {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      return outcome.holder;
    }

    it('renewal extends safety from the send instant', async () => {
      const holder = await acquireHolder();
      clockNow += 20_000;
      await holder.renewOnce();
      expect(holder.state).to.equal('held');
      expect(holder.safeUntil()).to.equal(clockNow + TTL);
    });

    // D3, the other half. §7's alarm is STANDING - it fires ON the deadline
    // without waiting for a pass - and acquire() installs a Holder whose alarm
    // is armed only inside the first renewal pass, a jittered renewal interval
    // later. A fresh term has most of a TTL left so the window is harmless
    // today, but it is the same defect in the same shape as the restart case,
    // and the fix belongs in both places or it comes back.
    it('arms the standing alarm at acquisition, not at the first renewal pass', async () => {
      const scheduled = [];
      const outcome = await grantClient.acquire(KEY, {
        ...holderOptions(),
        schedule: (fn, ms) => { scheduled.push(ms); return null; },
      });
      expect(outcome.granted).to.equal(true);
      const deadlineInMs = outcome.holder.safeUntil() - clockNow;
      expect(
        scheduled.some((ms) => ms >= deadlineInMs),
        'nothing is scheduled as far out as the deadline - only the renewal loop armed',
      ).to.equal(true);
    });

    it('publishes the record on acquisition only — no timer ever republishes it', async () => {
      const holder = await acquireHolder();
      expect(masterleasePublisher.publishMasterlease.callCount).to.equal(1);

      clockNow += 20_000;
      await holder.renewOnce();
      clockNow += 60_000; // far past what the old half-term cadence would republish at
      await holder.renewOnce();
      expect(masterleasePublisher.publishMasterlease.callCount).to.equal(1);
    });

    it('renews THROUGH a standby when the committee is unreachable directly', async () => {
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => unreachable.add(host));

      clockNow += 20_000;
      await holder.renewOnce();
      expect(holder.state).to.equal('held');
      expect(holder.safeUntil()).to.equal(clockNow + TTL);
    });

    it('coasts on unanimous witnesses when no renewal path exists at all', async () => {
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => unreachable.add(host));
      relayDelivers = false; // the standby answers, but cannot reach quorum either
      witnessReplies.set(STANDBY_HOST, { quorumReachable: false, holding: false, acquiring: false });

      clockNow += TTL + 30_000; // well past safety
      await holder.renewOnce();

      expect(holder.state).to.equal('jeopardy');
      expect(holder.coasting).to.equal(true);
    });

    it('a witness standing in another world than this node vouches nothing: no coast', async () => {
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => unreachable.add(host));
      relayDelivers = false;
      witnessReplies.set(STANDBY_HOST, {
        quorumReachable: false, holding: false, acquiring: false, world: { generation: 0, height: 900 },
      });
      clockNow += TTL + 30_000;
      await holder.renewOnce();
      expect(holder.coasting).to.equal(false);
      expect(holder.state).to.equal('lost');
    });

    it('demotes past the deadline when a witness breaks unanimity', async () => {
      let demotedReason = null;
      const outcome = await grantClient.acquire(KEY, holderOptions({
        onDemoted: (reason) => { demotedReason = reason; },
      }));
      const {holder} = outcome;
      committeeHosts.forEach((host) => unreachable.add(host));
      relayDelivers = false;
      witnessReplies.set(STANDBY_HOST, { quorumReachable: true, holding: false, acquiring: false });

      clockNow += TTL + 30_000;
      await holder.renewOnce();

      expect(holder.state).to.equal('lost');
      expect(demotedReason).to.contain('can reach quorum');
    });

    it('the demotion deadline is anchored — a collapsed ack set cannot slide it forever', async () => {
      let demotedReason = null;
      const outcome = await grantClient.acquire(KEY, holderOptions({
        onDemoted: (reason) => { demotedReason = reason; },
      }));
      const { holder } = outcome;
      // every cell lapsed AND a challenger's prepares landed while we slept:
      // revival yields to the in-flight takeover, so renewals come back
      // refused, each refusal deletes an ack, and safeUntil collapses to null
      committeeHosts.forEach((host) => {
        const record = registers.get(host).get(KEY);
        record.accepted.expiresAt = Date.now() - TTL;
        record.promisedEpoch = 6;
      });
      witnessReplies.set(STANDBY_HOST, { quorumReachable: true, holding: false, acquiring: false });

      clockNow += TTL + 30_000;
      await holder.renewOnce();
      clockNow += 30_000; // far past any slack measured from the first unsafe pass
      await holder.renewOnce();

      expect(holder.state).to.equal('lost');
      expect(demotedReason).to.not.equal(null);
    });

    it('an empty witness set never coasts — no resolvable witnesses is doubt, and doubt demotes', async () => {
      let demotedReason = null;
      const outcome = await grantClient.acquire(KEY, holderOptions({
        onDemoted: (reason) => { demotedReason = reason; },
      }));
      const { holder } = outcome;
      committeeHosts.forEach((host) => unreachable.add(host));
      relayDelivers = false;
      // every standby's location row is gone: nobody resolves as a witness,
      // so nobody can vouch that no takeover is possible
      registryManager.appLocationOf.resolves([{ ip: `${SELF_HOST}:16127` }]);

      clockNow += TTL + 30_000;
      await holder.renewOnce();

      expect(holder.state).to.equal('lost');
      expect(demotedReason).to.contain('witness');
    });

    it('a bare promise deposes nobody — only an accepted grant is a successor', async () => {
      // The 1205 fight: one cell carried a residue promise from the founding
      // scramble (promised high, accepted nothing) and its refusal deposed a
      // healthy master on its first renewal pass. A promise binds the CELL —
      // accept nothing lower — never the incumbent.
      const holder = await acquireHolder();
      const poisoned = committeeHosts[0];
      registers.get(poisoned).set(KEY, { promisedEpoch: 9, promisedAt: Date.now(), accepted: null });

      clockNow += 20_000;
      await holder.renewOnce();

      expect(holder.state).to.equal('held');
      expect(holder.safeUntil()).to.equal(clockNow + TTL);
    });

    it('its own newer grant is not a successor — a partial term refresh must not self-depose', async () => {
      const holder = await acquireHolder();
      const partial = committeeHosts[0];
      const record = registers.get(partial).get(KEY);
      registers.get(partial).set(KEY, {
        ...record,
        promisedEpoch: record.accepted.epoch + 3,
        accepted: { ...record.accepted, epoch: record.accepted.epoch + 3 },
      });

      clockNow += 20_000;
      await holder.renewOnce();

      expect(holder.state).to.equal('held');
    });

    it('a higher epoch in any reply is a deposition, not a jeopardy', async () => {
      let demotedReason = null;
      const outcome = await grantClient.acquire(KEY, holderOptions({
        onDemoted: (reason) => { demotedReason = reason; },
      }));
      const {holder} = outcome;

      // a successor was seated at a higher epoch behind our back
      seedRecord({
        promisedEpoch: 9,
        accepted: {
          epoch: 9, grantee: 'other:0', mode: 'held', expiresAt: Date.now() + TTL, released: false,
        },
      });
      clockNow += 20_000;
      await holder.renewOnce();

      expect(holder.state).to.equal('lost');
      expect(demotedReason).to.contain('epoch 9');
    });

    it('release ends the term on the registers and locally', async () => {
      const holder = await acquireHolder();
      await holder.release();
      expect(holder.state).to.equal('lost');
      committeeHosts.forEach((host) => {
        expect(registers.get(host).get(KEY).accepted.released).to.equal(true);
      });
      const witness = await grantClient.witnessAnswer(KEY);
      expect(witness.holding).to.equal(false);
    });
  });

  // A FluxOS restart wipes the in-memory holder while the container keeps
  // running. The node cannot count its way back - it knows the term ends no
  // LATER than when it lost track, but safety needs the EARLIEST possible end,
  // which is unbounded below - so it re-learns from the grantors, whose reads
  // are served THROUGH the rejoin drain. That is what makes this work at
  // exactly the moment acquisition is refused, which is the moment a real
  // fleet update wave produces.
  describe('re-learning a term across a FluxOS restart', () => {
    async function seatThenRestart() {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      // the restart: the process forgets everything, the registers do not
      grantClient.resetForTests();
      return outcome;
    }

    it('re-learns the term from a quorum of registers and re-installs the holder', async () => {
      await seatThenRestart();
      clockNow += 5000;

      const relearned = await grantClient.relearn(KEY, holderOptions());
      expect(relearned.recovered).to.equal(true);
      expect(grantClient.holderFor(KEY)).to.not.equal(null);
      expect(relearned.holder.state).to.equal('held');
    });

    it('a relearn racing an acquisition leaves one holder: the higher epoch stands, the other is stopped', async () => {
      await seatThenRestart();
      clockNow += 5000;
      const [relearned, acquired] = await Promise.all([
        grantClient.relearn(KEY, holderOptions()),
        grantClient.acquire(KEY, holderOptions()),
      ]);
      const registered = grantClient.holderFor(KEY);
      const epochs = [relearned.holder.epoch, acquired.holder.epoch];
      expect(epochs[0], 'the acquisition took a term above the re-learned one').to.be.below(epochs[1]);
      expect(registered.epoch, 'the higher term is the registered one').to.equal(epochs[1]);
      [relearned.holder, acquired.holder].forEach((holder) => {
        if (holder !== registered) expect(holder.state, `epoch ${holder.epoch} left running beside the live term`).to.equal('lost');
      });
    });

    it('a holder that is not the registered one leaves the registry alone when it stops', async () => {
      await seatThenRestart();
      clockNow += 5000;
      const [relearned, acquired] = await Promise.all([
        grantClient.relearn(KEY, holderOptions()),
        grantClient.acquire(KEY, holderOptions()),
      ]);
      const registered = grantClient.holderFor(KEY);
      const superseded = relearned.holder === registered ? acquired.holder : relearned.holder;
      superseded.stop();
      expect(grantClient.holderFor(KEY)).to.equal(registered);
    });

    it('reports the term a quorum of registers names, recovered or not', async () => {
      const { holder } = await seatThenRestart();
      const other = `${'7'.repeat(64)}:0`;
      committeeHosts.forEach((host) => { registers.get(host).get(KEY).accepted.grantee = other; });
      clockNow += 5000;
      const relearned = await grantClient.relearn(KEY, holderOptions());
      expect(relearned.recovered).to.equal(false);
      expect(relearned.term.grantee, 'the registers name another node').to.equal(other);
      expect(relearned.term.epoch).to.equal(holder.epoch);
    });

    // The recovered deadline is the grantors' remaining duration, never their
    // expiresAt, and it can only ever be EARLIER than the term this node
    // originally held - never later.
    it('the recovered term is a duration, and never longer than a full TTL', async () => {
      await seatThenRestart();
      clockNow += 5000;

      const relearned = await grantClient.relearn(KEY, holderOptions());
      expect(relearned.recovered).to.equal(true);
      const recoveredForMs = relearned.holder.safeUntil() - clockNow;
      expect(recoveredForMs).to.be.above(0);
      expect(recoveredForMs).to.be.at.most(TTL);
    });

    // R1, and the reason local persistence is the wrong primitive: one record
    // is one record whether it came off a disk or off a wire.
    it('REFUSES to re-learn from fewer than a quorum of registers', async () => {
      await seatThenRestart();
      // leave exactly one grantor answering - below the quorum of five
      committeeHosts.slice(1).forEach((host) => unreachable.add(host));

      const relearned = await grantClient.relearn(KEY, holderOptions());
      expect(relearned.recovered).to.equal(false);
      expect(grantClient.holderFor(KEY)).to.equal(null);
    });

    it('REFUSES when the committee cannot be reached at all', async () => {
      await seatThenRestart();
      committeeHosts.forEach((host) => unreachable.add(host));

      const relearned = await grantClient.relearn(KEY, holderOptions());
      expect(relearned.recovered).to.equal(false);
      expect(grantClient.holderFor(KEY)).to.equal(null);
    });

    it('REFUSES when the term has lapsed on the grantors while this node was down', async () => {
      await seatThenRestart();
      registers.forEach((store) => {
        const row = store.get(KEY);
        if (row?.accepted) row.accepted.expiresAt = Date.now() - 1000;
      });

      const relearned = await grantClient.relearn(KEY, holderOptions());
      expect(relearned.recovered).to.equal(false);
      expect(grantClient.holderFor(KEY)).to.equal(null);
    });

    // D4 through the wiring, not just the arithmetic. The grantors compute
    // remainingMs at an unknown instant inside the read window, so the whole
    // window is assumed spent. Without the discount a slow read hands this
    // node a deadline the grantors have already partly consumed - which is the
    // conversion defect, and it broke at every margin in the model.
    it('discounts the time the read itself took', async () => {
      await seatThenRestart();
      const fast = await grantClient.relearn(KEY, holderOptions());
      const fastRemaining = fast.holder.safeUntil() - clockNow;

      grantClient.resetForTests();
      readCostMs = 500; // nine members, so the batch costs this node 4.5s
      const slow = await grantClient.relearn(KEY, holderOptions());
      expect(slow.recovered).to.equal(true);
      const slowRemaining = slow.holder.safeUntil() - clockNow;
      expect(fastRemaining - slowRemaining).to.be.at.least(4000);
    });

    // D3. §7's demotion alarm is STANDING - it fires ON the deadline without
    // waiting for a pass. A restart clears the belief that armed it, so a
    // re-learned holder that never arms one runs past its term with nothing
    // scheduled to stop it. This is the half of D3 that the acquire path also
    // gets wrong today.
    it('arms the demotion alarm at the moment it re-learns, not at the first renewal', async () => {
      await seatThenRestart();
      clockNow += 5000;
      const scheduled = [];
      const relearned = await grantClient.relearn(KEY, {
        ...holderOptions(),
        schedule: (fn, ms) => { scheduled.push(ms); return null; },
      });
      expect(relearned.recovered).to.equal(true);
      const deadlineInMs = relearned.holder.safeUntil() - clockNow;
      expect(
        scheduled.some((ms) => ms >= deadlineInMs),
        'nothing is scheduled as far out as the deadline - only the renewal loop armed',
      ).to.equal(true);
    });
  });

  describe('the repair chore — an answering-empty cell is re-seated, never abandoned', () => {
    async function heldHolder() {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      return outcome.holder;
    }

    async function passes(holder, count) {
      for (let i = 0; i < count; i += 1) {
        clockNow += 20_000;
        // eslint-disable-next-line no-await-in-loop -- renewal passes are serial by nature
        await holder.renewOnce();
      }
    }

    it('a cell refusing with an empty register is seeded back at the CURRENT epoch', async () => {
      const holder = await heldHolder();
      const wiped = committeeHosts[0];
      const epochBefore = holder.epoch;
      registers.get(wiped).delete(KEY); // the wiped-journal referee

      await passes(holder, 3);

      const reseated = registers.get(wiped).get(KEY);
      expect(reseated?.accepted?.grantee).to.equal(SELF);
      expect(reseated.accepted.epoch).to.equal(epochBefore);
      expect(holder.epoch).to.equal(epochBefore); // a seed moves no epoch
      expect(holder.state).to.equal('held');
    });

    it('a residue promise above the term escalates to one re-acquisition at a higher epoch', async () => {
      const holder = await heldHolder();
      const poisoned = committeeHosts[0];
      const epochBefore = holder.epoch;
      registers.get(poisoned).set(KEY, { promisedEpoch: 9, promisedAt: Date.now(), accepted: null });

      await passes(holder, 3);

      expect(holder.epoch).to.be.greaterThan(9); // cleared every promise
      expect(holder.state).to.equal('held');
      committeeHosts.forEach((host) => {
        const record = registers.get(host).get(KEY);
        expect(record.accepted.grantee).to.equal(SELF);
        expect(record.accepted.epoch).to.equal(holder.epoch);
      });
      expect(holder.epoch).to.not.equal(epochBefore);
    });

    it('a cell is re-seated only once it has REFUSED enough times, never on silence', async () => {
      const holder = await heldHolder();
      const [first, second] = committeeHosts;
      registers.get(first).delete(KEY);

      await passes(holder, 2); // refusing, but under the threshold
      expect(registers.get(first).get(KEY), 're-seated before it had refused enough').to.equal(undefined);

      await passes(holder, 1); // threshold reached
      expect(registers.get(first).get(KEY)?.accepted?.grantee).to.equal(SELF);

      // and a cell that is merely SILENT is the heal chore's business, never
      // this one - it refuses nothing, so it is never re-seated here
      registers.get(second).delete(KEY);
      unreachable.add(second);
      await passes(holder, 4);
      expect(registers.get(second).get(KEY), 'a silent cell was re-seated on no evidence').to.equal(undefined);
    });

    it('repair is a healthy holder\'s chore — jeopardy repairs nothing', async () => {
      const holder = await heldHolder();
      // five answering-empty cells: the renewal quorum itself is gone, and a
      // takeover may be legitimately winning — repair must not fight it
      committeeHosts.slice(0, 5).forEach((host) => registers.get(host).delete(KEY));
      witnessReplies.set(STANDBY_HOST, { quorumReachable: true, holding: false, acquiring: false });

      clockNow += 20_000;
      await holder.renewOnce();

      expect(holder.state).to.equal('jeopardy');
      committeeHosts.slice(0, 5).forEach((host) => {
        expect(registers.get(host).get(KEY)).to.equal(undefined);
      });
    });
  });

  describe('what this node answers its peers', () => {
    it('the witness answer reflects holding and committee reachability', async () => {
      await grantClient.acquire(KEY, holderOptions());
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.holding).to.equal(true);
      expect(answer.quorumReachable).to.equal(true);

      committeeHosts.forEach((host) => unreachable.add(host));
      const cut = await grantClient.witnessAnswer(KEY);
      expect(cut.quorumReachable).to.equal(false);
    });

    it('a committee that answers reads but is not refereeing counts as unreachable — a stale fleet must coast, not demote', async () => {
      await grantClient.acquire(KEY, holderOptions());
      // every grantor's record read says it would refuse asks (stale view or
      // mid-resync): no takeover is possible, whatever the reads say
      refereeingAnswer = false;
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.quorumReachable).to.equal(false);
    });

    it('a committee that referees but is not SERVING counts as unreachable — a restart wave must coast, not demote', async () => {
      await grantClient.acquire(KEY, holderOptions());
      // every grantor referees (the drains are not in that word) but is in a
      // drain: no takeover is possible until the drains lift, so the witness
      // must not talk the incumbent out of the coast (formal/quiet-window rows 29–31)
      refereeingAnswer = true;
      servingAnswer = false;
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.quorumReachable).to.equal(false);
    });

    it('a referee standing in a later world than this node\'s ends the vouch: the cell has a sale this node has not scanned', async () => {
      await grantClient.acquire(KEY, holderOptions());
      cellWorld = { generation: 1, height: 900 };
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.doubt).to.equal(true);
    });

    it('a referee behind this node\'s world is no doubt', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: { identity: 'myapp', role: 'master', generation: 1, height: 900 } });
      await grantClient.acquire(KEY, holderOptions());
      cellWorld = { generation: 0, height: null };
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.doubt).to.equal(false);
    });

    it('a committee that serves but would seat this node nowhere counts as unreachable: the vouch is what the cells would do', async () => {
      await grantClient.acquire(KEY, holderOptions());
      refereeingAnswer = true;
      servingAnswer = true;
      seatsAnswer = false;
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.quorumReachable).to.equal(false);
      seatsAnswer = true;
      expect((await grantClient.witnessAnswer(KEY)).quorumReachable).to.equal(true);
    });

    it('the witness asks each cell about its own node', async () => {
      await grantClient.acquire(KEY, holderOptions());
      readCandidates = [];
      await grantClient.witnessAnswer(KEY);
      expect(readCandidates.length).to.be.greaterThan(0);
      readCandidates.forEach((candidate) => expect(candidate).to.equal(SELF));
    });

    it('a node without the seat verdict counts as it always did', async () => {
      await grantClient.acquire(KEY, holderOptions());
      refereeingAnswer = true;
      servingAnswer = true;
      seatsAnswer = undefined;
      expect((await grantClient.witnessAnswer(KEY)).quorumReachable).to.equal(true);
    });

    it('the witness answer names the world this node stands in', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: { identity: 'myapp', role: 'master', generation: 1, height: 900 } });
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.world).to.deep.equal({ generation: 1, height: 900 });
    });

    it('a node without the serving word counts as it always did', async () => {
      await grantClient.acquire(KEY, holderOptions());
      refereeingAnswer = true;
      servingAnswer = undefined;
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.quorumReachable).to.equal(true);
    });

    // The credential (STEP_ACROSS_DESIGN D1): the holder keeps each referee's
    // latest signed acceptance for its epoch; a quorum of them is what it
    // carries to a re-rolled committee. They belong to the epoch — a re-acquire
    // under a new epoch starts an empty bundle.
    it('the holder keeps a quorum of signed acceptances for its epoch, each verifying against its referee', async () => {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      const holder = grantClient.holderFor(KEY);
      const credential = holder.credential();
      expect(credential.epoch).to.equal(holder.epoch);
      expect(credential.fingerprint).to.equal(fingerprint);
      expect(credential.generation).to.equal(0);
      expect(credential.acceptances.length).to.be.at.least(committee.quorum);
      const verified = await Promise.all(credential.acceptances.map(({ grantor, signature }) => {
        const node = committee.members.find((m) => `${m.txhash}:${m.outidx}` === grantor);
        expect(node, `acceptance from a committee member: ${grantor}`).to.be.an('object');
        const fields = signedEnvelope.fieldsFor('termaccept', {
          key: KEY, fingerprint, generation: 0, epoch: holder.epoch, grantee: SELF,
        });
        return signedEnvelope.verify('termaccept', fields, signature, node.pubkey);
      }));
      expect(verified.every((holds) => holds === true)).to.equal(true);
    });

    it('a renewal records the acceptance too, and below a quorum there is no credential; an acceptance naming another grantor is ignored', async () => {
      acceptanceOnAccept = false;
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      const holder = grantClient.holderFor(KEY);
      expect(holder.credential(), 'nothing signed yet: no credential').to.equal(null);
      await holder.renewOnce();
      expect(holder.credential().acceptances.length).to.equal(committee.members.length);
      holder.recordAcceptance('x:0', { grantor: 'y:0', signature: 'forged' });
      expect(holder.credential().acceptances.some((a) => a.grantor === 'x:0' || a.signature === 'forged')).to.equal(false);
    });

    it('fewer acceptances than a quorum is no credential at all', async () => {
      acceptanceOnAccept = false;
      await grantClient.acquire(KEY, holderOptions());
      const holder = grantClient.holderFor(KEY);
      const hosts = committee.members.map((m) => m.ip.split(':')[0]);
      // leave quorum − 1 referees answering the renewal — dark, so no carrier
      // relays it to them either
      hosts.slice(committee.quorum - 1).forEach((h) => dark.add(h));
      await holder.renewOnce();
      expect(holder.credential(), `${committee.quorum - 1} acceptances are below the quorum of ${committee.quorum}`).to.equal(null);
    });

    it('carryAsk computes the committee itself and carries verbatim', async () => {
      const carried = await grantClient.carryAsk('probe', {
        key: KEY, mode: 'held', epoch: 1, candidate: SELF, fingerprint, at: Date.now(),
      }, 'sig');
      expect(carried.replies.length).to.equal(COMMITTEE_SIZE);
      const members = carried.replies.map((entry) => entry.member).sort();
      const expected = committee.members.map((node) => `${node.txhash}:${node.outidx}`).sort();
      expect(members).to.deep.equal(expected);
    });
  });

  describe('the ordinal plane — probe as a quorum verdict, release, vacate', () => {
    const ORDINAL = 'myapp/ordinal-0@500';
    // the founding committee as the founding service hands it in: basis pair included
    const founding = () => ({ ...committee, fingerprint, generation: 0 });

    it('an unfounded ordinal probes decided with no holder; a founded one names its holder', async () => {
      let verdict = await grantClient.probeOneshot(ORDINAL, founding());
      expect(verdict).to.deep.equal({ decided: true, holder: null, named: [], epoch: 0 });
      const outcome = await grantClient.acquire(ORDINAL, { mode: 'oneshot', committee: founding() });
      expect(outcome.granted).to.equal(true);
      verdict = await grantClient.probeOneshot(ORDINAL, founding());
      expect(verdict.holder).to.equal(SELF);
      expect(verdict.decided).to.equal(true);
      expect(verdict.epoch).to.be.at.least(1);
    });

    it('a holder is a QUORUM verdict: one cell naming it is not enough, and released rows do not count', () => {
      const row = (grantee, released = false) => ({ ok: true, accepted: { epoch: 1, grantee, mode: 'oneshot', released } });
      expect(grantClient.oneshotQuorumFold([row('a:0'), row('b:0'), row('b:0')], 2).holder).to.equal('b:0');
      expect(grantClient.oneshotQuorumFold([row('a:0'), { ok: true, accepted: null }, { ok: true, accepted: null }], 2).holder).to.equal(null);
      expect(grantClient.oneshotQuorumFold([row('a:0', true), row('a:0', true), row('a:0')], 2).holder).to.equal(null);
      expect(grantClient.oneshotQuorumFold([row('a:0')], 2).decided).to.equal(false);
      // every holder a live row names, quorum or not: the rows a vacate must reach
      expect(grantClient.oneshotQuorumFold([row('a:0'), row('b:0'), row('c:0', true)], 2).named).to.deep.equal(['a:0', 'b:0']);
    });

    it('a promise with no accepted row reads free, and the next founding completes', async () => {
      // a founding that prepared everywhere and never landed its accept leaves
      // every cell promised above the probe's epoch and holding no row
      refuseAccept = true;
      const stranded = await grantClient.acquire(ORDINAL, { mode: 'oneshot', committee: founding() });
      expect(stranded.granted).to.equal(false);
      refuseAccept = false;
      const verdict = await grantClient.probeOneshot(ORDINAL, founding());
      expect(verdict).to.deep.equal({ decided: true, holder: null, named: [], epoch: 0 });
      const outcome = await grantClient.acquire(ORDINAL, { mode: 'oneshot', committee: founding() });
      expect(outcome.granted).to.equal(true);
      expect((await grantClient.probeOneshot(ORDINAL, founding())).holder).to.equal(SELF);
    });

    it('a refusal carrying the cell\'s row is an answer; one carrying nothing is not', () => {
      const promisedEmpty = { ok: false, code: 'superseded', promisedEpoch: 3, accepted: null };
      const promisedHeld = { ok: false, code: 'superseded', promisedEpoch: 3, accepted: { epoch: 2, grantee: 'a:0', mode: 'oneshot' } };
      expect(grantClient.oneshotQuorumFold([promisedEmpty, promisedEmpty], 2)).to.deep.equal({ decided: true, holder: null, named: [], epoch: 0 });
      expect(grantClient.oneshotQuorumFold([promisedHeld, promisedHeld, promisedEmpty], 2).holder).to.equal('a:0');
      expect(grantClient.oneshotQuorumFold([{ ok: false, code: 'unavailable' }, promisedEmpty], 2).decided).to.equal(false);
    });

    it('a probe that cannot reach a quorum is undecided, never free', async () => {
      committeeHosts.slice(0, 6).forEach((host) => dark.add(host));
      const verdict = await grantClient.probeOneshot(ORDINAL, founding());
      expect(verdict.decided).to.equal(false);
      expect(verdict.holder).to.equal(null);
    });

    it('release gives the row back on a quorum, and the next probe reads it free', async () => {
      const outcome = await grantClient.acquire(ORDINAL, { mode: 'oneshot', committee: founding() });
      expect(outcome.granted).to.equal(true);
      const { epoch } = await grantClient.probeOneshot(ORDINAL, founding());
      expect(await grantClient.releaseOneshot(ORDINAL, founding(), epoch)).to.equal(true);
      const verdict = await grantClient.probeOneshot(ORDINAL, founding());
      expect(verdict).to.deep.include({ decided: true, holder: null, named: [] });
      const again = await grantClient.acquire(ORDINAL, { mode: 'oneshot', committee: founding() });
      expect(again.granted).to.equal(true);
    });

    it('vacate reclaims the row on a standing certificate about the holder, and nothing on any other', async () => {
      await grantClient.acquire(ORDINAL, { mode: 'oneshot', committee: founding() });
      expect(await grantClient.vacateOneshot(ORDINAL, founding(), { token: 'forged', subject: SELF })).to.equal(false);
      expect((await grantClient.probeOneshot(ORDINAL, founding())).holder).to.equal(SELF);
      expect(await grantClient.vacateOneshot(ORDINAL, founding(), { token: 'standing', subject: SELF })).to.equal(true);
      expect((await grantClient.probeOneshot(ORDINAL, founding())).holder).to.equal(null);
    });
  });

  describe('the committee heal', function healSuite() {
    // These tests do real secp256k1 work: every heal signs and verifies eight
    // acceptances, and a carried chain is verified link by link by each referee
    // that has not journaled it. Measured: one heal 0.5 s, two heals 3.5 s on a
    // box whose sixteen cores were saturated, under nyc instrumentation (the
    // full-suite path runs mocha without --timeout, so its 2 s default was the
    // bound that tripped). CPU-bound work, no timer and no race: the budget
    // must exceed the saturated-box cost, and a genuine hang still fails.
    this.timeout(30_000);
    const outpoint = (node) => `${node.txhash}:${node.outidx}`;

    // the walk's forced replacement for the first heal, derived with the
    // same arithmetic the holder and every grantor run
    const darkMember = committee.members[0];
    const DARK_HOST = darkMember.ip.split(':')[0];
    const survivors = committee.members.filter((node) => node !== darkMember);
    const replacement = rosterOverlay.nextReplacement(
      membership, rosterOverlay.walkKeyFor(KEY, 0), survivors, new Set([outpoint(darkMember)]),
    );

    it('fixture: the walk can seat a replacement for the first dark referee', () => {
      expect(replacement).to.not.equal(null);
      expect(committeeHosts).to.not.include(replacement.ip.split(':')[0]);
    });

    async function acquireThenDarken() {
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      dark.add(DARK_HOST);
      return outcome.holder;
    }

    it('a referee silent for a full term is replaced by the walk\'s forced seat, quorum-signed', async () => {
      const holder = await acquireThenDarken();

      // silent, but not yet for a full term: no heal
      clockNow += TTL - 1000;
      await holder.renewOnce();
      expect(masterleasePublisher.publishMasterlease.lastCall.args[0].roster).to.equal(undefined);

      clockNow += 2000;
      await holder.renewOnce();

      // the record now carries the healed roster, every acceptance from the
      // eight surviving referees, each verified against its registered key
      const published = masterleasePublisher.publishMasterlease.lastCall.args[0];
      expect(published.roster.chain).to.have.length(1);
      const entry = published.roster.chain[0];
      expect(entry.remove).to.equal(outpoint(darkMember));
      expect(entry.add).to.equal(outpoint(replacement));
      expect(entry.acceptances).to.have.length(COMMITTEE_SIZE - 1);

      // the surviving registers journaled the chain; the dark one never heard
      expect(registers.get(committeeHosts[1]).get(KEY).roster.chain).to.have.length(1);
      expect(registers.get(DARK_HOST).get(KEY).roster).to.equal(undefined);

      // the fresh seat was handed the grant it now referees
      const seeded = registers.get(replacement.ip.split(':')[0]).get(KEY);
      expect(seeded.accepted.grantee).to.equal(SELF);

      // and the next renewal round holds on the healed committee
      clockNow += 20_000;
      await holder.renewOnce();
      expect(holder.state).to.equal('held');
      expect(holder.safeUntil()).to.equal(clockNow + TTL);
    });

    it('one seat per rate window — the second dark referee waits it out, then heals too', async () => {
      const holder = await acquireThenDarken();
      clockNow += TTL + 1000;
      await holder.renewOnce();
      expect(masterleasePublisher.publishMasterlease.lastCall.args[0].roster.chain).to.have.length(1);

      // a second referee goes dark immediately after the first heal
      const secondDark = committee.members[1];
      dark.add(secondDark.ip.split(':')[0]);

      clockNow += TTL + 1000; // dark long enough, but inside the rate window
      await holder.renewOnce();
      expect(masterleasePublisher.publishMasterlease.lastCall.args[0].roster.chain).to.have.length(1);

      clockNow += REGISTER_TUNABLES.maxTtlMs; // the window has run
      await holder.renewOnce();
      const published = masterleasePublisher.publishMasterlease.lastCall.args[0];
      expect(published.roster.chain).to.have.length(2);
      expect(published.roster.chain[1].remove).to.equal(outpoint(secondDark));
      expect(holder.state).to.equal('held');

      // the second link was judged by the healed committee: the first
      // replacement's register — seeded, then back-filled by the carried
      // chain — journaled both links
      const firstReplacementStore = registers.get(replacement.ip.split(':')[0]).get(KEY);
      expect(firstReplacementStore.roster.chain).to.have.length(2);
    });

    it('below an acceptance quorum nothing changes — tier one needs the committee alive', async () => {
      const holder = await acquireThenDarken();
      // five of nine dark: renewals lose quorum before any heal could run
      committee.members.slice(1, 5).forEach((member) => dark.add(member.ip.split(':')[0]));
      witnessReplies.set(STANDBY_HOST, { quorumReachable: false, holding: false, acquiring: false });

      clockNow += TTL + 30_000;
      await holder.renewOnce();

      expect(holder.state).to.not.equal('held');
      const published = masterleasePublisher.publishMasterlease.lastCall.args[0];
      expect(published.roster).to.equal(undefined);
      expect(registers.get(committeeHosts[5]).get(KEY).roster).to.equal(undefined);
    });

    it('a newer owner generation deals a fresh committee, and the grant is written by it', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: { generation: 2 } });
      const rolled = selectCommittee(membership, rosterOverlay.walkKeyFor(KEY, 2), { size: COMMITTEE_SIZE });
      const rolledHosts = rolled.members.map((node) => node.ip.split(':')[0]);
      expect([...rolledHosts].sort()).to.not.deep.equal([...committeeHosts].sort());
      expect(rolledHosts).to.not.include(SELF_HOST);

      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);

      const written = rolledHosts.filter(
        (host) => registers.get(host).get(KEY)?.accepted?.grantee === SELF,
      );
      expect(written).to.have.length(COMMITTEE_SIZE);
      expect(registers.get(rolledHosts[0]).get(KEY).accepted.generation).to.equal(2);
      expect(masterleasePublisher.publishMasterlease.lastCall.args[0].generation).to.equal(2);

      // the retired deal's seats that lost their chair heard nothing at all
      const retiredOnly = committeeHosts.filter((host) => !rolledHosts.includes(host));
      retiredOnly.forEach((host) => expect(registers.get(host).get(KEY)).to.equal(undefined));
    });

    it('a challenger acquires from the healed committee through the published record', async () => {
      const holder = await acquireThenDarken();
      clockNow += TTL + 1000;
      await holder.renewOnce();
      const published = masterleasePublisher.publishMasterlease.lastCall.args[0];
      expect(published.roster.chain).to.have.length(1);

      // the incumbent stops; the published record is what survives it
      holder.stop();
      messageStore.getMasterleaseRecord.resolves({
        data: { fingerprint, roster: published.roster },
      });

      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);

      // the fresh term was written by the healed committee — including the
      // replacement seat, never the dark one it displaced
      const replacementRecord = registers.get(replacement.ip.split(':')[0]).get(KEY);
      expect(replacementRecord.accepted.epoch).to.equal(outcome.holder.epoch);
      const darkRecord = registers.get(DARK_HOST).get(KEY);
      expect(darkRecord.accepted.epoch).to.not.equal(outcome.holder.epoch);
    });
  });

  describe('the cancel overlay — a certificate cancels a seat without any committee quorum', () => {
    const outpoint = (node) => `${node.txhash}:${node.outidx}`;

    const certified = committee.members[0];
    const CERTIFIED_HOST = certified.ip.split(':')[0];
    const survivors = committee.members.filter((node) => node !== certified);
    const replacement = rosterOverlay.nextReplacement(
      membership, rosterOverlay.walkKeyFor(KEY, 0), survivors, new Set([outpoint(certified)]),
    );

    function providerWith({ standing = new Map(), refutations = new Map() } = {}) {
      return {
        standingCertificateFor: async (o) => standing.get(o) ?? null,
        refutationFor: async (o) => refutations.get(o) ?? null,
        verifyCertificate: (cert) => ({ valid: cert?.token === 'standing', subject: cert?.subject ?? null }),
        verifyRefutation: (refutation, cert) => Boolean(
          refutation?.token === 'alive' && refutation.subject === cert.subject,
        ),
      };
    }

    function askedHosts(type) {
      return serviceHelper.axiosPost.getCalls()
        .filter((call) => call.args[0].endsWith(`/flux/quorumgrant/${type}`))
        .map((call) => call.args[0].match(/^http:\/\/([^:]+):/)[1]);
    }

    it('fixture: the walk can seat a replacement for the certified referee', () => {
      expect(replacement).to.not.equal(null);
      expect(committeeHosts).to.not.include(replacement.ip.split(':')[0]);
    });

    it('a standing certificate on a seat makes acquisition ask the healed committee — the certified seat is never asked', async () => {
      const standing = new Map([[outpoint(certified), { subject: outpoint(certified), token: 'standing' }]]);
      downCertificates.registerProvider(providerWith({ standing }));

      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);

      expect(askedHosts('accept')).to.not.include(CERTIFIED_HOST);
      expect(askedHosts('accept')).to.include(replacement.ip.split(':')[0]);
      expect(registers.get(replacement.ip.split(':')[0]).get(KEY).accepted.grantee).to.equal(SELF);
      expect(registers.get(CERTIFIED_HOST).get(KEY)).to.equal(undefined);

      // the asks named the cancellation they applied, certificate riding along
      const acceptBody = serviceHelper.axiosPost.getCalls()
        .find((call) => call.args[0].endsWith('/flux/quorumgrant/accept')).args[1];
      expect(acceptBody.cancels).to.have.length(1);
      expect(acceptBody.cancels[0].cancel).to.equal(outpoint(certified));
      expect(acceptBody.cancels[0].cert.token).to.equal('standing');

      // the published record carries the cancel chain beside the roster
      const published = masterleasePublisher.publishMasterlease.lastCall.args[0];
      expect(published.cancels.chain).to.have.length(1);

      // renewals keep carrying it
      await outcome.holder.renewOnce();
      const renewBody = serviceHelper.axiosPost.getCalls()
        .find((call) => call.args[0].endsWith('/flux/quorumgrant/renew')).args[1];
      expect(renewBody.cancels).to.have.length(1);
    });

    it('the published record teaches the cancellation — a reader with no store of its own applies it as published state', async () => {
      messageStore.getMasterleaseRecord.resolves({
        data: {
          fingerprint,
          cancels: {
            chain: [{
              seq: 1, cancel: outpoint(certified), cert: { subject: outpoint(certified), token: 'standing' }, at: 900,
            }],
          },
        },
      });

      // no provider registered: the store answers nothing, and adoption of
      // the published set must not depend on it
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      expect(askedHosts('accept')).to.not.include(CERTIFIED_HOST);
      expect(registers.get(replacement.ip.split(':')[0]).get(KEY).accepted.grantee).to.equal(SELF);
    });

    it('a refutation reinstates the seat — the roster re-derives with the returned referee', async () => {
      messageStore.getMasterleaseRecord.resolves({
        data: {
          fingerprint,
          cancels: {
            chain: [{
              seq: 1, cancel: outpoint(certified), cert: { subject: outpoint(certified), token: 'standing' }, at: 900,
            }],
          },
        },
      });
      const refutations = new Map([[outpoint(certified), { subject: outpoint(certified), token: 'alive' }]]);
      downCertificates.registerProvider(providerWith({ refutations }));

      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);

      // the base committee is whole again: the certified seat is asked, the
      // one-time replacement is not
      expect(askedHosts('accept')).to.include(CERTIFIED_HOST);
      expect(askedHosts('accept')).to.not.include(replacement.ip.split(':')[0]);

      // the chain records the lift rather than forgetting the cancellation
      const acceptBody = serviceHelper.axiosPost.getCalls()
        .find((call) => call.args[0].endsWith('/flux/quorumgrant/accept')).args[1];
      expect(acceptBody.cancels).to.have.length(2);
      expect(acceptBody.cancels[1].reinstate).to.equal(outpoint(certified));
    });

    it('a lapsed certificate reinstates nothing — without a refutation the cancellation stands', async () => {
      messageStore.getMasterleaseRecord.resolves({
        data: {
          fingerprint,
          cancels: {
            chain: [{
              seq: 1, cancel: outpoint(certified), cert: { subject: outpoint(certified), token: 'standing' }, at: 900,
            }],
          },
        },
      });
      // store empty both ways: no standing certificate, no refutation
      downCertificates.registerProvider(providerWith());

      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);
      expect(askedHosts('accept')).to.not.include(CERTIFIED_HOST);
    });

    it('tier-1 heal never proposes removing a cancel-seated member — its darkness is the cancel plane\'s business', async () => {
      const standing = new Map([[outpoint(certified), { subject: outpoint(certified), token: 'standing' }]]);
      downCertificates.registerProvider(providerWith({ standing }));
      const outcome = await grantClient.acquire(KEY, holderOptions());
      expect(outcome.granted).to.equal(true);

      // the replacement goes dark for over a full term: heal must not fire a
      // roster proposal at it, because the grantors judge tier-1 entries
      // against the base-plus-chain roster the replacement is not on
      dark.add(replacement.ip.split(':')[0]);
      clockNow += TTL + 1000;
      await outcome.holder.renewOnce();
      expect(askedHosts('roster')).to.have.length(0);
      expect(outcome.holder.state).to.equal('held');
    });
  });

  // The teach, consumed: a newer generation record learned from any answer
  // enters this node's store through the same owner-verified path a
  // broadcast takes, so every reader of the store — committee resolution,
  // the witness poll, the holder — sees one fact from one place.
  describe('the teach — learning a newer generation from whatever answers', () => {
    const RECORD = {
      type: 'fluxgrantgeneration',
      version: 1,
      ip: '10.1.0.1:16127',
      identity: 'myapp',
      role: 'master',
      generation: 2,
      height: 90,
      at: 1_750_000_000_000,
      signature: 'ownersig',
      broadcastedAt: 1_750_000_000_500,
    };
    const rolledHosts = selectCommittee(membership, rosterOverlay.walkKeyFor(KEY, 2), { size: COMMITTEE_SIZE })
      .members.map((node) => node.ip.split(':')[0]);

    async function acquireHolder(overrides = {}) {
      const outcome = await grantClient.acquire(KEY, holderOptions(overrides));
      expect(outcome.granted).to.equal(true);
      return outcome.holder;
    }

    beforeEach(() => {
      sinon.stub(messageStore, 'storeAppStateEvent').resolves();
      taughtRecord = RECORD;
    });

    it('a refused renewal naming a newer record stores it through the verified path — once per key, however many cells teach it', async () => {
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => teaching.add(host));
      clockNow += 20_000;
      await holder.renewOnce();
      expect(messageStore.storeAppStateEvent.callCount).to.equal(1);
      expect(messageStore.storeAppStateEvent.firstCall.args).to.deep.equal([
        messageStore.APP_STATE_EVENT_TYPES.GRANTGENERATION, { message: RECORD, envelope: null },
      ]);
    });

    it('a taught record no newer than the world this node asked under is not news', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: RECORD });
      const holder = await acquireHolder();
      rolledHosts.forEach((host) => teaching.add(host));
      clockNow += 20_000;
      await holder.renewOnce();
      expect(messageStore.storeAppStateEvent.called).to.equal(false);
    });

    it('a taught record below the world this node asked under is stored too: the store keeps every record and decides which stands', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: RECORD });
      const lower = { ...RECORD, generation: 1 };
      taughtRecord = lower;
      const holder = await acquireHolder();
      expect(holder.generation, 'fixture: the holder holds under the higher record').to.equal(RECORD.generation);
      rolledHosts.forEach((host) => teaching.add(host));
      clockNow += 20_000;
      await holder.renewOnce();
      expect(messageStore.storeAppStateEvent.callCount).to.equal(1);
      expect(messageStore.storeAppStateEvent.firstCall.args[1]).to.deep.equal({ message: lower, envelope: null });
    });

    it('a record about some other key is not this answer\'s to teach', async () => {
      taughtRecord = { ...RECORD, identity: 'otherapp' };
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => teaching.add(host));
      clockNow += 20_000;
      await holder.renewOnce();
      expect(messageStore.storeAppStateEvent.called).to.equal(false);
    });

    it('a record that does not carry a generation, or carries a malformed one, teaches nothing', async () => {
      taughtRecord = { ...RECORD, generation: 'two' };
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => teaching.add(host));
      clockNow += 20_000;
      await holder.renewOnce();
      expect(messageStore.storeAppStateEvent.called).to.equal(false);
    });

    it('the witness poll learns from the committee it reads', async () => {
      await grantClient.witnessAnswer(KEY);
      expect(messageStore.storeAppStateEvent.callCount).to.equal(1);
      expect(messageStore.storeAppStateEvent.firstCall.args[1].message).to.deep.equal(RECORD);
    });

    it('the witness answer carries what this node knows, so a polling master learns from its witnesses', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: RECORD });
      const answer = await grantClient.witnessAnswer(KEY);
      expect(answer.generation).to.equal(2);
      expect(answer.generationRecord).to.deep.equal(RECORD);
    });

    it('a master polling its witnesses learns what they know', async () => {
      taughtRecord = null; // the committee knows nothing of the new world; the witness does
      const holder = await acquireHolder();
      committeeHosts.forEach((host) => unreachable.add(host));
      relayDelivers = false;
      witnessReplies.set(STANDBY_HOST, {
        quorumReachable: false, holding: false, acquiring: false, generation: 2, generationRecord: RECORD,
      });
      clockNow += TTL + 30_000;
      await holder.renewOnce();
      expect(messageStore.storeAppStateEvent.callCount).to.equal(1);
      expect(messageStore.storeAppStateEvent.firstCall.args[1].message).to.deep.equal(RECORD);
    });

    it('re-learning a term after a restart learns from the record reads too', async () => {
      const holder = await acquireHolder();
      holder.stop();
      await grantClient.relearn(KEY, holderOptions());
      expect(messageStore.storeAppStateEvent.callCount).to.equal(1);
      expect(messageStore.storeAppStateEvent.firstCall.args[1].message).to.deep.equal(RECORD);
    });

    it('a standing record for a held key brings the holder\'s next contact forward to now', async () => {
      taughtRecord = null;
      const handles = [];
      const cancelled = [];
      const holder = await acquireHolder({
        schedule: (fn, ms) => {
          const handle = { fn, ms };
          handles.push(handle);
          return handle;
        },
        cancel: (handle) => cancelled.push(handle),
      });
      // the renewal loop's own timer: the one armed short of the term
      const loop = handles.find((handle) => handle.ms < TTL);
      expect(loop, 'the loop is armed at acquisition').to.not.equal(undefined);

      messageStore.getGrantGenerationRecord.resolves({ data: { ...RECORD, generation: 2 } });
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 2 });
      expect(cancelled).to.include(loop);
      expect(handles[handles.length - 1].ms).to.equal(0);
      expect(holder.state).to.equal('held');
    });

    // Step-across (STEP_ACROSS_DESIGN.md D4): on learning that a newer
    // generation stands, the holder takes its seat on the re-rolled committee
    // with its credential — the retired committee's signed acceptances — and
    // its container never stops. Without the credential the fresh seats hold
    // it like any stranger and it falls back to today's path.
    describe('step-across', function () {
      // Forty peers with real keys, two hash-drawn committees and a signature
      // on every acceptance: the four heaviest tests here cost ~700 ms of CPU
      // each on an idle box, against the 2 s default the full-suite path runs
      // under. On a saturated one they cross it, and the failure reads as a
      // hang in the step-across rather than as the budget it is. Same reasoning
      // and same budget as the heal walk above; a genuine hang still fails.
      this.timeout(30_000);

      // A WIDE world: with 13 peers and committees of nine, any two committees
      // share at least a quorum of cells, and on a shared cell the master is
      // exempt by its own row — the credential would never be needed (the
      // four-node model world's lesson, quiet-window row 24). Forty peers with
      // real keys: two hash-drawn committees share a few cells, below quorum,
      // so the step-across must convince cells that never held the master.
      const wide = [
        ...Array.from({ length: 40 }, (unused, i) => ({
          txhash: String(i + 1).padStart(2, '0').repeat(32),
          outidx: 0,
          pubkey: keypairFor(i + 1).pubkey,
          ip: `10.${i + 1}.0.1:16127`,
        })),
        membership.find((node) => node.txhash === SELF_TXHASH),
      ];
      wide.forEach((node, i) => {
        const host = node.ip.split(':')[0];
        if (!hostNodes.has(host)) {
          hostNodes.set(host, node);
          hostWifs.set(host, keypairFor(i + 1).wif);
        }
      });
      const oldCommittee = selectCommittee(wide, rosterOverlay.walkKeyFor(KEY, 0), { size: COMMITTEE_SIZE });
      const newCommittee = selectCommittee(wide, rosterOverlay.walkKeyFor(KEY, 1), { size: COMMITTEE_SIZE });
      const hostsOf = (c) => c.members.map((node) => node.ip.split(':')[0]);
      const oldHosts = hostsOf(oldCommittee);
      const nextHosts = hostsOf(newCommittee);
      // generations are consecutive (the owner controller refuses a skip), so
      // the world the holder steps into is the one right above its own
      const NEXT = { ...RECORD, generation: 1 };
      beforeEach(() => {
        activeMembership = wide;
      });
      const reroll = (holder) => {
        // the owner re-rolls: the record stands at generation 1, the old cells
        // refuse under it and teach it, the new cells have just started serving
        taughtRecord = NEXT;
        messageStore.getGrantGenerationRecord.resolves({ data: NEXT });
        oldHosts.forEach((host) => teaching.add(host));
        freshSeats = true;
        grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 1 });
        return holder;
      };

      it('fixture: the two committees share fewer than a quorum of cells, and neither seats this node', () => {
        const shared = nextHosts.filter((host) => oldHosts.includes(host));
        expect(shared.length, `shared cells ${shared.length} < quorum ${newCommittee.quorum}`).to.be.below(newCommittee.quorum);
        expect(oldHosts).to.not.include(SELF_HOST);
        expect(nextHosts).to.not.include(SELF_HOST);
      });

      it('the accept quorum decides: with every accept refused the holder keeps its old world', async () => {
        taughtRecord = null;
        const holder = reroll(await acquireHolder());
        refuseAccept = true;
        clockNow += 1000;
        await holder.renewOnce();
        expect(holder.generation).to.equal(0);
      });

      it('steps across to the re-rolled committee with its credential, holds the new term, publishes it, and is never demoted', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        const publishedBefore = masterleasePublisher.publishMasterlease.callCount;
        clockNow += 1000;
        await holder.renewOnce();
        expect(holder.state).to.equal('held');
        expect(holder.generation, 'the holder now holds under the new generation').to.equal(1);
        expect(demoted).to.deep.equal([]);
        const seated = nextHosts.filter((host) => {
          const row = registers.get(host)?.get(KEY);
          return row?.accepted?.grantee === SELF && row.accepted.generation === 1 && row.accepted.released === false;
        });
        expect(seated.length, 'a quorum of the re-rolled committee accepted the incumbent').to.be.at.least(committee.quorum);
        expect(masterleasePublisher.publishMasterlease.callCount).to.equal(publishedBefore + 1);
        expect(masterleasePublisher.publishMasterlease.lastCall.args[0]).to.deep.include({ key: KEY, grantee: SELF, generation: 1 });
        // and it renews there from now on
        clockNow += 1000;
        await holder.renewOnce();
        expect(holder.state).to.equal('held');
        expect(holder.generation).to.equal(1);
      });

      it('without a credential every fresh seat holds it like a stranger: no seat is taken and the world is not changed', async () => {
        taughtRecord = null;
        acceptanceOnAccept = false;
        const holder = await acquireHolder();
        expect(holder.credential()).to.equal(null);
        reroll(holder);
        clockNow += 1000;
        await holder.renewOnce();
        expect(holder.generation).to.equal(0);
        // the old world's rows on the cells the two committees share are not a seat in the new one
        const seated = nextHosts.filter((host) => {
          const row = registers.get(host)?.get(KEY);
          return row?.accepted?.grantee === SELF && row.accepted.generation === 1;
        });
        expect(seated).to.deep.equal([]);
      });

      it('the published record carries the committee\'s signed acceptances: the granting committee\'s at the grant, the re-rolled committee\'s after the step-across', async () => {
        taughtRecord = null;
        const outpointsOf = (c) => c.members.map((node) => `${node.txhash}:${node.outidx}`);
        const holder = await acquireHolder();
        const granted = masterleasePublisher.publishMasterlease.lastCall.args[0];
        expect(granted.acceptances.length, 'a quorum of the granting committee').to.be.at.least(oldCommittee.quorum);
        granted.acceptances.forEach((a) => expect(outpointsOf(oldCommittee)).to.include(a.grantor));
        reroll(holder);
        clockNow += 1000;
        await holder.renewOnce();
        const stepped = masterleasePublisher.publishMasterlease.lastCall.args[0];
        expect(stepped.generation).to.equal(1);
        expect(stepped.acceptances.length, 'a quorum of the re-rolled committee').to.be.at.least(newCommittee.quorum);
        stepped.acceptances.forEach((a) => expect(outpointsOf(newCommittee)).to.include(a.grantor));
      });

      it('a plain renewal under an unchanged world never steps across or republishes', async () => {
        taughtRecord = null;
        const holder = await acquireHolder();
        const publishedBefore = masterleasePublisher.publishMasterlease.callCount;
        clockNow += 20_000;
        await holder.renewOnce();
        expect(holder.generation).to.equal(0);
        expect(masterleasePublisher.publishMasterlease.callCount).to.equal(publishedBefore);
      });

      // The block that lifts the drain lands inside one pass, between the
      // step-across probe (every new cell refuses it as draining) and the
      // witness poll (the new cells serve, a takeover is possible). The old
      // lease ran out long ago, so the pass would demote; the holder asks the
      // referees once more and decides on one reading. The standby received
      // the world at the lift: its pursuit waits a whole lock-delay unless a
      // test says otherwise.
      const LOCK_DELAY = REGISTER_TUNABLES.lockDelayMs;
      const atTheLift = (pursueInMs = LOCK_DELAY) => ({
        quorumReachable: true, holding: false, acquiring: false, ...(pursueInMs === undefined ? {} : { pursueInMs }),
      });
      const drainLiftsAtTheWitnessPoll = (extra = {}) => {
        nextHosts.forEach((host) => draining.add(host));
        witnessReplies.set(STANDBY_HOST, () => {
          draining.clear();
          if (extra.beforeAnswering) extra.beforeAnswering();
          return 'pursueInMs' in extra
            ? { quorumReachable: true, holding: false, acquiring: false, ...(extra.pursueInMs === undefined ? {} : { pursueInMs: extra.pursueInMs }) }
            : atTheLift();
        });
      };

      it('the coast ends on a reading the referees had not yet given: the holder asks once more and steps across instead of demoting', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        drainLiftsAtTheWitnessPoll();
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted).to.deep.equal([]);
        expect(holder.state).to.equal('held');
        expect(holder.generation, 'the holder holds under the new generation').to.equal(1);
      });

      it('with the standby\'s wait spent before its answer arrived, the holder demotes without asking again', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        // the poll outlasted the wait the standby reported: its pursuit may
        // already have begun, and a demotion must not wait on three more rounds
        drainLiftsAtTheWitnessPoll({ beforeAnswering: () => { clockNow += LOCK_DELAY + 10_000; } });
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted).to.have.lengthOf(1);
        expect(holder.state).to.equal('lost');
        expect(holder.generation).to.equal(0);
      });

      it('a new committee cell silent at the drain lift costs no restart: the holder steps across on the reachable quorum', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        drainLiftsAtTheWitnessPoll();
        unreachable.add(nextHosts[0]); // one new cell cannot be reached at the lift
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted, 'a silent cell no longer forces a demotion').to.deep.equal([]);
        expect(holder.state).to.equal('held');
        expect(holder.generation, 'the holder stepped across on the other cells').to.equal(1);
      });

      it('a slow pass before the poll costs the retry nothing: its time runs from the witness poll', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        let probed = false;
        onAsk = (type) => {
          if (type !== 'probe' || probed) return;
          probed = true;
          clockNow += LOCK_DELAY + 10_000; // the probe round waits out an unreachable member
        };
        drainLiftsAtTheWitnessPoll();
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted).to.deep.equal([]);
        expect(holder.state).to.equal('held');
        expect(holder.generation).to.equal(1);
      });

      it('a standby answering without its wait (an older node) bounds no retry: the holder demotes without asking again', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        drainLiftsAtTheWitnessPoll({ pursueInMs: undefined });
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted).to.have.lengthOf(1);
        expect(holder.generation).to.equal(0);
      });

      it('a wait shorter than the hard stop leaves the retry nothing: the holder demotes without asking again', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        drainLiftsAtTheWitnessPoll({ pursueInMs: core.HARD_STOP_MS - 1 });
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted).to.have.lengthOf(1);
        expect(holder.generation).to.equal(0);
      });

      it('no standby to answer bounds no retry: the holder demotes without asking again', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        registryManager.appLocationOf.resolves([{ ip: `${SELF_HOST}:16127` }]);
        nextHosts.forEach((host) => draining.add(host));
        // the drain lifts while the pass renews on the old committee
        onAsk = (type) => { if (type === 'renew') draining.clear(); };
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted).to.have.lengthOf(1);
        expect(holder.generation).to.equal(0);
      });

      it('the retry\'s three rounds share what the soonest wait leaves past the hard stop', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        expect(config.get('fluxapps.quorumGrantAskTimeoutMs'), 'fixture: the ask timeout is above the share').to.be.above(1000);
        drainLiftsAtTheWitnessPoll({ pursueInMs: core.HARD_STOP_MS + 3000 });
        clockNow += TTL + 30_000;
        serviceHelper.axiosPost.resetHistory();
        await holder.renewOnce();
        expect(demoted).to.deep.equal([]);
        expect(holder.generation).to.equal(1);
        const calls = serviceHelper.axiosPost.getCalls().map((call) => ({ url: String(call.args[0]), timeout: call.args[2]?.timeout }));
        const polled = calls.findIndex((call) => /\/witness$/.test(call.url));
        const retry = calls.slice(polled + 1).filter((call) => /\/(probe|prepare|accept)$/.test(call.url));
        expect(retry.length, 'the retry asked the new committee').to.be.at.least(3 * newCommittee.quorum);
        retry.forEach((call) => expect(call.timeout).to.equal(1000));
      });

      // two standbys: the retry runs inside the soonest pursuit either reports
      describe('more than one standby', () => {
        const otherStandby = wide.find((node) => {
          const host = node.ip.split(':')[0];
          return node.txhash !== SELF_TXHASH && host !== STANDBY_HOST && !oldHosts.includes(host) && !nextHosts.includes(host);
        });
        const OTHER_STANDBY_HOST = otherStandby.ip.split(':')[0];
        beforeEach(() => {
          registryManager.appLocationOf.resolves([
            { ip: `${SELF_HOST}:16127` },
            { ip: `${STANDBY_HOST}:16127` },
            { ip: `${OTHER_STANDBY_HOST}:16127` },
          ]);
        });

        it('both waiting: the holder asks again and steps across', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          drainLiftsAtTheWitnessPoll();
          witnessReplies.set(OTHER_STANDBY_HOST, atTheLift());
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.deep.equal([]);
          expect(holder.generation).to.equal(1);
        });

        it('one free to pursue now: the holder demotes without asking again', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          drainLiftsAtTheWitnessPoll();
          witnessReplies.set(OTHER_STANDBY_HOST, atTheLift(0));
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.have.lengthOf(1);
          expect(holder.generation).to.equal(0);
        });

        it('one unaccounted for: the holder demotes without asking again', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          drainLiftsAtTheWitnessPoll();
          unreachable.add(OTHER_STANDBY_HOST);
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.have.lengthOf(1);
          expect(holder.generation).to.equal(0);
        });
      });

      it('the demotion alarm firing while the retry is on the wire waits for it: a step that lands keeps the holder', async () => {
        taughtRecord = null;
        const demoted = [];
        const handles = [];
        const holder = reroll(await acquireHolder({
          onDemoted: (reason) => demoted.push(reason),
          schedule: (fn, ms) => {
            const handle = { fn, ms };
            handles.push(handle);
            return handle;
          },
        }));
        const armedAt = clockNow;
        const deadline = holder.safeUntil() + config.get('fluxapps.quorumGrantDemotionSlackMs');
        const alarms = handles.filter((handle) => handle.ms === deadline - armedAt);
        expect(alarms, 'fixture: one alarm at the deadline').to.have.lengthOf(1);
        drainLiftsAtTheWitnessPoll();
        clockNow = deadline + 1000;
        // the drain refuses the pass's own step at its probe, so the first
        // accept is the retry's: the alarm fires as it goes out
        let fired = false;
        askGate = (type) => {
          if (type !== 'accept' || fired) return null;
          fired = true;
          return Promise.resolve().then(() => alarms[0].fn());
        };
        await holder.renewOnce();
        expect(fired, 'fixture: the alarm fired during the retry').to.equal(true);
        expect(demoted).to.deep.equal([]);
        expect(holder.generation).to.equal(1);
        expect(holder.state).to.equal('held');
      });

      it('a holder stopped while its step is on the wire takes no world: no generation change, no record', async () => {
        taughtRecord = null;
        const holder = reroll(await acquireHolder());
        const publishedBefore = masterleasePublisher.publishMasterlease.callCount;
        let stopped = false;
        onAsk = (type) => {
          if (type !== 'accept' || stopped) return;
          stopped = true;
          holder.stop();
        };
        clockNow += 1000;
        await holder.renewOnce();
        expect(stopped, 'fixture: the holder stopped during the step').to.equal(true);
        expect(holder.generation).to.equal(0);
        expect(masterleasePublisher.publishMasterlease.callCount).to.equal(publishedBefore);
      });

      describe('a sale', () => {
        const BUYER = 'buyer';
        const SOLD_AT = 500;
        // the chain applies the transfer: the buyer holds the app from SOLD_AT,
        // and a sale naming no record leaves no record standing in his ownership
        const sell = () => {
          ownership = { owner: BUYER, from: SOLD_AT, transferred: true };
          messageStore.getGrantGenerationRecord.resolves(null);
          taughtRecord = null;
          cellWorld = { generation: 0, height: SOLD_AT };
        };
        const drainLiftsAtTheWitnessPollOn = (hosts) => {
          hosts.forEach((host) => draining.add(host));
          witnessReplies.set(STANDBY_HOST, () => {
            draining.clear();
            return atTheLift();
          });
        };
        const seatedAt = (hosts, generation) => hosts.filter((host) => {
          const row = registers.get(host)?.get(KEY);
          return row?.accepted?.grantee === SELF && row.accepted.generation === generation && row.accepted.released === false
            && row.accepted.expiresAt > Date.now();
        });

        it('naming no record keeps generation 0 on the same committee: at the drain\'s lift the holder takes its seat again instead of demoting', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = await acquireHolder({ onDemoted: (reason) => demoted.push(reason) });
          const epochBefore = holder.epoch;
          sell();
          grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 0 });
          drainLiftsAtTheWitnessPollOn(oldHosts);
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.deep.equal([]);
          expect(holder.state).to.equal('held');
          expect(holder.generation).to.equal(0);
          expect(holder.epoch, 'a new term on the committee the sale drained').to.be.above(epochBefore);
          expect(seatedAt(oldHosts, 0).length).to.be.at.least(oldCommittee.quorum);
          // and it renews there from now on: the world it took is the one its node stands in
          const epochAfter = holder.epoch;
          clockNow += 1000;
          await holder.renewOnce();
          expect(holder.state).to.equal('held');
          expect(holder.epoch, 'no step across a world it already holds').to.equal(epochAfter);
        });

        it('a v8 sale of a re-rolled app steps the world back to generation 0: the holder steps back across at the lift', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          clockNow += 1000;
          await holder.renewOnce();
          expect(holder.generation, 'fixture: the holder stepped across to the re-roll').to.equal(1);
          sell();
          nextHosts.forEach((host) => teaching.add(host));
          grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 0 });
          drainLiftsAtTheWitnessPollOn(oldHosts);
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.deep.equal([]);
          expect(holder.state).to.equal('held');
          expect(holder.generation, 'the holder holds under generation 0 again').to.equal(0);
          expect(seatedAt(oldHosts, 0).length).to.be.at.least(oldCommittee.quorum);
        });

        // the generation-0 committee's cells hold no row for the holder and
        // first serve at the lift, so only a credential lets it in at once
        const stepBackOntoFreshSeats = async (predecessor) => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          clockNow += 1000;
          await holder.renewOnce();
          expect(holder.generation, 'fixture: the holder stepped across to the re-roll').to.equal(1);
          sell();
          oldHosts.forEach((host) => registers.get(host)?.delete(KEY));
          freshSeats = true;
          predecessorWorld = predecessor;
          nextHosts.forEach((host) => teaching.add(host));
          grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 0 });
          drainLiftsAtTheWitnessPollOn(oldHosts);
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          return { holder, demoted };
        };

        it('the step back\'s fresh seats take the holder on its credential from the seller\'s generation, the world that stood before', async () => {
          const { holder, demoted } = await stepBackOntoFreshSeats({ generation: 1, height: NEXT.height });
          expect(demoted).to.deep.equal([]);
          expect(holder.state).to.equal('held');
          expect(holder.generation).to.equal(0);
          expect(seatedAt(oldHosts, 0).length).to.be.at.least(oldCommittee.quorum);
        });

        it('the holder asks the step back\'s committee in the world the sale began: generation 0 from the sale\'s height', async () => {
          await stepBackOntoFreshSeats({ generation: 1, height: NEXT.height });
          const asks = serviceHelper.axiosPost.getCalls()
            .filter((call) => /\/(prepare|accept)$/.test(String(call.args[0])))
            .map((call) => call.args[1])
            .filter((body) => body.generation === 0 && body.carried);
          expect(asks.length).to.be.greaterThan(0);
          asks.forEach((body) => expect(body.generationHeight).to.equal(SOLD_AT));
        });

        it('the record the holder publishes in the world the sale began names that world', async () => {
          await stepBackOntoFreshSeats({ generation: 1, height: NEXT.height });
          const published = masterleasePublisher.publishMasterlease.lastCall.args[0];
          expect(published).to.deep.include({ generation: 0, generationHeight: SOLD_AT });
        });

        it('control: proved against a world other than the one that stood before, the credential takes no fresh seat', async () => {
          const { holder } = await stepBackOntoFreshSeats({ generation: 0, height: null });
          expect(holder.generation).to.equal(1);
          expect(seatedAt(oldHosts, 0)).to.deep.equal([]);
        });

        // The holder asks in the world its node stands in, so a witness
        // standing there vouches for it, whatever world its term was granted in.
        it('a witness standing in the sale\'s world with this node vouches for it: the holder coasts through the sale\'s drain', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = await acquireHolder({ onDemoted: (reason) => demoted.push(reason) });
          sell();
          grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 0 });
          oldHosts.forEach((host) => draining.add(host));
          witnessReplies.set(STANDBY_HOST, {
            quorumReachable: false, holding: false, acquiring: false, world: { generation: 0, height: SOLD_AT },
          });
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.deep.equal([]);
          expect(holder.state).to.equal('jeopardy');
          expect(holder.coasting).to.equal(true);
        });

        it('a referee naming a generation this node does not stand on ends the coast, however the witnesses vouch', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          clockNow += 1000;
          await holder.renewOnce();
          expect(holder.generation, 'fixture: the holder stepped across to the re-roll').to.equal(1);
          // the cells have the sale and stand on generation 0; this node's
          // chain has not reached it, so it still stands on the re-roll
          taughtRecord = null;
          cellWorld = { generation: 0, height: SOLD_AT };
          nextHosts.forEach((host) => teaching.add(host));
          oldHosts.forEach((host) => draining.add(host));
          witnessReplies.set(STANDBY_HOST, { quorumReachable: false, holding: false, acquiring: false });
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.have.lengthOf(1);
          expect(demoted[0]).to.match(/names generation 0/);
        });

        it('a referee behind this node\'s world is no doubt: a cell yet to take the re-roll leaves the coast to the witnesses', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          clockNow += 1000;
          await holder.renewOnce();
          expect(holder.generation, 'fixture: the holder stepped across to the re-roll').to.equal(1);
          // the cells answer the registration's world, older than the re-roll this node stands on
          taughtRecord = null;
          cellWorld = { generation: 0, height: null };
          nextHosts.forEach((host) => teaching.add(host));
          witnessReplies.set(STANDBY_HOST, { quorumReachable: false, holding: false, acquiring: false });
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.deep.equal([]);
          expect(holder.state).to.equal('jeopardy');
        });

        it('the same refusals from cells this node stands with are no doubt: the holder coasts through the sale\'s drain', async () => {
          taughtRecord = null;
          const demoted = [];
          const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
          clockNow += 1000;
          await holder.renewOnce();
          sell();
          nextHosts.forEach((host) => teaching.add(host));
          oldHosts.forEach((host) => draining.add(host));
          witnessReplies.set(STANDBY_HOST, { quorumReachable: false, holding: false, acquiring: false });
          clockNow += TTL + 30_000;
          await holder.renewOnce();
          expect(demoted).to.deep.equal([]);
          expect(holder.state).to.equal('jeopardy');
        });
      });

      it('a rival already granted on a quorum of the new committee: the register refuses the carrier and the holder demotes', async () => {
        taughtRecord = null;
        const demoted = [];
        const holder = reroll(await acquireHolder({ onDemoted: (reason) => demoted.push(reason) }));
        drainLiftsAtTheWitnessPoll();
        // a rival holds a live term on a quorum of the new committee: those
        // cells shield it and refuse the carrier's prepare, so the attempt
        // fails and demotion is correct — the register, not this side, decided
        const rival = `${'7'.repeat(64)}:0`;
        newCommittee.members.slice(0, newCommittee.quorum).forEach((node) => {
          const host = node.ip.split(':')[0];
          if (!registers.has(host)) registers.set(host, new Map());
          registers.get(host).set(KEY, {
            promisedEpoch: 9,
            accepted: {
              grantee: rival, epoch: 9, mode: 'held', generation: 1, released: false, expiresAt: Date.now() + 300_000,
            },
          });
        });
        clockNow += TTL + 30_000;
        await holder.renewOnce();
        expect(demoted, 'a genuinely chosen rival demotes the holder').to.have.lengthOf(1);
        expect(holder.state).to.equal('lost');
        expect(holder.generation).to.equal(0);
      });
    });

    it('a note in the world the holder already holds, or for a key nobody here holds, moves nothing', async () => {
      taughtRecord = null;
      const handles = [];
      await acquireHolder({
        schedule: (fn, ms) => {
          const handle = { fn, ms };
          handles.push(handle);
          return handle;
        },
      });
      const armed = handles.length;
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: 0 });
      await grantClient.noteGenerationRecord({ identity: 'otherapp', role: 'master', generation: 7 });
      expect(handles).to.have.length(armed);
    });
  });

  // The look-ahead's push half (formal/quiet-window family K,
  // COMMITTEE_RECOVERY_DESIGN.md 2026-09-05): a stranger can seat only at
  // cells that hold the re-roll record, so a cell of the committee that
  // generation draws carries the record to every instance of the app - the
  // master among them - the moment it lands, and again each interval until
  // each instance acknowledges. Nothing at rest.
  describe('the generation courier - a new-committee cell carries the record to every instance', () => {
    const onCommittee = (generation) => selectCommittee(
      membership, rosterOverlay.walkKeyFor(KEY, generation), { size: COMMITTEE_SIZE },
    ).members.some((node) => node.txhash === SELF_TXHASH);
    // the first generation whose committee seats this node, and the first
    // whose committee does not: both asserted, never assumed
    const SEATED = Array.from({ length: 60 }, (unused, i) => i + 1).find(onCommittee);
    const UNSEATED = Array.from({ length: 60 }, (unused, i) => i + 1).find((g) => !onCommittee(g));
    const record = (generation) => ({
      type: 'fluxgrantgeneration',
      version: 1,
      ip: '10.1.0.1:16127',
      identity: 'myapp',
      role: 'master',
      generation,
      height: 90,
      at: 1_750_000_000_000,
      signature: 'ownersig',
      broadcastedAt: 1_750_000_000_500,
    });
    // a third instance of the app, on some node that is neither this one nor the standby
    const thirdNode = membership.find((node) => node.txhash !== SELF_TXHASH && node.ip.split(':')[0] !== STANDBY_HOST);
    const THIRD_HOST = thirdNode.ip.split(':')[0];
    let armed; // the courier's retry timers, driven by hand
    let cancelled;

    beforeEach(() => {
      armed = [];
      cancelled = [];
      grantClient.setCourierSchedulerForTests(
        (fn, ms) => {
          const handle = { fn, ms };
          armed.push(handle);
          return handle;
        },
        (handle) => cancelled.push(handle),
      );
      registryManager.appLocationOf.resolves([
        { ip: `${SELF_HOST}:16127` },
        { ip: `${STANDBY_HOST}:16127` },
        { ip: `${THIRD_HOST}:16127` },
      ]);
    });

    afterEach(() => {
      grantClient.setCourierSchedulerForTests((fn, ms) => setTimeout(fn, ms), (handle) => clearTimeout(handle));
    });

    it('fixture: a generation seats this node and another does not', () => {
      expect(SEATED, 'no generation under 60 seats this node').to.not.equal(undefined);
      expect(UNSEATED, 'every generation under 60 seats this node').to.not.equal(undefined);
    });

    it('carries the standing record to every instance but itself, once, and is done when each acknowledges', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: record(SEATED) });
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: SEATED });
      expect(teachCalls.map((call) => call.host).sort()).to.deep.equal([STANDBY_HOST, THIRD_HOST].sort());
      teachCalls.forEach((call) => expect(call.record).to.deep.equal(record(SEATED)));
      expect(armed).to.have.length(0);
    });

    it('a cell off the committee that generation draws carries nothing', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: record(UNSEATED) });
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: UNSEATED });
      expect(teachCalls).to.have.length(0);
      expect(armed).to.have.length(0);
    });

    it('a silent instance is carried to again next interval; an acknowledged one is not', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: record(SEATED) });
      unreachable.add(THIRD_HOST);
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: SEATED });
      expect(teachCalls.map((call) => call.host).sort()).to.deep.equal([STANDBY_HOST, THIRD_HOST].sort());
      expect(armed).to.have.length(1);

      unreachable.delete(THIRD_HOST);
      teachCalls = [];
      await armed[0].fn();
      expect(teachCalls.map((call) => call.host)).to.deep.equal([THIRD_HOST]);
      expect(armed).to.have.length(1);
    });

    it('an answer below the carried generation is not a delivery', async () => {
      messageStore.getGrantGenerationRecord.resolves({ data: record(SEATED) });
      teachAcks.set(STANDBY_HOST, SEATED - 1);
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: SEATED });
      expect(armed).to.have.length(1);
      teachCalls = [];
      teachAcks.delete(STANDBY_HOST);
      await armed[0].fn();
      expect(teachCalls.map((call) => call.host)).to.deep.equal([STANDBY_HOST]);
      expect(armed).to.have.length(1);
    });

    it('a newer record supersedes a courier still carrying the old one', async () => {
      const NEWER = Array.from({ length: 60 }, (unused, i) => SEATED + i + 1).find(onCommittee);
      expect(NEWER, 'no later generation seats this node').to.not.equal(undefined);
      messageStore.getGrantGenerationRecord.resolves({ data: record(SEATED) });
      unreachable.add(THIRD_HOST);
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: SEATED });
      expect(armed).to.have.length(1);

      unreachable.delete(THIRD_HOST);
      teachCalls = [];
      messageStore.getGrantGenerationRecord.resolves({ data: record(NEWER) });
      await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: NEWER });
      expect(cancelled).to.deep.equal([armed[0]]);
      teachCalls.forEach((call) => expect(call.record.generation).to.equal(NEWER));
      expect(teachCalls.map((call) => call.host).sort()).to.deep.equal([STANDBY_HOST, THIRD_HOST].sort());
    });

    it('stops carrying after one maximum term - the courier is not a timer for missing information', async () => {
      const fixed = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      try {
        messageStore.getGrantGenerationRecord.resolves({ data: record(SEATED) });
        unreachable.add(THIRD_HOST);
        await grantClient.noteGenerationRecord({ identity: 'myapp', role: 'master', generation: SEATED });
        expect(armed).to.have.length(1);
        fixed.tick(300_001);
        teachCalls = [];
        await armed[0].fn();
        expect(teachCalls.map((call) => call.host)).to.deep.equal([THIRD_HOST]);
        expect(armed, 'no further round past the horizon').to.have.length(1);
      } finally {
        fixed.restore();
      }
    });
  });


  // The idle release the pool arms after this file's verifications.
  after(() => {
    verifyPool.stop();
    verifyPool.start();
  });
});
