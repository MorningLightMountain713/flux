'use strict';

// Set NODE_CONFIG_DIR before any requires
if (!process.env.NODE_CONFIG_DIR) {
  process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;
}

const { expect } = require('chai');
const sinon = require('sinon');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appController = require('../../ZelBack/src/services/appManagement/appController');
const routeTable = require('../../ZelBack/src/routeTableV1');
const globalCommand = require('../../ZelBack/src/services/appManagement/globalCommand');
const dockerService = require('../../ZelBack/src/services/dockerService');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const reconcilerQueue = require('../../ZelBack/src/services/appMonitoring/reconcilerQueue');
const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
const deploymentProvider = require('../../ZelBack/src/services/appRuntime/deploymentProvider');
const mastershipGrantGate = require('../../ZelBack/src/services/appLifecycle/mastershipGrantGate');
const primaryRoleChanges = require('../../ZelBack/src/services/appLifecycle/primaryRoleChanges');
const nodeConfirmationService = require('../../ZelBack/src/services/nodeConfirmationService');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');

const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const { requireMongo } = require('./dbTestHelper');
const {
  loadSpecLibrary, V8_SUBMISSION, V9_SUBMISSION, v1Spec, v8Spec, v9Spec, registeredSpec,
} = require('./fixtures/fluxSpec');
const { stubHostedInstances, installedRecord } = require('./fixtures/appRecords');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');

// The spec library is REAL here, and so is the whole resolution chain beneath
// these handlers — see tests/unit/fixtures/fluxSpec.js for why. Every handler
// resolves its targets through deploymentProvider, which builds a real
// DeploymentSpec from a real RegisteredSpec, so the container identifiers
// asserted below are MINTED by flux-spec rather than stated by the test.
//
// That is the whole point of this file: the bug it exists to catch is a handler
// driving the request string as if it were a container identifier, and a stubbed
// deployment can only ever answer with the identifier the test already wrote
// down. With the real class, the identifier follows the app's stored identity —
// so the two genuinely differ, and an assertion on one is not the other.
//
// What stays stubbed is I/O and durable state: the registry read, the docker calls, this node's socket address and collateral
// outpoint (daemon/benchmark reads), and the runtime-state writes whose ORDER
// against the reconciler enqueue is what several of these tests assert.

// This node's identity, as the stubs below report it. A pinned v9 assignment
// keyed on this address is what puts a replica on "this" node.
const THIS_NODE = '192.168.1.3:16127';
const NODE_OUTPOINT_TXID = 'a'.repeat(64);

describe('appController tests', () => {
  let observedStateStub;
  before(requireMongo);

  before(async function loadLibrary() {
    // The first fromSubmission compiles the ajv schemas.
    this.timeout(30_000);
    await loadSpecLibrary();
  });

  let verificationHelperStub;

  /**
   * A real flat app (v1): one container, identified by the bare app name. v1 is
   * the only stored version with no `instances` field, and the flat versions are
   * the ones whose single component takes the app's own name — neither is
   * something a literal can be trusted to reproduce.
   */
  async function flatApp(name = 'TestApp', state = {}) {
    return registeredSpec(await v1Spec({ name }), state);
  }

  /**
   * A real composed app (v8): one container per component, identified
   * `<component>_<identity>` — where the identity falls back to the app NAME only
   * for a row minted before identities existed. Pass `state.identity` for a
   * modern row, which is exactly where request string and identifier diverge.
   */
  async function composedApp(name, componentNames, state = {}) {
    const spec = await v8Spec({
      name,
      compose: componentNames.map((component, index) => ({
        ...V8_SUBMISSION.compose[0],
        name: component,
        ports: [31_000 + index],
        containerPorts: [80 + index],
      })),
    });
    return registeredSpec(spec, state);
  }

  /**
   * A real co-located app (v9): named replicas PINNED to this node by IP. The
   * replica names live in the assignment and everything else — pinned mode,
   * `instances`, the per-replica identifiers — is derived from it by the real
   * class. Co-located replicas must not collide on a host port, so every replica
   * after the first carries a hostPort override; the library refuses the spec
   * otherwise, which a hand-written deployment double cannot express.
   */
  async function colocatedApp(name, replicas) {
    const base = V9_SUBMISSION.components.web;
    const replicaOverrides = {};
    replicas.slice(1).forEach((replica, index) => {
      replicaOverrides[replica] = { ports: { http: { hostPort: 31_001 + index } } };
    });
    const spec = await v9Spec({
      name,
      instances: replicas.length,
      assignment: { targetIps: { [THIS_NODE]: replicas } },
      components: { web: { ...base, replicaOverrides } },
    });
    return registeredSpec(spec);
  }

  /** A real v9 app whose single component replicates active/standby. */
  async function activeStandbyApp(name, component, state = {}) {
    const base = V9_SUBMISSION.components.web;
    const spec = await v9Spec({
      name,
      components: {
        [component]: {
          ...base,
          name: component,
          persistentStorage: { ...base.persistentStorage, sync: { mode: 'activeStandby' } },
        },
      },
    });
    return registeredSpec(spec, state);
  }

  /**
   * The one mongo read these handlers make, on the way into the real resolver:
   * the hosted instance over the app, which names this node's containers.
   */
  function installedHolds(registered) {
    const install = installedRecord(registered);
    stubHostedInstances().byName.resolves(install);
    return install;
  }

  /**
   * The handlers drive intent through reconcilerQueue.applyIntent, which holds
   * the component's slot across the write and enqueues on release. Stubbed with
   * a fake that RUNS the mutate - the lock assertions are about what the mutate
   * writes - and records the identifier, so "enqueues the reconciler" keeps
   * asserting the same thing through the function that now does it.
   *
   * Stubbing reconcilerQueue.enqueueComponent no longer sees these: the real
   * applyIntent calls its own module-local binding, not the exported property.
   */
  function stubApplyIntent() {
    const enqueued = sinon.stub();
    sinon.stub(reconcilerQueue, 'applyIntent').callsFake(async (id, mutate) => {
      await mutate();
      enqueued(id);
      return true;
    });
    return enqueued;
  }

  /** What the settle probe reads. Running by default; the stop and kill blocks say otherwise. */
  function containersAre({ running }) {
    observedStateStub.resolves({
      reachable: true, exists: true, running, exitCode: null, health: null,
    });
  }

  beforeEach(async () => {
    await dbHelper.initiateDB();

    // The four run-state handlers probe what actually happened before they
    // answer, so this is reached on every one of them. Unstubbed it inspects
    // real containers.
    observedStateStub = sinon.stub(appReconciler, 'observedContainerState').resolves({
      reachable: true, exists: true, running: true, exitCode: null, health: null,
    });

    // Setup common stubs
    verificationHelperStub = sinon.stub(verificationHelper, 'verifyPrivilege');

    // This node's identity, as a PINNED placement matches it against. Unstubbed
    // these reach the benchmark daemon and the local node's collateral over the
    // network; the matching itself is the real Placement/Assignment machinery.
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(THIS_NODE);
    sinon.stub(nodeConfirmationService, 'ownCollateral').resolves({
      txhash: NODE_OUTPOINT_TXID, txindex: 0,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // The election decides an app whole. A lock on an elected component is what holds
  // it on this node, and records whether this node was its primary.
  describe('the components the election decides', () => {
    const req = (appname) => ({ inputs: { appname } });
    const res = () => ({ json: sinon.fake((param) => param) });
    const lockOptions = () => Object.fromEntries(appsRuntimeState.setOperatorStopped.args.map(([id, , options]) => [id, options]));
    let requestOperatorStart;
    let committed;
    let promoting;

    /** Two activeStandby components beside a plain one, where each name is its identifier. */
    async function electedApp(name) {
      const base = V9_SUBMISSION.components.web;
      const synced = { ...base, persistentStorage: { ...base.persistentStorage, sync: { mode: 'activeStandby' } } };
      const plain = { ...base, persistentStorage: { ...base.persistentStorage, sync: undefined } };
      return registeredSpec(await v9Spec({
        name,
        components: {
          db: { ...synced, name: 'db', ports: { http: { ...base.ports.http, hostPort: 31_010 } } },
          cache: { ...plain, name: 'cache', ports: { http: { ...base.ports.http, hostPort: 31_011 } } },
          web: { ...synced, name: 'web', ports: { http: { ...base.ports.http, hostPort: 31_012 } } },
        },
      }));
    }

    const identifiersOf = async (registered) => {
      const [deployment] = await deploymentProvider.buildDeployments(installedHolds(registered));
      const components = Object.fromEntries(deployment.componentEntries().map(([name, component]) => [name, component.identifier]));
      return components;
    };

    const runningOnly = (identifier) => observedStateStub.callsFake(async (id) => ({
      reachable: true, exists: true, running: id === identifier, exitCode: null, health: null,
    }));

    beforeEach(() => {
      verificationHelperStub.resolves(true);
      stubApplyIntent();
      sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      requestOperatorStart = sinon.stub(appsRuntimeState, 'requestOperatorStart').resolves(true);
      sinon.stub(appReconciler, 'clearControllerDesired');
      committed = sinon.stub(appReconciler, 'committedIdentifiers').returns([]);
      promoting = sinon.stub(primaryRoleChanges, 'promotingIdentifiers').returns([]);
    });

    it('leaves each elected lock for the election to lift, and lifts every other', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      const publish = sinon.stub(fluxEventBus, 'publish');

      await appController.appStart(req('twin'), res());

      expect(requestOperatorStart.args.map(([id]) => id)).to.have.members([ids.db, ids.web]);
      expect(appsRuntimeState.setOperatorStopped.args.map(([id]) => id)).to.deep.equal([ids.cache]);
      const intents = Object.fromEntries(publish.args.filter(([name]) => name === 'app:operatorIntent')
        .map(([, data]) => [data.identifier, data.awaitsElection]));
      expect(intents).to.deep.equal({ [ids.db]: true, [ids.cache]: false, [ids.web]: true });
    });

    it('lifts an elected lock at once when it holds none: there is no hold to keep', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      requestOperatorStart.resolves(false);

      await appController.appStart(req('twin'), res());

      expect(appsRuntimeState.setOperatorStopped.args.map(([id]) => id)).to.have.members([ids.db, ids.cache, ids.web]);
    });

    it('asks the election about no component of an app it does not decide', async () => {
      installedHolds(await composedApp('Plain', ['one', 'two']));

      await appController.appStart(req('Plain'), res());

      sinon.assert.notCalled(requestOperatorStart);
    });

    it('says the grant plane\'s election holds a standby, as each node\'s own does', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(ids.cache);
      const verdict = sinon.stub(appReconciler, 'desiredRunState');

      verdict.resolves({ desired: false, reason: 'peerHoldsGrant' });
      const elsewhere = res();
      await appController.appStart(req('twin'), elsewhere);
      expect(elsewhere.json.firstCall.args[0].data).to.equal('Application twin will be started: the election has not made this node the writer');

      verdict.resolves({ desired: false, reason: 'grantNotHeld' });
      const pending = res();
      await appController.appStart(req('twin'), pending);
      expect(pending.json.firstCall.args[0].data).to.equal('Application twin will be started: waiting for the election');
    });

    it('says a start waits on the election', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(ids.cache);
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: false, reason: 'startAwaitsElection' });

      const answer = res();
      await appController.appStart(req('twin'), answer);

      expect(answer.json.firstCall.args[0].data).to.equal('Application twin will be started: waiting for the election');
    });

    it('leaves an elected lock for the election on a restart too, with the restart raised', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      const requestRestart = sinon.stub(appsRuntimeState, 'requestRestart').resolves();
      sinon.stub(appsRuntimeState, 'isOperatorStopped').resolves(true);
      sinon.stub(appsRuntimeState, 'getState').resolves({ restartGeneration: 1, actuatedRestartGeneration: 1 });

      await appController.appRestart(req('twin'), res());

      expect(requestOperatorStart.args.map(([id]) => id)).to.have.members([ids.db, ids.web]);
      expect(appsRuntimeState.setOperatorStopped.args.map(([id]) => id)).to.deep.equal([ids.cache]);
      expect(requestRestart.args.map(([id]) => id)).to.have.members([ids.db, ids.cache, ids.web]);
    });

    it('reports a restart once the generation it raised is actuated, not while the container runs on', async () => {
      await identifiersOf(await electedApp('twin'));
      sinon.stub(appsRuntimeState, 'requestRestart').resolves();
      sinon.stub(appsRuntimeState, 'isOperatorStopped').resolves(false);
      sinon.stub(appsRuntimeState, 'getState').resolves({ restartGeneration: 2, actuatedRestartGeneration: 1 });
      sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: true, reason: 'controllerDesired' });

      const answer = res();
      await appController.appRestart(req('twin'), answer);

      expect(answer.json.firstCall.args[0].data).to.match(/will be restarted/);
    });

    it('takes every elected lock as the primary\'s on the node running one of them', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(ids.web);

      await appController.appStop(req('twin'), res());

      expect(lockOptions()).to.deep.equal({
        [ids.db]: { force: false, asPrimary: true },
        [ids.cache]: { force: false },
        [ids.web]: { force: false, asPrimary: true },
      });
    });

    it('takes one component\'s lock as the primary\'s on the node running the other', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(ids.db);

      await appController.appStop(req('web_twin'), res());

      expect(lockOptions()).to.deep.equal({ [ids.web]: { force: false, asPrimary: true } });
    });

    it('takes it as the primary\'s on a node committed to running it whose container is down', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(null);
      committed.returns([ids.db]);

      await appController.appStop(req('web_twin'), res());

      expect(lockOptions()[ids.web].asPrimary).to.equal(true);
    });

    it('takes it as the primary\'s on a node becoming the primary, before it is committed', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(null);
      promoting.returns([ids.db]);

      await appController.appStop(req('web_twin'), res());

      expect(lockOptions()[ids.web].asPrimary).to.equal(true);
    });

    it('takes it as not the primary\'s on a node holding none of the app', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(null);

      await appController.appStop(req('web_twin'), res());

      expect(lockOptions()).to.deep.equal({ [ids.web]: { force: false, asPrimary: false } });
    });

    it('records the primary on a kill as well, and keeps it a kill', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(ids.web);

      await appController.appKill(req('web_twin'), res());

      expect(lockOptions()).to.deep.equal({ [ids.web]: { force: true, asPrimary: true } });
    });

    // A yield hands the app on: peers must not stand aside for this node.
    it('does not record a yielding node as the primary', async () => {
      const ids = await identifiersOf(await electedApp('twin'));
      runningOnly(ids.web);
      sinon.stub(mastershipGrantGate, 'yieldMastership').resolves({ held: true });

      await appController.appYield('web_twin');

      sinon.assert.calledOnceWithExactly(appsRuntimeState.setOperatorStopped, ids.web, true);
    });
  });

  describe('appStart tests', () => {
    let enqueueComponent;
    let setOperatorStopped;
    let restoreUnfinished;
    let setRestoreUnfinished;
    beforeEach(() => {
      enqueueComponent = stubApplyIntent();
      setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      restoreUnfinished = sinon.stub(appsRuntimeState, 'isRestoreUnfinished').resolves(false);
      setRestoreUnfinished = sinon.stub(appsRuntimeState, 'setRestoreUnfinished').resolves();
    });

    // A start is the owner accepting the component's data as it is, a folder an
    // unfinished restore left half-replaced included.
    it('releases a component an unfinished restore holds', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));
      restoreUnfinished.withArgs('TestApp').resolves(true);

      await appController.appStart({ inputs: { appname: 'TestApp' } }, { json: sinon.fake((param) => param) });

      sinon.assert.calledOnceWithExactly(setRestoreUnfinished, 'TestApp', false);
    });

    it('releases nothing a restore does not hold', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      await appController.appStart({ inputs: { appname: 'TestApp' } }, { json: sinon.fake((param) => param) });

      sinon.assert.notCalled(setRestoreUnfinished);
    });

    it('clears the operator lock and enqueues the reconciler (no direct docker start)', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', false);
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'TestApp');
      sinon.assert.callOrder(setOperatorStopped, enqueueComponent);
    });

    it('withdraws a decider verdict recorded before the stop, so the decider rules again', async () => {
      verificationHelperStub.resolves(true);
      const clearControllerDesired = sinon.stub(appReconciler, 'clearControllerDesired');
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStart(req, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      sinon.assert.calledOnceWithExactly(clearControllerDesired, 'TestApp');
      sinon.assert.callOrder(clearControllerDesired, enqueueComponent);
    });

    // An owner action is taken now or refused: while another operation holds the
    // app it records no intent for later.
    ['appStart', 'appStop', 'appRestart', 'appKill'].forEach((verb) => {
      it(`${verb} is refused, recording nothing, while another operation holds the app`, async () => {
        verificationHelperStub.resolves(true);
        installedHolds(await flatApp('TestApp'));
        const token = operationRegistry.acquire('TestApp', 'backup', 'test');
        try {
          const res = { json: sinon.fake((param) => param) };

          await appController[verb]({ inputs: { appname: 'TestApp' } }, res);

          const result = res.json.firstCall.args[0];
          expect(result.status).to.equal('error');
          expect(result.data.message).to.include('backup');
          sinon.assert.notCalled(setOperatorStopped);
          sinon.assert.notCalled(enqueueComponent);
          expect(operationRegistry.get('TestApp').type, 'the backup still holds the app').to.equal('backup');
        } finally {
          operationRegistry.release('TestApp', token);
        }
      });
    });

    it('holds the app as an owner action while the intent is recorded, and releases it', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));
      let heldBy = null;
      setOperatorStopped.callsFake(async () => { heldBy = operationRegistry.get('TestApp')?.type ?? null; });

      await appController.appStart({ inputs: { appname: 'TestApp' } }, { json: sinon.fake((param) => param) });

      expect(heldBy).to.equal('control');
      expect(operationRegistry.isHeld('TestApp')).to.equal(false);
    });

    // The route parses its inputs (lib/routeInputs): an absent appname, or a
    // global that is not a boolean, never reaches the handler.
    it('is routed with appname required, global an optional boolean and replica optional', () => {
      ['appStart', 'appStop', 'appYieldApi'].forEach((verb) => {
        const route = routeTable.find((entry) => entry.handler === `appManagement/appController#${verb}`);
        expect(route.inputs).to.deep.equal({ appname: 'string', global: 'boolean?', replica: 'string?' });
      });
      const restart = routeTable.find((entry) => entry.handler === 'appManagement/appController#appRestart');
      expect(restart.inputs).to.deep.equal({
        appname: 'string', global: 'boolean?', replica: 'string?', unlessstopped: 'boolean?',
      });
      const kill = routeTable.find((entry) => entry.handler === 'appManagement/appController#appKill');
      expect(kill.inputs).to.deep.equal({ appname: 'string', replica: 'string?' });
    });

    it('should return unauthorized if user not authorized', async () => {
      verificationHelperStub.resolves(false);

      const req = {
        inputs: { appname: 'TestApp' },
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.code).to.equal(401);
    });

    it('drives the identifier the deployment states, not the request string', async () => {
      // The request names a COMPONENT of an app, by the app's name — which is what
      // the UI holds. The container identifier is built from the app's minted
      // identity instead, so the request string is not an identifier and driving it
      // as one keys a component that does not exist.
      verificationHelperStub.resolves(true);
      const held = await composedApp('TestApp', ['Component'], { identity: 'a1b2c3d4e5f6' });
      installedHolds(held);

      const req = { inputs: { appname: 'Component_TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      // Minted by the real DeploymentSpec off the row's identity — the request
      // string 'Component_TestApp' is a different string, and that is the point.
      expect(held.identity).to.equal('a1b2c3d4e5f6');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_a1b2c3d4e5f6', false);
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'Component_a1b2c3d4e5f6');
    });

    it('refuses a component this node does not hold instead of reporting success', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('TestApp', ['Component']));

      const req = { inputs: { appname: 'Ghost_TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('Component Ghost of TestApp is not deployed');
      sinon.assert.notCalled(enqueueComponent);
      sinon.assert.notCalled(setOperatorStopped);
    });

    it('enqueues every component for a version 4+ app', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));

      const req = { inputs: { appname: 'ComposedApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledWithExactly(enqueueComponent, 'Component1_ComposedApp');
      sinon.assert.calledWithExactly(enqueueComponent, 'Component2_ComposedApp');
      sinon.assert.calledWithExactly(setOperatorStopped, 'Component1_ComposedApp', false);
      sinon.assert.calledWithExactly(setOperatorStopped, 'Component2_ComposedApp', false);
    });

    it('should handle global start parameter', async () => {
      verificationHelperStub.resolves(true);

      const req = {
        inputs: { appname: 'TestApp', global: true },
        headers: { zelidauth: 'test-auth' },
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      sinon.stub(globalCommand, 'executeAppGlobalCommand');

      await appController.appStart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data.message).to.include('global start');
    });

    // A global command's share for this node runs here, in process, as the
    // same route asked locally.
    const runShareHere = async (route) => {
      const fanOut = sinon.stub(globalCommand, 'executeAppGlobalCommand');
      await route({ inputs: { appname: 'TestApp', global: true }, headers: { zelidauth: 'test-auth' } }, { json: sinon.fake() });
      const runHere = fanOut.firstCall.args[4];
      expect(runHere, 'the fan-out was handed this node\'s share').to.be.a('function');
      await runHere();
    };

    it('a global start clears the operator lock here', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      await runShareHere(appController.appStart);

      sinon.assert.calledWithMatch(setOperatorStopped, sinon.match.string, false);
      sinon.assert.neverCalledWithMatch(setOperatorStopped, sinon.match.string, true);
    });
  });

  describe('appStop tests', () => {
    let enqueueComponent;
    let setOperatorStopped;
    beforeEach(() => {
      enqueueComponent = stubApplyIntent();
      setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
    });

    // A global command's share for this node runs here, in process, as the
    // same route asked locally.
    const runShareHere = async (route) => {
      const fanOut = sinon.stub(globalCommand, 'executeAppGlobalCommand');
      await route({ inputs: { appname: 'TestApp', global: true }, headers: { zelidauth: 'test-auth' } }, { json: sinon.fake() });
      const runHere = fanOut.firstCall.args[4];
      expect(runHere, 'the fan-out was handed this node\'s share').to.be.a('function');
      await runHere();
    };

    it('a global stop takes the operator lock here', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      await runShareHere(appController.appStop);

      sinon.assert.calledWithMatch(setOperatorStopped, sinon.match.string, true);
    });

    it('sets the operator stop lock and enqueues the reconciler (no direct docker stop)', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', true, { force: false });
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'TestApp');
    });

    it('locks and enqueues every component for a version 4+ app', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));

      const req = { inputs: { appname: 'ComposedApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledWithExactly(setOperatorStopped, 'Component1_ComposedApp', true, { force: false });
      sinon.assert.calledWithExactly(setOperatorStopped, 'Component2_ComposedApp', true, { force: false });
      sinon.assert.calledTwice(enqueueComponent);
    });

    it('locks the identifier the deployment states, not the request string', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('TestApp', ['Component'], { identity: 'a1b2c3d4e5f6' }));

      const req = { inputs: { appname: 'Component_TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appStop(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      // the operator lock is durable and nothing ever clears it, so locking a key
      // no component answers to is a lock that can never be lifted
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_a1b2c3d4e5f6', true, { force: false });
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'Component_a1b2c3d4e5f6');
    });

    it('records the operator lock BEFORE enqueueing (crash-safe ordering)', async () => {
      // lock-after would let a crash between enqueue and the lock write leave a
      // running container the reconciler keeps running against the operator's intent
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('TestApp', ['Component']));

      const req = { inputs: { appname: 'Component_TestApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appStop(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_TestApp', true, { force: false });
      sinon.assert.callOrder(setOperatorStopped, enqueueComponent);
    });
  });

  describe('appYield tests', () => {
    let enqueueComponent;
    let setOperatorStopped;
    let yieldMastership;
    beforeEach(() => {
      enqueueComponent = stubApplyIntent();
      setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      yieldMastership = sinon.stub(mastershipGrantGate, 'yieldMastership').resolves({ held: true });
    });

    // The logic function takes plain arguments — express objects never leave
    // the Api wrapper.
    it('locks the operator stop BEFORE releasing — the gate must never re-acquire its own yield', async () => {
      // A v1-v8 app's identity is its name.
      // Fleet-proven ordering: release-then-lock left a window where this
      // node's own gate re-acquired the freshly released term (no lock-delay
      // on a released grant, and the ex-master is fastest to its registers).
      // With the lock first, an in-flight pursuit still sees the held key
      // and the gate is unconsulted afterwards.
      installedHolds(await flatApp('TestApp', { identity: 'TestApp' }));

      const outcome = await appController.appYield('TestApp');

      expect(outcome.held).to.equal(true);
      sinon.assert.calledOnceWithExactly(yieldMastership, 'TestApp');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', true);
      sinon.assert.callOrder(setOperatorStopped, yieldMastership);
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'TestApp');
    });

    it('still stops when this node holds nothing — the global fan-out stays idempotent', async () => {
      yieldMastership.resolves({ held: false });
      installedHolds(await flatApp('TestApp'));

      const outcome = await appController.appYield('TestApp');

      expect(outcome.held).to.equal(false);
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', true);
    });

    it('yields the APP mastership even when a component is named — grants are app-scoped', async () => {
      installedHolds(await composedApp('TestApp', ['Component'], { identity: 'TestApp' }));

      await appController.appYield('Component_TestApp');

      sinon.assert.calledOnceWithExactly(yieldMastership, 'TestApp');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_TestApp', true);
    });

    it('yields the lease of the app the name holds, keyed by its identity', async () => {
      installedHolds(await activeStandbyApp('myapp', 'web', { identity: 'ab12cd34ef56' }));

      await appController.appYield('myapp');

      sinon.assert.calledOnceWithExactly(yieldMastership, 'ab12cd34ef56');
    });

    it('Api wrapper: refuses the unauthorized and never touches the logic', async () => {
      verificationHelperStub.resolves(false);

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appYieldApi(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      sinon.assert.notCalled(yieldMastership);
      sinon.assert.notCalled(setOperatorStopped);
    });

    it('Api wrapper: global fans out the appyield verb and does not run locally', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp', { identity: 'TestApp' }));
      const fanout = sinon.stub(globalCommand, 'executeAppGlobalCommand');

      const req = { inputs: { appname: 'TestApp', global: true }, headers: { zelidauth: 'auth' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appYieldApi(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledOnce(fanout);
      expect(fanout.firstCall.args[1]).to.equal('appyield');
      sinon.assert.notCalled(yieldMastership);

      // This node's share, which the fan-out runs in process where this node is listed.
      await fanout.firstCall.args[4]();
      sinon.assert.calledOnce(yieldMastership);
    });
  });

  describe('appRestart tests', () => {
    let enqueueComponent;
    let setOperatorStopped;
    let requestRestart;
    let isOperatorStopped;
    beforeEach(() => {
      enqueueComponent = stubApplyIntent();
      setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      requestRestart = sinon.stub(appsRuntimeState, 'requestRestart').resolves();
      isOperatorStopped = sinon.stub(appsRuntimeState, 'isOperatorStopped').resolves(false);
    });

    // A global command's share for this node runs here, in process, as the
    // same route asked locally.
    const runShareHere = async (route) => {
      const fanOut = sinon.stub(globalCommand, 'executeAppGlobalCommand');
      await route({ inputs: { appname: 'TestApp', global: true }, headers: { zelidauth: 'test-auth' } }, { json: sinon.fake() });
      const runHere = fanOut.firstCall.args[4];
      expect(runHere, 'the fan-out was handed this node\'s share').to.be.a('function');
      await runHere();
    };

    it('a global restart raises the restart generation here', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      await runShareHere(appController.appRestart);

      sinon.assert.calledWith(requestRestart, 'TestApp');
    });

    // Only a start accepts the data a restore left half-replaced.
    it('keeps the record of a restore that did not finish: a restart accepts nothing', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));
      sinon.stub(appsRuntimeState, 'isRestoreUnfinished').resolves(true);
      const setRestoreUnfinished = sinon.stub(appsRuntimeState, 'setRestoreUnfinished').resolves();

      await appController.appRestart({ inputs: { appname: 'TestApp' }, headers: {} }, { json: sinon.fake() });

      sinon.assert.calledWith(requestRestart, 'TestApp');
      sinon.assert.notCalled(setRestoreUnfinished);
    });

    // Another instance's restore asks this one to read the data it replaced.
    describe('unless its owner stopped it', () => {
      const restartPeer = (inputs) => appController.appRestart(
        { inputs: { appname: 'TestApp', unlessstopped: true, ...inputs }, headers: {} },
        { json: sinon.fake((param) => param) },
      );

      it('restarts what runs and leaves its stop lock alone', async () => {
        verificationHelperStub.resolves(true);
        installedHolds(await flatApp('TestApp'));
        sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').resolves(false);

        const result = await restartPeer({});

        expect(result.data).to.equal('Application TestApp will be restarted: TestApp');
        sinon.assert.calledOnceWithExactly(requestRestart, 'TestApp');
        sinon.assert.notCalled(setOperatorStopped);
      });

      it('restarts nothing its owner stopped, nor what it cannot tell', async () => {
        verificationHelperStub.resolves(true);
        installedHolds(await flatApp('TestApp'));
        const stopped = sinon.stub(appsRuntimeState, 'operatorStoppedOrThrow').resolves(true);

        expect((await restartPeer({})).data).to.equal('Application TestApp was not restarted: its owner stopped it');
        stopped.rejects(new Error('database down'));
        expect((await restartPeer({})).data).to.equal('Application TestApp was not restarted: its owner stopped it');
        sinon.assert.notCalled(requestRestart);
        sinon.assert.notCalled(setOperatorStopped);
      });

      it('restarts this node only', async () => {
        verificationHelperStub.resolves(true);
        const fanout = sinon.stub(globalCommand, 'executeAppGlobalCommand');

        const result = await restartPeer({ global: true });

        expect(result.status).to.equal('error');
        sinon.assert.notCalled(fanout);
      });
    });

    it('clears the lock, bumps the restart generation and enqueues (no direct docker restart)', async () => {
      verificationHelperStub.resolves(true);
      // a flat (v1-3) app: its single component is identified by the bare app name
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', false);
      sinon.assert.calledOnceWithExactly(requestRestart, 'TestApp');
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'TestApp');
      sinon.assert.callOrder(setOperatorStopped, enqueueComponent);
    });

    it('withdraws a decider verdict recorded before the stop, so the decider rules again', async () => {
      verificationHelperStub.resolves(true);
      isOperatorStopped.resolves(true);
      const clearControllerDesired = sinon.stub(appReconciler, 'clearControllerDesired');
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      sinon.assert.calledOnceWithExactly(clearControllerDesired, 'TestApp');
      sinon.assert.callOrder(clearControllerDesired, enqueueComponent);
    });

    // Its decider re-asserts only on a transition, so a live verdict withdrawn here
    // would hold the component at awaitingController and the restart would never land.
    it('keeps the decider verdict of a running component it bounces', async () => {
      verificationHelperStub.resolves(true);
      const clearControllerDesired = sinon.stub(appReconciler, 'clearControllerDesired');
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.notCalled(clearControllerDesired);
      sinon.assert.calledOnceWithExactly(requestRestart, 'TestApp');
    });

    it('restarts every component of a composed app through the reconciler', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));

      const req = { inputs: { appname: 'ComposedApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledWithExactly(requestRestart, 'Component1_ComposedApp');
      sinon.assert.calledWithExactly(requestRestart, 'Component2_ComposedApp');
      sinon.assert.calledTwice(enqueueComponent);
    });

    it('a whole-app restart of a co-located app covers every local identity', async () => {
      verificationHelperStub.resolves(true);
      const held = await colocatedApp('coloapp', ['s1', 's2']);
      const install = installedHolds(held);
      // The two identities are real: pinned placement derived from the assignment
      // map, matched against this node's socket address by flux-spec.
      const deployments = await deploymentProvider.buildDeployments(install);
      expect(deployments.map((d) => d.replica)).to.deep.equal(['s1', 's2']);

      const req = { inputs: { appname: 'coloapp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      sinon.assert.calledWithExactly(requestRestart, 'web_coloapp_s1');
      sinon.assert.calledWithExactly(requestRestart, 'web_coloapp_s2');
    });

    it('a replica-scoped restart (?replica=) targets exactly that identity, sibling untouched', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await colocatedApp('coloapp', ['s1', 's2']));

      const req = { inputs: { appname: 'coloapp', replica: 's2' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      expect(result.data).to.include('Replica s2');
      sinon.assert.calledOnceWithExactly(requestRestart, 'web_coloapp_s2');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'web_coloapp_s2', false);
    });

    it('a replica-scoped restart of an absent replica errors instead of touching anything', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await colocatedApp('coloapp', ['s1']));

      const req = { inputs: { appname: 'coloapp', replica: 's9' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('Replica s9 of coloapp is not deployed');
      sinon.assert.notCalled(requestRestart);
    });

    it('should return unauthorized if user not authorized', async () => {
      verificationHelperStub.resolves(false);

      const req = {
        inputs: { appname: 'TestApp' },
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appRestart(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.code).to.equal(401);
    });

    it('restarts only the named component, by the identifier it states', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2'], { identity: 'a1b2c3d4e5f6' }));

      const req = { inputs: { appname: 'Component1_ComposedApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component1_a1b2c3d4e5f6', false);
      sinon.assert.calledOnceWithExactly(requestRestart, 'Component1_a1b2c3d4e5f6');
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'Component1_a1b2c3d4e5f6');
    });

    // An activeStandby component restart now routes through the reconciler like any
    // other: the lock is lifted and a reconcile enqueued; the reconciler's election
    // gate decides whether it actually runs (no caller-side skip, no docker call).
    it('routes an activeStandby component restart through the reconciler (no caller-side skip)', async () => {
      verificationHelperStub.resolves(true);
      const held = await activeStandbyApp('composedapp', 'gcomp');
      const install = installedHolds(held);
      const dockerStop = sinon.stub(dockerService, 'appDockerStop');
      // Really active/standby, by the real component's own reading of the spec —
      // otherwise this test proves nothing about the branch it names.
      const [deployment] = await deploymentProvider.buildDeployments(install);
      expect(deployment.getComponent('gcomp').hasActiveStandbySyncthing()).to.equal(true);

      const req = { inputs: { appname: 'gcomp_composedapp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appRestart(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'gcomp_composedapp', false);
      sinon.assert.calledOnceWithExactly(requestRestart, 'gcomp_composedapp');
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'gcomp_composedapp');
      sinon.assert.notCalled(dockerStop);
    });
  });

  describe('appKill tests', () => {
    let enqueueComponent;
    let setOperatorStopped;
    beforeEach(() => {
      enqueueComponent = stubApplyIntent();
      setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
    });

    it('sets the durable force-stop lock and enqueues (no direct docker kill)', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('TestApp', ['Component']));

      const req = { inputs: { appname: 'Component_TestApp' } };
      const res = { json: sinon.fake((param) => param) };
      await appController.appKill(req, res);

      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'Component_TestApp', true, { force: true });
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'Component_TestApp');
      sinon.assert.callOrder(setOperatorStopped, enqueueComponent);
    });

    it('should kill app and return success message', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await flatApp('TestApp'));

      const req = { inputs: { appname: 'TestApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledOnceWithExactly(setOperatorStopped, 'TestApp', true, { force: true });
      sinon.assert.calledOnceWithExactly(enqueueComponent, 'TestApp');
    });

    it('force-stops every component for a version 4+ app', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));

      const req = { inputs: { appname: 'ComposedApp' } };
      const res = { json: sinon.fake((param) => param) };

      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('success');
      sinon.assert.calledWithExactly(setOperatorStopped, 'Component1_ComposedApp', true, { force: true });
      sinon.assert.calledWithExactly(setOperatorStopped, 'Component2_ComposedApp', true, { force: true });
      sinon.assert.calledTwice(enqueueComponent);
    });

    it('should return error if app not found', async () => {
      verificationHelperStub.resolves(true);
      installedHolds(null);

      const req = {
        inputs: { appname: 'NonExistentApp' },
      };
      const res = {
        json: sinon.fake((param) => param),
      };

      await appController.appKill(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('Application not found');
      sinon.assert.notCalled(enqueueComponent);
    });
  });

  describe('the order a composed app moves in, and what the operator is told', () => {
    let setOperatorStopped;
    let enqueued;
    let published;

    beforeEach(() => {
      enqueued = stubApplyIntent();
      setOperatorStopped = sinon.stub(appsRuntimeState, 'setOperatorStopped').resolves();
      sinon.stub(appsRuntimeState, 'requestRestart').resolves();
      sinon.stub(appReconciler, 'clearControllerDesired');
      published = sinon.stub(fluxEventBus, 'publish');
      verificationHelperStub.resolves(true);
    });

    const reqFor = (appname) => ({ inputs: { appname } });
    const res = () => ({ json: sinon.fake((param) => param) });
    // Pinned by INDEX, never by calledWith: calledWith holds whichever way round
    // the components are addressed, so an order assertion written that way stays
    // green under its own title while the order is wrong.
    const orderOf = (stub) => stub.getCalls().map((c) => c.args[0]);

    it('takes a composed app down in the reverse of the order it comes up', async () => {
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));
      containersAre({ running: false });

      await appController.appStop(reqFor('ComposedApp'), res());

      // The database stops after the server it serves, not before it.
      expect(orderOf(enqueued)).to.deep.equal(['Component2_ComposedApp', 'Component1_ComposedApp']);
      expect(orderOf(setOperatorStopped)).to.deep.equal(['Component2_ComposedApp', 'Component1_ComposedApp']);
    });

    it('kills in the same reverse order', async () => {
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));
      containersAre({ running: false });

      await appController.appKill(reqFor('ComposedApp'), res());

      expect(orderOf(enqueued)).to.deep.equal(['Component2_ComposedApp', 'Component1_ComposedApp']);
    });

    // The control. A blanket reverse would satisfy both cases above while
    // inverting startup, so the forward direction is pinned too.
    it('brings it back up in compose order', async () => {
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));

      await appController.appStart(reqFor('ComposedApp'), res());

      expect(orderOf(enqueued)).to.deep.equal(['Component1_ComposedApp', 'Component2_ComposedApp']);
    });

    it('restarts in compose order too', async () => {
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));

      await appController.appRestart(reqFor('ComposedApp'), res());

      expect(orderOf(enqueued)).to.deep.equal(['Component1_ComposedApp', 'Component2_ComposedApp']);
    });

    it('does not reorder the caller\'s id array, which it goes on to probe', async () => {
      installedHolds(await composedApp('ComposedApp', ['Component1', 'Component2']));
      containersAre({ running: false });
      const probed = [];
      observedStateStub.callsFake(async (id) => {
        probed.push(id);
        return { reachable: true, exists: true, running: false };
      });

      await appController.appStop(reqFor('ComposedApp'), res());

      // Reversed on a copy: the probe still walks the resolved order.
      expect(probed).to.deep.equal(['Component1_ComposedApp', 'Component2_ComposedApp']);
    });

    describe('app:operatorIntent', () => {
      const intentsOf = () => published.getCalls()
        .filter((c) => c.args[0] === 'app:operatorIntent')
        .map((c) => c.args[1]);

      it('announces a stop, carrying the force mode and the bare identifier', async () => {
        installedHolds(await flatApp('TestApp'));
        containersAre({ running: false });

        await appController.appKill(reqFor('TestApp'), res());

        expect(intentsOf()).to.deep.equal([{
          // The bare form the reconciler publishes reconciler:actuated under -
          // an event carrying a different spelling of the same component cannot
          // be ordered against them, which is the only thing this is for.
          identifier: 'TestApp', stopped: true, force: true, restartRequested: false, awaitsElection: false,
        }]);
      });

      it('announces a start, and a restart as a start that asked for one', async () => {
        installedHolds(await flatApp('TestApp'));

        await appController.appStart(reqFor('TestApp'), res());
        await appController.appRestart(reqFor('TestApp'), res());

        expect(intentsOf()).to.deep.equal([
          { identifier: 'TestApp', stopped: false, force: false, restartRequested: false, awaitsElection: false },
          { identifier: 'TestApp', stopped: false, force: false, restartRequested: true, awaitsElection: false },
        ]);
      });

      it('is published AFTER the write, so it cannot claim an intent that did not persist', async () => {
        installedHolds(await flatApp('TestApp'));
        containersAre({ running: false });

        await appController.appStop(reqFor('TestApp'), res());

        sinon.assert.callOrder(setOperatorStopped, published);
      });
    });

    describe('accepted, not applied', () => {
      it('does not report a stop that has not happened', async () => {
        installedHolds(await flatApp('TestApp'));
        containersAre({ running: true }); // the reconciler has not got to it

        const response = res();
        await appController.appStop(reqFor('TestApp'), response);

        expect(response.json.firstCall.args[0].data)
          .to.contain('will be stopped: the reconciler has not stopped it yet');
      });

      it('names an election as the reason a start did not run it, not a failure', async () => {
        installedHolds(await flatApp('TestApp'));
        containersAre({ running: false });
        sinon.stub(appReconciler, 'desiredRunState').resolves({ desired: null, reason: 'awaitingController' });

        const response = res();
        await appController.appStart(reqFor('TestApp'), response);

        expect(response.json.firstCall.args[0].data)
          .to.contain('will be started: waiting for the election');
      });

      // This tree's reconciler answers eight reasons development's map never
      // carried, and each is a settled state that "not yet" misdescribes.
      it('names this tree\'s own reasons rather than falling back', async () => {
        installedHolds(await flatApp('TestApp'));
        containersAre({ running: false });
        const desired = sinon.stub(appReconciler, 'desiredRunState');

        const cases = {
          condemned: 'it is being removed from this node',
          operationHold: 'an operation on this app is holding it',
          shutdownPipeline: 'this node is going down',
          boundToDependencyDown: 'the component it is bound to is not running',
          awaitingAppDependency: 'waiting for an app it depends on',
        };
        for (const [reason, phrase] of Object.entries(cases)) {
          desired.resolves({ desired: false, reason });
          const response = res();
          // eslint-disable-next-line no-await-in-loop
          await appController.appStart(reqFor('TestApp'), response);
          expect(response.json.firstCall.args[0].data, reason).to.contain(phrase);
        }
      });

      it('reports a stop that did happen plainly', async () => {
        installedHolds(await flatApp('TestApp'));
        containersAre({ running: false });

        const response = res();
        await appController.appStop(reqFor('TestApp'), response);

        expect(response.json.firstCall.args[0].data).to.equal('Application TestApp stopped');
      });
    });
  });

  describe('pause and unpause are retired', () => {
    // The reason they are gone is docker's: a paused container still reports as
    // running, so the reconciler and the load balancer keep routing to it while
    // nothing in FluxOS can see it is frozen. An ERROR, not a success - a caller
    // must not be told the container stopped when it has not.
    ['appPause', 'appUnpause'].forEach((verb) => {
      it(`${verb} answers 410 and names the supported verb instead`, async () => {
        verificationHelperStub.resolves(true);
        const res = { json: sinon.fake((param) => param) };

        await appController[verb]({ inputs: { appname: 'TestApp' } }, res);

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('error');
        expect(result.data.code).to.equal(410);
        expect(result.data.name).to.equal('Deprecated');
        expect(result.data.message).to.contain('appstop');
      });

      it(`${verb} refuses a caller the privilege refuses, before saying anything else`, async () => {
        verificationHelperStub.resolves(false);
        const res = { json: sinon.fake((param) => param) };

        await appController[verb]({ inputs: { appname: 'TestApp' } }, res);

        expect(res.json.firstCall.args[0].data.message).to.contain('Unauthorized');
      });

      // The route parses appname (lib/routeInputs): a value that is not text, an
      // array from ?appname=a&appname=b among them, never reaches the handler.
      it(`${verb} is routed with appname optional text`, () => {
        const route = routeTable.find((entry) => entry.handler === `appManagement/appController#${verb}`);
        expect(route.inputs).to.deep.equal({ appname: 'string?' });
      });
    });

    it('drives no container, and asks docker for nothing', async () => {
      verificationHelperStub.resolves(true);
      const res = { json: sinon.fake((param) => param) };

      await appController.appPause({ inputs: { appname: 'TestApp' } }, res);
      await appController.appUnpause({ inputs: { appname: 'TestApp' } }, res);

      // The old handlers called dockerService.appDockerPause/Unpause, which this
      // tree retired with the rest of pause - so they threw on every request and
      // the global path answered SUCCESS after broadcasting to every host.
      expect(dockerService.appDockerPause).to.equal(undefined);
      expect(dockerService.appDockerUnpause).to.equal(undefined);
    });
  });

  // Who may start and stop an app is told, per component on this node, whether it
  // runs, whether the reconciler means it to, and why not.
  describe('componentStates', () => {
    const res = () => ({ json: sinon.fake((param) => param) });

    it('answers each component\'s state, whether it is meant to run, and why not', async () => {
      verificationHelperStub.resolves(true);
      sinon.stub(deploymentProvider, 'resolveRequestTargets').resolves({ ids: ['web_ab12', 'db_ab12'] });
      observedStateStub.withArgs('web_ab12').resolves({ reachable: true, exists: true, running: true });
      observedStateStub.withArgs('db_ab12').resolves({ reachable: false });
      const desired = sinon.stub(appReconciler, 'desiredRunState');
      desired.withArgs('web_ab12').resolves({ desired: true, reason: 'running' });
      desired.withArgs('db_ab12').resolves({ desired: false, reason: 'operatorStopped' });

      const result = await appController.componentStates({ inputs: { appname: 'myapp' }, headers: {} }, res());

      expect(result.data).to.deep.equal([
        { component: 'web_ab12', running: true, desired: true, reason: 'running' },
        { component: 'db_ab12', running: null, desired: false, reason: 'operatorStopped' },
      ]);
    });

    it('answers only the app\'s owner or the Flux team', async () => {
      verificationHelperStub.resolves(false);
      const targets = sinon.stub(deploymentProvider, 'resolveRequestTargets');

      const result = await appController.componentStates({ inputs: { appname: 'web_myapp' }, headers: { zelidauth: 'auth' } }, res());

      expect(result.data.code).to.equal(401);
      sinon.assert.calledWith(verificationHelperStub, sinon.match.any, 'auth', { appName: 'myapp' });
      sinon.assert.notCalled(targets);
    });
  });

  describe('stopAllNonFluxRunningApps tests', () => {
    it('should stop all non-Flux apps', async () => {
      const nonFluxApps = [
        { Id: 'container1', Names: ['/testapp1'] },
        { Id: 'container2', Names: ['/testapp2'] },
      ];
      const fluxApps = [
        { Id: 'container3', Names: ['/fluxapp1'] },
      ];

      sinon.stub(dockerService, 'dockerListContainers').resolves([...nonFluxApps, ...fluxApps]);
      const stopStub = sinon.stub(dockerService, 'appDockerStop').resolves();
      const clock = sinon.useFakeTimers();

      // Start the function (it will call itself recursively)
      appController.stopAllNonFluxRunningApps();

      // Wait for first iteration to complete
      await clock.tickAsync(100);

      // Verify only non-Flux apps were stopped
      sinon.assert.calledTwice(stopStub);
      sinon.assert.calledWith(stopStub.firstCall, 'container1');
      sinon.assert.calledWith(stopStub.secondCall, 'container2');

      clock.restore();
    });
  });
});
