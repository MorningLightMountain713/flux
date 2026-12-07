'use strict';

// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');

const shutdownPlan = require('../../ZelBack/src/services/appLifecycle/shutdownPlan');
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const {
  loadSpecLibrary, V9_SUBMISSION, decryptedV9Spec, registeredSpec, assertAnswers,
} = require('./fixtures/fluxSpec');

// The spec library is real here, not stubbed — see tests/unit/fixtures/fluxSpec.js
// for why. shutdownPlan is pure: no daemon socket, no mongo, no docker, so nothing
// in this file is stubbed at all. Every object it reads is the real class the
// runtime hands it — DeploymentSpec, DeploymentComponent, RegisteredSpec — and
// the shutdown fields are declared in a real v9 submission the schema accepted,
// not asserted onto a literal.
let flux;

// An identity a registration minted: what the app's containers carry, and never
// the app's name.
const IDENTITY = `b${'a'.repeat(52)}`;

// ── Component roles ───────────────────────────────────────────────────
// Each role is a sparse override merged over the fixture's real v9 component.
// The values are the schema's: drain.timeout has a 120s floor (FDM's polling
// cadence), preStop.timeout is 1-600, shutdown.gracefulTimeout is 1-21600.

/** Drains a load-balanced port, runs a preStop hook, and raises the stop window:
 *  180 + 30 + 60 = 270s of budget. */
const GRACEFUL = Object.freeze({
  loadBalancing: {
    http: {
      provider: 'haproxy', mode: 'http', drain: { timeout: 180, waitForConnections: true },
    },
  },
  preStop: { type: 'exec', cmd: ['sh', '-c', 'flush'], timeout: 30 },
  shutdown: { gracefulTimeout: 60 },
});

/** No shutdown feature and no port to drain — docker's own 10s window. */
const PLAIN = Object.freeze({ ports: {}, loadBalancing: null });

/** Exactly one graceful-shutdown trigger each, so the three limbs of
 *  `appRequiresDaemonShutdown` are exercised one at a time. */
const SHUTDOWN_ONLY = Object.freeze({ ...PLAIN, shutdown: { gracefulTimeout: 30 } });
const PRESTOP_ONLY = Object.freeze({
  ...PLAIN, preStop: { type: 'exec', cmd: ['sh', '-c', 'checkpoint'], timeout: 20 },
});
const DRAIN_ONLY = Object.freeze({
  loadBalancing: {
    http: {
      provider: 'haproxy', mode: 'http', drain: { timeout: 120, waitForConnections: false },
    },
  },
});

describe('shutdownPlan', () => {
  before(async function loadLibrary() {
    // The first fromSubmission compiles the ajv schemas.
    this.timeout(30_000);
    flux = await loadSpecLibrary();
  });

  /**
   * Real v9 submission components from the fixture's component, one per role.
   * Host ports are handed out per component: co-resident components cannot both
   * claim 31000, and the real schema is the thing that says so.
   */
  function componentsFor(roles) {
    const components = {};
    Object.entries(roles).forEach(([name, role], index) => {
      components[name] = {
        ...V9_SUBMISSION.components.web,
        name,
        ports: { http: { containerPort: 80, hostPort: 31_000 + index } },
        ...role,
      };
    });
    return components;
  }

  /**
   * A real OpenedSpec — the readable form a node holds after opening
   * a sealed v9 app, and the spec DeploymentSpec.fromSpec is fed in production.
   */
  function specFor(roles, overrides = {}) {
    return decryptedV9Spec({ components: componentsFor(roles), ...overrides });
  }

  /** A real DeploymentSpec — the class deploymentProvider hands every caller. */
  function deploymentFor(spec, opts = {}) {
    return flux.DeploymentSpec.fromSpec(spec, appsFolder, { replica: null, ...opts });
  }

  /** A real DeploymentSpec straight from a set of roles. */
  async function deploymentOf(roles, overrides = {}, opts = {}) {
    return deploymentFor(await specFor(roles, overrides), opts);
  }


  // The drain arithmetic is not FluxOS's. A component answers for its own drain,
  // budget and whether it needs the daemon at all, and this file used to carry a
  // second copy of all three with drift guards holding them together. There is
  // one copy now, tested in flux-spec against the class that owns it, so what is
  // left here is the fold across an app's components and the plan's wire shape.

  describe('buildShutdownPlan', () => {
    it('builds the plan from registered + deployment via domain getters', async () => {
      // web depends on worker, so startup_order is the real topological order the
      // deployment derived — not a list handed to it.
      const spec = await specFor({
        worker: PLAIN,
        web: { ...GRACEFUL, dependsOn: { worker: { condition: 'started' } } },
      });
      const deployment = deploymentFor(spec, { identity: IDENTITY });
      const registered = await registeredSpec(spec, { identity: IDENTITY });

      const plan = shutdownPlan.buildShutdownPlan(registered, deployment);

      expect(plan.app_name).to.equal('myapp');
      expect(plan.identity, 'the plan is keyed by the identity the app\'s containers carry').to.equal(IDENTITY);
      expect(plan, 'the plan names no owner').to.not.have.property('owner_flux_id');
      expect(plan.spec_hash).to.equal(registered.hash);
      expect(plan.startup_order).to.deep.equal(['worker', 'web']);
      // worker: 0+0+10, web: 180+30+60 → 280
      expect(plan.shutdown_budget_app_wide_s).to.equal(280);
      expect(plan.components).to.have.lengthOf(2);

      const webPlan = plan.components.find((c) => c.name === 'web');
      expect(webPlan.shutdown).to.deep.equal({ graceful_timeout_s: 60 });
      expect(webPlan.pre_stop).to.deep.equal({ type: 'exec', cmd: ['sh', '-c', 'flush'], timeout_s: 30 });
      // the host port is the one the deployment resolved, not a number retyped here
      const { hostPort } = deployment.getComponent('web').ports.http;
      expect(webPlan.ports).to.deep.equal([{
        name: 'http', host_port: hostPort, container_port: 80,
        drain: { timeout_s: 180, wait_for_connections: true },
      }]);

      const workerPlan = plan.components.find((c) => c.name === 'worker');
      expect(workerPlan.shutdown).to.equal(null);
      expect(workerPlan.pre_stop).to.equal(null);
      expect(workerPlan.ports).to.deep.equal([]);
      // replica is required-and-nullable on the wire: always present, null for
      // a loose deployment (no replica on the deployment view).
      expect(plan.replica).to.equal(null);
    });

    it('keys the plan of an app with no identity minted by its name, as its containers carry it', async () => {
      const spec = await specFor({ web: GRACEFUL });

      const plan = shutdownPlan.buildShutdownPlan(await registeredSpec(spec), deploymentFor(spec));

      expect(plan.identity).to.equal('myapp');
    });

    it('carries the deployment\'s replica: a named replica keys its own plan', async () => {
      // A named replica exists because the app is PINNED — the assignment map is
      // where replica names live, and the deployment view is resolved for one of
      // them. Asking for a replica of a loose app would be a fiction.
      const spec = await specFor({ web: GRACEFUL }, {
        instances: 2,
        assignment: { targetIps: { '1.2.3.4': ['s1'], '5.6.7.8': ['s2'] } },
      });
      const deployment = deploymentFor(spec, { replica: 's1' });
      const registered = await registeredSpec(spec);

      const plan = shutdownPlan.buildShutdownPlan(registered, deployment);

      expect(plan.replica).to.equal('s1');
      // the replica really is bound: its container identifier is qualified
      expect(deployment.getComponent('web').identifier).to.equal('web_myapp_s1');
    });

    it('reads the deployment and the registered spec through the domain API alone', async () => {
      // Real objects are not sufficient on their own: a getter can be dropped from
      // flux-spec with a test still green if nothing reads it back. These are the
      // members buildShutdownPlan actually calls on what it is handed.
      const spec = await specFor({ web: GRACEFUL, worker: PLAIN });
      const deployment = deploymentFor(spec);
      const registered = await registeredSpec(spec);

      assertAnswers(deployment, ['componentEntries']);
      expect(deployment.appName, 'buildShutdownPlan reads deployment.appName').to.be.a('string');
      expect(deployment.startupOrder, 'buildShutdownPlan spreads deployment.startupOrder').to.be.an('array');
      expect(deployment, 'replica is required-and-nullable, so it must be present').to.have.property('replica');
      expect(deployment.identity, 'buildShutdownPlan reads deployment.identity').to.be.a('string');
      expect(registered.hash, 'buildShutdownPlan reads registered.hash').to.be.a('string');

      // and per component, the four fields the plan is assembled from
      for (const [, component] of deployment.componentEntries()) {
        expect(component.name).to.be.a('string');
        expect(component, 'shutdownBudgetSeconds reads comp.shutdown').to.have.property('shutdown');
        expect(component, 'shutdownBudgetSeconds reads comp.preStop').to.have.property('preStop');
        expect(component, 'maxDrainTimeoutSeconds reads comp.loadBalancing').to.have.property('loadBalancing');
        expect(component.ports, 'buildPorts iterates comp.ports').to.be.an('object');
      }
    });
  });

  describe('daemonIdentity', () => {
    it('is the identity of an app that has one', () => {
      expect(shutdownPlan.daemonIdentity({ identity: IDENTITY, name: 'myapp' })).to.equal(IDENTITY);
    });

    it('is the name of an app with no identity minted', () => {
      expect(shutdownPlan.daemonIdentity({ identity: null, name: 'myapp' })).to.equal('myapp');
      expect(shutdownPlan.daemonIdentity({ name: 'myapp' })).to.equal('myapp');
    });

    it('answers for a real hosted instance what its deployment answers', async () => {
      const spec = await specFor({ web: GRACEFUL });
      for (const identity of [IDENTITY, null]) {
        // eslint-disable-next-line no-await-in-loop
        const registered = await registeredSpec(spec, { identity });
        expect(shutdownPlan.daemonIdentity(registered)).to.equal(deploymentFor(spec, { identity }).identity);
      }
    });
  });

  describe('appRequiresDaemonShutdown', () => {
    it('is true when a component sets shutdown', async () => {
      expect(shutdownPlan.appRequiresDaemonShutdown(await deploymentOf({ api: SHUTDOWN_ONLY }))).to.equal(true);
    });

    it('is true when a component sets preStop', async () => {
      expect(shutdownPlan.appRequiresDaemonShutdown(await deploymentOf({ db: PRESTOP_ONLY }))).to.equal(true);
    });

    it('is true when a component has a port drain', async () => {
      expect(shutdownPlan.appRequiresDaemonShutdown(await deploymentOf({ edge: DRAIN_ONLY }))).to.equal(true);
    });

    it('is false for a plain app (no shutdown/preStop/drain)', async () => {
      expect(shutdownPlan.appRequiresDaemonShutdown(await deploymentOf({ worker: PLAIN }))).to.equal(false);
    });

    it('is true when any one of several components is graceful', async () => {
      const deployment = await deploymentOf({
        'worker-a': PLAIN, 'worker-b': PLAIN, api: SHUTDOWN_ONLY,
      });
      expect(shutdownPlan.appRequiresDaemonShutdown(deployment)).to.equal(true);
    });

    it('is false for an encrypted app that declares no shutdown feature', async () => {
      // The documented rule: keyed on FEATURE USAGE, not isEncrypted. secretEnvironment
      // is genuinely encryption-forcing — the same app submitted as cleartext is
      // refused — so the app really is encrypted and still gets no plan.
      const secretsOnly = { ...PLAIN, secretEnvironment: { API_KEY: 'shh' } };
      // Read as a document that already exists so a plain instance exists at
      // all; the rule is then asked directly, which is this test's subject.
      const flux = await loadSpecLibrary();
      const asCleartext = flux.FluxAppSpecV9.fromSubmission(
        { ...V9_SUBMISSION, components: componentsFor({ web: secretsOnly }) },
        { chain: flux.Chain.MAIN, purpose: flux.ValidationPurpose.INSPECTION },
      );
      const refusals = asCleartext.validateSemantics({ encrypted: false });
      expect(refusals.map((e) => e.code), 'secretEnvironment must force encryption')
        .to.include('ENCRYPTION_REQUIRED');

      const spec = await specFor({ web: secretsOnly });
      expect(spec.isEncrypted, 'the app under test must really be encrypted').to.equal(true);
      expect(shutdownPlan.appRequiresDaemonShutdown(deploymentFor(spec))).to.equal(false);
    });
  });

  describe('appShutdownBudgetSeconds', () => {
    it('equals buildShutdownPlan.shutdown_budget_app_wide_s (guards drift)', async () => {
      const spec = await specFor({ worker: PLAIN, web: GRACEFUL });
      const deployment = deploymentFor(spec);
      const registered = await registeredSpec(spec);

      expect(shutdownPlan.appShutdownBudgetSeconds(deployment))
        .to.equal(shutdownPlan.buildShutdownPlan(registered, deployment).shutdown_budget_app_wide_s);
    });

    it('sums drain + preStop + graceful per component (10s default)', async () => {
      // worker: 0+0+10, web: 180+30+60 → 280
      const deployment = await deploymentOf({ worker: PLAIN, web: GRACEFUL });
      expect(shutdownPlan.appShutdownBudgetSeconds(deployment)).to.equal(280);
    });
  });
});
