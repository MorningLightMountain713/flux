'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { MongoNetworkTimeoutError } = require('mongodb');
const { capabilityStub } = require('./fixtures/capabilityStub');
const realImageManager = require('../../ZelBack/src/services/appSecurity/imageManager');
const {
  loadSpecLibrary, V9_SUBMISSION, v1Spec, v8Spec, v9Spec, sealedV9Spec, sealedV8Spec, registeredSpec,
  assertAnswers,
} = require('./fixtures/fluxSpec');
const { installedRecord } = require('./fixtures/appRecords');
const { resetGlobalState } = require('./fixtures/globalState');

// The real fit rule, not a restatement of it. capacityShortfall and
// burstHeadroomShortfall are pure and synchronous, so a stub could only
// re-implement them — and a re-implementation is free to drift from the rule
// the spawner actually applies in production.
const hwRequirementsActual = require('../../ZelBack/src/services/appRequirements/hwRequirements');
const { asConfig } = require('./fixtures/config');
const { appSyncEvents } = require('../../ZelBack/src/services/utils/appSyncEvents');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');

// The spec library is real here, not stubbed — see tests/unit/fixtures/fluxSpec.js
// for why. Every candidate the spawner screens, targets, decrypts and installs is a
// real RegisteredSpec over a real spec, so the placement, size and Arcane answers
// are the ones production reads. What stays stubbed is I/O and FluxOS policy: the
// daemon RPCs, the repository and registry, the benchmark channel, docker.
let flux;

// Mirrors appInstaller.InstallStatus (proxyquire.noCallThru stubs the real module out).
const InstallStatus = Object.freeze({
  INSTALLED: 'installed',
  SKIPPED: 'skipped',
  DEFERRED: 'deferred',
  REJECTED: 'rejected',
  FAILED: 'failed',
});

// This node's three identities in the harness — the benchmark stub's IP, the
// collateral stub's outpoint and fluxNetworkHelper's operator key. A spec that
// pins this node names one of these VALUES: a real Placement decides
// matchesTarget from its target arrays, so there is no `matchesTarget: () => true`
// to write, and a placement that names some other node genuinely does not match.
const MY_ADDR = '192.168.1.1';
const MY_TXHASH = 'a'.repeat(64);
const MY_OUTPOINT = `${MY_TXHASH}:0`;
const MY_OPERATOR = 'pubkey123';

describe('appSpawner tests', () => {
  let appSpawner;
  let logStub;
  let configStub;
  let globalStateStub;
  let capabilitiesStub;
  let registryManagerStub;
  let deploymentFromSpecStub;
  let aliveStub;
  let countRunningByAppStub;
  let delayStub;
  let daemonSyncStub;
  let ensureProvidersRegisteredStub;
  let hwRequirementsStub;
  let messageStoreStub;
  let portManagerStub;
  let eventBusPublishStub;

  function createConfigStub(overrides = {}) {
    return {
      database: {
        daemon: { database: 'daemon' },
        appslocal: { database: 'localapps' },
        appsglobal: { database: 'globalapps', collections: {} },
      },
      fluxapps: {
        installation: { delay: 300 },
        spawnAllowanceBlocks: 100,
        maxAppsPerNode: 200,
        installCollisionWaitMs: 5000,
        spawnReconfirmDelayMs: 10_000,
        unencryptedSpawnDelayMs: 120_000,
        spawnDeferrals: {
          staticIpMs: { standard: 300_000, encrypted: 60_000 },
          datacenterMs: { standard: 300_000, encrypted: 60_000 },
          capacityGap: {
            largeMs: { standard: 300_000, encrypted: 60_000 },
            mediumMs: { standard: 300_000, encrypted: 60_000 },
            smallMs: { standard: 300_000, encrypted: 60_000 },
          },
        },
        ...overrides,
      },
    };
  }

  function createGlobalStateStub() {
    const state = resetGlobalState();
    state.fluxNodeWasAlreadyConfirmed = true;
    // Wired from cacheManager when a node boots, so null in a unit process.
    state.spawnErrorsLongerAppCache = new Map();
    state.trySpawningGlobalAppCache = new Map();
    return state;
  }

  before(async function loadLibrary() {
    // The first fromSubmission compiles the ajv schemas: built here, so no test
    // pays for it inside its own time limit.
    this.timeout(60_000);
    flux = await loadSpecLibrary();
    await realRegistered();
  });

  /**
   * A real v9 components blob, resized. Every size below is inside the schema's
   * own caps — cpu <= 14, memory <= 57000 MB, persistentStorage.sizeGb <= 780 —
   * which is why the node capacities the screening tests use are small: the
   * 64000 MB / 100-core apps the hand-written double accepted cannot be
   * registered at all.
   */
  function sizedComponents({ cpu, memory, storageGb, arcaneShutdown } = {}) {
    const components = JSON.parse(JSON.stringify(V9_SUBMISSION.components));
    const { web } = components;
    if (cpu !== undefined) web.cpu = cpu;
    if (memory !== undefined) web.memory = memory;
    if (storageGb !== undefined) web.persistentStorage.sizeGb = storageGb;
    // Graceful shutdown is executed by flux-shutdownd, which runs only on
    // Arcane — the cheapest real way to make a CLEARTEXT spec Arcane-requiring.
    if (arcaneShutdown) web.shutdown = { gracefulTimeout: 30 };
    return components;
  }

  /**
   * A real RegisteredSpec — what underProvisionedApps hands the spawner and
   * what every gate below reads: name, owner, hash, identity, placement,
   * requiresArcane(), resourceTotals(), isEncrypted.
   *
   * `encrypted` produces the node-sealed v9 form (isEncrypted true,
   * requiresArcane true, and a cleartext resource summary it can still be
   * screened by). `sealedV8` produces the enterprise v8 blob — the one vantage
   * that genuinely cannot size itself, so resourceTotals() really is null.
   */
  async function realRegistered(overrides = {}) {
    let spec;
    if (overrides.sealedV8) {
      spec = await sealedV8Spec({ name: overrides.name ?? 'testapp' });
    } else {
      const submission = { name: overrides.name ?? 'testapp' };
      if (overrides.owner) submission.owner = overrides.owner;
      if (overrides.instances) submission.instances = overrides.instances;
      if (overrides.placement) submission.placement = overrides.placement;
      if (overrides.size || overrides.requiresArcane) {
        submission.components = sizedComponents({
          ...(overrides.size ?? {}), arcaneShutdown: overrides.requiresArcane,
        });
      }
      spec = overrides.encrypted ? await sealedV9Spec(submission) : await v9Spec(submission);
    }
    if (overrides.unsizeable) {
      // A spec whose resources cannot be computed at all (a malformed legacy
      // containerData does this in production). Stubbed on the REAL spec rather
      // than replacing the object, so the member set stays honest —
      // RegisteredSpec.resourceTotals delegates straight through to it.
      sinon.stub(spec, 'resourceTotals').throws(new Error('unparseable containerData'));
    }
    return registeredSpec(spec, {
      hash: overrides.hash ?? 'abc123',
      // The app-identity segment its containers are named from — minted at
      // registration and carried on the RegisteredSpec.
      identity: 'identity' in overrides ? overrides.identity : 'a1b2c3d4e5f6',
    });
  }

  /**
   * A candidate as underProvisionedApps hands one on: the record, the instances
   * running and the instances it asks for. The spec states the target, so a
   * `required` that disagrees with the spec's `instances` is refused here.
   */
  async function makeCandidate(overrides = {}) {
    const registered = await realRegistered(overrides);
    const required = registered.spec.instances;
    if (overrides.required !== undefined && overrides.required !== required) {
      throw new Error(`makeCandidate: required ${overrides.required} disagrees with the spec's instances ${required}`);
    }
    return { registered, actual: overrides.actual ?? 0, required };
  }

  function buildModule(opts = {}) {
    // One source of truth for "is this app a follower", shared by both linker
    // entry points below.
    const isFollowerStub = opts.isPureFollower ?? sinon.stub().returns(false);
    configStub = createConfigStub(opts.configOverrides);
    globalStateStub = createGlobalStateStub();
    if (opts.globalStateOverrides) {
      // Getter-only on the real module, so queued entries go in rather than over it.
      const { appsToBeCheckedLater = [], ...assignable } = opts.globalStateOverrides;
      Object.assign(globalStateStub, assignable);
      globalStateStub.appsToBeCheckedLater.push(...appsToBeCheckedLater);
    }
    // Policy obtained and the registry consistent; a test of a gate overrides it.
    capabilitiesStub = capabilityStub({ policyCurrent: true, appRegistryConsistent: true, ...(opts.capabilityOverrides || {}) });

    logStub = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
    // The real DeploymentSpec behind a spy: it is the same pure library, and the
    // view it builds is what the capacity gate, the port guard and the blocklist
    // check are actually handed. A hand-written view answered [] to allHostPorts()
    // and allImages(), so those three gates were fed nothing at all.
    deploymentFromSpecStub = sinon.stub().callsFake(
      (spec, folder, options) => flux.DeploymentSpec.fromSpec(spec, folder, options),
    );
    // The registry's alive list and the running counts, from the candidates a test states.
    const candidates = opts.candidates || [];
    aliveStub = sinon.stub().resolves(candidates.map((candidate) => candidate.registered));
    countRunningByAppStub = sinon.stub().resolves(new Map(candidates.map((candidate) => [candidate.registered.name.toLowerCase(), candidate.actual])));
    delayStub = sinon.stub();
    delayStub.onFirstCall().resolves();
    delayStub.onSecondCall().rejects(new Error('break recursion'));
    delayStub.rejects(new Error('break recursion'));
    daemonSyncStub = sinon.stub().returns({ height: opts.daemonHeight || 2_555_563, synced: true });
    ensureProvidersRegisteredStub = sinon.stub().resolves();
    registryManagerStub = {
      appLocation: sinon.stub().resolves([]),
      appInstallingLocation: sinon.stub().resolves([]),
      installingCountsByApp: sinon.stub().resolves(opts.installingCounts ?? new Map()),
      storeAppInstallingMessage: sinon.stub().resolves(),
      removeAppInstallingMessage: sinon.stub().resolves(),
      getRunningAppIpList: sinon.stub().resolves([]),
      countAppInstallingErrors: sinon.stub().resolves(opts.errorCount ?? 0),
    };
    hwRequirementsStub = {
      checkNodeResources: sinon.stub().resolves(),
      checkCpuBurstHeadroom: sinon.stub().resolves(),
      systemArchitecture: sinon.stub().resolves('amd64'),
      // The real pair: one reading of free capacity, applied per candidate.
      // Defaults to a node with ample room so existing cases are unaffected;
      // opts.nodeCapacity shrinks it to exercise the screen.
      nodeCapacity: opts.nodeCapacityStub ?? sinon.stub().resolves(opts.nodeCapacity ?? {
        totalSpaceOnNode: 1000, availableSpace: 500, availableCpu: 200,
        availableRam: 100_000, freeCores: 32,
      }),
      capacityShortfall: opts.capacityShortfall ?? hwRequirementsActual.capacityShortfall,
      burstHeadroomShortfall: opts.burstHeadroomShortfall
        ?? hwRequirementsActual.burstHeadroomShortfall,
    };
    messageStoreStub = {
      storeAppInstallingMessage: sinon.stub().resolves(true),
    };
    eventBusPublishStub = sinon.stub();
    portManagerStub = {
      ensureApplicationPortsNotUsed: sinon.stub().resolves(),
      // The real function answers {ok, reason, port}; `true` satisfied the
      // `ok === false` gate only because `true.ok` is undefined, so no test could
      // state the not-available deferral at all.
      checkInstallingAppPortAvailable: sinon.stub().resolves(
        opts.portVerdict ?? { ok: true, reason: 'proven', port: null },
      ),
      // The sibling port ask, added to the spawner after this suite's stub map was
      // written - the same gap as isPlacementHeld above, and it threw a TypeError
      // at every announce that the tests' .catch(() => {}) swallowed. The ordinary
      // state is that no neighbour at this address holds one of the ports, which
      // the real function answers as null.
      siblingHoldingPort: sinon.stub().resolves(opts.siblingHoldingPort ?? null),
      releaseTestedPorts: opts.releaseTestedPorts ?? sinon.stub().resolves(),
    };

    appSpawner = proxyquire('../../ZelBack/src/services/appLifecycle/appSpawner', {
      config: asConfig(configStub),
      '../utils/specCutover': {
        ensureProvidersRegistered: ensureProvidersRegisteredStub,
      },
      '../serviceHelper': {
        delay: delayStub,
      },
      '../nodeConfirmationService': {
        isConfirmed: sinon.stub().returns(true),
        canSendMessages: opts.canSendMessages ?? sinon.stub().returns(true),
        // A real txid, because a real Placement's targetOutpoints entries are
        // schema-checked as `txid:vout` — 'aaa:0' cannot be registered.
        ownCollateral: opts.collateralStub ?? sinon.stub().resolves({ txhash: MY_TXHASH, txindex: 0 }),
      },
      '../generalService': {
        checkSynced: sinon.stub().resolves(true),
        nodeTier: sinon.stub().resolves('cumulus'),
      },
      '../benchmarkService': {
        getBenchmarks: opts.getBenchmarks ?? sinon.stub().resolves({ value: { ipaddress: MY_ADDR } }),
      },
      '../fluxNetworkHelper': {
        getLocalSocketAddress: sinon.stub().resolves(MY_ADDR),
        isPortOpen: sinon.stub().resolves(true),
        getFluxNodePublicKey: sinon.stub().returns(MY_OPERATOR),
        // Development's placement hold (#1774/#1784), added to the spawner after this
        // suite's stub map was written. Unstubbed it is undefined, so the FIRST thing
        // trySpawningGlobalApplication does past the sync gates is throw a TypeError
        // that every test swallows with .catch(() => {}) - which is why the suite read
        // as broken rather than as one missing method. Default is the ordinary state,
        // not held; a test about the hold overrides these two.
        isPlacementHeld: sinon.stub().returns(opts.isPlacementHeld ?? false),
        getPlacementHold: sinon.stub().returns(opts.placementHoldReason ?? null),
      },
      '../nodeDosState': {
        isNodeDos: sinon.stub().returns(false),
      },
      '../daemonService/daemonStatus': {
        daemonSyncState: daemonSyncStub,
      },
      '../../lib/log': logStub,
      '../appDatabase/registryManager': registryManagerStub,
      // The retraction path writes through messageStore, not registryManager, and
      // deliberately: registryManager is the strict local-claim writer and throws
      // on a v2 row with no announcedAt, which is exactly what a withdrawal is.
      // Unstubbed it reached the real database, threw on a null connection, and
      // took the fleet-wide clear down with it before it was ever broadcast.
      '../appMessaging/messageStore': messageStoreStub,
      '../appDatabase/appRecords': {
        registry: () => ({ alive: aliveStub, byName: opts.globalAppInfoStub ?? sinon.stub().resolves(null) }),
        hostedInstances: () => ({
          apps: async () => (await (opts.installedApps ?? sinon.stub().resolves([]))()).map((record) => installedRecord(record)),
          // Identities already installed here; empty means the spawn gate still
          // owes every assigned identity, which is the default fixture state.
          keys: async (name) => (name == null
            // every instance this node holds a record of
            ? opts.heldKeys ?? []
            : (await (opts.installedIdentities ?? sinon.stub().resolves([]))(name)).map((replica) => ({ name, replica }))),
        }),
        instanceKey: ({ name, replica }) => `${String(name).toLowerCase()}\u0000${replica ?? ''}`,
      },
      '../appDatabase/appsRepository': {
        countRunningByApp: countRunningByAppStub,
      },
      '../utils/specLibs': {
        // The real backend classes. DeploymentSpec.fromSpec is `identity ??
        // appName`, so a caller that omits the identity produces a view named
        // from the app's NAME — which is what every port/ownership comparison
        // then reads.
        getSpecBackend: sinon.stub().resolves({
          DeploymentSpec: { fromSpec: deploymentFromSpecStub },
          RegisteredSpec: flux.RegisteredSpec,
        }),
      },
      '../utils/socketAddressUtils': {
        normalizeSocketAddress: sinon.stub().returnsArg(0),
        extractIp: sinon.stub().callsFake((addr) => (addr ? addr.split(':')[0] : '')),
        extractPort: sinon.stub().callsFake((addr) => (addr ? parseInt(addr.split(':')[1], 10) : 0)),
        socketAddressesMatch: sinon.stub().callsFake((a, b) => a === b),
      },
      '../appSecurity/imageManager': {
        isImageBlocked: opts.imageBlockedStub ?? sinon.stub().resolves({ blocked: false }),
        verifyRepository: sinon.stub().resolves(),
        // An empty blocklist by default - published, and nothing blocked - so the
        // candidate filter is inert unless a test supplies entries, and null (a list
        // this node cannot read) is a case of its own. The matcher is the real
        // implementation: a double of it would let a test pass on matching rules the
        // node does not have.
        getBlocklist: sinon.stub().returns(opts.blocklist === undefined ? [] : opts.blocklist),
        blockedReasonFor: realImageManager.blockedReasonFor,
      },
      '../appRequirements/hwRequirements': hwRequirementsStub,
      '../appNetwork/portManager': portManagerStub,
      '../utils/globalState': globalStateStub,
      '../utils/capabilities': capabilitiesStub,
      '../geolocationService': {
        isStaticIP: sinon.stub().returns(opts.nodeHasStaticIp ?? false),
        isDataCenter: sinon.stub().returns(false),
        getPlacementLocation: sinon.stub().resolves({ continent: 'NA', country: 'US', region: 'US-NY' }),
      },
      '../fluxCommunicationMessagesSender': {
        broadcastMessageToOutgoing: sinon.stub().resolves(),
        broadcastMessageToIncoming: sinon.stub().resolves(),
        broadcastMessageToAll: opts.broadcastAllStub || sinon.stub().resolves(),
      },
      '../utils/appConstants': {
        globalAppsInformation: 'appsInformation',
        localAppsInformation: 'localAppsInformation',
        appsFolder: '/tmp/apps',
        INSTALLING_RENEWAL_MS: 12 * 60 * 1000,
      },
      '../utils/enterpriseNetwork': {
        getCachedEnterpriseIdentity: sinon.stub().returns(opts.getCachedEnterpriseIdentity ?? false),
        getSpawnDelays: sinon.stub().returns({ shortDelayTime: 60_000, delayTime: 60_000 }),
        filterAppsByOwnership: opts.filterAppsByOwnership ?? sinon.stub().callsFake((apps) => apps),
        isEnterpriseAppOwner: opts.isEnterpriseAppOwner || sinon.stub().returns(false),
      },
      '../utils/cacheManager': {
        FluxCacheManager: { oneHour: 3_600_000 },
      },
      '../appRuntime/deploymentProvider': {
        // [null] = loose placement (the single untagged claim); named tests
        // override with the replica names this node is assigned.
        assignedIdentities: opts.assignedIdentitiesStub ?? sinon.stub().resolves([null]),
      },
      '../utils/fluxEventBus': {
        publish: eventBusPublishStub,
        checkpoint: opts.checkpointStub ?? sinon.stub().resolves(),
        Checkpoint: { SPAWNER_BEFORE_ATTEMPT: 'spawner:beforeAttempt' },
        // The harness tally. Absent from this map it was undefined, and the
        // no-candidates pass threw on it - only ever seen in a full-suite run,
        // because standalone these tests supply candidates.
        count: sinon.stub(),
      },
      // Node-local accounting, and it reaches mongo unstubbed. That made this
      // suite's verdicts depend on rows other suites had left in the shared
      // database: a run alongside resourceQueryService's fixtures found an app
      // it could not read and stood every spawn down, which is exactly what the
      // gate is for and nothing to do with what these tests state.
      '../appQuery/resourceQueryService': {
        appsResources: sinon.stub().resolves(opts.appsResources ?? { status: 'success', data: {} }),
        unaccountedApps: sinon.stub().returns(opts.unaccountedApps ?? []),
      },
      '../appMessaging/nodeDownStore': {
        placementFreezeFor: opts.freezeStub ?? sinon.stub().resolves({ frozen: false, count: 0, liftsAt: null }),
      },
      './appInstaller': {
        InstallStatus,
        installApplication: opts.installStub ?? sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null }),
        // Delegates at call time so per-test overrides of installApplication
        // flow through the fan-out entry the spawner now uses.
        get installAssignedReplicas() {
          const single = this.installApplication;
          return async (inst, o = {}) => {
            const result = await single(inst, { ...o, replica: null });
            return { ...result, results: [{ replica: null, ...result }] };
          };
        },
      },
      './relationshipResolver': {
        // Default: every candidate's dependencies are satisfied and no candidate
        // is a pure follower (matches the real module's behaviour for apps with
        // no dependencies/activation). Tests that exercise the readiness filter
        // or the follower suppression override these stubs.
        // The readiness filter picks one of these per candidate: the resolving
        // gate for a pinned app, the sealed check for the general pool. Tests
        // state the intent once and both are wired from it, so a candidate
        // answers the same either way regardless of how it is targeted.
        checkAppDependencyRequirements: opts.checkAppDependencyRequirements ?? sinon.stub().resolves(true),
        dependenciesReadyForSelection: opts.dependenciesReadyForSelection
          ?? opts.checkAppDependencyRequirements ?? sinon.stub().resolves(true),
        // Answering "is this a follower" means resolving the app's spec, so the
        // resolver exposes an async predicate and a batch form for the candidate
        // filter. Tests still state intent as one `isPureFollower` stub; both
        // are derived from it so they cannot disagree.
        isPureFollowerApp: sinon.stub().callsFake(async (app) => isFollowerStub(app)),
        pureFollowerNames: sinon.stub().callsFake(
          async (apps) => new Set((apps || []).filter((a) => a && isFollowerStub(a)).map((a) => a.name)),
        ),
        getRequiredDependencyNamesForNode: opts.getRequiredDependencyNamesForNode ?? sinon.stub().resolves(new Set()),
      },
      './owedRemovals': {
        removalOwedFor: opts.teardownOwedFor ?? sinon.stub().resolves(false),
      },
    });
  }

  afterEach(() => {
    sinon.restore();
  });

  describe('initialize', () => {
    beforeEach(() => buildModule());

    it('should initialize appInstaller and appUninstaller dependencies', () => {
      const deps = {
        appInstaller: { registerAppLocally: sinon.stub() },
        appUninstaller: { removeAppLocally: sinon.stub() },
      };
      appSpawner.initialize(deps);
      expect(appSpawner.initialize).to.be.a('function');
    });

    it('should handle empty dependencies object', () => {
      appSpawner.initialize({});
      expect(appSpawner.initialize).to.be.a('function');
    });
  });

  describe('trySpawningGlobalApplication', () => {
    beforeEach(() => buildModule());

    it('should be exported as a function', () => {
      expect(appSpawner.trySpawningGlobalApplication).to.be.a('function');
    });

    it('asks the registry for the apps alive past the spawn allowance at the current height and time', async () => {
      await appSpawner.trySpawningGlobalApplication();
      expect(aliveStub.calledOnce).to.be.true;
      const [clock] = aliveStub.firstCall.args;
      expect(clock.height).to.equal(2_555_563);
      expect(clock.time).to.be.a('number');
      expect(clock.time).to.be.closeTo(Math.floor(Date.now() / 1000), 2);
      expect(clock.marginBlocks).to.equal(100);
      expect(clock.marginSeconds).to.equal(100 * 30);
    });

    it('should return delay when no candidates found', async () => {
      const result = await appSpawner.trySpawningGlobalApplication();
      expect(result).to.be.a('number');
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No installable application found'))).to.be.true;
    });

    it('a node under placement freeze places nothing: the flapper costs its operator, not the fleet', async () => {
      const freezeStub = sinon.stub().resolves({ frozen: true, count: 2, liftsAt: 1 });
      buildModule({ freezeStub });
      const result = await appSpawner.trySpawningGlobalApplication();
      expect(result).to.be.a('number');
      expect(freezeStub.args, 'read by this node\'s collateral').to.deep.equal([[`${MY_TXHASH}:0`]]);
      expect(aliveStub.callCount).to.equal(0);
      expect(logStub.info.args.some((a) => a[0]?.includes?.('placement freeze'))).to.be.true;
    });

    it('places nothing while the benchmark cannot answer', async () => {
      buildModule({ getBenchmarks: sinon.stub().resolves({ value: null, reason: { message: 'benchmark down' } }) });
      const result = await appSpawner.trySpawningGlobalApplication();
      expect(result).to.be.a('number');
      expect(aliveStub.callCount).to.equal(0);
      expect(logStub.info.args.some((a) => a[0]?.includes?.('FluxBench status Error'))).to.be.true;
    });

    it('caps on INSTALLED apps (DB count), not running containers', async () => {
      // post-flip an app is "installed" before its container runs, and an app is
      // one-or-more containers - so the cap counts installed apps from the DB
      const atCapacity = Array.from({ length: 200 }, (unused, i) => ({ name: `app${i}` }));
      buildModule({ installedApps: sinon.stub().resolves(atCapacity) });
      const result = await appSpawner.trySpawningGlobalApplication();
      expect(result).to.be.a('number');
      expect(logStub.info.args.some((a) => a[0]?.includes?.('Node at max apps capacity'))).to.be.true;
    });
  });

  // Until the node->owners map is obtained this node cannot tell "not an enterprise
  // node" from "not known yet", and the two demand opposite behaviour.
  describe('policy gate', () => {
    it('installs nothing while the policy gate is shut', async () => {
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate], capabilityOverrides: { policyCurrent: false } });

      const delay = await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(logStub.info.args.some((a) => a[0]?.includes?.('Network policy not yet obtained'))).to.equal(true);
      // The candidate finder is the first thing the pass reaches past the gate, so it
      // not being asked is the evidence the pass stopped here.
      expect(aliveStub.called, 'the pass walked on past a shut gate').to.equal(false);
      expect(delay).to.be.a('number');
    });

    it('proceeds once the gate opens', async () => {
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate] });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(aliveStub.called).to.equal(true);
    });
  });

  describe('candidate filtering', () => {
    it('should filter out apps in the long-term error cache', async () => {
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate] });
      globalStateStub.spawnErrorsLongerAppCache.set('abc123', '');
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
    });

    it('should filter out apps in the short-term spawn cache', async () => {
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate] });
      globalStateStub.trySpawningGlobalAppCache.set('abc123', '');
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
    });

    it('refuses a cleartext Arcane-requiring app on a non-Arcane node and remembers it', async () => {
      // A real cleartext v9 spec carrying graceful shutdown: the library derives
      // requiresArcane() from the feature, so this is the production answer and
      // not a hand-set flag.
      const candidate = await makeCandidate({ requiresArcane: true });
      expect(candidate.registered.isEncrypted, 'cleartext, so the refusal is about the FEATURE').to.be.false;
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123'), 'long-error cache remembers the refusal').to.be.true;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('requires ArcaneOS'))).to.be.true;
    });

    it('should filter out apps that fail placement.matches', async () => {
      // The node reports NA/US/US-NY, so a real geoDeny on NA is a real miss.
      const candidate = await makeCandidate({ placement: { geoDeny: [{ continent: 'NA' }] } });
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
    });

    it('should pass apps that satisfy placement.matches', async () => {
      const candidate = await makeCandidate({ placement: { geoAllow: [{ continent: 'NA' }] } });
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    it('skips only the app whose placement cannot be decided, and spawns the rest', async () => {
      // A legacy spec whose region name the location table cannot resolve
      // refuses the geo question rather than widening the pin to its whole
      // country. That refusal reaches this filter as a throw, and an unguarded
      // filter callback would abandon the whole pass - every app skipped this
      // cycle because one spec was unreadable. The companion assertion is the
      // second candidate: it must still be selected, or "skips the bad app"
      // and "skips everything" look identical here.
      const poisoned = await makeCandidate({ placement: { geoAllow: [{ continent: 'NA' }] } });
      Object.defineProperty(poisoned.registered.spec, 'placement', {
        get() {
          throw new Error("placement.matches: this spec's geolocation cannot be resolved ('Uusimaa' in FI)");
        },
      });
      const healthy = await makeCandidate({ placement: { geoAllow: [{ continent: 'NA' }] } });
      buildModule({ candidates: [poisoned, healthy] });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(logStub.warn.args.some((a) => a[0]?.includes?.('cannot decide placement')), 'warned about the one it skipped').to.be.true;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn')), 'the other app still reached selection').to.be.true;
    });

    it('skips the install trial when 5+ nodes report genuine failures (the re-armed network gate)', async () => {
      // only permanent verdicts are stored/broadcast now, so the count means the
      // app itself is broken - the node must not burn a trial rediscovering it
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate], errorCount: 5 });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.warn.args.some((a) => a[0]?.includes?.('network-wide install failures; skipping'))).to.be.true;
      expect(registryManagerStub.storeAppInstallingMessage.called, 'never proceeds to announce/install').to.be.false;
    });

    it('pauses at the spawner checkpoint, keyed by the chosen app, before judging its instance count', async () => {
      let resume;
      const checkpointStub = sinon.stub().callsFake(() => new Promise((resolve) => { resume = resolve; }));
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate], checkpointStub });
      const pass = appSpawner.trySpawningGlobalApplication().catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      expect(checkpointStub.calledOnceWith('spawner:beforeAttempt', candidate.registered.name)).to.equal(true);
      expect(registryManagerStub.appLocation.called, 'the instance count is judged only past the checkpoint').to.equal(false);
      resume();
      await pass;
      expect(registryManagerStub.appLocation.called).to.equal(true);
    });

    it('should filter out an app that is mid-teardown (teardown-aware selection)', async () => {
      buildModule({ candidates: [await makeCandidate()], teardownOwedFor: sinon.stub().resolves(true) });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.false;
    });
  });

  describe('claimed slots count toward coverage', () => {
    // The sieve counts running instances only, so an app other nodes are already
    // installing still reads as short. Selection is a lottery: such a candidate can
    // win the draw ahead of one this node could actually have installed.
    it('drops a candidate whose remaining slots are already claimed by installers', async () => {
      buildModule({
        candidates: [await makeCandidate({ actual: 1, required: 3 })],
        installingCounts: new Map([['testapp', 2]]),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.false;
    });

    it('keeps a candidate whose claims still leave a slot open', async () => {
      buildModule({
        candidates: [await makeCandidate({ actual: 1, required: 3 })],
        installingCounts: new Map([['testapp', 1]]),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    // A network covered exactly is covered: 3 required and 3 running-plus-installing
    // means no seat is open, and proceeding installs a fourth instance.
    it('bails when running plus installing exactly meets the requirement', async () => {
      buildModule({ candidates: [await makeCandidate({ actual: 0, required: 3 })] });
      registryManagerStub.appLocation.resolves([{ ip: '192.168.1.5:16127' }]);
      registryManagerStub.appInstallingLocation.resolves([
        { ip: '192.168.1.6:16127' }, { ip: '192.168.1.7:16127' },
      ]);
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('already spawned or being installed on 3 instances'))).to.be.true;
      expect(registryManagerStub.storeAppInstallingMessage.called, 'never announces a claim').to.be.false;
    });
  });

  describe('claim election ordering', () => {
  });

  describe('pure-follower spawn suppression (manageCollectorLifecycle)', () => {
    it('flag on: drops a follower candidate that nothing assigned to this node requires', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        configOverrides: { manageCollectorLifecycle: true },
        isPureFollower: sinon.stub().returns(true),
        getRequiredDependencyNamesForNode: sinon.stub().resolves(new Set()),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.false;
    });

    it('flag on: keeps a follower candidate that an assigned app requires', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        configOverrides: { manageCollectorLifecycle: true },
        isPureFollower: sinon.stub().returns(true),
        getRequiredDependencyNamesForNode: sinon.stub().resolves(new Set(['testapp'])),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    it('flag off (default): a follower is never suppressed - the console owns the lifecycle', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        isPureFollower: sinon.stub().returns(true),
        getRequiredDependencyNamesForNode: sinon.stub().resolves(new Set()),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    it('flag on: a registry-read failure falls back to not suppressing', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        configOverrides: { manageCollectorLifecycle: true },
        isPureFollower: sinon.stub().returns(true),
        getRequiredDependencyNamesForNode: sinon.stub().rejects(new Error('registry read failed')),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    it('flag on: the deferred-queue intake path is covered by the install gate (skip + throttle clear)', async () => {
      const queued = await makeCandidate({ name: 'placeholder', hash: 'ph1' });
      const isPureFollower = sinon.stub().returns(true);
      buildModule({
        // a placeholder keeps the candidate pool non-empty so the deferred-queue branch is reached
        candidates: [queued],
        configOverrides: { manageCollectorLifecycle: true },
        isPureFollower,
        getRequiredDependencyNamesForNode: sinon.stub().resolves(new Set()),
        globalAppInfoStub: sinon.stub().resolves(await realRegistered({ name: 'testapp', hash: 'abc123' })),
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'testapp', hash: 'abc123', required: 3, timeToCheck: Date.now() - 1000,
          }],
        },
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('is a pure follower and nothing on this node requires it'))).to.be.true;
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;

      // The resolver stays stubbed, so nothing here exercises what it does with
      // the RegisteredSpec it is handed. The real isPureFollowerApp resolves
      // the spec and reads its activation off the resolved view, so assert the
      // object can answer for it — a delegation could otherwise disappear from
      // flux-spec with this suite still green.
      const [handedApp] = isPureFollower.getCall(isPureFollower.callCount - 1).args;
      assertAnswers(handedApp, ['requiresArcane', 'resourceTotals', 'serialize']);
      expect(handedApp.spec.activation, 'the resolved view carries the activation the follower check reads')
        .to.satisfy((a) => a === null || typeof a === 'object');
    });
  });

  describe('shareWith readiness selection filter', () => {
    function notReadyError() {
      return Object.assign(new Error("App 'collector' is not installed on this node"), { code: 'NETWORK_DEPENDENCY_NOT_READY' });
    }

    it('drops a candidate whose shareWith dependency is not ready', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        checkAppDependencyRequirements: sinon.stub().rejects(notReadyError()),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('No app currently to be processed'))).to.be.true;
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.false;
    });

    it('a PINNED candidate is checked through the resolving gate, the general pool is not', async () => {
      // The rule that keeps this off the hot path: a pinned app will be
      // installed here, so reading its links through the decrypted view costs
      // the same decrypt the install performs anyway. The general pool is many
      // candidates for at most one install, so it is read sealed. Getting this
      // backwards decrypts every candidate on every cycle.
      const gate = sinon.stub().resolves(true);
      const cheap = sinon.stub().resolves(true);
      buildModule({
        candidates: [
          // Pinned to THIS node, so the real Placement actually says so —
          // the double answered matchesTarget true while naming 7.7.7.7.
          await makeCandidate({ name: 'pinnedapp', hash: 'pin1', placement: { targetIps: [MY_ADDR] } }),
          await makeCandidate({ name: 'generalapp', hash: 'gen1' }),
        ],
        checkAppDependencyRequirements: gate,
        dependenciesReadyForSelection: cheap,
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(gate.getCalls().map((c) => c.args[0].name)).to.eql(['pinnedapp']);
      expect(cheap.getCalls().map((c) => c.args[0].name)).to.eql(['generalapp']);

      // Both resolvers stay stubbed, so nothing here exercises what they do with
      // the RegisteredSpec they receive. The real pair reads the app's
      // dependency edges off its spec view, so assert what arrives can answer.
      const [pinned] = gate.firstCall.args;
      assertAnswers(pinned, ['requiresArcane', 'resourceTotals', 'linkedAppNames']);
      assertAnswers(pinned.spec, ['dependencyEntries']);
      const [general] = cheap.firstCall.args;
      assertAnswers(general.spec, ['dependencyEntries']);
    });

    it('outpoint- and operator-pinned candidates also take the resolving gate', async () => {
      // targetsThisNode ORs three predicates; testing only the IP branch would
      // leave two thirds of the rule unexercised.
      const gate = sinon.stub().resolves(true);
      const cheap = sinon.stub().resolves(true);
      buildModule({
        candidates: [
          await makeCandidate({ name: 'byoutpoint', hash: 'o1', placement: { targetOutpoints: [MY_OUTPOINT] } }),
          await makeCandidate({ name: 'byoperator', hash: 'r1', placement: { targetOperators: [MY_OPERATOR] } }),
          await makeCandidate({ name: 'generalapp', hash: 'g1' }),
        ],
        checkAppDependencyRequirements: gate,
        dependenciesReadyForSelection: cheap,
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(gate.getCalls().map((c) => c.args[0].name).sort()).to.eql(['byoperator', 'byoutpoint']);
      expect(cheap.getCalls().map((c) => c.args[0].name)).to.eql(['generalapp']);
    });

    it('does not error-cache a dropped candidate — it is reconsidered once the dependency appears', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        checkAppDependencyRequirements: sinon.stub().rejects(notReadyError()),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
      expect(globalStateStub.appsToBeCheckedLater).to.have.lengthOf(0);
    });

    it('keeps a candidate whose shareWith dependencies are ready', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        checkAppDependencyRequirements: sinon.stub().resolves(true),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });

    it('keeps a candidate on a non-NOT_READY error — a real misconfig is handled at install', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        checkAppDependencyRequirements: sinon.stub().rejects(new Error('owned by a different owner')),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('selected to try to spawn'))).to.be.true;
    });
  });

  describe('target priority cascade', () => {
    it('should prefer IP-targeted apps over untargeted', async () => {
      const untargeted = await makeCandidate({ name: 'untargeted', hash: 'h1' });
      const ipTargeted = await makeCandidate({
        name: 'iptargeted', hash: 'h2', placement: { targetIps: [MY_ADDR] },
      });
      buildModule({ candidates: [untargeted, ipTargeted] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('iptargeted selected'))).to.be.true;
    });

    it('should prefer outpoint-targeted over operator-targeted', async () => {
      const operatorTargeted = await makeCandidate({
        name: 'optargeted', hash: 'h1', placement: { targetOperators: [MY_OPERATOR] },
      });
      const outpointTargeted = await makeCandidate({
        name: 'outtargeted', hash: 'h2', placement: { targetOutpoints: [MY_OUTPOINT] },
      });
      buildModule({ candidates: [operatorTargeted, outpointTargeted] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('outtargeted selected'))).to.be.true;
    });

    it('should fall back to random selection when no targets match', async () => {
      const a = await makeCandidate({ name: 'appa', hash: 'h1' });
      const b = await makeCandidate({ name: 'appb', hash: 'h2' });
      buildModule({ candidates: [a, b] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      const selectedLog = logStub.info.args.find((args) => args[0]?.includes?.('selected to try to spawn'));
      expect(selectedLog).to.exist;
    });
  });

  // Selection is a lottery over the surviving pool, so an app the node cannot
  // host does not merely waste its own cycle — it can win the draw ahead of one
  // that would have installed, and the node spawns nothing.
  describe('resource screening before selection', () => {
    // Sized against what a REAL spec can ask for: the v9 schema caps a component
    // at 14 cores / 57000 MB / 780 GB, so the oversized apps below are ordinary
    // registrations and the node is the thing that is small. The hand-written
    // double let these tests assert on 64000 MB and 100-core apps that could
    // never have been registered.
    const tightNode = {
      totalSpaceOnNode: 1000, availableSpace: 20, availableCpu: 20,
      availableRam: 2000, freeCores: 8,
    };

    // Anchored on the selection line specifically — the earlier "…can be
    // selected to try to spawn on my node" count line also contains the phrase.
    const selectedName = () => {
      for (const [message] of logStub.info.args) {
        const match = typeof message === 'string'
          && message.match(/Application (\S+) selected to try to spawn/);
        if (match) return match[1];
      }
      return null;
    };

    it('picks the app that fits over the one that does not', async () => {
      // Selection draws at random from the surviving pool, so pin the draw to
      // the first entry and put the oversized app there: without the screen
      // this selects toobig, with it toobig is gone and the draw lands on fits.
      // Left to chance the assertion would hold half the time either way.
      sinon.stub(Math, 'random').returns(0);
      const tooBig = await makeCandidate({
        name: 'toobig', hash: 'h1', size: { memory: 4000 },
      });
      const fits = await makeCandidate({
        name: 'fits', hash: 'h2', size: { cpu: 0.5, memory: 500, storageGb: 5 },
      });
      // The real library computed both sizes; the node's 2000 MB is what makes
      // one of them not fit.
      expect(tooBig.registered.resourceTotals().memoryMb).to.be.above(tightNode.availableRam);
      expect(fits.registered.resourceTotals().memoryMb).to.be.below(tightNode.availableRam);
      buildModule({ candidates: [tooBig, fits], nodeCapacity: tightNode });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectedName()).to.equal('fits');
    });

    it('screens on RAM, CPU and host disk alike', async () => {
      // Each app is oversized on exactly ONE axis, and the reason is asserted:
      // three specs that all tripped the same (first-checked) rule would leave
      // two thirds of the screen unexercised while still selecting nothing.
      for (const [label, size, reason] of [
        ['ram', { memory: 4000 }, 'Insufficient RAM'], // > availableRam 2000
        ['cpu', { cpu: 3 }, 'Insufficient CPU power'], // 30 cpu units > availableCpu 20
        ['disk', { storageGb: 30 }, 'Insufficient space'], // + rootFs 2 = 32 GB > availableSpace 20
      ]) {
        logStub.info.resetHistory();
        // eslint-disable-next-line no-await-in-loop
        const candidate = await makeCandidate({ name: label, hash: `h-${label}`, size });
        buildModule({ candidates: [candidate], nodeCapacity: tightNode });
        // eslint-disable-next-line no-await-in-loop
        await appSpawner.trySpawningGlobalApplication().catch(() => {});
        expect(selectedName(), label).to.equal(null);
        expect(
          logStub.info.args.some((a) => a[0]?.includes?.(`Skipping ${label} this cycle: ${reason}`)),
          `${label} must be screened out for the ${label} shortfall specifically`,
        ).to.be.true;
      }
    });

    it('screens on burst headroom, not just whether the app fits', async () => {
      // Room for the cores, but installing it leaves the node unable to absorb
      // a spike — a distinct rule from "does it fit".
      const roomyNode = {
        totalSpaceOnNode: 1000, availableSpace: 500, availableCpu: 200,
        availableRam: 100_000, freeCores: 8,
      };
      const candidate = await makeCandidate({ name: 'burst', hash: 'hb', size: { cpu: 5 } });
      // It genuinely fits — the rule that rejects it is the headroom one alone.
      expect(hwRequirementsActual.capacityShortfall(roomyNode, candidate.registered.resourceTotals()))
        .to.equal(null);
      buildModule({ candidates: [candidate], nodeCapacity: roomyNode });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectedName()).to.equal(null);
      expect(logStub.info.args.some((a) => a[0]?.includes?.('Skipping burst this cycle: Insufficient CPU burst headroom'))).to.be.true;
    });

    it('keeps a candidate that cannot report its size — the install gate decides', async () => {
      // A real sealed v8 spec: its format carries no cleartext summary, so the
      // sealed vantage answers null. Null is "cannot tell", never "needs
      // nothing", and must not be screened out on a guess.
      const candidate = await makeCandidate({ name: 'sealedv8', hash: 'h8', sealedV8: true });
      expect(candidate.registered.resourceTotals(), 'the sealed v8 vantage really cannot size itself')
        .to.equal(null);
      buildModule({ candidates: [candidate], nodeCapacity: tightNode });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(selectedName()).to.equal('sealedv8');
    });

    it('one unsizeable spec does not take down the sweep for the rest', async () => {
      const broken = await makeCandidate({ name: 'broken', hash: 'hx', unsizeable: true });
      const fits = await makeCandidate({
        name: 'fits', hash: 'h2', size: { cpu: 0.5, memory: 500, storageGb: 5 },
      });
      buildModule({ candidates: [broken, fits], nodeCapacity: tightNode });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      // Both survive: the broken one is left to the install-time check rather
      // than guessed at, and the sweep still reaches the one that fits.
      expect(selectedName()).to.be.oneOf(['broken', 'fits']);
      expect(logStub.warn.args.some((a) => a[0]?.includes?.('could not size broken'))).to.be.true;
    });

    it('screens nothing when node capacity cannot be read', async () => {
      buildModule({
        candidates: [await makeCandidate({ name: 'huge', hash: 'h1', size: { memory: 57_000, cpu: 14 } })],
        nodeCapacityStub: sinon.stub().rejects(new Error('benchmark unavailable')),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      // Screening everything out on an unreadable reading would idle the node.
      expect(selectedName()).to.equal('huge');
      expect(logStub.warn.args.some((a) => a[0]?.includes?.('could not read node capacity'))).to.be.true;
    });
  });

  describe('deferral logic', () => {
    // A TARGETED SPEC RUNS ON THE NODES IT NAMES AND NOWHERE ELSE, whoever owns it. A
    // node it does not name neither takes it nor holds it for later.
    it('does not take, or hold for later, an app whose targets name another node', async () => {
      // A real Placement naming some other node: matchesTarget is decided from
      // the target list, so there is nothing to force.
      const candidate = await makeCandidate({ placement: { targetIps: ['10.0.0.1'] } });
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.appsToBeCheckedLater, 'a node the spec does not name held it to take later').to.have.lengthOf(0);
      expect(logStub.info.args.some((a) => a[0]?.includes?.('testapp selected')), 'a node the spec does not name drew it').to.be.false;
    });

    it('does not take an app pinned to another node\'s collateral', async () => {
      const candidate = await makeCandidate({ placement: { targetOutpoints: [`${'b'.repeat(64)}:0`] } });
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.appsToBeCheckedLater, 'a node the spec does not name held it to take later').to.have.lengthOf(0);
      expect(logStub.info.args.some((a) => a[0]?.includes?.('testapp selected')), 'a node the spec does not name drew it').to.be.false;
    });

    // The canary: the same app naming this node is drawn.
    it('takes an app whose targets name this node', async () => {
      const candidate = await makeCandidate({ placement: { targetIps: [MY_ADDR] } });
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('testapp selected'))).to.be.true;
    });

    // The placement freeze is read by the collateral: one that cannot be read leaves
    // the freeze unknown.
    it('places nothing when its collateral cannot be read', async () => {
      const candidate = await makeCandidate({ placement: { targetIps: [MY_ADDR] } });
      const freezeStub = sinon.stub().resolves({ frozen: false, count: 0, liftsAt: null });
      buildModule({ candidates: [candidate], freezeStub, collateralStub: sinon.stub().rejects(new Error('daemon down')) });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(logStub.info.args.some((a) => a[0]?.includes?.('testapp selected')), 'an app selected').to.be.false;
      expect(freezeStub.called).to.be.false;
    });

    it('should not defer apps with no targets', async () => {
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate] });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.appsToBeCheckedLater).to.have.lengthOf(0);
    });

    it('defers an untargeted app for politeness — vacuously-true matchesTarget must not read as pinned', async () => {
      // real Placement semantics: no targets -> matchesTarget true (run
      // anywhere). On a static-IP node the static-IP politeness deferral
      // still applies; only a genuinely pinned app skips it.
      const candidate = await makeCandidate();
      expect(candidate.registered.spec.placement.matchesTarget({ ip: MY_ADDR }), 'vacuously true')
        .to.be.true;
      expect(candidate.registered.spec.placement.isPinnedTo({ ip: MY_ADDR }), 'but not pinned')
        .to.be.false;
      buildModule({ candidates: [candidate], nodeHasStaticIp: true });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.appsToBeCheckedLater).to.have.lengthOf(1);
      expect(logStub.info.calledWithMatch(/targets this node/)).to.be.false;
    });

    it('never defers an app that targets this node (politeness rules have nobody to yield to)', async () => {
      // outpoint-pinned to this node + node has a static IP the app does not
      // require: the static-IP deferral must NOT delay a targeted app
      const candidate = await makeCandidate({ placement: { targetOutpoints: [MY_OUTPOINT] } });
      expect(candidate.registered.spec.placement.staticIp, 'the app does not require a static IP')
        .to.be.false;
      buildModule({ candidates: [candidate], nodeHasStaticIp: true });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.appsToBeCheckedLater).to.have.lengthOf(0);
      expect(logStub.info.calledWithMatch(/targets this node/)).to.be.true;
    });
  });

  // A node that did not hold the app claims it the moment an announcement lands during
  // the install, and nothing else takes that claim back before it expires - so a
  // placement that fails has to say so.
  describe('a placement the spawner makes', () => {
    it('asks the installer to tell the network when it fails', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.FAILED, reason: 'install error' });
      buildModule({ candidates: [await makeCandidate()], installStub });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.calledOnce, 'the install must have been attempted, or the argument below proves nothing').to.equal(true);
      expect(installStub.firstCall.args[1].sendRemovalMessage, 'tore the placement down without telling the network').to.equal(true);
    });
  });

  describe('install error caching', () => {
    it('tries the app again on the next pass when this node\'s installed identities cannot be read', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED });
      const installedIdentities = sinon.stub().rejects(new MongoNetworkTimeoutError('timed out'));
      buildModule({ candidates: [await makeCandidate()], errorCount: 0, installStub, installedIdentities });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installedIdentities.called, 'the read must have been reached, or the argument below proves nothing').to.equal(true);
      sinon.assert.notCalled(installStub);
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
    });

    it('holds the app back after an error that is not the database', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED });
      const installedIdentities = sinon.stub().rejects(new Error('bad record'));
      buildModule({ candidates: [await makeCandidate()], errorCount: 0, installStub, installedIdentities });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installedIdentities.called, 'the read must have been reached').to.equal(true);
      sinon.assert.notCalled(installStub);
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.true;
    });

    it('skips cleanly at 5+ network errors without touching either local cache', async () => {
      // the shared error docs ARE the backoff - they expire in 24h and a respec
      // clears them, so a local cache entry would only delay the recovery
      const candidate = await makeCandidate();
      buildModule({ candidates: [candidate], errorCount: 5 });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.trySpawningGlobalAppCache.has('abc123')).to.be.false;
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
    });

    it('should add to long-term cache on local install failure', async () => {
      const candidate = await makeCandidate();
      buildModule({
        candidates: [candidate],
        errorCount: 0,
        installStub: sinon.stub().resolves({ status: InstallStatus.FAILED, reason: 'install error' }),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.true;
    });

    // A refusal is about the app and durable, so it is not reconsidered until the cache
    // expires.
    it('adds an app the installer refuses to the long-term cache', async () => {
      const candidate = await makeCandidate();
      buildModule({
        candidates: [candidate],
        errorCount: 0,
        installStub: sinon.stub().resolves({ status: InstallStatus.REJECTED, reason: 'Image blocked/repo is blocked' }),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.true;
    });

    it('defers without long-caching when the blocklist is unreachable at the compliance check', async () => {
      const candidate = await makeCandidate();
      buildModule({
        candidates: [candidate],
        errorCount: 0,
        imageBlockedStub: sinon.stub().resolves({ blocked: false, undetermined: true }),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      // transient outage -> retry next cycle, never the longer back-off cache
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
    });

    it('defers without long-caching when installApplication reports the blocklist unreachable', async () => {
      const candidate = await makeCandidate();
      buildModule({
        candidates: [candidate],
        errorCount: 0,
        installStub: sinon.stub().resolves({ status: InstallStatus.DEFERRED, reason: 'blocklist unreachable' }),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      expect(globalStateStub.spawnErrorsLongerAppCache.has('abc123')).to.be.false;
    });

    // Every ownership question downstream — the port guard first — compares the
    // app's IDENTITY. A view built without it reports the app's name instead, so
    // the app meets itself in the port map as a stranger and refuses its own port.
    it('builds its deployment views with the app identity, never falling back to the name', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      buildModule({
        candidates: [await makeCandidate({ identity: 'a1b2c3d4e5f6' })],
        errorCount: 0,
        installStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      const calls = deploymentFromSpecStub.getCalls();
      expect(calls, 'the spawner built at least one deployment view').to.not.have.length(0);
      for (const call of calls) {
        expect(call.args[2], 'fromSpec options').to.include({ identity: 'a1b2c3d4e5f6' });
      }
      // The real DeploymentSpec is what carries the identity forward, and the
      // gates it is handed all stay stubbed here — so read the view back off
      // each of them and assert it answers what the real gate asks it.
      const [capacityView] = hwRequirementsStub.checkNodeResources.firstCall.args;
      expect(capacityView.identity, 'the port guard compares THIS').to.equal('a1b2c3d4e5f6');
      assertAnswers(capacityView, ['resourceTotals']);
      const [portView] = portManagerStub.ensureApplicationPortsNotUsed.firstCall.args;
      assertAnswers(portView, ['allHostPorts', 'allImages']);
      expect(portView.allHostPorts(), 'a real view reports the spec ports, not []').to.not.be.empty;
      // installApplication reads requiresArcane() and serialize() off the row.
      const [installed] = installStub.firstCall.args;
      assertAnswers(installed, ['requiresArcane', 'serialize', 'resourceTotals']);
    });

    // The siblings' own record of what they hold comes before anything read back
    // from the network: a port a sibling holds is answered as a deferral, never
    // raised as an abort by the broadcast view of the same fact.
    it('asks the siblings at this address before reading the network\'s port view, so a port a sibling holds defers rather than aborts', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        siblingHoldingPort: { port: 31_111, address: '10.0.0.9:16137' },
      });
      portManagerStub.ensureApplicationPortsNotUsed.rejects(new Error('Flux App x port 31111 already used with different application. Installation aborted.'));

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.calledOnce(portManagerStub.siblingHoldingPort);
      sinon.assert.notCalled(portManagerStub.ensureApplicationPortsNotUsed);
      const deferred = eventBusPublishStub.getCalls().filter((c) => c.args[0] === 'spawner:deferred').map((c) => c.args[1]);
      expect(deferred).to.have.lengthOf(1);
      expect(deferred[0]).to.include({ reason: 'sibling_holds_port', port: 31_111, address: '10.0.0.9:16137' });
    });

    it('reads the network\'s port view once no sibling holds a port', async () => {
      buildModule({ candidates: [await makeCandidate()] });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.calledOnce(portManagerStub.siblingHoldingPort);
      sinon.assert.called(portManagerStub.ensureApplicationPortsNotUsed);
      expect(portManagerStub.siblingHoldingPort.calledBefore(portManagerStub.ensureApplicationPortsNotUsed), 'the siblings first').to.equal(true);
    });

    it('retracts its own installing record when the install DEFERS (so the next cycle is not self-locked)', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        errorCount: 0,
        installStub: sinon.stub().resolves({ status: InstallStatus.DEFERRED, reason: 'node busy' }),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      // the record was stored before install; a DEFERRED (not an install) must retract it
      sinon.assert.called(registryManagerStub.storeAppInstallingMessage);
      sinon.assert.called(registryManagerStub.removeAppInstallingMessage);
    });

    it('keeps its own installing record when the install SUCCEEDS', async () => {
      buildModule({
        candidates: [await makeCandidate()],
        errorCount: 0,
        installStub: sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null }),
      });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      sinon.assert.called(registryManagerStub.storeAppInstallingMessage);
      sinon.assert.notCalled(registryManagerStub.removeAppInstallingMessage);
    });

    it('retries a failed decrypt next cycle instead of caching the app', async () => {
      const candidate = await makeCandidate({ encrypted: true, hash: 'enc123' });
      expect(candidate.registered.isEncrypted, 'a real node-sealed v9 spec').to.be.true;
      // The crypto provider is the benchmark channel — I/O, and the one thing
      // this test needs to fail. SealedSpecV9 instances are frozen, so the
      // seam is the class method, restored by sinon.restore().
      sinon.stub(flux.SealedSpecV9.prototype, 'createProvider')
        .rejects(new Error('benchmark channel down'));
      // attested arcane: encrypted apps are eligible here, so the decrypt is actually reached
      buildModule({ candidates: [candidate], globalStateOverrides: { capabilityVerdict: true } });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
      // a node-local decrypt failure is not a verdict on the app: neither
      // cache may hold the hash, so the next cycle reselects it
      expect(globalStateStub.trySpawningGlobalAppCache.has('enc123')).to.be.false;
      expect(globalStateStub.spawnErrorsLongerAppCache.has('enc123')).to.be.false;
      expect(logStub.warn.args.some((a) => a[0]?.includes?.('decrypt of testapp failed'))).to.be.true;
    });

    it('decrypts a real sealed spec and installs from the cleartext view', async () => {
      // The counterpart of the failure above: with the provider working, the
      // spawner unseals the app and every gate downstream reads the DECRYPTED
      // spec — which is what makes the sealed/decrypted distinction load-bearing
      // rather than a flag on a hand-written object.
      const candidate = await makeCandidate({ encrypted: true, hash: 'enc456' });
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      buildModule({
        candidates: [candidate], installStub, globalStateOverrides: { capabilityVerdict: true },
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.called(installStub);
      const [handedSpec] = deploymentFromSpecStub.firstCall.args;
      expect(handedSpec.sealed, 'DeploymentSpec.fromSpec refuses a still-sealed spec').to.be.false;
      // The wrapper, not the instance inside it: OpenedSpec exposes no
      // accessor for that instance, and the pair it answers - isEncrypted true,
      // sealed false - is the whole distinction, an encrypted app whose contents
      // are readable right now. Asserting the inner class name is what let the
      // spawner bind undefined here unnoticed.
      expect(handedSpec.constructor.name).to.equal('OpenedSpec');
      expect(handedSpec.isEncrypted, 'the app is still an encrypted app').to.be.true;
      // and it answers for the spec it wraps, which is why nothing downstream
      // needs to reach past it.
      expect(handedSpec.name).to.equal('testapp');
      expect(Object.keys(handedSpec.components)).to.not.be.empty;
    });
  });

  describe('spawn loop', () => {
    function waitForLoopExits(n, timeoutMs = 2000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Expected ${n} loop exit(s) within ${timeoutMs}ms`)), timeoutMs);
        const check = () => {
          const count = logStub.info.getCalls().filter(
            (c) => c.args[0] === 'Spawn loop exited (paused)',
          ).length;
          if (count >= n) { clearTimeout(timer); resolve(); } else { setTimeout(check, 5); }
        };
        check();
      });
    }

    describe('the installing claims this node held before it started', () => {
      const pausingAfter = (passes) => {
        delayStub.resetBehavior();
        let iterations = 0;
        delayStub.callsFake(() => {
          iterations += 1;
          if (iterations >= passes) globalStateStub.spawnerPaused = true;
          return Promise.resolve();
        });
      };
      const withdrawals = () => messageStoreStub.storeAppInstallingMessage.getCalls()
        .map((call) => call.args[0]).filter((message) => message.withdrawn === true);

      afterEach(() => {
        operationRegistry.clear();
      });

      it('withdraws each one whose install never began, once, before the first pass', async () => {
        const broadcastAllStub = sinon.stub().resolves();
        // 'Resumed' and seat s2 of 'seat' have records here: their installs resume.
        buildModule({ broadcastAllStub, heldKeys: [{ name: 'Resumed', replica: null }, { name: 'seat', replica: 's2' }] });
        registryManagerStub.appInstallingLocation.resolves([
          { name: 'gone', ip: MY_ADDR, replica: null },
          { name: 'seat', ip: MY_ADDR, replica: 's1' },
          { name: 'seat', ip: MY_ADDR, replica: 's2' },
          { name: 'resumed', ip: MY_ADDR, replica: null },
          { name: 'elsewhere', ip: '10.9.9.9:16127', replica: null },
          { name: 'live', ip: MY_ADDR, replica: null },
        ]);
        operationRegistry.acquire('live', 'install', 'test');
        pausingAfter(3);

        appSpawner.initialize();
        capabilitiesStub.set('spawnerReady', true);
        await waitForLoopExits(1);

        expect(withdrawals().map(({ name, ip, replica }) => [name, ip, replica ?? null]))
          .to.deep.equal([['gone', MY_ADDR, null], ['seat', MY_ADDR, 's1']]);
        sinon.assert.calledWithMatch(broadcastAllStub, { type: 'fluxappinstalling', name: 'gone', withdrawn: true });
        sinon.assert.calledOnce(registryManagerStub.appInstallingLocation);
        expect(messageStoreStub.storeAppInstallingMessage.calledBefore(aliveStub), 'withdrawn before the first pass').to.be.true;
      });

      it('asks again each pass until peers accept this node\'s messages', async () => {
        const canSendMessages = sinon.stub().returns(false);
        buildModule({ canSendMessages });
        registryManagerStub.appInstallingLocation.resolves([{ name: 'gone', ip: MY_ADDR, replica: null }]);
        let passes = 0;
        delayStub.resetBehavior();
        delayStub.callsFake(() => {
          passes += 1;
          if (passes === 2) canSendMessages.returns(true);
          if (passes >= 4) globalStateStub.spawnerPaused = true;
          return Promise.resolve();
        });

        appSpawner.initialize();
        capabilitiesStub.set('spawnerReady', true);
        await waitForLoopExits(1);

        expect(withdrawals().map(({ name }) => name)).to.deep.equal(['gone']);
        expect(canSendMessages.callCount, 'asked on every pass until it could send').to.be.gte(3);
      });
    });

    it('should call trySpawningGlobalApplication repeatedly until paused', async () => {
      buildModule();
      delayStub.resetBehavior();
      let iterations = 0;
      delayStub.callsFake(() => {
        iterations += 1;
        if (iterations >= 3) globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      expect(aliveStub.callCount).to.equal(3);
    });

    it('registers crypto providers before the first spawn cycle', async () => {
      buildModule();
      delayStub.resetBehavior();
      delayStub.callsFake(() => {
        globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      expect(ensureProvidersRegisteredStub.calledOnce).to.be.true;
      // the first encrypted-app decrypt must never beat registration
      expect(ensureProvidersRegisteredStub.calledBefore(aliveStub)).to.be.true;
    });

    it('should exit loop when spawnerPaused set mid-iteration', async () => {
      buildModule();
      delayStub.resetBehavior();
      delayStub.callsFake(() => {
        globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      expect(aliveStub.callCount).to.equal(1);
      expect(logStub.info.calledWith('Spawn loop exited (paused)')).to.be.true;
    });

    it('should not start a second loop when spawnerReady is raised again while up', async () => {
      buildModule();
      delayStub.resetBehavior();
      let iterations = 0;
      delayStub.callsFake(() => {
        iterations += 1;
        if (iterations === 1) {
          capabilitiesStub.set('spawnerReady', true);
        }
        if (iterations >= 3) globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      const exitLogs = logStub.info.getCalls().filter(
        (c) => c.args[0] === 'Spawn loop exited (paused)',
      );
      expect(exitLogs).to.have.lengthOf(1);
      expect(aliveStub.callCount).to.equal(3);
    });

    it('should restart the loop when spawnerReady comes back up after a pause', async () => {
      buildModule();
      delayStub.resetBehavior();
      let iterations = 0;
      delayStub.callsFake(() => {
        iterations += 1;
        if (iterations === 2) {
          capabilitiesStub.set('spawnerReady', false);
        }
        if (iterations >= 5) globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      expect(aliveStub.callCount).to.equal(2);

      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(2);

      expect(aliveStub.callCount).to.be.gte(4);
    });

    it('should return delay value from trySpawningGlobalApplication not recurse', async () => {
      buildModule();
      delayStub.resetBehavior();
      const delays = [];
      delayStub.callsFake((ms) => {
        delays.push(ms);
        globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      expect(delays).to.have.lengthOf(1);
      expect(delays[0]).to.be.a('number');
      expect(delays[0]).to.be.greaterThan(0);
    });
  });

  describe('expiration math (pure logic)', () => {
    function evaluateExpiration(height, expire, currentHeight) {
      const ponFork = 2_020_000;
      const blocksLasting = 22_000;
      const minBlocksAllowance = 100;

      const expireIn = expire ?? (height >= ponFork ? blocksLasting * 4 : blocksLasting);
      let actualExpirationHeight;
      if (height < ponFork) {
        const originalExpiration = height + expireIn;
        if (originalExpiration <= ponFork) {
          actualExpirationHeight = originalExpiration;
        } else {
          const blocksAfterFork = originalExpiration - ponFork;
          actualExpirationHeight = ponFork + (blocksAfterFork * 4);
        }
      } else {
        actualExpirationHeight = height + expireIn;
      }
      return {
        actualExpirationHeight,
        wouldInstall: actualExpirationHeight > currentHeight + minBlocksAllowance,
      };
    }

    const currentHeight = 2_555_563;

    it('should reject post-PON app with expire=100 (cancellation)', () => {
      const result = evaluateExpiration(2_555_500, 100, currentHeight);
      expect(result.wouldInstall).to.be.false;
    });

    it('should accept post-PON app with 101+ blocks remaining', () => {
      const result = evaluateExpiration(2_555_500, 164, currentHeight);
      expect(result.wouldInstall).to.be.true;
    });

    it('should accept post-PON app with default expire (88000)', () => {
      const result = evaluateExpiration(2_550_000, 88_000, currentHeight);
      expect(result.wouldInstall).to.be.true;
    });

    it('should apply 4x multiplier to blocks after PON fork', () => {
      const result = evaluateExpiration(2_000_000, 22_000, currentHeight);
      expect(result.actualExpirationHeight).to.equal(2_028_000);
      expect(result.wouldInstall).to.be.false;
    });

    it('should accept pre-PON app with long lease', () => {
      const result = evaluateExpiration(2_000_000, 264_000, currentHeight);
      expect(result.actualExpirationHeight).to.equal(2_996_000);
      expect(result.wouldInstall).to.be.true;
    });
  });

  describe('deferred queue fixes', () => {
    it('findIndex should match apps whose timeToCheck is in the past (<=)', () => {
      const now = Date.now();
      const queue = [
        { timeToCheck: now - 1000, appName: 'ready', hash: 'abc', required: 3 },
        { timeToCheck: now + 60_000, appName: 'notReady', hash: 'def', required: 3 },
      ];
      const index = queue.findIndex((app) => app.timeToCheck <= now);
      expect(index).to.equal(0);
      expect(queue[index].appName).to.equal('ready');
    });

    it('findIndex should not match apps whose timeToCheck is in the future', () => {
      const now = Date.now();
      const queue = [
        { timeToCheck: now + 60_000, appName: 'notReady', hash: 'abc', required: 3 },
      ];
      const index = queue.findIndex((app) => app.timeToCheck <= now);
      expect(index).to.equal(-1);
    });

    it('Array.some should correctly filter apps already in deferred queue', () => {
      const queue = [
        { appName: 'myApp', hash: 'abc', required: 3, timeToCheck: Date.now() + 60_000 },
      ];
      const apps = [
        { name: 'myApp', hash: 'abc' },
        { name: 'otherApp', hash: 'def' },
      ];
      const filtered = apps.filter((app) => !queue.some((appAux) => appAux.appName === app.name));
      expect(filtered).to.have.lengthOf(1);
      expect(filtered[0].name).to.equal('otherApp');
    });
  });

  describe('isSoleRequiredInstaller', () => {
    beforeEach(() => buildModule());

    // A real Placement, so the pin count is read off the same arrays the spec
    // exposes in production rather than off a literal shaped like them.
    const placementWith = (targetIps = [], targetOutpoints = [], targetOperators = []) => (
      flux.Placement.from({ targetIps, targetOutpoints, targetOperators })
    );

    it('is true when pinned to exactly as many nodes as required instances', () => {
      expect(appSpawner.isSoleRequiredInstaller(placementWith(['1.2.3.4:16127']), 1)).to.equal(true);
      expect(appSpawner.isSoleRequiredInstaller(placementWith(['a', 'b']), 2)).to.equal(true);
    });

    it('is true when pinned to fewer nodes than required instances', () => {
      expect(appSpawner.isSoleRequiredInstaller(placementWith(['1.2.3.4:16127']), 3)).to.equal(true);
    });

    it('counts pins across IP, outpoint and operator targets', () => {
      // 1 IP + 1 outpoint + 1 operator = 3 pins
      expect(appSpawner.isSoleRequiredInstaller(placementWith(['ip'], ['out:0'], ['op']), 3)).to.equal(true);
      expect(appSpawner.isSoleRequiredInstaller(placementWith(['ip'], ['out:0'], ['op']), 2)).to.equal(false);
    });

    it('is false when pinned to more nodes than required instances (real contention)', () => {
      expect(appSpawner.isSoleRequiredInstaller(placementWith(['a', 'b', 'c']), 2)).to.equal(false);
    });

    it('is false for an unpinned app (no targets)', () => {
      expect(appSpawner.isSoleRequiredInstaller(placementWith(), 1)).to.equal(false);
    });

    it('is false when the placement is missing', () => {
      expect(appSpawner.isSoleRequiredInstaller(undefined, 1)).to.equal(false);
      expect(appSpawner.isSoleRequiredInstaller(null, 1)).to.equal(false);
    });
  });

  describe('sole-required-installer wait skip', () => {
    it('skips both propagation waits for a pinned app with pins <= required instances', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const candidate = await makeCandidate({
        required: 1, instances: 1, placement: { targetIps: [MY_ADDR] },
      });
      buildModule({ candidates: [candidate], installStub });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      // reached the install past the broadcast, but as a sole installer neither the
      // collision wait nor the post-install over-instance wait ran.
      sinon.assert.called(installStub);
      sinon.assert.notCalled(delayStub);
    });

    it('takes the collision wait for a non-pinned app (open contention)', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const candidate = await makeCandidate({ required: 3 }); // default placement: no targets

      buildModule({ candidates: [candidate], installStub });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.called(installStub);
      sinon.assert.calledWith(delayStub, 5000); // installCollisionWaitMs
    });
  });

  describe('isPinnedContended', () => {
    beforeEach(() => buildModule());

    // A real Placement, so the pin count is read off the same arrays the spec
    // exposes in production rather than off a literal shaped like them.
    const placementWith = (targetIps = [], targetOutpoints = [], targetOperators = []) => (
      flux.Placement.from({ targetIps, targetOutpoints, targetOperators })
    );

    it('is true when pinned to MORE nodes than required instances (real multi-node contention)', () => {
      expect(appSpawner.isPinnedContended(placementWith(['a', 'b']), 1)).to.equal(true);
      expect(appSpawner.isPinnedContended(placementWith(['a', 'b', 'c']), 2)).to.equal(true);
    });

    it('is false when pinned to as many or fewer nodes than required (a sole installer)', () => {
      expect(appSpawner.isPinnedContended(placementWith(['a']), 1)).to.equal(false);
      expect(appSpawner.isPinnedContended(placementWith(['a', 'b']), 2)).to.equal(false);
      expect(appSpawner.isPinnedContended(placementWith(['a']), 3)).to.equal(false);
    });

    it('is false for an unpinned app (open contention is not handled by the off-loop defer)', () => {
      expect(appSpawner.isPinnedContended(placementWith(), 1)).to.equal(false);
      expect(appSpawner.isPinnedContended(undefined, 1)).to.equal(false);
      expect(appSpawner.isPinnedContended(null, 1)).to.equal(false);
    });

    it('is mutually exclusive with isSoleRequiredInstaller', () => {
      const placement = placementWith(['a', 'b', 'c']);
      expect(appSpawner.isPinnedContended(placement, 2)).to.equal(true);
      expect(appSpawner.isSoleRequiredInstaller(placement, 2)).to.equal(false);
    });
  });

  describe('pinned-contended collision window runs OFF the serial spawn loop', () => {
    // 2 real pins, 1 required instance -> real contention. Both entries are node
    // identities the real Placement matches on; this node is the first of them.
    const contendedPlacement = () => ({ targetIps: [MY_ADDR, '10.0.0.7'] });

    it('first pass: a pinned-contended app is deferred (collisionDeferred) and does NOT install inline', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const candidate = await makeCandidate({
        name: 'conapp', hash: 'con1', required: 1, instances: 1, placement: contendedPlacement(),
      });
      buildModule({ candidates: [candidate], installStub });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      // the collision window is taken OFF the loop: the app is queued (collisionDeferred) instead of
      // installed-with-an-inline-wait, so contention-free apps behind it are not blocked.
      const queued = globalStateStub.appsToBeCheckedLater.find((a) => a.appName === 'conapp');
      expect(queued, 'pinned-contended app must be deferred onto appsToBeCheckedLater').to.exist;
      expect(queued.collisionDeferred).to.equal(true);
      expect(installStub.called, 'install must NOT run on the deferring first pass').to.equal(false);
    });

    it('second pass: the deferred (collisionDeferred) app installs without re-deferring', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const globalAppInfoStub = sinon.stub().resolves(await realRegistered({
        name: 'conapp', hash: 'con1', instances: 1, placement: contendedPlacement(),
      }));
      buildModule({
        // a placeholder keeps numberOfGlobalApps > 0 so the deferred-queue branch is reached
        candidates: [await makeCandidate({ name: 'placeholder', hash: 'ph1' })],
        installStub,
        globalAppInfoStub,
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'conapp', hash: 'con1', required: 1, timeToCheck: Date.now() - 1000, collisionDeferred: true,
          }],
        },
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      // window already elapsed off-loop -> it installs this time, and is spliced out (not re-queued).
      expect(installStub.called, 'a collisionDeferred app back from the queue must install').to.equal(true);
      expect(globalStateStub.appsToBeCheckedLater.find((a) => a.appName === 'conapp'), 'must not re-defer').to.not.exist;
    });

    it('second pass under real contention: reaches the election, not the count-gate, and installs as the index-0 winner', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const globalAppInfoStub = sinon.stub().resolves(await realRegistered({
        name: 'conapp', hash: 'con1', instances: 1, placement: contendedPlacement(),
      }));
      buildModule({
        candidates: [await makeCandidate({ name: 'placeholder', hash: 'ph1' })],
        installStub,
        globalAppInfoStub,
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'conapp', hash: 'con1', required: 1, timeToCheck: Date.now() - 1000, collisionDeferred: true,
          }],
        },
      });
      // Real multi-node contention: installing (2) > required (1). The blunt count
      // gate would return here on a fresh pass; on the collision-return pass it must
      // instead fall through to the broadcastedAt election. Our record broadcast
      // first, so the election ranks us index-0 and we install.
      registryManagerStub.appInstallingLocation.resolves([
        { ip: MY_ADDR, broadcastedAt: 1000 },
        { ip: '10.0.0.7', broadcastedAt: 2000 },
      ]);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.called, 'the collision-return pass must reach the election and install the index-0 winner').to.equal(true);
    });

    it('second pass when the app reached target while parked: an empty scan still runs the entry, and the loser retracts + clears', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const broadcastAllStub = sinon.stub().resolves();
      const globalAppInfoStub = sinon.stub().resolves(await realRegistered({
        name: 'conapp', hash: 'con1', instances: 1, placement: contendedPlacement(),
      }));
      buildModule({
        // NOTHING is missing instances any more - the winners filled the app while
        // this contender sat parked. The no-candidates prefilter must not starve the
        // due entry, or the parked claim stands until the TTL (a phantom seat).
        candidates: [],
        installStub,
        broadcastAllStub,
        globalAppInfoStub,
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'conapp', hash: 'con1', required: 1, timeToCheck: Date.now() - 1000, collisionDeferred: true, announcedAt: 500,
          }],
        },
      });
      // One running instance fills the single seat; our standing claim is the only
      // installing row, so the election ranks us out (running + index + 1 > required).
      registryManagerStub.appLocation.resolves([{ ip: '10.0.0.7', runningSince: new Date() }]);
      registryManagerStub.appInstallingLocation.resolves([{ ip: MY_ADDR, broadcastedAt: 500, announcedAt: 500 }]);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.called, 'a fully-served app must not install').to.equal(false);
      sinon.assert.calledWithMatch(registryManagerStub.removeAppInstallingMessage, 'conapp');
      const clearedSent = broadcastAllStub.getCalls().some((c) => c.args[0] && c.args[0].name === 'conapp' && c.args[0].withdrawn === true);
      expect(clearedSent, 'the parked claim must be cleared, not left to the TTL').to.equal(true);
    });
  });

  describe('installing claims (v2 announce / renewal / clear)', () => {
    // 2 real pins, 1 required instance -> real contention.
    const contendedPlacement = () => ({ targetIps: [MY_ADDR, '10.0.0.7'] });

    it('announces v1 and the v2 claim to DISJOINT peer sets, storing the claim locally', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      buildModule({ candidates: [await makeCandidate()], broadcastAllStub });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      const stored = registryManagerStub.storeAppInstallingMessage.firstCall.args[0];
      expect(stored.version).to.equal(2);
      expect(stored.announcedAt).to.be.a('number');
      // The claim used to be stamped announcedAt + 1, so that a peer receiving the
      // v1 announce AND the v2 claim converged on the announcedAt-bearing row. No
      // peer receives both now, so the two carry the same time and the offset is
      // gone with the thing it arranged.
      expect(stored.broadcastedAt).to.equal(stored.announcedAt);

      const calls = broadcastAllStub.getCalls();
      const v1Call = calls.find((c) => c.args[0].version === 1);
      const v2Call = calls.find((c) => c.args[0].version === 2 && !c.args[0].withdrawn);
      expect(v1Call, 'the v1 announce must still be sent').to.exist;
      expect(v2Call, 'v2 claim must broadcast capability-filtered').to.exist;
      // THE PROPERTY: the two gates are complements, so no peer is in both sets.
      // A capable peer reads the claim; anyone else gets the announce.
      expect(v1Call.args[1]).to.deep.equal({ excludeCapability: 'appInstallingClaims' });
      expect(v2Call.args[1]).to.deep.equal({ requireCapability: 'appInstallingClaims' });
      expect(v2Call.args[0].announcedAt).to.equal(v1Call.args[0].broadcastedAt);
    });

    it('a named app announces one tagged v2 claim per assigned replica and no v1', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      const assignedIdentitiesStub = sinon.stub().resolves(['s1', 's2']);
      buildModule({
        candidates: [await makeCandidate()],
        broadcastAllStub,
        assignedIdentitiesStub,
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      // The provider stays stubbed, so nothing here exercises what it does with
      // the row it is handed. The real assignedIdentities resolves the spec and
      // asks its placement for the mode, so assert what arrives can answer.
      const [handedRow] = assignedIdentitiesStub.firstCall.args;
      assertAnswers(handedRow.spec.placement, ['mode', 'hasTargets']);
      expect(handedRow.spec.placement.mode()).to.equal('none');

      const calls = broadcastAllStub.getCalls();
      // An untagged v1 row beside the per-replica claim rows would over-count this
      // node's seats, and no pre-claims node can parse a named app anyway.
      expect(calls.find((c) => c.args[0].version === 1), 'named placement must not announce v1').to.equal(undefined);
      const claims = calls.filter((c) => c.args[0].version === 2 && !c.args[0].withdrawn);
      expect(claims.map((c) => c.args[0].replica).sort()).to.deep.equal(['s1', 's2']);
      claims.forEach((c) => expect(c.args[1]).to.deep.equal({ requireCapability: 'appInstallingClaims' }));
      // One attempt, one announce time: both seats enter elections at the same rank.
      expect(new Set(claims.map((c) => c.args[0].announcedAt)).size).to.equal(1);
      const storedReplicas = registryManagerStub.storeAppInstallingMessage.getCalls().map((c) => c.args[0].replica);
      expect(storedReplicas.sort()).to.deep.equal(['s1', 's2']);
    });

    it('a failed named install retracts and clears every replica claim', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      buildModule({
        candidates: [await makeCandidate()],
        broadcastAllStub,
        installStub: sinon.stub().resolves({ status: InstallStatus.FAILED, reason: 'boom' }),
        assignedIdentitiesStub: sinon.stub().resolves(['s1', 's2']),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      const removed = registryManagerStub.removeAppInstallingMessage.getCalls().map((c) => c.args[2]);
      expect(removed.sort()).to.deep.equal(['s1', 's2']);
      const clears = broadcastAllStub.getCalls().filter((c) => c.args[0].withdrawn === true).map((c) => c.args[0].replica);
      expect(clears.sort()).to.deep.equal(['s1', 's2']);
    });

    it('broadcasts a neutral claim withdrawal when the install fails', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      buildModule({
        candidates: [await makeCandidate()],
        broadcastAllStub,
        installStub: sinon.stub().resolves({ status: InstallStatus.FAILED, reason: 'boom' }),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.called(registryManagerStub.removeAppInstallingMessage);
      const clearedCall = broadcastAllStub.getCalls().find((c) => c.args[0].withdrawn === true);
      expect(clearedCall, 'a failed attempt must release its seat fleet-wide').to.exist;
      expect(clearedCall.args[0].version).to.equal(2);
      // Sent to EVERY peer, not only the appInstallingClaims-capable ones: a peer that
      // cannot read the claim still holds the row, and only a retraction it receives
      // releases the seat before the TTL.
      expect(clearedCall.args[1], 'a retraction must not be capability-gated').to.equal(undefined);
    });

    it('does not clear when the install succeeds', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      buildModule({ candidates: [await makeCandidate()], broadcastAllStub });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(broadcastAllStub.getCalls().find((c) => c.args[0].withdrawn === true)).to.equal(undefined);
    });

    it('first pass of a pinned-contended app leaves the claim standing for the parked election', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      const candidate = await makeCandidate({
        name: 'conapp', hash: 'con1', required: 1, instances: 1, placement: contendedPlacement(),
      });
      buildModule({
        candidates: [candidate],
        broadcastAllStub,
        assignedIdentitiesStub: sinon.stub().resolves(['s1']),
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      // The claim IS the deferred election entry: retracting or clearing it here would
      // withdraw this node from an election it intends to contest on the second pass.
      sinon.assert.notCalled(registryManagerStub.removeAppInstallingMessage);
      expect(broadcastAllStub.getCalls().find((c) => c.args[0].withdrawn === true)).to.equal(undefined);
      const queued = globalStateStub.appsToBeCheckedLater.find((a) => a.appName === 'conapp');
      expect(queued.announcedAt, 'the deferred entry must carry the announce time').to.be.a('number');
      // The second pass retracts what the first pass claimed - the identities ride
      // the entry so a spec change between park and pop cannot orphan a row.
      expect(queued.replicas).to.deep.equal(['s1']);
    });

    it('second pass failure retracts the re-adopted claim and broadcasts the clear', async () => {
      const broadcastAllStub = sinon.stub().resolves();
      const installStub = sinon.stub().resolves({ status: InstallStatus.FAILED, reason: 'boom' });
      const globalAppInfoStub = sinon.stub().resolves(await realRegistered({
        name: 'conapp', hash: 'con1', instances: 1, placement: contendedPlacement(),
      }));
      buildModule({
        candidates: [await makeCandidate({ name: 'placeholder', hash: 'ph1' })],
        installStub,
        globalAppInfoStub,
        broadcastAllStub,
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'conapp', hash: 'con1', required: 1, timeToCheck: Date.now() - 1000, collisionDeferred: true, announcedAt: Date.now() - 60_000, replicas: ['s1'],
          }],
        },
      });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.called(registryManagerStub.removeAppInstallingMessage);
      expect(registryManagerStub.removeAppInstallingMessage.firstCall.args[2]).to.equal('s1');
      const clearedCall = broadcastAllStub.getCalls().find((c) => c.args[0].withdrawn === true);
      expect(clearedCall, 'the second pass owns the claim again, so its failure must clear it').to.exist;
      expect(clearedCall.args[0].replica).to.equal('s1');
    });

    it('election ranks by announcedAt when present: a renewed claim (late broadcastedAt) still wins by announce order', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const globalAppInfoStub = sinon.stub().resolves(await realRegistered({
        name: 'conapp', hash: 'con1', instances: 1, placement: contendedPlacement(),
      }));
      buildModule({
        candidates: [await makeCandidate({ name: 'placeholder', hash: 'ph1' })],
        installStub,
        globalAppInfoStub,
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'conapp', hash: 'con1', required: 1, timeToCheck: Date.now() - 1000, collisionDeferred: true, announcedAt: 1000,
          }],
        },
      });
      // Our row renewed (broadcastedAt moved to 5000) but announced first (1000); the
      // peer announced second (2000, v1 row - no announcedAt). broadcastedAt ordering
      // would rank us last; announce ordering must rank us first.
      registryManagerStub.appInstallingLocation.resolves([
        { ip: MY_ADDR, broadcastedAt: 5000, announcedAt: 1000 },
        { ip: '10.0.0.7', broadcastedAt: 2000 },
      ]);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.called, 'the first announcer must win the election even after renewing').to.equal(true);
    });

    it('election ranks by announcedAt when present: a later announcer loses despite an older broadcastedAt', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const globalAppInfoStub = sinon.stub().resolves(await realRegistered({
        name: 'conapp', hash: 'con1', instances: 1, placement: contendedPlacement(),
      }));
      buildModule({
        candidates: [await makeCandidate({ name: 'placeholder', hash: 'ph1' })],
        installStub,
        globalAppInfoStub,
        globalStateOverrides: {
          appsToBeCheckedLater: [{
            appName: 'conapp', hash: 'con1', required: 1, timeToCheck: Date.now() - 1000, collisionDeferred: true, announcedAt: 3000,
          }],
        },
      });
      registryManagerStub.appInstallingLocation.resolves([
        { ip: MY_ADDR, broadcastedAt: 1000, announcedAt: 3000 },
        { ip: '10.0.0.7', broadcastedAt: 2000 },
      ]);

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.called, 'a later announcer must stand down for the required-1 seat').to.equal(false);
    });

    it('renews the claim while the install is in flight (same announcedAt, fresh broadcastedAt)', async () => {
      // The candidate is built BEFORE the fake clock starts: the spec library
      // hashes and seals with real timers, and freezing Date under it would stall
      // work this test is not about.
      const candidate = await makeCandidate();
      const clock = sinon.useFakeTimers({ now: 1_000_000, toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        let resolveInstall;
        const installStub = sinon.stub().returns(new Promise((resolve) => { resolveInstall = resolve; }));
        const broadcastAllStub = sinon.stub().resolves();
        buildModule({ candidates: [candidate], installStub, broadcastAllStub });

        const run = appSpawner.trySpawningGlobalApplication();
        await clock.tickAsync(0); // drive the attempt to the in-flight install await
        await clock.tickAsync(12 * 60 * 1000);

        const renewal = broadcastAllStub.getCalls().map((c) => c.args)
          .find(([m]) => m.version === 2 && !m.withdrawn && m.broadcastedAt > m.announcedAt + 1);
        expect(renewal, 'a 12-minute in-flight install must renew its claim').to.exist;
        expect(renewal[0].announcedAt, 'renewals must not move the announce time').to.equal(1_000_000);
        expect(renewal[1]).to.deep.equal({ requireCapability: 'appInstallingClaims' });

        resolveInstall({ status: InstallStatus.INSTALLED, reason: null });
        await run;

        // the finally must disarm the renewal: no further renewals after completion
        const broadcastsAfterRun = broadcastAllStub.callCount;
        await clock.tickAsync(12 * 60 * 1000);
        expect(broadcastAllStub.callCount).to.equal(broadcastsAfterRun);
      } finally {
        clock.restore();
      }
    });
  });

  describe('underProvisionedApps', () => {
    it('lists an app running fewer instances than it asks for, with the counts, and leaves one at target', async () => {
      buildModule();
      const short = await realRegistered({ name: 'shortapp', hash: 'h1', instances: 3 });
      const full = await realRegistered({ name: 'fullapp', hash: 'h2', instances: 2 });
      // A legacy name in mixed case: the running counts are keyed lower-case.
      const legacy = await registeredSpec(await v8Spec({ name: 'MixedCase', instances: 3 }), { hash: 'h3' });
      aliveStub.resolves([short, full, legacy]);
      countRunningByAppStub.resolves(new Map([['shortapp', 1], ['fullapp', 2], ['mixedcase', 3]]));

      const result = await appSpawner.underProvisionedApps(2_555_000, 1_716_000_000);

      expect(result).to.have.lengthOf(1);
      expect(result[0].registered).to.equal(short);
      expect(result[0].actual).to.equal(1);
      expect(result[0].required).to.equal(3);
    });

    it('counts an app with no running instance as fully under-provisioned', async () => {
      buildModule();
      aliveStub.resolves([await realRegistered({ name: 'ghost', hash: 'h', instances: 2 })]);
      countRunningByAppStub.resolves(new Map());

      const [candidate] = await appSpawner.underProvisionedApps(2_555_000, 1_716_000_000);
      expect(candidate.actual).to.equal(0);
      expect(candidate.required).to.equal(2);
    });

    it('takes the target from the spec: a v1 app, whose stored form states no instances, asks for three by its class', async () => {
      buildModule();
      const v1 = await registeredSpec(await v1Spec({ name: 'noinstances' }), { hash: 'h' });
      expect(v1.serialize(), 'a v1 row carries no instances').to.not.have.property('instances');
      aliveStub.resolves([v1]);
      countRunningByAppStub.resolves(new Map([['noinstances', 2]]));

      const [candidate] = await appSpawner.underProvisionedApps(2_555_000, 1_716_000_000);
      expect(candidate.required).to.equal(3);
    });

    it('asks for the apps alive past the spawn allowance: spawnAllowanceBlocks blocks, at the block time in force', async () => {
      buildModule();
      await appSpawner.underProvisionedApps(2_555_000, 1_716_000_000);
      sinon.assert.calledOnceWithExactly(aliveStub, {
        height: 2_555_000, time: 1_716_000_000, marginBlocks: 100, marginSeconds: 3000,
      });
    });
  });

  describe('notifySpecStored - spec-stored wake gate', () => {

    afterEach(() => {
      appSyncEvents.removeAllListeners();
    });

    function woke() {
      return logStub.info.getCalls().some(
        (c) => typeof c.args[0] === 'string' && c.args[0].includes('waking spawn loop'),
      );
    }

    function waitForLoopExits(n, timeoutMs = 2000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Expected ${n} loop exit(s) within ${timeoutMs}ms`)), timeoutMs);
        const check = () => {
          const count = logStub.info.getCalls().filter((c) => c.args[0] === 'Spawn loop exited (paused)').length;
          if (count >= n) { clearTimeout(timer); resolve(); } else { setTimeout(check, 5); }
        };
        check();
      });
    }

    function waitUntil(predicate, timeoutMs = 2000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('waitUntil timed out')), timeoutMs);
        const check = () => {
          if (predicate()) { clearTimeout(timer); resolve(); } else { setTimeout(check, 5); }
        };
        check();
      });
    }

    // Run one spawn cycle so the module caches this node's socket address
    // (notifySpecStored's pin-match reads that cache).
    async function primeNodeAddr() {
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
    }

    /**
     * The record of a real spec, as the registry owner hands it to
     * notifySpecStored. The gate's every read (placement.mode(),
     * placement.isPinnedTo, spec.instances, owner) is answered by real objects.
     */
    const passingSpec = async (overrides = {}) => realRegistered({
      name: 'edingoa',
      hash: 'wake1',
      instances: overrides.instances ?? 1,
      placement: { targetIps: overrides.targetIps ?? [MY_ADDR] },
    });

    it('wakes for an enterprise-owned app pinned to this node with pins <= instances', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(await passingSpec());
      expect(woke()).to.equal(true);
    });

    it('wakes when pinned to exactly as many nodes as required instances (no overshoot)', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(await passingSpec({ instances: 2, targetIps: [MY_ADDR, '10.0.0.9'] }));
      expect(woke()).to.equal(true);
    });

    it('does NOT wake on a non-enterprise node', async () => {
      buildModule({ getCachedEnterpriseIdentity: false, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(await passingSpec());
      expect(woke()).to.equal(false);
    });

    it('does NOT wake for a non-enterprise-owned app', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => false });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(await passingSpec());
      expect(woke()).to.equal(false);
    });

    it('does NOT wake when pinned to more nodes than required instances (contention)', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(await passingSpec({ instances: 1, targetIps: [MY_ADDR, '10.0.0.9'] }));
      expect(woke()).to.equal(false);
    });

    it('does NOT wake when pinned to a different node', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(await passingSpec({ targetIps: ['10.0.0.9'] }));
      expect(woke()).to.equal(false);
    });

    it('does NOT wake before the first spawn cycle resolves this node address', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      // no primeNodeAddr() -> lastKnownLocalSocketAddr is null -> matchesTarget false
      await appSpawner.notifySpecStored(await passingSpec());
      expect(woke()).to.equal(false);
    });

    it('does NOT wake when the spawner is paused', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      globalStateStub.spawnerPaused = true;
      await appSpawner.notifySpecStored(await passingSpec());
      expect(woke()).to.equal(false);
    });

    it('does not throw on a missing spec', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored(undefined);
      expect(woke()).to.equal(false);
    });

    it('does not throw, and does not wake, on a record whose placement it cannot read', async () => {
      // Best-effort: the spec-store path calls this and nothing may escape into it.
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      await primeNodeAddr();
      await appSpawner.notifySpecStored({ version: 9, name: 'edingoa' });
      expect(woke()).to.equal(false);
      expect(logStub.error.args.some((a) => `${a[0]}`.includes('notifySpecStored'))).to.be.true;
    });

    it('ends the idle delay early and re-scans when a pinned spec is stored', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      delayStub.resetBehavior();
      let delayCalls = 0;
      delayStub.callsFake(() => {
        delayCalls += 1;
        // 1st idle wait parks until woken; 2nd ends the loop so the test finishes
        if (delayCalls >= 2) { globalStateStub.spawnerPaused = true; return Promise.resolve(); }
        return new Promise(() => {});
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitUntil(() => aliveStub.callCount === 1 && delayCalls === 1);

      // Causality guard: the first delay never resolves on its own, so the loop is parked
      // at exactly one scan. Only the wake can advance it.
      expect(aliveStub.callCount).to.equal(1);
      await appSpawner.notifySpecStored(await passingSpec());
      await waitForLoopExits(1);

      expect(aliveStub.callCount).to.equal(2);
    });

    it('leaves the idle cadence intact when no relevant spec is stored', async () => {
      // regression: the wake is inert; serviceHelper.delay still drives the loop
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });
      delayStub.resetBehavior();
      let delayCalls = 0;
      delayStub.callsFake(() => {
        delayCalls += 1;
        globalStateStub.spawnerPaused = true;
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      expect(delayCalls).to.equal(1);
      expect(aliveStub.callCount).to.equal(1);
    });
  });

  describe('spawn loop wake latch (mid-cycle wake)', () => {

    afterEach(() => {
      appSyncEvents.removeAllListeners();
    });

    function waitForLoopExits(n, timeoutMs = 2000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Expected ${n} loop exit(s)`)), timeoutMs);
        const check = () => {
          const count = logStub.info.getCalls().filter((c) => c.args[0] === 'Spawn loop exited (paused)').length;
          if (count >= n) { clearTimeout(timer); resolve(); } else { setTimeout(check, 5); }
        };
        check();
      });
    }

    it('latches a wake that fires mid-cycle and skips the next idle delay', async () => {
      buildModule({ getCachedEnterpriseIdentity: true, isEnterpriseAppOwner: () => true });

      // The record of a real spec pinned to this node, built up front so the
      // wake below is a plain call rather than spec construction inside the cycle.
      const storedRecord = await realRegistered({
        name: 'edingoa', hash: 'wake2', instances: 1, placement: { targetIps: [MY_ADDR] },
      });

      const events = []; // ordered record of 'cycleN' and 'delay'
      let cycle = 0;
      aliveStub.resetBehavior();
      aliveStub.callsFake(async () => {
        cycle += 1;
        events.push(`cycle${cycle}`);
        if (cycle === 1) {
          // Fire the wake DURING cycle 1, when idleWakeResolve is null (it is only set inside
          // the inter-cycle Promise.race AFTER trySpawning returns). Await it so the async gate
          // resolves and wakeIdleLoop latches wakePending BEFORE cycle 1 returns - the latch
          // must then skip cycle 1's park. The cycle has already cached this node's address,
          // so the pin-match passes.
          await appSpawner.notifySpecStored(storedRecord);
        }
        return [];
      });
      delayStub.resetBehavior();
      delayStub.callsFake(() => {
        events.push('delay');
        globalStateStub.spawnerPaused = true; // pause as soon as a delay actually runs
        return Promise.resolve();
      });

      appSpawner.initialize();
      capabilitiesStub.set('spawnerReady', true);
      await waitForLoopExits(1);

      // With the latch: cycle1 -> (latched wake -> skip delay) -> cycle2 -> delay -> pause.
      // Without it: cycle1 -> delay -> pause, and cycle2 never runs (the wake was dropped).
      expect(events).to.include('cycle2');
      expect(events.indexOf('cycle2')).to.be.lessThan(events.indexOf('delay'));
    });
  });

  describe('installing-broadcast fire-and-forget on sole-installer', () => {
    // One real pin, and it is this node: the sole required installer.
    const solePlacement = () => ({ targetIps: [MY_ADDR] });

    it('sole path: install proceeds even if the broadcast REJECTS (fire-and-forget)', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const candidate = await makeCandidate({
        name: 'soleapp', hash: 'sole1', required: 1, instances: 1, placement: solePlacement(),
      });
      buildModule({ candidates: [candidate], installStub, broadcastAllStub: sinon.stub().rejects(new Error('broadcast down')) });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      // soleRequiredInstaller -> the broadcast is fire-and-forget (.catch), so a broadcast
      // failure does NOT abort: the install still runs.
      expect(installStub.called, 'install should proceed despite the broadcast failing').to.equal(true);
    });

    it('non-sole path: a broadcast REJECT aborts before install (awaited)', async () => {
      const installStub = sinon.stub().resolves({ status: InstallStatus.INSTALLED, reason: null });
      const candidate = await makeCandidate({ required: 3 }); // non-pinned: legacy inline election awaits the broadcast
      buildModule({ candidates: [candidate], installStub, broadcastAllStub: sinon.stub().rejects(new Error('broadcast down')) });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(installStub.called, 'a rejected awaited broadcast must abort before install').to.equal(false);
    });
  });

  describe('the enterprise ownership filter at selection', () => {
    const selectionLogged = (substr) => logStub.info.getCalls()
      .some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));

    it('selects only what the ownership filter keeps, handing it whether this node is an enterprise node and each candidate\'s owner', async () => {
      const candidate = await makeCandidate({ name: 'orbitapp', hash: 'a'.repeat(64), instances: 1, required: 1 });
      const filter = sinon.stub().returns([]);
      buildModule({ candidates: [candidate], getCachedEnterpriseIdentity: true, filterAppsByOwnership: filter });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      sinon.assert.calledOnce(filter);
      const [apps, isEnterprise, ownerOf] = filter.firstCall.args;
      expect(apps.map((c) => c.registered.name)).to.deep.equal(['orbitapp']);
      expect(isEnterprise).to.equal(true);
      expect(ownerOf(apps[0])).to.equal(candidate.registered.owner);
      expect(selectionLogged('selected to try to spawn')).to.be.false;
    });

    it('selects a candidate the ownership filter keeps', async () => {
      const candidate = await makeCandidate({ name: 'orbitapp', hash: 'a'.repeat(64), instances: 1, required: 1 });
      buildModule({ candidates: [candidate], getCachedEnterpriseIdentity: true, filterAppsByOwnership: sinon.stub().callsFake((apps) => apps) });

      await appSpawner.trySpawningGlobalApplication().catch(() => {});

      expect(selectionLogged('selected to try to spawn')).to.be.true;
    });
  });

  describe('blocklist selection filter', () => {
    const HASH = 'a'.repeat(64);
    const blocked = (kind, value) => [{ kind, value, reason: 'test', added: '2026-09-12' }];
    const selectionLogged = (substr) => logStub.info.getCalls()
      .some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    // The blocklist may name the candidate's owner, which the fixture decides.
    const draw = async (blocklistFor) => {
      const candidate = await makeCandidate({ name: 'orbitapp', hash: HASH, instances: 1, required: 1 });
      const blocklist = typeof blocklistFor === 'function' ? blocklistFor(candidate.registered) : blocklistFor;
      buildModule({ candidates: [candidate], blocklist });
      await appSpawner.trySpawningGlobalApplication().catch(() => {});
    };

    it('does not select an app blocked by hash', async () => {
      await draw(blocked('hash', HASH));
      expect(selectionLogged('selected to try to spawn')).to.be.false;
      expect(selectionLogged('No app currently to be processed')).to.be.true;
    });

    it('does not select an app blocked by name', async () => {
      await draw(blocked('name', 'orbitapp'));
      expect(selectionLogged('selected to try to spawn')).to.be.false;
    });

    it('does not select an app whose owner is blocked', async () => {
      await draw((registered) => blocked('owner', registered.owner));
      expect(selectionLogged('selected to try to spawn')).to.be.false;
    });

    it('names the blocklist in the candidacy breakdown', async () => {
      // The pass ends in "No app currently to be processed" whichever filter took
      // the candidates, so the stage has to appear in the tally or a blocked pool
      // is indistinguishable from an empty one.
      await draw(blocked('hash', HASH));
      const tally = logStub.info.getCalls().map((c) => c.args[0])
        .find((line) => typeof line === 'string' && line.includes('No app currently to be processed'));
      expect(tally).to.contain('"afterBlocklist":0');
    });

    it('still selects an app the blocklist does not name', async () => {
      await draw(blocked('hash', 'b'.repeat(64)));
      expect(selectionLogged('selected to try to spawn')).to.be.true;
    });

    // A blocked application's absence is what the node cannot establish without the
    // list, and the one drawn would be refused at install for the same reason - so
    // nothing is acquired on a pass that cannot read it.
    it('acquires nothing on a pass that cannot read the blocklist, and ends it cleanly', async () => {
      await draw(null);
      expect(selectionLogged('selected to try to spawn'), 'an app was drawn on an unreadable blocklist').to.be.false;
      expect(logStub.warn.args.some((a) => a[0]?.includes?.('the blocklist cannot be read'))).to.be.true;
      expect(selectionLogged('No app currently to be processed'), 'the pass went on to judge candidates it could not').to.be.false;
      sinon.assert.notCalled(logStub.error);
    });

    it('does not filter on an image entry here, where no repotag is in the clear', async () => {
      await draw(blocked('image', 'blocked/repo'));
      expect(selectionLogged('selected to try to spawn')).to.be.true;
    });
  });

});
