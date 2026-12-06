'use strict';

process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');

const { RingReconciler } = require('../../ZelBack/src/services/utils/ringReconciler');
const { FlapLadder, DIAL_PLAN, FLAP_WINDOW_BLOCKS } = require('../../ZelBack/src/services/utils/flapLadder');
const log = require('../../ZelBack/src/lib/log');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

const tick = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });

// Every side effect faked: dials resolve only when the test says so, so the
// pending/connected/failed accounting is driven explicitly.
function makeWorld({
  duties = [], jury = [], successors = [], peerDials = [], advertises = [],
} = {}) {
  const world = {
    duties: [...duties],
    // duties whose pair the peer is the designated dialer of, and the peers
    // advertising that they dial by the rule
    peerDials: new Set(peerDials),
    advertises: new Set(advertises),
    jury: [...jury],
    successors: [...successors],
    held: new Map(), // socketAddress -> 'outbound' | 'inbound'
    dials: [], // { socketAddress, witness, resolve }
    asks: [],
    drops: [],
    backoff: new Set(),
    inbound: 0,
    listed: true,
  };
  const asNodes = (outpoints) => outpoints.map((outpoint) => ({ outpoint }));
  world.deps = {
    topology: () => ({
      duties: () => (world.listed ? asNodes(world.duties) : null),
      designatedDialer: (me, other) => (world.peerDials.has(other) ? 'peer' : 'self'),
      jury: () => asNodes(world.jury),
      ringSuccessors: (me, want, exclude) => {
        const picked = [];
        world.successors.forEach((outpoint) => {
          if (picked.length >= want || exclude.has(outpoint)) return;
          exclude.add(outpoint);
          picked.push({ outpoint });
        });
        return picked;
      },
    }),
    myOutpoint: () => 'me:0',
    resolveOutpoint: (outpoint) => `addr-${outpoint}`,
    isHeld: (socketAddress) => world.held.has(socketAddress),
    heldDirection: (socketAddress) => world.held.get(socketAddress) || null,
    mayDial: (socketAddress) => !world.backoff.has(socketAddress),
    dial: (socketAddress, { witness, replaceHeld }) => new Promise((resolve) => {
      world.dials.push({
        socketAddress, witness, ...(replaceHeld ? { replaceHeld } : {}), resolve,
      });
    }),
    drop: (socketAddress) => {
      world.drops.push(socketAddress);
      world.held.delete(socketAddress);
    },
    ask: (socketAddress) => world.asks.push(socketAddress),
    inboundCount: () => world.inbound,
    peerAdvertises: (socketAddress) => world.advertises.has(socketAddress),
  };
  return world;
}

function makeReconciler(world, options = {}) {
  const reconciler = new RingReconciler(world.deps, {
    sweepIntervalMs: 3_600_000,
    ...options,
  });
  reconciler.start();
  return reconciler;
}

describe('ringReconciler', () => {
  let reconciler;
  afterEach(() => { if (reconciler) reconciler.stop(); });

  it('dials every unheld duty as a witness and reconciles against held PEERS, either direction', async () => {
    const world = makeWorld({ duties: ['a:0', 'b:0', 'c:0', 'd:0'] });
    world.inbound = 99; // silence the ask path
    world.held.set('addr-b:0', 'outbound');
    world.held.set('addr-c:0', 'inbound');
    reconciler = makeReconciler(world);
    await tick();

    expect(world.dials.map((d) => d.socketAddress).sort()).to.deep.equal(['addr-a:0', 'addr-d:0']);
    world.dials.forEach((d) => expect(d.witness).to.equal(true));
    const snap = reconciler.snapshot();
    expect(snap.duties['b:0']).to.equal('connected');
    expect(snap.duties['c:0']).to.equal('connected');
    expect(snap.duties['a:0']).to.equal('pending');
  });

  it('runs no pass while its checkpoint is held, and one pass once it is released', async () => {
    let release;
    const checkpoint = sinon.stub(fluxEventBus, 'checkpoint').callsFake((name) => (name === fluxEventBus.Checkpoint.RING_BEFORE_PASS
      ? new Promise((resolve) => { release = resolve; })
      : Promise.resolve()));
    try {
      const world = makeWorld({ duties: ['a:0', 'b:0'] });
      world.inbound = 99;
      reconciler = makeReconciler(world);
      await tick();
      await reconciler.schedule('held meanwhile');
      expect(world.dials, 'nothing dialed while held').to.deep.equal([]);

      release();
      await tick();
      await tick();
      expect(world.dials.map((d) => d.socketAddress).sort()).to.deep.equal(['addr-a:0', 'addr-b:0']);
    } finally {
      checkpoint.restore();
    }
  });

  it('pending dials count toward the floor — no top-up fires while they are in flight', async () => {
    const duties = Array.from({ length: 12 }, (_, i) => `d${i}:0`);
    const world = makeWorld({ duties, successors: ['s1:0', 's2:0'] });
    world.inbound = 99;
    reconciler = makeReconciler(world);
    await tick();

    expect(world.dials.length).to.equal(12);
    world.dials.forEach((d) => expect(d.witness).to.equal(true));
    expect(reconciler.snapshot().outboundStanding).to.equal(12);
  });

  it('a dial that settles indeterminate runs no pass: the dial already in flight resolves it', async () => {
    const world = makeWorld({ duties: ['d1:0', 'd2:0'], successors: [] });
    world.inbound = 99;
    reconciler = makeReconciler(world);
    await tick();
    expect(world.dials.length).to.equal(2);

    world.dials[0].resolve(null);
    await tick();
    await tick();
    expect(world.dials.length, 'nothing re-dialled on an indeterminate settle').to.equal(2);

    world.dials[1].resolve(false);
    await tick();
    await tick();
    expect(world.dials.length, 'a resolved failure runs the pass').to.be.greaterThan(2);
  });

  it('a resolved failure discounts from the floor and the top-up walks PAST the corpse', async () => {
    const world = makeWorld({
      duties: ['d1:0', 'd2:0', 'd3:0', 'd4:0'],
      successors: ['d1:0', 's1:0', 's2:0', 's3:0'],
    });
    world.inbound = 99;
    reconciler = makeReconciler(world, { floor: 4 });
    await tick();
    expect(world.dials.length).to.equal(4); // all duties pending, no shortfall

    // two duties resolve failed; their dial resolution is the trigger
    world.held.set('addr-d3:0', 'outbound');
    world.held.set('addr-d4:0', 'outbound');
    world.dials[0].resolve(false);
    world.dials[1].resolve(false);
    world.dials[2].resolve(true);
    world.dials[3].resolve(true);
    await tick();
    await tick();

    // the corpses are still owed their duty dials (witness), but they no
    // longer count: the shortfall fires and the top-ups walk PAST them
    const after = world.dials.slice(4).map((d) => [d.socketAddress, d.witness]).sort();
    expect(after).to.deep.equal([
      ['addr-d1:0', true],
      ['addr-d2:0', true],
      ['addr-s1:0', false],
      ['addr-s2:0', false],
    ]);
  });

  it('a duty held INBOUND clears no gate: it is not dialed, and the floor tops up past it', async () => {
    const world = makeWorld({ duties: ['x:0', 'y:0', 'z:0'], successors: ['s1:0'] });
    world.inbound = 99;
    world.held.set('addr-x:0', 'outbound');
    world.held.set('addr-y:0', 'inbound');
    world.held.set('addr-z:0', 'outbound');
    reconciler = makeReconciler(world, { floor: 3 });
    await tick();

    expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-s1:0']);
    expect(world.dials[0].witness).to.equal(false);
  });

  it('releases top-ups hysteretically: only what stands above floor + margin, never on recovery alone', async () => {
    const world = makeWorld({ duties: ['x:0'], successors: ['s1:0', 's2:0'] });
    world.inbound = 99;
    world.held.set('addr-x:0', 'outbound');
    reconciler = makeReconciler(world, { floor: 3, releaseMargin: 1 });
    await tick();

    // shortfall 2 → both successors dialed; connect them
    expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-s1:0', 'addr-s2:0']);
    world.held.set('addr-s1:0', 'outbound');
    world.held.set('addr-s2:0', 'outbound');
    world.dials[0].resolve(true);
    world.dials[1].resolve(true);
    await tick();

    // standing 3 = floor, under floor+margin: nothing released
    await reconciler.schedule('test');
    expect(world.drops).to.deep.equal([]);

    // three more duties connect: standing 6, floor+margin 4 → two top-ups go
    world.duties.push('y:0', 'z:0', 'w:0');
    world.held.set('addr-y:0', 'outbound');
    world.held.set('addr-z:0', 'outbound');
    world.held.set('addr-w:0', 'outbound');
    await reconciler.schedule('test');
    expect(world.drops.sort()).to.deep.equal(['addr-s1:0', 'addr-s2:0']);
    expect(Object.keys(reconciler.snapshot().topups)).to.deep.equal([]);
  });

  it('asks unheld jury members when inbound is short, and stops when it is not', async () => {
    const world = makeWorld({ jury: ['j1:0', 'j2:0', 'j3:0'] });
    world.inbound = 3;
    world.held.set('addr-j2:0', 'inbound');
    reconciler = makeReconciler(world);
    await tick();
    expect(world.asks.sort()).to.deep.equal(['addr-j1:0', 'addr-j3:0']);

    world.asks.length = 0;
    world.inbound = 12;
    await reconciler.schedule('test');
    expect(world.asks).to.deep.equal([]);
  });

  it('a node off the list owes nothing and dials nothing', async () => {
    const world = makeWorld({ duties: ['a:0'], successors: ['s1:0'] });
    world.listed = false;
    reconciler = makeReconciler(world);
    await tick();
    expect(world.dials).to.deep.equal([]);
    expect(world.asks).to.deep.equal([]);
  });

  it('respects the per-target backoff: no dial, the duty discounts, the walk substitutes', async () => {
    const world = makeWorld({ duties: ['a:0'], successors: ['s1:0'] });
    world.inbound = 99;
    world.backoff.add('addr-a:0');
    reconciler = makeReconciler(world, { floor: 1 });
    await tick();

    expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-s1:0']);
    expect(reconciler.snapshot().duties['a:0']).to.equal('failed');
  });

  it('a certified-down duty leaves the dial plan and a substitute covers its slot', async () => {
    const world = makeWorld({ duties: ['a:0', 'b:0'], successors: ['s1:0'] });
    world.inbound = 99;
    world.held.set('addr-b:0', 'outbound');
    const stood = new Set(['a:0']);
    world.deps.stoodDown = (outpoint) => Promise.resolve(stood.has(outpoint));
    reconciler = makeReconciler(world, { floor: 2 });
    await tick();

    // a is never dialed; the shortfall its absence opens is covered non-witness
    expect(world.dials.map((d) => [d.socketAddress, d.witness]))
      .to.deep.equal([['addr-s1:0', false]]);
    expect(reconciler.snapshot().duties['a:0']).to.equal('stood_down');

    // the subject returns (record cleared): the duty is dialed again
    stood.clear();
    await reconciler.schedule('cleared');
    expect(world.dials.some((d) => d.socketAddress === 'addr-a:0' && d.witness)).to.equal(true);
  });

  it('a stood-down successor is never a top-up: the walk looks past it to the next', async () => {
    const world = makeWorld({ duties: ['a:0'], successors: ['s1:0', 's2:0', 's3:0'] });
    world.inbound = 99;
    const stood = new Set(['a:0', 's1:0']);
    world.deps.stoodDown = (outpoint) => Promise.resolve(stood.has(outpoint));
    reconciler = makeReconciler(world, { floor: 2 });
    await tick();
    await tick();

    // the duty is stood down, so the whole floor is a shortfall; s1 is held
    // out of the network and s2, s3 cover the two slots
    expect(world.dials.map((d) => [d.socketAddress, d.witness]).sort())
      .to.deep.equal([['addr-s2:0', false], ['addr-s3:0', false]]);
  });

  describe('a duty this node has held and can no longer reach', () => {
    const lastDial = (world) => world.dials[world.dials.length - 1];
    let world;
    let unreachable;

    const failDial = async () => {
      await reconciler.schedule('test');
      await tick();
      lastDial(world).resolve(false);
      await tick();
      await tick();
    };

    beforeEach(() => {
      world = makeWorld({ duties: ['a:0'] });
      unreachable = sinon.stub();
      world.deps.noteDutyUnreachable = unreachable;
      world.inbound = 99; // silence the ask path
    });

    const heldThenLost = async () => {
      world.held.set('addr-a:0', 'outbound');
      reconciler = makeReconciler(world, { floor: 0 });
      await tick();
      world.held.delete('addr-a:0');
    };

    it('is reported from the second failed dial in a row, not the first', async () => {
      await heldThenLost();

      await failDial();
      sinon.assert.notCalled(unreachable);

      await failDial();
      sinon.assert.calledOnceWithExactly(unreachable, 'a:0');
    });

    it('is reported again on each dial that fails after that, for the juror to weigh', async () => {
      await heldThenLost();

      await failDial();
      await failDial();
      await failDial();

      expect(unreachable.callCount).to.equal(2);
    });

    it('is not reported when this node has never held it', async () => {
      reconciler = makeReconciler(world, { floor: 0 });
      await failDial();
      await failDial();
      await failDial();

      sinon.assert.notCalled(unreachable);
    });

    it('counts failures in a row: a dial that connects starts the count again', async () => {
      await heldThenLost();
      await failDial();
      await reconciler.schedule('test');
      await tick();
      lastDial(world).resolve(true);
      await tick();
      await tick();

      await failDial();

      sinon.assert.notCalled(unreachable);
    });

    it('counts failures in a row: the duty held by its far end starts the count again', async () => {
      await heldThenLost();
      await failDial();
      world.held.set('addr-a:0', 'inbound');
      await reconciler.schedule('test');
      await tick();
      world.held.delete('addr-a:0');

      await failDial();

      sinon.assert.notCalled(unreachable);
    });

    it('forgets a duty the list no longer gives this node', async () => {
      await heldThenLost();
      world.duties = [];
      await reconciler.schedule('test');
      world.duties = ['a:0'];

      await failDial();
      await failDial();

      sinon.assert.notCalled(unreachable);
    });
  });

  describe('the mild tier orders dials, never excludes a duty', () => {
    it('a damped duty is dialed lazily: not while the floor is short, yes once it is covered without it', async () => {
      const world = makeWorld({ duties: ['a:0', 'b:0'] });
      world.inbound = 99;
      world.deps.dialPlan = (outpoint) => (outpoint === 'a:0' ? DIAL_PLAN.LAZY : DIAL_PLAN.EAGER);
      reconciler = makeReconciler(world, { floor: 1 });
      await tick();
      expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-b:0']);
      expect(reconciler.snapshot().duties['a:0']).to.equal('failed');

      // b connects: the floor is covered, so the damped duty gets its dial
      world.held.set('addr-b:0', 'outbound');
      world.dials[0].resolve(true);
      await tick();
      await reconciler.schedule('covered');
      expect(world.dials.map((d) => [d.socketAddress, d.witness])).to.deep.equal([['addr-b:0', true], ['addr-a:0', true]]);
    });

    it('a due duty is dialed whatever the floor says', async () => {
      const world = makeWorld({ duties: ['a:0', 'b:0'] });
      world.inbound = 99;
      world.deps.dialPlan = (outpoint) => (outpoint === 'a:0' ? DIAL_PLAN.DUE : DIAL_PLAN.EAGER);
      reconciler = makeReconciler(world, { floor: 5 });
      await tick();
      expect(world.dials.map((d) => d.socketAddress).sort()).to.deep.equal(['addr-a:0', 'addr-b:0']);
    });

    it('reports contact for every duty dialed or held, so the ladder\'s clock is the reconciler\'s', async () => {
      const world = makeWorld({ duties: ['a:0', 'b:0', 'c:0'] });
      world.inbound = 99;
      world.held.set('addr-b:0', 'inbound');
      world.backoff.add('addr-c:0');
      const contacts = [];
      world.deps.noteContact = (outpoint) => contacts.push(outpoint);
      reconciler = makeReconciler(world);
      await tick();
      expect(contacts.sort()).to.deep.equal(['a:0', 'b:0']);
    });

    // The harness obligation in unit form: a node parked at the deepest rung
    // and held stable is still dialed inside every window, so its watchers'
    // contact gap — the input the confirmation check runs on — never exceeds
    // W. The e2e replay asserts dosState never moves on a real fleet.
    it('a duty parked at the deepest rung, stable and unheld, is dialed at least once per window', async () => {
      const world = makeWorld({ duties: ['x:0', 'b:0'], successors: ['s1:0', 's2:0'] });
      world.inbound = 99;
      world.height = 1000;
      const ladder = new FlapLadder({ currentHeight: () => world.height });
      const flap = () => {
        ladder.noteDrop('x:0');
        world.height += 1;
        ladder.noteReturn('x:0');
        world.height += 1;
      };
      for (let trip = 0; trip < 5; trip += 1) {
        for (let i = 0; i < 4; i += 1) flap();
        world.height += 480;
      }
      for (let i = 0; i < 4; i += 1) flap();
      expect(ladder.snapshot('x:0')).to.include({ rung: 5, damped: true, requiredClean: 480 });
      // x drops for good this time and stays down: it never re-holds, the
      // floor is short (b alone), so every eager pass would have written x off
      ladder.noteDrop('x:0');

      world.deps.dialPlan = (outpoint) => ladder.dialPlan(outpoint);
      world.deps.noteContact = (outpoint) => ladder.noteContact(outpoint);
      reconciler = makeReconciler(world, { floor: 5 });
      const dialHeights = [];
      world.deps.dial = (socketAddress) => {
        if (socketAddress === 'addr-x:0') dialHeights.push(world.height);
        return Promise.resolve(false);
      };
      await tick();

      const start = world.height;
      while (world.height < start + 4 * FLAP_WINDOW_BLOCKS) {
        world.height += 7;
        await reconciler.schedule('block'); // eslint-disable-line no-await-in-loop
      }
      expect(dialHeights.length).to.be.at.least(4);
      const gaps = dialHeights.slice(1).map((at, i) => at - dialHeights[i]);
      gaps.forEach((gap) => expect(gap).to.be.at.most(FLAP_WINDOW_BLOCKS + 7));
      expect(ladder.snapshot('x:0').damped).to.equal(true); // still parked: the dials are the floor, not a lift
    });
  });

  describe('asking the jury for inbound', () => {
    it('does not ask a juror it is the designated dialer of a mutual duty with: it dials that one itself', async () => {
      const world = makeWorld({ duties: ['j1:0', 'j2:0'], jury: ['j1:0', 'j2:0', 'j3:0'], peerDials: ['j2:0'] });
      world.inbound = 0;
      reconciler = makeReconciler(world);
      await tick();

      expect(world.asks.sort()).to.deep.equal(['addr-j2:0', 'addr-j3:0']);
      expect(world.dials.map((d) => d.socketAddress)).to.include('addr-j1:0');
    });
  });

  describe('a mutual duty the peer is the designated dialer of', () => {
    it('keeps a connection it opened to a peer that dials by the rule until the peer\'s replaces it, and never dials it', async () => {
      const world = makeWorld({ duties: ['p:0'], peerDials: ['p:0'], advertises: ['addr-p:0'] });
      world.inbound = 99;
      world.held.set('addr-p:0', 'outbound');
      reconciler = makeReconciler(world);
      await tick();

      expect(world.drops).to.deep.equal([]);
      expect(reconciler.snapshot().duties['p:0']).to.equal('connected');
      world.held.set('addr-p:0', 'inbound'); // the peer's connection, swapped in by the crossing
      await reconciler.schedule('peer-added');
      await tick();
      expect(reconciler.snapshot().duties['p:0']).to.equal('connected');
      world.held.delete('addr-p:0');
      await reconciler.schedule('peer-removed');
      await tick();
      expect(world.drops).to.deep.equal([]);
      expect(world.dials.map((d) => d.socketAddress)).to.not.include('addr-p:0');
      expect(reconciler.snapshot().duties['p:0']).to.equal('peer_dials');
    });

    it('keeps the connection the peer opened, and counts it toward no outbound', async () => {
      const world = makeWorld({ duties: ['p:0'], peerDials: ['p:0'], advertises: ['addr-p:0'] });
      world.inbound = 99;
      world.held.set('addr-p:0', 'inbound');
      reconciler = makeReconciler(world);
      await tick();

      expect(world.drops).to.deep.equal([]);
      expect(world.dials).to.deep.equal([]);
      expect(reconciler.snapshot().outboundStanding).to.equal(0);
    });

    it('dials a peer it has not seen advertise the rule, and keeps a connection to one that does not follow it', async () => {
      const world = makeWorld({ duties: ['p:0', 'q:0'], peerDials: ['p:0', 'q:0'] });
      world.inbound = 99;
      world.held.set('addr-q:0', 'outbound');
      reconciler = makeReconciler(world);
      await tick();

      expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-p:0']);
      expect(world.drops).to.deep.equal([]);
      expect(reconciler.snapshot().duties['q:0']).to.equal('connected');
    });

    it('replaces a connection the peer opened to a pair it is the designated dialer of with its own, keeping the pair held meanwhile', async () => {
      const world = makeWorld({ duties: ['s:0', 'r:0'], advertises: ['addr-s:0'] });
      world.inbound = 99;
      world.held.set('addr-s:0', 'inbound');
      world.held.set('addr-r:0', 'inbound'); // a peer not known to follow the rule
      reconciler = makeReconciler(world);
      await tick();

      expect(world.drops).to.deep.equal([]);
      expect(world.dials.map(({ socketAddress, witness, replaceHeld }) => ({ socketAddress, witness, replaceHeld })))
        .to.deep.equal([{ socketAddress: 'addr-s:0', witness: true, replaceHeld: true }]);
      expect(reconciler.snapshot().duties['s:0']).to.equal('connected');
      expect(reconciler.snapshot().duties['r:0']).to.equal('connected');
    });

    it('dials it itself while the list names an address this node has left', async () => {
      const world = makeWorld({ duties: ['p:0'], peerDials: ['p:0'], advertises: ['addr-p:0'] });
      world.inbound = 99;
      world.held.set('addr-p:0', 'outbound');
      let listedElsewhere = false;
      world.deps.listedElsewhere = () => listedElsewhere;
      reconciler = makeReconciler(world);
      await tick();
      // the move drops every connection
      listedElsewhere = true;
      world.held.delete('addr-p:0');
      await reconciler.schedule('own-address');
      await tick();

      expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-p:0']);
    });

    it('dials the mutual duties it is the designated dialer of', async () => {
      const world = makeWorld({ duties: ['me1:0', 'p:0'], peerDials: ['p:0'], advertises: ['addr-p:0'] });
      world.inbound = 99;
      world.held.set('addr-p:0', 'inbound');
      reconciler = makeReconciler(world);
      await tick();

      expect(world.dials.map((d) => d.socketAddress)).to.deep.equal(['addr-me1:0']);
    });
  });

  it('coalesces schedules while a pass runs instead of stacking them', async () => {
    const world = makeWorld({ duties: ['a:0'] });
    world.inbound = 99;
    reconciler = makeReconciler(world);
    await tick();
    const dialsAfterStart = world.dials.length;
    await Promise.all([
      reconciler.schedule('one'),
      reconciler.schedule('two'),
      reconciler.schedule('three'),
    ]);
    await tick();
    // duty already pending: no duplicate dials however many schedules landed
    expect(world.dials.length).to.equal(dialsAfterStart);
  });
  it('a node the network holds out dials nobody and asks nobody, says so once, and dials again the pass after the lockout lifts', async () => {
    const warn = sinon.stub(log, 'warn');
    const info = sinon.stub(log, 'info');
    try {
      const world = makeWorld({ duties: ['a:0', 'b:0'], jury: ['j:0'] });
      let lockout = { lockedOut: true, count: 4, liftsAt: 1 };
      world.deps.selfLockout = () => Promise.resolve(lockout);
      reconciler = makeReconciler(world);
      await tick();
      await reconciler.schedule('sweep');
      await tick();
      expect(world.dials).to.have.length(0);
      expect(world.asks).to.have.length(0);
      expect(warn.callCount, 'said once, not per pass').to.equal(1);
      expect(warn.firstCall.args[0]).to.match(/locked out \(4 certifications standing\)/);

      lockout = { lockedOut: false, count: 3, liftsAt: null };
      await reconciler.schedule('sweep');
      await tick();
      expect(world.dials.map((dial) => dial.socketAddress)).to.deep.equal(['addr-a:0', 'addr-b:0']);
      expect(world.asks).to.deep.equal(['addr-j:0']);
      expect(info.args.map((call) => call[0]).filter((line) => /lockout has lifted/.test(line))).to.have.length(1);
    } finally {
      sinon.restore();
    }
  });
});

describe('ringReconciler: authenticated links', () => {
  let reconciler;
  afterEach(() => { if (reconciler) reconciler.stop(); });

  // Marked nodes as the node list draws them: in order here, at random in the node.
  function linkWorld({ target = 5, linked = [], marks = [] } = {}) {
    const world = makeWorld();
    world.inbound = 99;
    world.linked = [...linked];
    world.marks = marks.map(([socketAddress, reporter]) => ({ socketAddress, reporter }));
    world.linkDials = [];
    world.unmarked = [];
    world.refused = new Set();
    Object.assign(world.deps, {
      linkTarget: () => target,
      linkedIps: () => world.linked,
      arcaneCandidate: async (avoid) => world.marks.find((m) => !avoid(m.socketAddress, m.reporter)) ?? null,
      selfReporter: 'self',
      // the first two octets name a group
      ipGroupOf: (ip) => ip.split('.').slice(0, 2).join('.'),
      mayDialLink: (socketAddress) => !world.refused.has(socketAddress),
      dialLink: (socketAddress) => new Promise((resolve) => { world.linkDials.push({ socketAddress, resolve }); }),
      unmarkArcane: (socketAddress) => {
        world.unmarked.push(socketAddress);
        world.marks = world.marks.filter((m) => m.socketAddress !== socketAddress);
      },
    });
    return world;
  }
  const dialled = (world) => world.linkDials.map((d) => d.socketAddress);

  it('dials one marked node per missing link, on distinct IP groups, at most one per reporter', async () => {
    const world = linkWorld({
      target: 5,
      linked: ['10.0.0.1', '10.1.0.1'],
      marks: [
        ['10.2.0.1:16127', 'p1'], ['10.2.0.2:16127', 'p2'], // one group
        ['10.3.0.1:16127', 'p1'], // reporter p1 already chosen
        ['10.4.0.1:16127', 'p3'], ['10.5.0.1:16127', 'self'], ['10.6.0.1:16127', 'self'],
      ],
    });
    reconciler = makeReconciler(world);
    await tick();

    expect(dialled(world)).to.deep.equal(['10.2.0.1:16127', '10.4.0.1:16127', '10.5.0.1:16127']);
    expect(reconciler.snapshot().links).to.deep.equal({
      '10.2.0.1:16127': 'pending', '10.4.0.1:16127': 'pending', '10.5.0.1:16127': 'pending',
    });
  });

  it('counts a dial in flight toward the target: the next pass dials no more', async () => {
    const world = linkWorld({ target: 2, marks: [['10.2.0.1:16127', 'p1'], ['10.3.0.1:16127', 'p2'], ['10.4.0.1:16127', 'p3']] });
    reconciler = makeReconciler(world);
    await tick();
    expect(world.linkDials).to.have.lengthOf(2);

    await reconciler.schedule('again');
    expect(world.linkDials).to.have.lengthOf(2);
  });

  it('skips a node it holds, one in backoff, one it may not dial, and one on an IP it is linked to', async () => {
    const world = linkWorld({
      target: 5,
      linked: ['10.2.0.1'],
      marks: [['10.2.0.1:16127', 'p1'], ['10.3.0.1:16127', 'p2'], ['10.4.0.1:16127', 'p3'], ['10.5.0.1:16127', 'p4'], ['10.6.0.1:16127', 'p5']],
    });
    world.held.set('10.3.0.1:16127', 'outbound');
    world.backoff.add('10.4.0.1:16127');
    world.refused.add('10.5.0.1:16127');
    reconciler = makeReconciler(world);
    await tick();

    expect(dialled(world)).to.deep.equal(['10.6.0.1:16127']);
  });

  it('never dials a node that is one of its duties: the ring holds that connection by its own rules', async () => {
    const world = linkWorld({ target: 2, marks: [['addr-d1:0', 'p1'], ['10.3.0.1:16127', 'p2']] });
    world.duties = ['d1:0'];
    reconciler = makeReconciler(world);
    await tick();

    expect(dialled(world)).to.deep.equal(['10.3.0.1:16127']);
  });

  it('a node whose link does not authenticate loses its mark, and a pass dials another', async () => {
    const world = linkWorld({ target: 1, marks: [['10.2.0.1:16127', 'p1'], ['10.3.0.1:16127', 'p2']] });
    reconciler = makeReconciler(world);
    await tick();
    expect(dialled(world)).to.deep.equal(['10.2.0.1:16127']);

    world.linkDials[0].resolve(false);
    await tick();
    await tick();

    expect(world.unmarked).to.deep.equal(['10.2.0.1:16127']);
    expect(dialled(world)).to.deep.equal(['10.2.0.1:16127', '10.3.0.1:16127']);
  });

  it('an authenticated link counts once it joins, and a dial no one made unmarks nothing', async () => {
    const world = linkWorld({ target: 2, marks: [['10.2.0.1:16127', 'p1'], ['10.3.0.1:16127', 'p2'], ['10.4.0.1:16127', 'p3']] });
    reconciler = makeReconciler(world);
    await tick();
    world.linkDials[0].resolve(true);
    world.linked.push('10.2.0.1');
    world.linkDials[1].resolve(null);
    await tick();

    await reconciler.schedule('again');
    expect(world.unmarked).to.deep.equal([]);
    expect(dialled(world)).to.deep.equal(['10.2.0.1:16127', '10.3.0.1:16127', '10.3.0.1:16127']);
  });

  it('holds no links on a node whose target is 0, and releases none for being over it', async () => {
    const off = linkWorld({ target: 0, marks: [['10.2.0.1:16127', 'p1']] });
    reconciler = makeReconciler(off);
    await tick();
    expect(off.linkDials).to.deep.equal([]);
    reconciler.stop();

    const over = linkWorld({ target: 2, linked: ['10.2.0.1', '10.3.0.1', '10.4.0.1'], marks: [['10.5.0.1:16127', 'p1']] });
    reconciler = makeReconciler(over);
    await tick();
    expect(over.linkDials).to.deep.equal([]);
    expect(over.drops).to.deep.equal([]);
  });

  it('a reconciler built without the link dependencies dials no links', async () => {
    const world = makeWorld();
    world.inbound = 99;
    reconciler = makeReconciler(world);
    await tick();
    expect(reconciler.snapshot().links).to.deep.equal({});
  });
});
