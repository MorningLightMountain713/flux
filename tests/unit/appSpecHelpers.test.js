'use strict';

// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const daemonStatus = require('../../ZelBack/src/services/daemonService/daemonStatus');
const specCutover = require('../../ZelBack/src/services/utils/specCutover');
const pricingRegime = require('../../ZelBack/src/services/pricing/pricingRegime');
const appHistory = require('../../ZelBack/src/services/appDecisions/appHistory');
const cacheManager = require('../../ZelBack/src/services/utils/cacheManager').default;

/**
 * The applied history of the app holding the name, as the pricers read it,
 * given as the messages the chain applied: the legacy quote counts applied
 * updates by height, the v9 quote by their blocks' times.
 */
function stubAppliedHistory(messages) {
  const isUpdate = (message) => /update$/.test(message.type);
  sinon.stub(appHistory, 'currentAppMessages').resolves(messages.map((message) => ({
    message, decision: { type: isUpdate(message) ? 'update' : 'registration', height: message.height },
  })));
  sinon.stub(appHistory, 'appliedUpdateEvents').resolves(messages.filter(isUpdate)
    .map((message) => ({ type: 'fluxappupdate', timestamp: message.timestamp })));
}
const {
  loadSpecLibrary, V8_SUBMISSION, v1Spec, v8Spec, v9Spec, sealedV9Spec, registeredSpec,
} = require('./fixtures/fluxSpec');
const { stubRegistry } = require('./fixtures/appRecords');
const legacyPricingRegime = require('../../ZelBack/src/services/pricing/legacyPricingRegime');
const priceOracleState = require('../../ZelBack/src/services/pricing/priceOracleState');
const appSpecHelpers = require('../../ZelBack/src/services/utils/appSpecHelpers');
const moduleLoader = require('../../ZelBack/src/lib/moduleLoader');
const routeTable = require('../../ZelBack/src/routeTableV1');

// The spec library is real here — see tests/unit/fixtures/fluxSpec.js for why.
// Every spec, component, placement and registration below is a real class
// instance; what stays stubbed is I/O (mongo, the daemon RPC, the repository)
// and the two specCutover seams that stand in for "decrypt the row we hold".
//
// The doubles this replaced stated their own answers. mockClassSpec declared
// `pricingModel` from a version number, so the regime split was decided by the
// fixture rather than by the spec; mockPlacement returned bare arrays, so the
// free-update placement comparison never met a real Placement; and mockComponent
// accepted sizes no schema allows (512 MB of memory is not a multiple of 100).
let flux;

// ── Real spec builders ──────────────────────────────────────────────

/**
 * Real v8 compose entries, derived from V8_SUBMISSION's own so the shape stays
 * in step with the fixture. Ports default per index because two components of
 * one app may not share a host port, and for most rules here the numbers do not
 * matter. They matter for one: the free-update check counts how many of a
 * component's host ports are ENTERPRISE, so an entry can name its own.
 */
function legacyCompose(entries) {
  const [base] = V8_SUBMISSION.compose;
  return entries.map((entry, index) => ({
    ...base,
    name: entry.name,
    description: entry.name,
    cpu: entry.cpu,
    ram: entry.ram,
    hdd: entry.hdd,
    ports: entry.ports || [31_443 + index],
    containerPorts: [8080 + index],
  }));
}

/** A real FluxAppSpecV8 — the class checkLegacyFreeUpdate is handed. */
async function legacySpec({
  name = 'TestApp', instances = 5, staticip = false, nodes = [], expire = 44_000, compose,
}) {
  return v8Spec({
    name, instances, staticip, nodes, expire, compose: legacyCompose(compose),
  });
}

/**
 * A real RegisteredSpec — the app's current registration. `expiresAtHeight`
 * is the library's own, PON-fork adjustment included, so the free-update
 * extension bar is measured against the real expiry rather than a copy of the
 * arithmetic kept in the test file.
 */
async function registered(spec, height, registeredAt) {
  return registeredSpec(spec, { height, registeredAt });
}

// appSpecHelpers reads resolveSpec; the regimes read it one module deeper under
// a different request path. Wiring them explicitly keeps every other module a
// singleton — proxyquire's @global reloads the whole tree, which silently gives
// the code under test its own daemonStatus that no stub can reach.
function buildAppSpecHelpers(cutover, legacyStubs = {}) {
  const P = '../../ZelBack/src/services';
  const legacy = proxyquire(`${P}/pricing/legacyPricingRegime`, { '../utils/specCutover': cutover, ...legacyStubs });
  const v9 = proxyquire(`${P}/pricing/v9PricingRegime`, { '../utils/specCutover': cutover });
  const regime = proxyquire(`${P}/pricing/pricingRegime`, {
    './legacyPricingRegime': legacy,
    './v9PricingRegime': v9,
  });
  return proxyquire(`${P}/utils/appSpecHelpers`, {
    './specCutover': cutover,
    '../pricing/pricingRegime': regime,
  });
}

describe('appSpecHelpers tests', () => {
  before(async function loadLibrary() {
    // The first fromSubmission compiles the ajv schemas.
    this.timeout(30_000);
    flux = await loadSpecLibrary();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('checkLegacyFreeUpdate tests', () => {
    let legacyRegime;
    let resolveRegisteredSpecStub;
    let logInfo;

    beforeEach(() => {
      // The seam that decrypts the held registration. Cleartext resolves to the
      // row's own spec, which is what the real one returns for a cleartext app.
      resolveRegisteredSpecStub = sinon.stub().callsFake(async (inst) => inst.spec);
      // The refusals are only distinguishable by what they say, so the log is
      // part of this function's contract here rather than incidental output.
      logInfo = sinon.stub();
      legacyRegime = proxyquire('../../ZelBack/src/services/pricing/legacyPricingRegime', {
        '../utils/specCutover': { resolveRegisteredSpec: resolveRegisteredSpecStub },
        '../../lib/log': { info: logInfo, warn: sinon.stub(), error: sinon.stub() },
      });
    });

    /** The one component every single-component case below uses. */
    const oneComponent = (cpu = 1, ram = 2000, hdd = 50) => [{
      name: 'main', cpu, ram, hdd,
    }];

    // 0-1023, 8080, 8081, 8443 and 6667 are enterprise in the test config; 31443
    // is not. An update that buys one is a resource increase and is not free.
    const withPorts = (ports) => [{
      name: 'main', cpu: 1, ram: 2000, hdd: 50, ports,
    }];

    it('is not free when an update takes an enterprise port it did not have', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: withPorts([443]) });
      const prev = await legacySpec({ compose: withPorts([31_443]) });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      expect(await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight)).to.equal(false);
    });

    it('is still free when the enterprise port count does not change', async () => {
      // The companion. A check that called any port change growth, or that
      // counted nothing at all, would pass the test above on its own.
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: withPorts([8443]) });
      const prev = await legacySpec({ compose: withPorts([8080]) });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      expect(await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight)).to.equal(true);
    });

    it('should return true for free update with no resource changes', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent() });
      const prev = await legacySpec({ compose: oneComponent() });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.true;
    });

    // The registration is handed to the decrypt seam, and the rule reads
    // `expiresAtHeight` straight off it. Both are properties of a real
    // RegisteredSpec, and an absent expiresAtHeight makes blocksToExtend NaN —
    // which compares false against the 8-block bar and quietly calls every
    // update paid. So read the argument back and assert the properties the real
    // collaborators read.
    it('hands the decrypt seam a registration answering what the rule reads', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent() });
      const prev = await legacySpec({ compose: oneComponent() });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);

      const [handed] = resolveRegisteredSpecStub.firstCall.args;
      expect(handed, 'nothing reached the decrypt seam').to.be.an('object');
      expect(handed.expiresAtHeight, 'the rule measures the extension against this')
        .to.be.a('number');
      expect(handed.isEncrypted, 'the real seam branches on this').to.be.a('boolean');
      expect(handed.spec, 'and returns this for a cleartext row').to.be.an('object');
      expect(handed.expiresAtHeight).to.equal(daemonHeight + spec.expire);
    });

    // The caps are block counts — 5 in 720 blocks, 8 in 1440, 10 in 3600 — because
    // that is what the network enforces, and a node answering differently charges an
    // owner what its neighbours do not. At the 30-second block they are six, twelve
    // and thirty hours; deriving them from those durations instead widens every
    // window fourfold and refuses updates the rest of the fleet grants.
    describe('rate-limit windows are the block counts the network enforces', () => {
      const daemonHeight = 3_000_000;

      async function setup(updates) {
        const spec = await legacySpec({ name: 'RateApp', compose: oneComponent() });
        const prev = await legacySpec({ name: 'RateApp', compose: oneComponent() });
        stubRegistry().byName
          .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
        stubAppliedHistory(updates);
        return spec;
      }

      // `blocksAgo` back from the tip.
      const updatesAgo = (count, blocksAgo) => Array.from({ length: count }, () => ({
        type: 'fluxappupdate',
        height: daemonHeight - blocksAgo,
      }));

      it('allows 5 updates inside 720 blocks but not 6', async () => {
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(5, 360)), daemonHeight)).to.equal(true);
        sinon.restore();
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(6, 360)), daemonHeight)).to.equal(false);
      });

      // 6 updates would breach the 720-block cap, so placing them 900 back proves that
      // window ends at 720 and is not being read as one of the wider two.
      it('counts a 900-block-old update as outside the 720-block window', async () => {
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(6, 900)), daemonHeight)).to.equal(true);
      });

      it('allows 8 updates inside 1440 blocks but not 9', async () => {
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(8, 1080)), daemonHeight)).to.equal(true);
        sinon.restore();
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(9, 1080)), daemonHeight)).to.equal(false);
      });

      it('allows 10 updates inside 3600 blocks but not 11', async () => {
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(10, 3000)), daemonHeight)).to.equal(true);
        sinon.restore();
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(11, 3000)), daemonHeight)).to.equal(false);
      });

      it('ignores updates older than the widest window', async () => {
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(updatesAgo(50, 5000)), daemonHeight)).to.equal(true);
      });

      it('counts only update messages, not the original registration', async () => {
        const registrations = Array.from({ length: 20 }, () => ({
          type: 'fluxappregister', height: daemonHeight - 10,
        }));
        expect(await legacyRegime.checkLegacyFreeUpdate(await setup(registrations), daemonHeight)).to.equal(true);
      });
    });

    it('should allow free update when components are reordered', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({
        compose: [
          { name: 'B', cpu: 2, ram: 4000, hdd: 100 },
          { name: 'A', cpu: 1, ram: 2000, hdd: 50 },
        ],
      });
      const prev = await legacySpec({
        compose: [
          { name: 'A', cpu: 1, ram: 2000, hdd: 50 },
          { name: 'B', cpu: 2, ram: 4000, hdd: 100 },
        ],
      });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.true;
    });

    // Each of the four cases below registers at a height that leaves the
    // subscription unextended, so the named change is the ONLY reason the answer
    // is false. Registered further back, the extension bar rejects them first
    // and the assertion passes without the growth check ever running.
    it('should return false when CPU increased', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent(2, 2000, 50) });
      const prev = await legacySpec({ compose: oneComponent(1, 2000, 50) });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when RAM increased', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent(1, 4000, 50) });
      const prev = await legacySpec({ compose: oneComponent(1, 2000, 50) });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when HDD increased', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent(1, 2000, 100) });
      const prev = await legacySpec({ compose: oneComponent(1, 2000, 50) });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when instances changed', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ instances: 10, compose: oneComponent() });
      const prev = await legacySpec({ instances: 5, compose: oneComponent() });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when staticip changed', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ staticip: true, compose: oneComponent() });
      const prev = await legacySpec({ staticip: false, compose: oneComponent() });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    // The rule compares `spec.placement.staticIp === prevSpec.placement.staticIp`.
    // A record stored before staticip existed still answers that comparison: v1
    // predates the field entirely and its Placement reports false, not undefined.
    // v7 and v8 REQUIRE the field, so an "undefined staticip" row at those
    // versions is not something the library will build.
    it('should treat undefined staticip as false (legacy DB records)', async () => {
      const daemonHeight = 100_000;
      const preStaticIpRow = await v1Spec();
      expect(preStaticIpRow.placement.staticIp, 'a record predating the field').to.equal(false);

      const spec = await legacySpec({ staticip: false, compose: oneComponent() });
      expect(spec.placement.staticIp).to.equal(preStaticIpRow.placement.staticIp);

      const prev = await legacySpec({ staticip: false, compose: oneComponent() });
      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.true;
    });

    it('should handle PON fork adjustment for pre-fork apps (free update)', async () => {
      const daemonHeight = 2_256_730;
      const spec = await legacySpec({
        name: 'PresearchNode',
        instances: 12,
        expire: 100,
        compose: [{ name: 'node', cpu: 0.3, ram: 300, hdd: 2 }],
      });
      const prev = await legacySpec({
        name: 'PresearchNode',
        instances: 12,
        expire: 244_085,
        compose: [{ name: 'node', cpu: 0.3, ram: 300, hdd: 2 }],
      });
      const row = await registered(prev, 1_837_757);
      // The term was bought when blocks were four times slower, so the library
      // stretches the post-fork remainder — without that the update reads as
      // buying another 10,000 blocks and is charged.
      expect(row.expiresAtHeight).to.be.greaterThan(1_837_757 + 244_085);

      stubRegistry().byName.resolves(row);
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.true;
    });

    it('should return false when component count changed', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({
        compose: [
          { name: 'a', cpu: 1, ram: 2000, hdd: 50 },
          { name: 'b', cpu: 1, ram: 2000, hdd: 50 },
        ],
      });
      const prev = await legacySpec({ compose: [{ name: 'a', cpu: 1, ram: 2000, hdd: 50 }] });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when app does not exist', async () => {
      const spec = await legacySpec({ name: 'NewApp', compose: oneComponent() });
      const daemonHeight = 100_000;

      stubRegistry().byName.resolves(null);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when blocksToExtend > 8', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ expire: 50_000, compose: oneComponent() });
      const prev = await legacySpec({ expire: 44_003, compose: oneComponent() });

      stubRegistry().byName.resolves(await registered(prev, 94_003));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should return false when too many updates in recent period', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent() });
      const prev = await legacySpec({ compose: oneComponent() });

      const recentMessages = Array(11).fill({
        type: 'fluxappupdate',
        height: 99_000,
      });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory(recentMessages);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;
    });

    it('should allow resources to decrease for free update', async () => {
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent(0.5, 1000, 25) });
      const prev = await legacySpec({ compose: oneComponent(1, 2000, 50) });

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - spec.expire));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.true;
    });

    // The quote endpoint accepts whatever spec the caller posts, so a legacy
    // spec can arrive for an app that is already registered at v9. Consensus
    // can never accept that update (UpdatePolicy.assertVersionTransition), so
    // the legacy rule must not offer it for free.
    it('should return false when the registered app is v9', async () => {
      const daemonHeight = 2_700_000;
      // Lowercase because the app is registered at v9, whose name pattern is
      // ^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$ — 'TestApp' is not a name a v9
      // registration can ever have had.
      const spec = await legacySpec({
        name: 'testapp', expire: 88_000, instances: 3, compose: oneComponent(),
      });
      const prev = await v9Spec({ name: 'testapp', instances: 3 });
      expect(prev.version, 'the registered app really is v9').to.equal(9);

      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight - 3, Math.floor(Date.now() / 1000) - 100));
      stubAppliedHistory([]);

      const result = await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight);
      expect(result).to.be.false;

      // WHICH rule refused it. A v9 spec carries no `expire`, so the very next
      // gate would refuse this same spec for a different reason and a bare
      // `false` cannot tell the two apart — the assertion above passes whether
      // the version gate exists or not.
      expect(
        logInfo.args.some(([line]) => /registered at v9, which a legacy spec cannot update/.test(line)),
        `the version gate is what refused it; lines seen: ${JSON.stringify(logInfo.args.map(([l]) => l))}`,
      ).to.be.true;
    });

    it('says so when it is the missing expire, not the version', async () => {
      // The companion. Both gates return false, so each has to name itself or
      // one of them can disappear unnoticed.
      const daemonHeight = 100_000;
      const spec = await legacySpec({ compose: oneComponent() });
      const prev = await legacySpec({ compose: oneComponent() });
      const registration = await registered(prev, daemonHeight + 44_000 - spec.expire);
      // A legacy registration whose stored spec has no expire at all.
      sinon.stub(registration.spec, 'expire').get(() => 0);

      stubRegistry().byName.resolves(registration);
      stubAppliedHistory([]);

      expect(await legacyRegime.checkLegacyFreeUpdate(spec, daemonHeight)).to.be.false;
      expect(logInfo.args.some(([line]) => /no expire on the submitted or the registered spec/.test(line)))
        .to.be.true;
    });
  });

  describe('getAppFluxOnChainPrice tests', () => {
    // The one test here drives the REAL specCutover.resolveSpec, which is what
    // makes it worth having: a stored document is parsed back into its class
    // before the regime is asked anything. The cost is that resolveSpec also
    // registers FluxOS's own crypto providers on the encrypted spec classes,
    // and latches that for the process. loadSpecLibrary() is memoised, so a
    // later file asking for the library is handed the cached namespace and
    // never re-registers the test providers — its sealed specs would then reach
    // for the benchmark channel over the network. Put the test providers back.
    after(async () => {
      const {
        InsecureTestCryptoProvider, InsecureLegacyTestCryptoProvider,
      } = await moduleLoader.importModule('@runonflux/flux-spec-backend/testing');
      flux.SealedSpecV8.registerProvider(() => new InsecureLegacyTestCryptoProvider());
      flux.SealedSpecV9.registerProvider(() => new InsecureTestCryptoProvider());
    });

    it('should throw error when daemon not synced', async () => {
      // The stored document a quote arrives as: a real v8 spec's own wire form,
      // which the real resolveSpec parses back into the class.
      const appSpec = (await v8Spec()).serialize();

      sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: false });

      try {
        await appSpecHelpers.getAppFluxOnChainPrice(appSpec);
        expect.fail('Should have thrown error');
      } catch (error) {
        expect(error.message).to.include('Daemon not yet synced');
      }
    });
  });

  describe('getAppFiatAndFluxPrice — v9 fiat markup (basis points)', () => {
    let appSpecHelpers;
    let markupSpec;
    let resolveSpecStub;

    before(async () => {
      markupSpec = await v9Spec({ name: 'markuptest' });
    });

    const buildSpec = (containerData, extra = {}) => ({
      version: 4,
      name: 'PriceTestApp',
      description: 'price test',
      owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
      instances: 3,
      compose: [{
        name: 'server',
        description: 'server',
        repotag: 'runonflux/test:latest',
        ports: [31_000],
        domains: [''],
        environmentParameters: [],
        commands: [],
        containerPorts: [8211],
        containerData,
        cpu: 2,
        ram: 5000,
        hdd: 30,
        tiered: false,
      }],
      ...extra,
    });

    const quote = (spec) => new Promise((resolve) => {
      appSpecHelpers.getAppFiatAndFluxPriceApi({ inputs: { body: spec } }, { json: resolve });
    });

    // PriceMessage rates so the engine prices the spec to a non-zero FLUX figure.
    const priceFields = {
      cpuRate: 150_000, memoryRate: 50_000, storageRate: 20_000,
      stdPortRate: 0, premPortRate: 2_000_000, staticIpRate: 2_000_000,
      minPrice: 990_000, minPriceFluxSats: 1_000_000,
    };

    beforeEach(() => {
      resolveSpecStub = sinon.stub().resolves(markupSpec);
      appSpecHelpers = proxyquire('../../ZelBack/src/services/utils/appSpecHelpers', {
        './specCutover': { resolveSpec: resolveSpecStub },
      });
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 200 });
      // No existing global app -> the registration path runs, so the markup is visible.
      stubRegistry().byName.resolves(null);
      sinon.stub(priceOracleState, 'getPriceMessageHistory').returns({ resolveAt: () => priceFields });
      // fluxUsdPriceE4 = 10000 -> $1.00 / FLUX, so usd/flux isolates the markup factor.
      sinon.stub(priceOracleState, 'getRateMessageHistory').returns({ resolveAt: () => ({ fluxUsdPriceE4: 10_000 }) });
      sinon.stub(priceOracleState, 'getPriceModifierHistory').returns({ resolveAt: () => ({ fiatMarkupBp: 500 }) });
    });

    // The network price here is 3.06 FLUX, $3.06 at $1/FLUX. A customer paying
    // in dollars is charged it with the markup, rounded up to .49/.99; the FLUX
    // price is the network price whatever the markup.
    const modifier = (fields) => {
      priceOracleState.getPriceModifierHistory.restore();
      sinon.stub(priceOracleState, 'getPriceModifierHistory').returns({ resolveAt: () => fields });
    };

    it('charges a dollar payer the network price +5%, rounded up to .49/.99', async () => {
      const result = await appSpecHelpers.getAppFiatAndFluxPrice(markupSpec.serialize());
      expect(result.fiatMarkupBp).to.equal(500);
      expect(result.fluxDiscount).to.equal(5); // 500 / 100, display percent
      expect(result.flux).to.equal(3.06);
      expect(result.usd).to.equal(3.49); // 3.213
    });

    it('applies the markup before rounding, so a larger one can cross into the next step', async () => {
      modifier({ fiatMarkupBp: 1500 });
      const result = await appSpecHelpers.getAppFiatAndFluxPrice(markupSpec.serialize());
      expect(result.flux).to.equal(3.06);
      expect(result.usd).to.equal(3.99); // 3.519
    });

    it('rounds the network price itself when fiatMarkupBp is absent', async () => {
      modifier({});
      const result = await appSpecHelpers.getAppFiatAndFluxPrice(markupSpec.serialize());
      expect(result.fiatMarkupBp).to.equal(0);
      expect(result.fluxDiscount).to.equal(0);
      expect(result.flux).to.equal(3.06);
      expect(result.usd).to.equal(3.49);
    });

    it('prices dollars at the oracle rate and leaves FLUX alone', async () => {
      priceOracleState.getRateMessageHistory.restore();
      sinon.stub(priceOracleState, 'getRateMessageHistory').returns({ resolveAt: () => ({ fluxUsdPriceE4: 5000 }) });
      const result = await appSpecHelpers.getAppFiatAndFluxPrice(markupSpec.serialize());
      // At $0.50/FLUX the same dollars cost twice the FLUX, each figure rounded to the cent on its own.
      expect(result.flux).to.equal(6.13);
      expect(result.usd).to.equal(3.49);
    });

    [
      ['an app name the rule would reject', { name: 'Price_Test' }],
      ['an owner the rule would reject', { owner: 'marketplace' }],
    ].forEach(([description, change]) => {
      // A non-enterprise spec never reaches the decrypt, so its name and owner
      // are not checked here: it is priced as before.
      it(`should price a non-enterprise spec with ${description}`, async () => {
        const response = await quote(buildSpec('/data', change));
        expect(response.status).to.equal('success');
      });

      it(`should refuse an enterprise spec with ${description} before decrypting it`, async () => {
        const response = await quote(buildSpec('/data', { version: 8, enterprise: 'blob', ...change }));
        expect(response.data.message).to.equal('Invalid app name or owner');
      });
    });

    it('should price a marketplace spec: version 8, an empty enterprise field, a placeholder owner', async () => {
      // The shape the marketplace install dialog sends.
      const response = await quote(buildSpec('/data', {
        version: 8, enterprise: '', owner: 'marketplace', expire: 22_000, contacts: [], geolocation: [], nodes: [], staticip: false,
      }));
      expect(response.status).to.equal('success');
    });

    it('should decrypt an enterprise spec with a valid app name and owner', async () => {
      const response = await quote(buildSpec('/data', { version: 8, enterprise: 'blob' }));
      expect(response.status).to.equal('success');
      sinon.assert.calledOnce(resolveSpecStub);
    });
  });

  // The two pricing regimes, pinned.
  //
  //   v1-v8: the on-chain fee is a near-zero floor, so the DISPLAY price is what
  //          an owner actually pays and checkLegacyFreeUpdate decides whether it
  //          is waived. Two numbers, deliberately.
  //   v9:    the on-chain price was raised to equal the display price, so there
  //          is one number. Free-or-not is decided once inside
  //          PricingEngine.priceUpdate, which both the quote and consensus reach
  //          through the same call.
  //
  // These tests exist because a second, older free-update opinion used to sit in
  // front of the v9 path and answer first. The regime split is now decided by
  // the spec's OWN pricingModel — chainFloor for a real v8, unified for a real
  // v9 — rather than by a fixture that declared one.
  describe('pricing regimes — legacy quotes locally, v9 quotes what consensus charges', () => {

    const priceFields = {
      cpuRate: 150_000, memoryRate: 50_000, storageRate: 20_000,
      stdPortRate: 0, premPortRate: 2_000_000, staticIpRate: 2_000_000,
      minPrice: 990_000, minPriceFluxSats: 1_000_000,
      // A non-zero fee on a feature, so "feature added" is observable in the price.
      meshFee: 500_000,
    };

    /** A real FluxAppSpecV9 for the app under quote. */
    const v9SpecWith = (over = {}) => v9Spec({ name: 'regimetest', ...over });

    // The quote prices a message stamped now; the clock is pinned so a test can
    // price the same moment on the consensus side.
    const NOW_MS = 1_760_000_000_500;
    const QUOTED_AT = { time: 1_760_000_000, height: 201 };

    /**
     * The existing registration, so the quote takes the UPDATE path
     * (priceUpdate) rather than the registration path. Its term started a
     * minute before the quote: it leaves the subscription unextended, which is
     * what the free-update rule requires before it will call an update free. A
     * stale value makes the rule reject on time alone, and the feature test
     * below would then pass without proving anything.
     */
    async function registrationOf(prevSpec) {
      return registered(prevSpec, 100, QUOTED_AT.time - 60);
    }

    /** The registration as the app's history reads it: the message the update replaces. */
    const replacedFacts = (existing, over = {}) => ({
      hash: existing.hash,
      prevAt: { time: existing.registeredAt - 30, height: existing.height },
      prevRegisteredAt: existing.registeredAt,
      signAfter: existing.registeredAt * 1000,
      ...over,
    });
    function stubReplaced(existing) {
      sinon.stub(appHistory, 'replacedBy').resolves(replacedFacts(existing));
    }

    // `messages` becomes the free-update rate-limit input.
    // `open` stands in for decrypting the stored registration; the real one is
    // passed where opening is what the test is about.
    async function buildHelpers({
      newSpec, prevSpec, messages = [], open = null,
    }) {
      const existing = await registrationOf(prevSpec);
      const resolveRegisteredSpec = open ?? sinon.stub().resolves(prevSpec);
      const helpers = buildAppSpecHelpers({
        resolveSpec: sinon.stub().resolves(newSpec),
        resolveRegisteredSpec,
      });
      sinon.useFakeTimers({ now: NOW_MS, toFake: ['Date'] });
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 200 });
      stubRegistry().byName.resolves(existing);
      stubAppliedHistory(messages);
      stubReplaced(existing);
      sinon.stub(priceOracleState, 'getPriceMessageHistory').returns({ resolveAt: () => priceFields });
      sinon.stub(priceOracleState, 'getRateMessageHistory').returns({ resolveAt: () => ({ fluxUsdPriceE4: 10_000 }) });
      sinon.stub(priceOracleState, 'getPriceModifierHistory').returns({ resolveAt: () => ({}) });
      return { helpers, existing, resolveRegisteredSpec };
    }

    const updatesAt = (count, msAgo) => Array.from({ length: count }, () => ({
      type: 'fluxappupdate', timestamp: NOW_MS - msAgo,
    }));

    it('v9: an unchanged update quotes zero — priceUpdate decided it was free', async () => {
      const { helpers } = await buildHelpers({
        newSpec: await v9SpecWith(), prevSpec: await v9SpecWith(),
      });
      const result = await helpers.getAppFiatAndFluxPrice((await v9SpecWith()).serialize());
      expect(result.flux).to.equal(0);
      expect(result.usd).to.equal(0);
    });

    // A sealed registration is quoted as it stands, exactly as consensus prices
    // it: the node quoting it need not be able to open it. Opening is refused,
    // and the refusal is the canary for a quote that tried.
    it('v9: quotes an update over a sealed registration without opening it', async () => {
      const flux = await loadSpecLibrary();
      const prevSpec = await sealedV9Spec({ name: 'regimetest' });
      const { helpers } = await buildHelpers({
        newSpec: await v9SpecWith({ network: { mesh: true } }),
        prevSpec,
        open: specCutover.resolveRegisteredSpec,
      });
      const open = sinon.stub(flux.SealedSpecV9.prototype, 'createProvider')
        .rejects(new Error('no secure backend'));

      const result = await helpers.getAppFiatAndFluxPrice((await v9SpecWith({ network: { mesh: true } })).serialize());

      expect(result.flux).to.be.greaterThan(0);
      expect(open.called, 'the quote tried to open the sealed registration').to.equal(false);
    });

    // The decisive one. The legacy rule does not look at features at all, so it
    // would call this free. The v9 rule rejects any added feature. A non-zero
    // quote proves the v9 path is answering with the v9 rule.
    it('v9: adding a feature is charged, though the legacy rule would call it free', async () => {
      const { helpers } = await buildHelpers({
        newSpec: await v9SpecWith({ network: { mesh: true } }),
        prevSpec: await v9SpecWith(),
      });
      const result = await helpers.getAppFiatAndFluxPrice((await v9SpecWith({ network: { mesh: true } })).serialize());
      expect(result.flux).to.be.greaterThan(0);
    });

    // The free-update cap is 5 in 24h. Without a populated event list it can
    // never fire, and every free update is granted forever.
    //
    // Hitting the cap REFUSES the update; it does not charge for it. That is the
    // engine's deliberate answer and updateFee's comment says why: the update is
    // free-shaped, so pricing it would let the mandatory floor payment buy nothing
    // while restarting a term the owner never asked to restart. There is no payable
    // figure to quote, so the quote reports the refusal - by throwing, which is how
    // this function already answers 'no price, and here is why' for an unsynced
    // daemon and an invalid spec.
    it('v9: the free-update rate limit refuses, rather than quoting a price', async () => {
      const { helpers } = await buildHelpers({
        newSpec: await v9SpecWith(),
        prevSpec: await v9SpecWith(),
        messages: updatesAt(5, 60 * 60 * 1000),
      });
      try {
        const result = await helpers.getAppFiatAndFluxPrice((await v9SpecWith()).serialize());
        expect.fail(`Should have refused, got ${JSON.stringify(result)}`);
      } catch (error) {
        expect(error.name, 'a UI must branch on this without matching English').to.equal('UpdateRefused');
        expect(error.message, 'and still show the engine reason').to.include('rate limit');
        expect(String(error.message)).to.not.include('NaN');
      }
    });

    // The witness for "Display == consensus". Both sides must reach the same
    // figure; a comment saying so proves nothing, so price the same update
    // through each and compare. Consensus returns satoshis, the quote FLUX.
    it('v9: the quote equals the fee consensus charges', async () => {
      const newSpec = await v9SpecWith({ network: { mesh: true } });
      const prevSpec = await v9SpecWith();
      const { helpers, existing } = await buildHelpers({ newSpec, prevSpec });

      const quote = await helpers.getAppFiatAndFluxPrice(newSpec.serialize());

      const consensusSats = await pricingRegime.updateFee(newSpec, prevSpec, {
        at: QUOTED_AT,
        prevAt: { time: existing.registeredAt - 30, height: existing.height },
        prevRegisteredAt: existing.registeredAt,
        extend: false,
        recentEvents: async () => [],
      });

      expect(quote.flux).to.be.greaterThan(0);
      expect(Number(consensusSats) / 1e8).to.equal(quote.flux);
    });

    it('v9: a free update is free on both sides, not just on the quote', async () => {
      const newSpec = await v9SpecWith();
      const prevSpec = await v9SpecWith();
      const { helpers, existing } = await buildHelpers({ newSpec, prevSpec });

      const quote = await helpers.getAppFiatAndFluxPrice(newSpec.serialize());

      const consensusSats = await pricingRegime.updateFee(newSpec, prevSpec, {
        at: QUOTED_AT,
        prevAt: { time: existing.registeredAt - 30, height: existing.height },
        prevRegisteredAt: existing.registeredAt,
        extend: false,
        recentEvents: async () => [],
      });

      expect(quote.flux).to.equal(0);
      expect(consensusSats).to.equal(0n);
    });

    it('v9: quotes at the message\'s signed time and the next block, crediting the replaced term at its own moment', async () => {
      const { existing } = await buildHelpers({ newSpec: await v9SpecWith(), prevSpec: await v9SpecWith() });
      const asked = [];
      priceOracleState.getPriceMessageHistory.returns({ resolveAt: (at) => { asked.push(at); return priceFields; } });
      const helpers = buildAppSpecHelpers({
        resolveSpec: sinon.stub().resolves(await v9SpecWith()),
        resolveRegisteredSpec: sinon.stub().resolves(await v9SpecWith()),
      });

      await helpers.getAppFiatAndFluxPrice((await v9SpecWith()).serialize());

      const replacedAt = { time: existing.registeredAt - 30, height: existing.height };
      expect(asked).to.deep.include(QUOTED_AT);
      expect(asked).to.deep.include(replacedAt);
      for (const at of asked) expect([QUOTED_AT, replacedAt]).to.deep.include(at);
    });

    it('v9: refuses to quote an update signed at or before the time it must be signed after', async () => {
      const { helpers, existing } = await buildHelpers({
        newSpec: await v9SpecWith(), prevSpec: await v9SpecWith(),
      });
      appHistory.replacedBy.resolves(replacedFacts(existing, { signAfter: NOW_MS }));

      const error = await helpers.getAppFiatAndFluxPrice((await v9SpecWith()).serialize()).then(() => null, (e) => e);

      expect(error, 'consensus would refuse it as stamped-early').to.be.an('error');
      expect(error.name).to.equal('StampedEarly');
    });

    it('v9: refuses to quote when the history\'s latest message is not the listed one', async () => {
      const { helpers, existing } = await buildHelpers({
        newSpec: await v9SpecWith(), prevSpec: await v9SpecWith(),
      });
      appHistory.replacedBy.resolves(replacedFacts(existing, { hash: 'b'.repeat(64) }));

      const error = await helpers.getAppFiatAndFluxPrice((await v9SpecWith()).serialize()).then(() => null, (e) => e);

      expect(error).to.be.an('error');
      expect(error.message).to.match(/not the latest applied message/);
    });

    it('v9: the quote reads the applied updates rather than an empty list', async () => {
      const { helpers } = await buildHelpers({
        newSpec: await v9SpecWith(), prevSpec: await v9SpecWith(),
      });
      await helpers.getAppFiatAndFluxPrice((await v9SpecWith()).serialize());
      expect(appHistory.appliedUpdateEvents.calledWith('regimetest')).to.equal(true);
    });

    // Legacy keeps its own rule: its on-chain floor is near zero, so the
    // display price is the real price and this is what waives it. Driven end to
    // end through the quote entry point, so it also pins that a legacy spec is
    // routed to the legacy regime — by its own pricingModel, which a real
    // FluxAppSpecV8 reports as chainFloor.
    it('v1-v8: the legacy free-update rule still decides the quote', async () => {
      const daemonHeight = 100_000;
      const legacyApp = await legacySpec({
        name: 'legacyapp',
        compose: [{ name: 'main', cpu: 1, ram: 2000, hdd: 50 }],
      });
      expect(legacyApp.pricingModel).to.equal(flux.PricingModel.CHAIN_FLOOR);
      const prev = await legacySpec({
        name: 'legacyapp',
        compose: [{ name: 'main', cpu: 1, ram: 2000, hdd: 50 }],
      });

      // The chain charges this update only the minimum: the whole previous
      // term is unused, bought at the height it is priced at.
      const chainRates = [{
        height: 0, cpu: 0.03, ram: 0.0006, hdd: 0.0015, port: 2, scope: 4, staticip: 3, minPrice: 0.01,
      }];
      const helpers = buildAppSpecHelpers({
        resolveSpec: sinon.stub().resolves(legacyApp),
        resolveRegisteredSpec: sinon.stub().callsFake(async (inst) => inst.spec),
      }, { '../utils/chainUtilities': { getChainParamsPriceUpdates: async () => chainRates } });
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: daemonHeight });
      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - legacyApp.expire));
      stubAppliedHistory([]);

      // The subscription is unextended and nothing grew, so the legacy rule
      // waives the price outright. Reaching a real quote instead would mean the
      // rule never ran.
      const result = await helpers.getAppFiatAndFluxPrice(legacyApp.serialize());
      expect(result).to.deep.equal({ usd: 0, flux: 0, fluxDiscount: 0 });
    });

    it('v1-v8: an update the free rule refuses is quoted, though the chain charges it only the minimum', async () => {
      const daemonHeight = 100_000;
      const compose = [{ name: 'main', cpu: 1, ram: 2000, hdd: 50 }];
      const legacyApp = await legacySpec({ name: 'legacyapp', compose });
      const prev = await legacySpec({ name: 'legacyapp', compose });
      const card = {
        cpu: 0.03, ram: 0.0006, hdd: 0.0015, port: 2, scope: 4, staticip: 3, minPrice: 0.01,
      };
      const helpers = buildAppSpecHelpers({
        resolveSpec: sinon.stub().resolves(legacyApp),
        resolveRegisteredSpec: sinon.stub().callsFake(async (inst) => inst.spec),
      }, { '../utils/chainUtilities': { getChainParamsPriceUpdates: async () => [{ height: 0, ...card }] } });
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: daemonHeight });
      stubRegistry().byName
        .resolves(await registered(prev, daemonHeight + 44_000 - legacyApp.expire));
      // Eleven updates in the window: the free-update rule refuses.
      stubAppliedHistory(Array(11).fill({ type: 'fluxappupdate', height: 99_000 }));
      cacheManager.appPriceBlockedRepoCache.set('appPrices', {
        ...card, multiplier: 1, fluxmultiplier: 1, minUSDPrice: 0.99,
      });
      cacheManager.fluxRatesCache.set('fluxRates', 0.5);

      try {
        const result = await helpers.getAppFiatAndFluxPrice(legacyApp.serialize());

        expect(result.usd).to.be.above(0);
        expect(result.flux).to.be.above(0);
      } finally {
        cacheManager.appPriceBlockedRepoCache.delete('appPrices');
        cacheManager.fluxRatesCache.delete('fluxRates');
      }
    });

    it('v1-v8: an update the free rule allows is quoted at what the chain charges when that is above the minimum', async () => {
      const daemonHeight = flux.V9_ACTIVATION.heightOn(flux.Chain.MAIN);
      const compose = [{ name: 'main', cpu: 1, ram: 2000, hdd: 50 }];
      const legacyApp = await legacySpec({ name: 'legacyapp', compose });
      const prev = await legacySpec({ name: 'legacyapp', compose });
      // The previous term was bought one block before the card got pricier, so
      // the chain credits it at the cheaper card and the update owes the rest.
      const cheap = {
        cpu: 0.03, ram: 0.0006, hdd: 0.0015, port: 2, scope: 4, staticip: 3, minPrice: 0.01,
      };
      const chainRates = [{ height: 0, ...cheap }, { height: daemonHeight - 1, ...cheap, cpu: 3, ram: 0.06, hdd: 0.15 }];
      const helpers = buildAppSpecHelpers({
        resolveSpec: sinon.stub().resolves(legacyApp),
        resolveRegisteredSpec: sinon.stub().callsFake(async (inst) => inst.spec),
      }, { '../utils/chainUtilities': { getChainParamsPriceUpdates: async () => chainRates } });
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: daemonHeight });
      stubRegistry().byName.resolves(await registered(prev, daemonHeight - 2));
      stubAppliedHistory([]);
      cacheManager.appPriceBlockedRepoCache.set('appPrices', {
        ...cheap, multiplier: 1, fluxmultiplier: 1, minUSDPrice: 0.99,
      });
      cacheManager.fluxRatesCache.set('fluxRates', 1_000_000);

      try {
        const owed = Number(new flux.LegacyPricingEngine({ chainRates })
          .updateFee(legacyApp, prev, daemonHeight, daemonHeight - 2)) / 1e8;
        expect(owed).to.be.above(cheap.minPrice);

        const result = await helpers.getAppFiatAndFluxPrice(legacyApp.serialize());

        expect(result.flux).to.equal(owed);
      } finally {
        cacheManager.appPriceBlockedRepoCache.delete('appPrices');
        cacheManager.fluxRatesCache.delete('fluxRates');
      }
    });
  });

  describe('module exports tests', () => {
    it('should export getAppFiatAndFluxPrice', () => {
      expect(appSpecHelpers.getAppFiatAndFluxPrice).to.be.a('function');
    });

    it('should export getAppFiatAndFluxPriceApi', () => {
      expect(appSpecHelpers.getAppFiatAndFluxPriceApi).to.be.a('function');
    });

    it('should export getAppPriceApi', () => {
      expect(appSpecHelpers.getAppPriceApi).to.be.a('function');
    });

    // The routes parse their body (lib/routeInputs): an absent body, or one that is
    // not an object, never reaches the handlers.
    it('routes both price quotes with an object body', () => {
      const bodyOf = (handler) => routeTable.find((entry) => entry.handler === `utils/appSpecHelpers#${handler}`).body;
      expect(bodyOf('getAppPriceApi')).to.equal('object');
      expect(bodyOf('getAppFiatAndFluxPriceApi')).to.equal('object');
    });

    it('should export getAppFluxOnChainPrice', () => {
      expect(appSpecHelpers.getAppFluxOnChainPrice).to.be.a('function');
    });

    it('should export checkLegacyFreeUpdate from the legacy regime', () => {
      expect(legacyPricingRegime.checkLegacyFreeUpdate).to.be.a('function');
    });
  });
});
