const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');
const path = require('node:path');
const moduleLoader = require('../../ZelBack/src/lib/moduleLoader');

// coupled-knobs.js holds production's side of every harness ratio as constants.
// Constants copied from a file drift from it; this is what makes the drift fail
// rather than quietly weaken the check the harness runs on every fleet boot.
describe('coupled harness knobs track production', () => {
  let knobs;

  before(async () => {
    knobs = await moduleLoader.importModule(path.join(__dirname, '../../test-infra/runner/framework/coupled-knobs.js'));
  });

  // default.js reads the gitignored config/userconfig.js; an empty one is mainnet.
  function productionConfig() {
    return proxyquire('../../ZelBack/config/default', {
      '../../config/userconfig': { initial: {} },
    });
  }

  it('holds the same numbers the fleet reads', () => {
    const { fluxapps } = productionConfig();

    expect(knobs.PRODUCTION.removeFluxAppsPeriod).to.equal(fluxapps.removeFluxAppsPeriod);
    expect(knobs.PRODUCTION.handbackTurnMs).to.equal(fluxapps.handbackTurnMs);
    expect(knobs.PRODUCTION.peerSetDipWindowMinutes).to.equal(fluxapps.peerSetDipWindowMinutes);
    expect(knobs.PRODUCTION.peerSetDipEvaluateMs).to.equal(fluxapps.peerSetDipEvaluateMs);
  });

  it('derives the announce interval the fleet derives from a row\'s lifetime', () => {
    const production = productionConfig();
    const appConstants = proxyquire('../../ZelBack/src/services/utils/appConstants', {
      config: { get: (key) => key.split('.').reduce((o, k) => o[k], production) },
    });
    expect(knobs.announceMs(production.fluxapps.locationTtlS)).to.equal(appConstants.ANNOUNCE_INTERVAL_MS);
  });

  it('holds a certified node\'s row for the whole grace, in production and on the shared fleet', () => {
    const { fluxapps } = productionConfig();
    expect(() => knobs.assertRowOutlivesGrace(fluxapps, {
      wsPingIntervalMs: knobs.PRODUCTION.wsPingIntervalMs, wsMaxMissedPongs: knobs.PRODUCTION.wsMaxMissedPongs,
    })).to.not.throw();
    const shared = knobs.loadSharedConfig();
    expect(() => knobs.assertRowOutlivesGrace(shared.fluxapps, shared.peers)).to.not.throw();
    expect(() => knobs.assertRowOutlivesGrace(shared.fluxapps, knobs.PARTITION_PEERS)).to.not.throw();
  });

  it('rejects a fleet whose row dies before its grace ends', () => {
    const shared = knobs.loadSharedConfig();
    expect(() => knobs.assertRowOutlivesGrace({ ...shared.fluxapps, locationTtlS: 63, nodeDownGraceS: 70 }, shared.peers))
      .to.throw(/dies before its grace ends/);
  });

  it('derives the shortest location lifetime whose row stands past the grace', () => {
    const peers = { wsPingIntervalMs: 8500, wsMaxMissedPongs: 3 };
    const ttlS = knobs.locationTtlOutlivingGraceS(105, knobs.peerDeathMs(peers));
    expect(() => knobs.assertRowOutlivesGrace({ locationTtlS: ttlS, nodeDownGraceS: 105 }, peers)).to.not.throw();
    expect(() => knobs.assertRowOutlivesGrace({ locationTtlS: ttlS - 1, nodeDownGraceS: 105 }, peers))
      .to.throw(/dies before its grace ends/);
  });

  it('gives a partitioning suite production\'s miss count, not the compressed one', () => {
    const { peers } = productionConfig();

    expect(knobs.PRODUCTION.wsMaxMissedPongs).to.equal(peers.wsMaxMissedPongs);
    expect(knobs.PRODUCTION.wsPingIntervalMs).to.equal(peers.wsPingIntervalMs);
    // The pair is the point. A suite that takes only the interval inherits the
    // shared fleet's 2 and quietly runs at two thirds of the margin it states.
    expect(knobs.PARTITION_PEERS.wsMaxMissedPongs).to.equal(peers.wsMaxMissedPongs);
    // The harness never runs at production's interval, so this one is compressed
    // - which is exactly why the miss count beside it must not be.
    expect(knobs.PARTITION_PEERS.wsPingIntervalMs).to.be.below(peers.wsPingIntervalMs);
  });

  it('refuses to derive a peer death from a config that is missing either half', () => {
    const shared = knobs.loadSharedConfig().peers;

    expect(knobs.peerDeathMs(shared)).to.equal(shared.wsPingIntervalMs * (shared.wsMaxMissedPongs + 1));
    expect(knobs.peerDeathMs(knobs.PARTITION_PEERS)).to.equal(12_000);
    // No production fallback. It would return 60s where the shared fleet's real
    // answer is 6s, and an over-long budget passes every wait it is given, so the
    // caller's omission would never surface.
    expect(() => knobs.peerDeathMs({ wsPingIntervalMs: 3000 })).to.throw(/wsMaxMissedPongs/);
    expect(() => knobs.peerDeathMs({ wsMaxMissedPongs: 3 })).to.throw(/wsPingIntervalMs/);
    expect(() => knobs.peerDeathMs(undefined)).to.throw(/EFFECTIVE peers config/);
  });

  // Suite 103 compresses a two-hour window into minutes and has to bring the
  // sweep that releases the DOS down with it. A suite that shortened only the
  // window would sit through a tick that never comes and read as the rule
  // holding the node out - which is exactly what the suite next to it asserts,
  // so the failure would look like a pass.
  it('derives how many release sweeps a window holds', () => {
    const { fluxapps } = productionConfig();
    const expected = (fluxapps.peerSetDipWindowMinutes * 60 * 1000) / fluxapps.peerSetDipEvaluateMs;

    expect(knobs.peerSetSweepsPerWindow()).to.equal(expected);
    // Above one is the property: a window swept less than once cannot release
    // anything, whatever else is true.
    expect(knobs.peerSetSweepsPerWindow()).to.be.above(1);
  });

  it('derives the passes per turn production actually runs at', () => {
    const { fluxapps } = productionConfig();
    const pass = fluxapps.removeFluxAppsPeriod * knobs.PON_SPEED_MULTIPLIER * knobs.PRODUCTION.blockMs;

    expect(knobs.productionTurnRatio()).to.equal(fluxapps.handbackTurnMs / pass);
    // Two is the property: a holder acts on the second pass of its turn.
    expect(knobs.productionTurnRatio()).to.be.at.least(2);
  });

  it('holds the announcement cadence the product announces at', () => {
    const { fluxapps } = productionConfig();
    const appConstants = proxyquire('../../ZelBack/src/services/utils/appConstants', {
      config: asConfig({ fluxapps, database: productionConfig().database }),
    });

    expect(knobs.announcementLeftAtRenewalMs(fluxapps.locationTtlS))
      .to.equal(appConstants.RUNNING_EXPIRY_MS - appConstants.ANNOUNCE_INTERVAL_MS);
  });

  it('rejects a turn holding fewer passes than production\'s', () => {
    const fleet = { removeFluxAppsPeriod: 2, explorerIdlePollMs: 833, locationTtlS: 63 };
    const pass = knobs.giveUpPassMs(fleet, knobs.harnessBlockCostMs(fleet));

    expect(() => knobs.assertTurnPacing({ ...fleet, handbackTurnMs: Math.floor(2 * pass) }))
      .to.throw(/holds too few give-up passes/);
  });

  it('accepts what the derivation produces for suite 55\'s fleet', () => {
    const fleet = { removeFluxAppsPeriod: 2, explorerIdlePollMs: 833, locationTtlS: 63 };

    expect(() => knobs.assertTurnPacing({ ...fleet, handbackTurnMs: knobs.derivedTurnMs(fleet) })).to.not.throw();
  });

  it('rejects a fleet where a departure cannot be seen before the next holder decides', () => {
    // One pass separates two holders acting, so the pass itself has to outlast
    // what a departure costs to become visible: 1 x 4 blocks at 300ms is a
    // 1440ms pass.
    const fleet = { removeFluxAppsPeriod: 1, explorerIdlePollMs: 300 };
    expect(knobs.giveUpPassMs(fleet, knobs.harnessBlockCostMs(fleet))).to.be.below(knobs.DEPARTURE_ANNOUNCE_MS);

    expect(() => knobs.assertTurnPacing({ ...fleet, handbackTurnMs: knobs.derivedTurnMs(fleet) }))
      .to.throw(/cannot be announced before the next holder decides/);
  });

  it('rejects a turn that a renewed announcement does not outlast', () => {
    // No holder would act: each refuses a turn its own announcement lapses in.
    const fleet = { removeFluxAppsPeriod: 2, explorerIdlePollMs: 833, locationTtlS: 63 };

    expect(() => knobs.assertTurnPacing({
      ...fleet, handbackTurnMs: knobs.announcementLeftAtRenewalMs(63),
    })).to.throw(/outlasts a renewed announcement/);
  });

  it('moves the derived turn when the poll moves', () => {
    const slow = knobs.derivedTurnMs({ removeFluxAppsPeriod: 4, explorerIdlePollMs: 833 });
    const fast = knobs.derivedTurnMs({ removeFluxAppsPeriod: 4, explorerIdlePollMs: 250 });

    expect(slow).to.be.above(fast);
  });

  it('models the pass close to the one that was measured', () => {
    // BLOCK_COST_OVERHEAD is calibrated, not chosen: nine consecutive give-up
    // passes on cindy at explorerIdlePollMs 833 ran 15.9s apart, against a
    // poll-only model of 13.3s. Without this the factor can be edited freely -
    // dropping it to 1.0 derives a 25s step instead of 30s, still above one but
    // below production's ratio, and nothing else in this file notices.
    const MEASURED_PASS_MS = 15_900; // cindy, 2026-08-20, suite 55
    const modelled = knobs.giveUpPassMs(
      { removeFluxAppsPeriod: 4 },
      knobs.harnessBlockCostMs({ explorerIdlePollMs: 833 }),
    );

    expect(Math.abs(modelled - MEASURED_PASS_MS) / MEASURED_PASS_MS).to.be.below(0.05);
  });

  it('holds the node-down grace below the running expiry, in production', () => {
    const { fluxapps } = productionConfig();

    // One grace, which every stop gets whether it was announced or not. The
    // drift this file exists to catch is a harness constant parting from the
    // production key it models, so it tracks the key appStartupManager reads.
    expect(knobs.PRODUCTION.nodeDownGraceS).to.equal(fluxapps.nodeDownGraceS);
    expect(knobs.PRODUCTION.locationTtlS).to.equal(fluxapps.locationTtlS);
    // The ordering IS the property: a grace at or past the running expiry means
    // the fleet has already replaced the node's apps before the grace is up.
    expect(fluxapps.nodeDownGraceS).to.be.below(fluxapps.locationTtlS);
  });

  it('holds production\'s election cycle and stagger', () => {
    const { fluxapps } = productionConfig();

    expect(knobs.PRODUCTION.masterSlaveIntervalMs).to.equal(fluxapps.masterSlaveIntervalMs);
    expect(knobs.PRODUCTION.activeStandbyStaggerMs).to.equal(fluxapps.activeStandbyStaggerMs);
  });

  it('rejects a stagger that spans fewer election passes than production\'s', () => {
    const pass = 3000;
    const tooShort = (knobs.staggerPassesPerPlace() - 1) * pass;

    expect(() => knobs.assertCoupledRatios({ masterSlaveIntervalMs: pass, activeStandbyStaggerMs: tooShort }))
      .to.throw(/spans too few election passes/);
    expect(() => knobs.assertCoupledRatios({
      masterSlaveIntervalMs: pass, activeStandbyStaggerMs: knobs.staggerPassesPerPlace() * pass,
    })).to.not.throw();
  });

  it('accepts the shared fleet\'s stagger', () => {
    expect(() => knobs.assertStaggerSpansElectionPasses(knobs.loadSharedConfig().fluxapps)).to.not.throw();
  });

  it('holds the node-down grace to the stagger as production does, in production and on the shared fleet', () => {
    const { fluxapps } = productionConfig();

    expect(knobs.PRODUCTION.nodeDownGraceS).to.equal(fluxapps.nodeDownGraceS);
    expect(() => knobs.assertGraceOutlivesTakeover(fluxapps)).to.not.throw();
    expect(() => knobs.assertGraceOutlivesTakeover(knobs.loadSharedConfig().fluxapps)).to.not.throw();
  });

  it('rejects a grace a primary taken over by its standby cannot come back inside', () => {
    expect(() => knobs.assertCoupledRatios({ nodeDownGraceS: 70, activeStandbyStaggerMs: 45_000 }))
      .to.throw(/too little of the node-down grace/);
  });

  it('holds a grant plane fleet\'s grace to its term as production does', async () => {
    const { fluxapps } = productionConfig();
    const { grantPlaneOverrides } = await moduleLoader.importModule(path.join(__dirname, '../../test-infra/runner/framework/grant-record.js'));
    const shared = knobs.loadSharedConfig();

    expect(knobs.PRODUCTION.quorumGrantHeldTtlMs).to.equal(fluxapps.quorumGrantHeldTtlMs);
    expect(() => knobs.assertGraceOutlivesTakeover(fluxapps, { grantPlane: true })).to.not.throw();
    expect(() => knobs.assertCoupledRatios({ ...shared.fluxapps, ...grantPlaneOverrides() }, shared.peers, { grantPlane: true }))
      .to.not.throw();
    expect(() => knobs.assertCoupledRatios({ ...shared.fluxapps, ...grantPlaneOverrides() }, knobs.PARTITION_PEERS, { grantPlane: true }))
      .to.not.throw();
  });

  it('rejects a grant plane fleet on the shared grace, which a dead primary\'s term outlasts', async () => {
    const { grantPlaneOverrides } = await moduleLoader.importModule(path.join(__dirname, '../../test-infra/runner/framework/grant-record.js'));
    const shared = knobs.loadSharedConfig();
    const onSharedGrace = { ...shared.fluxapps, ...grantPlaneOverrides(), nodeDownGraceS: shared.fluxapps.nodeDownGraceS };

    expect(() => knobs.assertCoupledRatios(onSharedGrace, shared.peers, { grantPlane: true }))
      .to.throw(/too little of the node-down grace/);
  });

  it('leaves a turn longer than production needs alone', () => {
    // A suite that does not compress this at all is slow, not wrong, and the
    // check must not push anyone toward a tighter number than they wanted.
    const fleet = { removeFluxAppsPeriod: 4, explorerIdlePollMs: 833 };

    expect(() => knobs.assertCoupledRatios({ ...fleet, handbackTurnMs: 60 * 60 * 1000 })).to.not.throw();
  });
});
