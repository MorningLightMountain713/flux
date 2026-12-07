'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { Checkpoint } = require('../../ZelBack/src/services/utils/fluxEventBus');
const routeTable = require('../../ZelBack/src/routeTableV1');
const portClaims = require('../../ZelBack/src/services/appNetwork/portClaims');
const spawnerControl = require('../../ZelBack/src/services/utils/spawnerControl');
// Real registry singleton - un-stubbed in proxyquire, so the installer and the test share it.
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const { asConfig } = require('./fixtures/config');
const {
  loadSpecLibrary, v9Spec, sealedV9Spec, registeredSpec, assertAnswers,
} = require('./fixtures/fluxSpec');
const { InstallStatus } = require('../../ZelBack/src/services/appLifecycle/installStatus');
const admissionControl = require('../../ZelBack/src/services/utils/admissionControl');

// The spec library is real here, not stubbed — see tests/unit/fixtures/fluxSpec.js
// for why. The installer receives an RegisteredSpec and works through a
// DeploymentSpec built from it, so both are the real classes. What stays stubbed
// is I/O and FluxOS policy: docker, mongo, the daemon RPCs, the reconciler.
let flux;

// Where DeploymentSpec roots each container's host dir. Only path derivation reads
// it and nothing here touches the filesystem, so no directory has to exist.
const APPS_FOLDER = '/dat/var/lib/fluxos/flux-apps';

describe('appInstaller tests', () => {
  let appInstaller;
  let verificationHelperStub;
  let messageHelperStub;
  let logStub;
  let configStub;
  let hwRequirementsStub;
  let fluxosTrialStub;

  // Real objects, built once — the first fromSubmission compiles the ajv schemas.
  let testappRegistered; // cleartext v9, name 'testapp'
  let newappSpec; // the cleartext v9 spec behind newappRegistered
  let newappRegistered; // cleartext v9, name 'newapp', hash 'hash1'
  let arcaneRegistered; // node-sealed v9 over the same app — genuinely Arcane-only

  before(async function loadLibrary() {
    this.timeout(60_000);
    flux = await loadSpecLibrary();
    testappRegistered = await registeredSpec(await v9Spec({ name: 'testapp' }), { hash: 'hash0' });
    newappSpec = await v9Spec({ name: 'newapp' });
    newappRegistered = await registeredSpec(newappSpec, { hash: 'hash1' });
    // NOT a stubbed requiresArcane(): an encrypted spec IS Arcane-only, and
    // RegisteredSpec freezes itself, so the real answer is the only one on offer.
    arcaneRegistered = await registeredSpec(await sealedV9Spec({ name: 'newapp' }), { hash: 'hash1' });
  });

  beforeEach(() => {
    // Config stub
    configStub = {
      database: {
        daemon: {
          collections: {
            scannedHeight: 'scannedHeight',
            appsHashes: 'appsHashes',
          },
          database: 'daemon',
        },
        appslocal: {
          collections: {
            appsInformation: 'localAppsInformation',
          },
          database: 'localapps',
        },
        appsglobal: {
          collections: {
            appsMessages: 'appsMessages',
            appsInformation: 'globalAppsInformation',
            appsTemporaryMessages: 'appsTemporaryMessages',
            appsInstallingLocations: 'appsInstallingLocations',
            appsInstallingErrorsLocations: 'appsInstallingErrorsLocations',
          },
          database: 'globalapps',
        },
      },
      fluxapps: {
        latestAppSpecification: 1,
        ownerAppAllowance: 100,
        temporaryAppAllowance: 200,
        maxImageSize: 10_000_000_000,
      },
    };

    // Stubs
    verificationHelperStub = {
      verifyPrivilege: sinon.stub(),
    };

    messageHelperStub = {
      createDataMessage: sinon.stub(),
      // the message the real messageHelper builds
      createErrorMessage: sinon.stub().callsFake((message, name, code) => ({ status: 'error', data: { code, name, message: message || 'Unknown error' } })),
      createSuccessMessage: sinon.stub(),
      createWarningMessage: sinon.stub(),
      errUnauthorizedMessage: sinon.stub(),
      writeStatus: sinon.stub(),
    };

    hwRequirementsStub = {
      systemArchitecture: sinon.stub().resolves('amd64'),
      checkPlacement: sinon.stub().resolves(),
      checkNodeResources: sinon.stub().resolves(),
      // The admission gate reads capacity and decides for itself, so it can tell
      // "does not fit" from "does not fit only because a session is holding it".
      nodeCapacity: sinon.stub().resolves({ availableSpace: 500, availableCpu: 100, availableRam: 30_000 }),
      capacityShortfall: sinon.stub().returns(null),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    // Proxy require
    fluxosTrialStub = { settled: sinon.stub().resolves() };
    appInstaller = proxyquire('../../ZelBack/src/services/appLifecycle/appInstaller', {
      '../utils/fluxosTrial': fluxosTrialStub,
      '../appMonitoring/appReconciler': { awaitConvergence: sinon.stub().resolves({ converged: true, failed: [] }) },
      config: asConfig(configStub),
      '../verificationHelper': verificationHelperStub,
      '../messageHelper': messageHelperStub,
      '../fluxNetworkHelper': {
        getNumberOfPeers: sinon.stub().returns(15),
        isFirewallActive: sinon.stub().resolves(false),
        allowPort: sinon.stub().resolves({ status: true }),
        getLocalSocketAddress: sinon.stub().resolves('192.168.1.1:16127'),
      },
      // Stubbed HERE because proxyquire does not recurse: the install path ensures
      // the app network through this module, and leaving it real resolves the real
      // dockerService + fluxNetworkHelper and drives the actual docker daemon.
      '../appNetwork/appDockerNetwork': { ensureAppDockerNetwork: sinon.stub().resolves('net') },
      './appUninstaller': {
        uninstallApplication: sinon.stub().resolves(),
      },
      './owedRemovals': { removalOwedFor: sinon.stub().resolves(false) },
      '../appMessaging/ownMessages': { announce: sinon.stub().resolves({}) },
      '../appSecurity/imageManager': {
        isImageBlocked: sinon.stub().resolves(false),
        verifyRepository: sinon.stub().resolves({
          verified: true,
          supportedArchitectures: ['amd64', 'arm64'],
        }),
      },
      '../pgpService': {
        decryptMessage: sinon.stub().resolves('user:token'),
      },
      '../../lib/log': logStub,
      '../appDatabase/appRecords': {
        registry: () => ({ byName: sinon.stub().resolves(null) }),
        hostedInstances: () => ({ put: sinon.stub().resolves(), byReplica: sinon.stub().resolves(null), keys: sinon.stub().resolves([]) }),
        instanceResources: () => ({ put: sinon.stub().resolves(), setNetwork: sinon.stub().resolves() }),
      },
      '../appRuntime/deploymentProvider': {
        listInstalledDeployments: sinon.stub().resolves([]),
        getInstalledDeployments: sinon.stub().resolves([]),
        resolveDeploymentIdentity: sinon.stub().resolves(null),
      },
      '../utils/fluxEventBus': {
        publish: sinon.stub(),
        checkpoint: sinon.stub().resolves(),
        Checkpoint,
      },
      '../utils/cpuBurstHelper': {
        getCpuBurstAllowance: sinon.stub().returns(0),
      },
      '../appRequirements/hwRequirements': hwRequirementsStub,
      // Stubbed for the same reason appDockerNetwork above is: proxyquire does
      // not recurse, so a collaborator left real brings its own real
      // dependencies with it. componentProvisioner is the one that matters —
      // it resolves the real dockerService (which constructs a Docker client at
      // load) and the real appVolumeService, whose createAppVolume shells
      // fallocate, mke2fs and mount as root.
      './componentProvisioner': { installComponent: sinon.stub().resolves() },
      './appNetworkLinker': {
        connectComponentToLinkedApps: sinon.stub().resolves(),
        reconnectLinkedApps: sinon.stub().resolves(),
      },
      './relationshipResolver': {
        checkAppDependencyRequirements: sinon.stub().resolves(),
      },
      './contentSlotService': { provisionContentSlots: sinon.stub().resolves() },
      // Reaches generalService's daemon RPCs and writes real files.
      '../telemetrySinkCache': { extractSink: sinon.stub().returns(null), setSink: sinon.stub() },
      // Opens a unix socket to the daemon.
      '../utils/fluxShutdowndClient': { upsertAppPlanBestEffort: sinon.stub().resolves() },
    });
  });

  afterEach(() => {
    sinon.restore();
    operationRegistry.clear();
  });

  describe('installApplicationAPI', () => {
    it('should reject unauthorized users', async () => {
      const req = {
        inputs: { appname: 'testapp' },
      };
      const res = {
        json: sinon.stub(),
      };

      verificationHelperStub.verifyPrivilege.resolves(false);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error', data: { message: 'Unauthorized' } });

      await appInstaller.installApplicationAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      // #1791 narrowed this to the app's owner, and verifyPrivilege takes the
      // zelidauth header value rather than the request - it throws on anything else.
      expect(verificationHelperStub.verifyPrivilege.calledWith(
        'appownerorfluxteam', null, { appName: 'testapp' },
      )).to.be.true;
    });

    it('is routed with appname required', () => {
      const route = routeTable.find((entry) => entry.handler === 'appLifecycle/appInstaller#installApplicationAPI');
      expect(route.inputs).to.deep.equal({ appname: 'string' });
    });

    it('should handle app not found error', async () => {
      const req = {
        inputs: { appname: 'nonexistent' },
      };
      const res = {
        json: sinon.stub(),
        setHeader: sinon.stub(),
      };

      verificationHelperStub.verifyPrivilege.resolves(true);

      messageHelperStub.createErrorMessage.returns({ status: 'error', data: { message: 'Application Specifications of nonexistent not found' } });

      await appInstaller.installApplicationAPI(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(logStub.error.called).to.be.true;
    });
  });

  describe('testInstallApplicationAPI (tests nothing)', () => {
    // How the frontend reads the reply, so the assertions below are the real
    // contract rather than a guess at one: it fails the test on a non-success
    // status, then parses `data` as concatenated JSON and scans each message.
    const FRONTEND_ERROR_PATTERN = /ERROR|FAILED|FATAL|Exception|CRASH|ABORT|terminated|exit code [1-9]/i;
    const FRONTEND_WARNING_PATTERN = /WARNING|WARN|deprecated/i;

    function callEndpoint() {
      const req = { params: { appname: 'testapp' }, query: {} };
      const res = { status: sinon.stub().returnsThis(), json: sinon.stub() };
      messageHelperStub.createDataMessage.callsFake((data) => ({ status: 'success', data }));

      return { req, res, done: appInstaller.testInstallApplicationAPI(req, res) };
    }

    function parseNotice(res) {
      const raw = res.json.firstCall.args[0].data;

      return JSON.parse(`[${raw.replace(/}{/g, '},{')}]`);
    }

    it('answers 200 and success, because payment is gated on it', async () => {
      // A new app reaches the payment step only when this call resolves with a
      // non-error body, so anything else leaves it registerable and unpayable.
      const { res, done } = callEndpoint();
      await done;

      expect(res.status.calledWith(200)).to.be.true;
      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('says nothing was installed, and names what replaced it', async () => {
      const { res, done } = callEndpoint();
      await done;

      const messages = parseNotice(res).map((line) => line.message).join(' ');
      expect(messages).to.include('no longer installs your app');
      expect(messages).to.include('Nothing was installed');
      expect(messages).to.include('/apps/imagepreflight');
      expect(messages).to.include('/apps/playground');
      // Says WHY, so the reason the old answer was worthless travels with it.
      expect(messages).to.include('0.2 CPU and 300MB');
    });

    it('words the notice so the frontend does not read it as a failure', async () => {
      // The frontend scans the text it renders, not just the status field, so
      // describing the withdrawal with a word like "deprecated" or "failed"
      // would gate payment shut - the exact regression this endpoint prevents.
      const { res, done } = callEndpoint();
      await done;

      for (const line of parseNotice(res)) {
        expect(line.status).to.be.oneOf(['info', 'success']);
        expect(FRONTEND_ERROR_PATTERN.test(line.message), `error pattern in: ${line.message}`).to.be.false;
        expect(FRONTEND_WARNING_PATTERN.test(line.message), `warning pattern in: ${line.message}`).to.be.false;
      }
    });

    it('does not consult privilege - the reply is a constant', async () => {
      const { res, done } = callEndpoint();
      await done;

      expect(verificationHelperStub.verifyPrivilege.called).to.be.false;
      expect(res.status.calledWith(200)).to.be.true;
    });
  });

  describe('installApplication tests', () => {
    afterEach(() => {
      operationRegistry.clear();
    });

    // While FluxOS's own version is on trial, an install waits: a restore of the
    // trial's snapshot must find no container it does not know.
    it('attempts nothing until the FluxOS trial has ended', async () => {
      let endTrial;
      fluxosTrialStub.settled.returns(new Promise((resolve) => { endTrial = resolve; }));
      operationRegistry.submit('testapp', 'remove', () => new Promise(() => {}), { target: 'testapp' });

      let settled = false;
      const install = appInstaller.installApplication(testappRegistered).then((result) => { settled = true; return result; });
      await new Promise(setImmediate);
      expect(settled, 'the install answered during the trial').to.equal(false);
      sinon.assert.notCalled(logStub.warn);

      endTrial();
      expect((await install).status).to.equal(appInstaller.InstallStatus.DEFERRED);
    });

    // An install arriving while a removal of its app is pending or running is refused.
    it('defers while a removal of the app is in progress', async () => {
      operationRegistry.submit('testapp', 'remove', () => new Promise(() => {}), { target: 'testapp' });

      const result = await appInstaller.installApplication(testappRegistered);

      expect(logStub.warn.called).to.be.true;
      expect(result.status).to.equal(appInstaller.InstallStatus.DEFERRED);
      expect(result.reason).to.include('removal');
    });

    // A caller going through apps in turn asks not to wait, and asks again next round.
    it('defers, without waiting, while another operation holds the app when the caller asks not to wait', async () => {
      const token = operationRegistry.acquire('testapp', 'backup', 'test');

      const result = await appInstaller.installApplication(testappRegistered, { wait: false });

      expect(result.status).to.equal(appInstaller.InstallStatus.DEFERRED);
      expect(result.reason).to.include('backup');
      expect(operationRegistry.get('testapp').type, 'the backup still holds the app').to.equal('backup');
      operationRegistry.release('testapp', token);
    });
  });

  describe('post-install broadcast + converge-wait', () => {
    function loadFresh(opts = {}) {
      const {
        converge = { converged: true, failed: [] },
        // a removal of the app arrives while its component is being created
        stoppedForRemoval = false,
        // teardownOwed: a boolean, or an array consumed per call (interlock first, then the
        // catch / converge-rollback) so a test can pass the entry gate yet trip a later check.
        teardownOwed = false,
        installComponentError = null,
        checkAppDependencyRequirements = sinon.stub().resolves(),
        connectComponentToLinkedApps = sinon.stub().resolves(),
        policyReady = true,
        alreadyInstalled = false,
        globalAppInfo = null,
        convergeError = null,
        enterpriseOwner = false,
        burstEnabled = false,
      } = opts;

      const onInstallComplete = sinon.stub().resolves();
      const fluxEventBusPublish = sinon.stub();
      const checkpoint = sinon.stub().resolves();
      const appReconcilerAwaitConvergence = convergeError
        ? sinon.stub().rejects(convergeError)
        : sinon.stub().resolves(converge);
      const uninstallApplication = sinon.stub().resolves();
      const broadcastMessageToAll = sinon.stub().resolves();
      const storeAppInstallingErrorMessage = sinon.stub().resolves();
      const installComponent = sinon.stub().callsFake(async () => {
        if (stoppedForRemoval) operationRegistry.preempt(newappRegistered.name, 'removal');
        if (installComponentError) throw installComponentError;
      });
      const provisionContentSlots = sinon.stub().resolves();
      const teardownOwedFor = sinon.stub();
      if (Array.isArray(teardownOwed)) {
        teardownOwed.forEach((v, i) => teardownOwedFor.onCall(i).resolves(v));
        teardownOwedFor.resolves(teardownOwed[teardownOwed.length - 1] || false);
      } else {
        teardownOwedFor.resolves(teardownOwed);
      }
      // The REAL DeploymentSpec the real deploymentProvider would build for this
      // app on this node — one 'web' component, identifier web_newapp. Everything
      // the installer reads off a deployment (resourceTotals, reservableHostDiskGb,
      // allImages, componentEntries, networkName, linkedApps, telemetry) is the
      // class's own answer, and the unstubbed consumers that read it here —
      // admissionControl.reserve, shutdownPlan.appRequiresDaemonShutdown,
      // telemetrySinkCache.extractSink — run against it for real.
      const deployment = flux.DeploymentSpec.fromSpec(newappSpec, APPS_FOLDER, { replica: null });
      const buildDeployment = sinon.stub().resolves(deployment);
      const planDeployment = sinon.stub().resolves(deployment);
      // The keys the install derives from the app's applied history, each unlike its name.
      const componentKeys = new Map([['web', `c${'k'.repeat(52)}`]]);
      // and the names each component held before, by key.
      const formerNames = new Map([[`c${'k'.repeat(52)}`, ['site']]]);
      const namingForVersion = sinon.stub().resolves({ componentKeys, formerNames });
      const resolveDeploymentIdentity = sinon.stub().resolves(null);
      // The version the app was registered with, as its registration message states it.
      const registrationVersionOf = sinon.stub().resolves(8);
      const isImageBlocked = sinon.stub().resolves(false);
      // The two records the install puts before it creates anything: the
      // read-back is the real record class over the spec being installed.
      const installedStub = {
        put: sinon.stub().resolves(),
        byReplica: sinon.stub().resolves(new flux.HostedInstance({ record: newappRegistered, replica: null, componentKeys })),
        keys: sinon.stub().resolves(alreadyInstalled ? [{ name: 'newapp', replica: null }] : []),
      };
      const instanceResourcesStub = { put: sinon.stub().resolves(), setNetwork: sinon.stub().resolves() };
      const ensureAppDockerNetwork = sinon.stub().resolves('net');

      const appInstallerFresh = proxyquire.noCallThru().load('../../ZelBack/src/services/appLifecycle/appInstaller', {
        config: asConfig(configStub),
        '../verificationHelper': verificationHelperStub,
        '../messageHelper': messageHelperStub,
        '../fluxNetworkHelper': {
          getLocalSocketAddress: sinon.stub().resolves('192.168.1.1:16127'),
          getNumberOfPeers: sinon.stub().returns(15),
          isFirewallActive: sinon.stub().resolves(false),
          allowPort: sinon.stub().resolves({ status: true }),
        },
        '../appNetwork/appDockerNetwork': { ensureAppDockerNetwork },
        './appUninstaller': { uninstallApplication },
        './owedRemovals': { removalOwedFor: teardownOwedFor },
        './componentProvisioner': { installComponent },
        '../utils/globalState': {
          runningAppsCache: new Set(), isArcane: sinon.stub().returns(false),
        },
        '../utils/capabilities': { isUp: (name) => name === 'policyCurrent' && policyReady },
        // appNetworkLinker.reconnectLinkedApps runs on the success path (the call kept during
        // the rebase); without this stub the install throws before reaching the broadcast.
        './appNetworkLinker': {
          reconnectLinkedApps: sinon.stub().resolves(),
          connectComponentToLinkedApps,
        },
        './relationshipResolver': {
          checkAppDependencyRequirements,
        },
        // Records the error here (storeAppInstallingErrorMessage), then sends it (broadcastMessageToAll).
        '../appMessaging/ownMessages': {
          announce: async (data, options) => {
            await storeAppInstallingErrorMessage(data);
            await broadcastMessageToAll(data, options);
            return { data };
          },
        },
        '../appSecurity/imageManager': { isImageBlocked, verifyRepository: sinon.stub().resolves({ verified: true, supportedArchitectures: ['amd64'] }) },
        '../pgpService': { decryptMessage: sinon.stub().resolves('user:token') },
        '../../lib/log': logStub,
        '../appDatabase/appRecords': {
          registry: () => ({ byName: sinon.stub().resolves(globalAppInfo) }),
          hostedInstances: () => installedStub,
          instanceResources: () => instanceResourcesStub,
        },
        '../appRuntime/deploymentProvider': {
          listInstalledDeployments: sinon.stub().resolves([]),
          getInstalledDeployments: sinon.stub().resolves([]),
          getInstalledDeployment: sinon.stub().resolves(deployment),
          buildDeployment,
          planDeployment,
          resolveDeploymentIdentity,
        },
        '../appDecisions/appHistory': { registrationVersionOf },
        './componentKeyMap': { namingForVersion },
        './contentSlotService': { provisionContentSlots },
        '../utils/fluxEventBus': { publish: fluxEventBusPublish, checkpoint, Checkpoint },
        '../appMonitoring/appReconciler': { awaitConvergence: appReconcilerAwaitConvergence },
        '../utils/cpuBurstHelper': { isEnterpriseOwner: sinon.stub().returns(enterpriseOwner), isCpuBurstEnabled: sinon.stub().returns(burstEnabled) },
        '../appRequirements/hwRequirements': hwRequirementsStub,
      });

      appInstallerFresh.setOnInstallComplete(onInstallComplete);
      return {
        installer: appInstallerFresh,
        deployment,
        onInstallComplete,
        fluxEventBusPublish,
        checkpoint,
        appReconcilerAwaitConvergence,
        uninstallApplication,
        broadcastMessageToAll,
        storeAppInstallingErrorMessage,
        installComponent,
        provisionContentSlots,
        teardownOwedFor,
        buildDeployment,
        planDeployment,
        namingForVersion,
        componentKeys,
        formerNames,
        registrationVersionOf,
        resolveDeploymentIdentity,
        isImageBlocked,
        installedStub,
        instanceResourcesStub,
        ensureAppDockerNetwork,
        checkAppDependencyRequirements,
        connectComponentToLinkedApps,
      };
    }

    // Every test below installs `newappRegistered` — a real RegisteredSpec over a
    // real cleartext FluxAppSpecV9. Its name, owner, hash, placement, requiresArcane()
    // and serialize() are the classes' own, so nothing here can be written to a shape
    // the real object does not have.

    it('rejects an Arcane-requiring app on a non-Arcane node before any provisioning', async () => {
      const { installer, installComponent } = loadFresh({ converge: { converged: true, failed: [] } });

      // A node-sealed spec, not a stubbed predicate: encrypted IS Arcane-only.
      const result = await installer.installApplication(arcaneRegistered, {});

      expect(result.status).to.equal(installer.InstallStatus.REJECTED);
      expect(result.reason).to.include('ArcaneOS');
      expect(installComponent.called, 'nothing may be provisioned').to.be.false;
    });

    it('runs onInstallComplete/app:installed and hands off to the reconciler on a successful install', async () => {
      const {
        installer, onInstallComplete, fluxEventBusPublish, appReconcilerAwaitConvergence,
      } = loadFresh({ converge: { converged: true, failed: [] } });

      const result = await installer.installApplication(newappRegistered, {});

      expect(result.status, 'install succeeded').to.equal(appInstaller.InstallStatus.INSTALLED);
      expect(onInstallComplete.calledOnce, 'post-install broadcast fired').to.be.true;
      expect(fluxEventBusPublish.calledWith('app:installed'), 'app:installed event published').to.be.true;
      expect(appReconcilerAwaitConvergence.calledOnce, 'install handed off + awaited reconciler convergence').to.be.true;
    });

    // The broadcast is a whole announcement cycle: run while the install still held
    // its ports or its app, a slow cycle would hold up another install's ports.
    it('runs the post-install broadcast once the app is running and the install has let go of its ports and its app', async () => {
      const {
        installer, onInstallComplete, appReconcilerAwaitConvergence,
      } = loadFresh({ converge: { converged: true, failed: [] } });
      let seen = null;
      onInstallComplete.callsFake(async () => {
        seen = {
          claimed: portClaims.claimedPorts(),
          held: operationRegistry.isHeld(newappRegistered.name),
          converged: appReconcilerAwaitConvergence.called,
        };
      });

      await installer.installApplication(newappRegistered, {});

      expect(seen).to.deep.equal({ claimed: [], held: false, converged: true });
    });

    describe('CPU burst', () => {
      it('an enterprise owner\'s components are created burst-eligible while burst is switched on', async () => {
        const { installer, installComponent } = loadFresh({ enterpriseOwner: true, burstEnabled: true });
        const result = await installer.installApplication(newappRegistered, {});
        expect(result.status).to.equal(appInstaller.InstallStatus.INSTALLED);
        expect(installComponent.firstCall.args[1].burstEligible).to.equal(true);
      });

      it('no component is burst-eligible while burst is switched off, or for another owner', async () => {
        for (const opts of [{ enterpriseOwner: true, burstEnabled: false }, { enterpriseOwner: false, burstEnabled: true }]) {
          const { installer, installComponent } = loadFresh(opts);
          // eslint-disable-next-line no-await-in-loop
          const result = await installer.installApplication(newappRegistered, {});
          expect(result.status, JSON.stringify(opts)).to.equal(appInstaller.InstallStatus.INSTALLED);
          expect(installComponent.firstCall.args[1].burstEligible, JSON.stringify(opts)).to.equal(false);
        }
      });
    });

    // A waiter on the bus learns what every attempt did: an install says app:installed,
    // and every other outcome says which one it was, by the node's own status value.
    it('passes install:afterAdmission, then install:beforeContainers with its record put and before any component, by app name', async () => {
      const {
        installer, checkpoint, installComponent, installedStub,
      } = loadFresh();

      await installer.installApplication(newappRegistered, {});

      const names = checkpoint.getCalls().map((call) => call.args);
      expect(names).to.deep.equal([
        [Checkpoint.INSTALL_AFTER_ADMISSION, 'newapp'], [Checkpoint.INSTALL_BEFORE_CONTAINERS, 'newapp'],
      ]);
      sinon.assert.callOrder(installedStub.put, checkpoint.withArgs(Checkpoint.INSTALL_BEFORE_CONTAINERS), installComponent);
    });

    it('stores and tells the network the first 1000 characters of an install error', async () => {
      const { installer, broadcastMessageToAll, storeAppInstallingErrorMessage } = loadFresh({ installComponentError: new Error('e'.repeat(5000)) });

      await installer.installApplication(newappRegistered, {});

      const [sent] = broadcastMessageToAll.getCalls().map((c) => c.args[0]).filter((m) => m.type === 'fluxappinstallingerror');
      expect(sent, 'no install error was told').to.exist;
      expect(sent.error).to.have.lengthOf(1000);
      sinon.assert.calledOnceWithMatch(storeAppInstallingErrorMessage, { error: sent.error });
    });

    describe('its claim on the app\'s host ports', () => {
      afterEach(() => {
        expect(portClaims.claimedPorts(), 'an install left its ports claimed').to.deep.equal([]);
        expect(portClaims.waiting(), 'an install is still waiting for a port').to.equal(0);
      });

      it('holds the app\'s ports until the reconciler has started its containers, and releases them after', async () => {
        const { installer, deployment, appReconcilerAwaitConvergence } = loadFresh();
        const ports = deployment.allHostPorts();
        expect(ports, 'fixture: the app has a host port').to.not.be.empty;
        let heldAtStart = null;
        appReconcilerAwaitConvergence.callsFake(async () => {
          heldAtStart = portClaims.holderOf(ports);
          return { converged: true, failed: [] };
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status).to.equal(installer.InstallStatus.INSTALLED);
        expect(heldAtStart).to.include({ kind: portClaims.ClaimKind.INSTALL, owner: 'newapp' });
      });

      it('releases the app\'s ports when the install fails', async () => {
        const { installer } = loadFresh({ installComponentError: new Error('create failed') });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status).to.equal(installer.InstallStatus.FAILED);
      });

      it('defers an app whose port another installation holds, creating nothing and leaving that claim alone', async () => {
        const { installer, deployment, installComponent, installedStub } = loadFresh();
        const other = portClaims.claim(deployment.allHostPorts(), portClaims.ClaimKind.INSTALL, 'otherapp');
        try {
          const result = await installer.installApplication(newappRegistered, {});

          expect(result.status).to.equal(installer.InstallStatus.DEFERRED);
          expect(result.reason).to.include('held by an installation of otherapp');
          sinon.assert.notCalled(installComponent);
          sinon.assert.notCalled(installedStub.put);
          expect(portClaims.holderOf(deployment.allHostPorts())).to.equal(other);
        } finally {
          portClaims.release(other);
        }
      });

      it('leaves a spawner attempt on the app alone when another installation holds its port', async () => {
        const { installer, deployment } = loadFresh();
        const stopAttempt = sinon.stub(spawnerControl, 'stopAttemptFor').resolves();
        const other = portClaims.claim(deployment.allHostPorts(), portClaims.ClaimKind.INSTALL, 'newapp');
        try {
          const result = await installer.installApplication(newappRegistered, {});

          expect(result.status).to.equal(installer.InstallStatus.DEFERRED);
          sinon.assert.notCalled(stopAttempt);
        } finally {
          portClaims.release(other);
          stopAttempt.restore();
        }
      });

      it('stops a spawner attempt on the app once it records the app', async () => {
        const { installer, installedStub } = loadFresh();
        const stopAttempt = sinon.stub(spawnerControl, 'stopAttemptFor').resolves();
        try {
          const result = await installer.installApplication(newappRegistered, {});

          expect(result.status).to.equal(installer.InstallStatus.INSTALLED);
          sinon.assert.calledOnceWithExactly(stopAttempt, 'newapp');
          sinon.assert.callOrder(installedStub.put, stopAttempt);
        } finally {
          stopAttempt.restore();
        }
      });

      it('waits for the availability check to stop listening on a port, then installs', async () => {
        const { installer, deployment, installComponent } = loadFresh();
        const check = portClaims.claim(deployment.allHostPorts(), portClaims.ClaimKind.CHECK, 'availabilityCheck');
        let outcome = null;
        const install = installer.installApplication(newappRegistered, {}).then((result) => { outcome = result; });

        await new Promise((resolve) => { setImmediate(resolve); });
        expect(outcome, 'answered while the check listened').to.equal(null);
        sinon.assert.notCalled(installComponent);

        portClaims.release(check);
        await install;
        expect(outcome.status).to.equal(installer.InstallStatus.INSTALLED);
        sinon.assert.called(installComponent);
      });
    });

    describe('app:installOutcome', () => {
      const outcomesPublished = (publish) => publish.getCalls()
        .filter((call) => call.args[0] === 'app:installOutcome')
        .map((call) => call.args[1]);

      it('is not published for an install, which has app:installed', async () => {
        const { installer, fluxEventBusPublish } = loadFresh();
        const result = await installer.installApplication(newappRegistered, {});
        expect(result.status).to.equal(appInstaller.InstallStatus.INSTALLED);
        expect(fluxEventBusPublish.calledWith('app:installed')).to.equal(true);
        expect(outcomesPublished(fluxEventBusPublish)).to.deep.equal([]);
      });

      it('says SKIPPED when the node already holds the app', async () => {
        const { installer, fluxEventBusPublish } = loadFresh({ alreadyInstalled: true });
        const result = await installer.installApplication(newappRegistered, {});
        expect(result.status).to.equal(appInstaller.InstallStatus.SKIPPED);
        expect(outcomesPublished(fluxEventBusPublish)).to.deep.equal([
          { name: 'newapp', outcome: appInstaller.InstallStatus.SKIPPED },
        ]);
      });

      it('says DEFERRED when the install cannot proceed yet', async () => {
        const { installer, fluxEventBusPublish } = loadFresh({ policyReady: false });
        const result = await installer.installApplication(newappRegistered, {});
        expect(result.status).to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(outcomesPublished(fluxEventBusPublish)).to.deep.equal([
          { name: 'newapp', outcome: appInstaller.InstallStatus.DEFERRED },
        ]);
      });

      it('says REJECTED when the node will not take the app', async () => {
        const { installer, fluxEventBusPublish } = loadFresh();
        const result = await installer.installApplication(arcaneRegistered, {});
        expect(result.status).to.equal(appInstaller.InstallStatus.REJECTED);
        expect(outcomesPublished(fluxEventBusPublish)).to.deep.equal([
          { name: arcaneRegistered.name, outcome: appInstaller.InstallStatus.REJECTED },
        ]);
      });

      it('says FAILED when the install rolled back', async () => {
        const { installer, fluxEventBusPublish } = loadFresh({ converge: { converged: false, failed: ['web_newapp'] } });
        const result = await installer.installApplication(newappRegistered, {});
        expect(result.status).to.equal(appInstaller.InstallStatus.FAILED);
        expect(outcomesPublished(fluxEventBusPublish)).to.deep.equal([
          { name: 'newapp', outcome: appInstaller.InstallStatus.FAILED },
        ]);
      });

      it('says FAILED for an attempt that throws, and still throws', async () => {
        const { installer, fluxEventBusPublish } = loadFresh({ convergeError: new Error('reconciler gone') });
        let thrown = null;
        await installer.installApplication(newappRegistered, {}).catch((error) => { thrown = error; });
        expect(thrown && thrown.message).to.equal('reconciler gone');
        expect(outcomesPublished(fluxEventBusPublish)).to.deep.equal([
          { name: 'newapp', outcome: appInstaller.InstallStatus.FAILED },
        ]);
      });

      it('publishes the values of the enum a harness can load on its own', () => {
        expect(appInstaller.InstallStatus).to.equal(InstallStatus);
      });
    });

    // Using the real classes is not enough on its own. Every collaborator the
    // installer hands a spec or a deployment to is stubbed here, so nothing
    // exercises what the REAL one would do with the object it received — a
    // delegation could disappear from flux-spec with this suite still green. So
    // read each argument back off its stub and call what the real one calls.
    it('hands each stubbed collaborator an object that answers what the real one asks', async () => {
      const {
        installer, deployment, installComponent, buildDeployment, planDeployment, namingForVersion, componentKeys, formerNames, registrationVersionOf, resolveDeploymentIdentity,
        checkAppDependencyRequirements, connectComponentToLinkedApps, isImageBlocked,
        installedStub, instanceResourcesStub, ensureAppDockerNetwork, appReconcilerAwaitConvergence, provisionContentSlots,
      } = loadFresh({ converge: { converged: true, failed: [] } });

      const result = await installer.installApplication(newappRegistered, {});
      expect(result.status, 'the whole install path must run for these to mean anything')
        .to.equal(appInstaller.InstallStatus.INSTALLED);

      // hwRequirements.checkPlacement reads spec.placement and asks it these three,
      // plus the name and owner it names in its refusals.
      const [placed] = hwRequirementsStub.checkPlacement.firstCall.args;
      assertAnswers(placed.placement, ['mode', 'hasTargets', 'hasGeoRestrictions']);
      expect(placed.name).to.equal('newapp');

      // deploymentProvider.resolveDeploymentIdentity resolves the readable spec view
      // and asks its placement for the mode before it reads the assignment.
      const [identified] = resolveDeploymentIdentity.firstCall.args;
      assertAnswers(identified.spec.placement, ['mode']);

      // relationshipResolver.checkAppDependencyRequirements resolves the same view
      // and reads the app's dependency edges off it.
      const [depChecked] = checkAppDependencyRequirements.firstCall.args;
      assertAnswers(depChecked.spec, ['dependencyEntries']);

      // deploymentProvider.planDeployment projects the view into a DeploymentSpec —
      // so run the real construction the stub is standing in for.
      const [built, buildOpts] = planDeployment.firstCall.args;
      expect(buildOpts).to.have.property('replica', null);
      // The version installed is planned with the keys derived for it.
      sinon.assert.calledOnceWithExactly(namingForVersion, newappRegistered);
      expect(buildOpts.componentKeys).to.equal(componentKeys);
      // Every view the install provisions from is named by the version the
      // registration message states, read once.
      sinon.assert.calledOnce(registrationVersionOf);
      expect(buildOpts).to.have.property('registrationVersion', 8);
      expect(buildDeployment.lastCall.args[1]).to.have.property('registrationVersion', 8);
      // The build after the records are put is from the hosted instance read back.
      const [readBack] = buildDeployment.lastCall.args;
      expect(readBack).to.be.instanceOf(flux.HostedInstance);
      expect(readBack.record).to.equal(newappRegistered);
      expect(() => flux.DeploymentSpec.fromSpec(built.spec, APPS_FOLDER, { replica: null }))
        .to.not.throw();

      // The blocklist is asked about the deployment's own images.
      expect(isImageBlocked.firstCall.args[1]).to.deep.equal(['nginx:latest']);

      // componentProvisioner.installComponent receives a real DeploymentComponent and
      // interrogates it (TLS, rootFs budget) before handing it to dockerService, which
      // projects the docker create options off the same object.
      const [component, componentOpts] = installComponent.firstCall.args;
      assertAnswers(component, [
        'requiresBackendTls', 'backendTlsPaths', 'imageFitsRootFs',
        'toDockerEnv', 'toDockerPortBindings', 'toDockerExposedPorts',
        'toDockerNanoCpus', 'toDockerMemoryBytes',
      ]);
      expect(component.identifier).to.equal('web_newapp');
      // Nothing on a container says who owns its app, so the create step is
      // handed no owner.
      expect(componentOpts).to.not.have.property('owner');

      // Every component took its content at its create step. The manifest the
      // app stands on is recorded delivered once the containers are created and
      // before the reconciler is asked to start them, naming them all as created.
      sinon.assert.calledOnce(provisionContentSlots);
      const [provisioned, contentCtx] = provisionContentSlots.firstCall.args;
      assertAnswers(provisioned, ['componentEntries']);
      expect(contentCtx).to.deep.equal({ appName: 'newapp', created: ['web'] });
      expect(provisionContentSlots.calledAfter(installComponent), 'after the create step').to.equal(true);
      expect(provisionContentSlots.calledBefore(appReconcilerAwaitConvergence), 'and before anything is started').to.equal(true);

      // appNetworkLinker.connectComponentToLinkedApps reads the deployment's links
      // and its app name for the deferral it raises when one has vanished.
      const [linkedId, linkedDeployment, aliases] = connectComponentToLinkedApps.firstCall.args;
      expect(linkedId).to.equal('web_newapp');
      expect(linkedDeployment.linkedApps).to.be.an('array');
      expect(linkedDeployment.appName).to.equal('newapp');
      expect(aliases).to.be.an('array');

      // The hosted instance is the spec being installed, as the loose instance;
      // the resources starts empty beside it; the network is named in the resources
      // before it is created; and the identifiers the reconciler is later
      // asked to converge come from the same deployment.
      const [installed] = installedStub.put.firstCall.args;
      expect(installed).to.be.instanceOf(flux.HostedInstance);
      expect(installed.record).to.equal(newappRegistered);
      expect(installed.replica).to.equal(null);
      // It holds the component keys and former names the install derived for it.
      expect(installed.componentKeys).to.deep.equal(componentKeys);
      expect(installed.formerNames).to.deep.equal(formerNames);
      const [resources] = instanceResourcesStub.put.firstCall.args;
      expect(resources).to.be.instanceOf(flux.InstanceResources);
      const { placedAt, ...rest } = resources.serialize();
      expect(rest).to.deep.equal({
        name: 'newapp', replica: null, network: null, components: {},
      });
      // Dated: this node takes the instance at its install.
      expect(placedAt).to.be.instanceOf(Date);
      expect(Date.now() - placedAt.getTime()).to.be.within(0, 60_000);
      expect(installedStub.put.calledBefore(instanceResourcesStub.put)).to.equal(true);
      sinon.assert.calledOnceWithExactly(instanceResourcesStub.setNetwork, 'newapp', null, { name: deployment.networkName });
      expect(instanceResourcesStub.setNetwork.calledBefore(ensureAppDockerNetwork), 'named before created').to.equal(true);
      expect(instanceResourcesStub.put.calledBefore(instanceResourcesStub.setNetwork)).to.equal(true);
      expect(deployment.componentEntries().map(([name]) => name)).to.deep.equal(['web']);
      expect(appReconcilerAwaitConvergence.firstCall.args[0]).to.deep.equal(['web_newapp']);
    });

    // An install asked for by hand is of an app this node did not hold, so a teardown
    // after it fails takes back the claim an announcement made meanwhile.
    it('tells the network when an install asked for by hand is torn down', async () => {
      const { installer, uninstallApplication } = loadFresh({
        converge: { converged: false, failed: ['web_newapp'] }, globalAppInfo: newappRegistered,
      });
      verificationHelperStub.verifyPrivilege.resolves(true);
      const res = {
        setHeader: sinon.stub(), write: sinon.stub(), end: sinon.stub(), json: sinon.stub(),
      };

      await installer.installApplicationAPI({ inputs: { appname: 'newapp' }, headers: {} }, res);

      expect(uninstallApplication.calledWith('newapp'), 'the failed install was not torn down').to.equal(true);
      expect(uninstallApplication.firstCall.args[1].broadcastRemoval, 'the teardown said nothing to the network').to.equal(true);
    });

    // The canary for the test above: a caller that keeps the app - a rebuild - holds a
    // claim it is not giving up, so its teardown says nothing.
    it('leaves the network uninformed when the caller keeps the app', async () => {
      const { installer, uninstallApplication } = loadFresh({ converge: { converged: false, failed: ['web_newapp'] } });

      await installer.installApplication(newappRegistered, {});

      expect(uninstallApplication.calledWith('newapp'), 'the failed install was not torn down').to.equal(true);
      expect(uninstallApplication.firstCall.args[1].broadcastRemoval, 'a kept claim was withdrawn').to.equal(false);
    });

    it('rolls back and returns PROVISIONED-BUT-NOT-RUNNING when a component fails to converge', async () => {
      const { installer, uninstallApplication } = loadFresh({ converge: { converged: false, failed: ['web_newapp'] } });

      const result = await installer.installApplication(newappRegistered, {});

      expect(result.status, 'install failed the converge-wait').to.equal(appInstaller.InstallStatus.FAILED);
      expect(result.reason).to.include('PROVISIONED-BUT-NOT-RUNNING');
      expect(uninstallApplication.calledWith('newapp'), 'a non-converging install is rolled back').to.be.true;
    });

    it('stores + broadcasts fluxappinstallingerror when the install trial fails — the network must learn', async () => {
      const {
        installer, storeAppInstallingErrorMessage, broadcastMessageToAll,
      } = loadFresh({ converge: { converged: false, failed: ['web_newapp'] } });

      await installer.installApplication(newappRegistered, {});

      expect(storeAppInstallingErrorMessage.calledOnce, 'error stored locally (feeds error counting)').to.be.true;
      const stored = storeAppInstallingErrorMessage.firstCall.args[0];
      expect(stored.type).to.equal('fluxappinstallingerror');
      expect(stored.name).to.equal('newapp');
      expect(stored.hash).to.equal('hash1');
      expect(broadcastMessageToAll.calledOnceWith(stored), 'the same message is broadcast to peers').to.be.true;
    });

    // cancel-vs-install: a cancel/expiry of an app racing its own install must DEFER the
    // install (retry later), never FAIL it — a FAILED status 7-day-poisons the spawner cache
    // and strands a pinned enterprise app. These guard the classification at each gate.
    // A node without a confirmed policy cannot establish that an image is not banned,
    // and a container it installs is running before anything else notices. Deferred:
    // the policy arrives on its own, and a failure would bench the app for days.
    it('defers, touching nothing, while the network policy is unconfirmed', async () => {
      const { installer, installComponent, isImageBlocked } = loadFresh({ policyReady: false });

      const result = await installer.installApplication(newappRegistered, {});

      expect(result.status).to.equal(appInstaller.InstallStatus.DEFERRED);
      expect(result.reason).to.include('network policy not yet obtained');
      expect(isImageBlocked.called, 'an image was judged on a list this node could not vouch for').to.equal(false);
      expect(installComponent.called, 'something was provisioned').to.equal(false);
    });

    describe('cancel-vs-install classification', () => {
      it('install-side interlock: defers (not installs) when a teardown is already owed', async () => {
        const { installer, installComponent } = loadFresh({ teardownOwed: true });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'deferred, not installed/failed').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(installComponent.called, 'never provisioned anything').to.be.false;
      });

      it('classifies an install stopped for its removal as DEFERRED — no teardown, no network-wide error broadcast', async () => {
        const {
          installer, uninstallApplication, broadcastMessageToAll, storeAppInstallingErrorMessage,
        } = loadFresh({
          stoppedForRemoval: true,
          installComponentError: new Error('pull aborted'),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a cancel-unwind defers, never fails').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(uninstallApplication.called, 'does NOT run its own teardown (the removal owns it)').to.be.false;
        expect(broadcastMessageToAll.called, 'no fluxappinstallingerror broadcast for a deliberately torn-down app').to.be.false;
        expect(storeAppInstallingErrorMessage.called, 'no install-error stored either').to.be.false;
      });

      it('classifies a transient registry failure as DEFERRED — cleanup runs, nothing stored or broadcast', async () => {
        const {
          installer, uninstallApplication, broadcastMessageToAll, storeAppInstallingErrorMessage,
        } = loadFresh({
          installComponentError: Object.assign(new Error('dial tcp: connection refused'), { registryErrorClass: 'transient' }),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a could-not-ask answer defers, never fails').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(uninstallApplication.called, 'the partial install is still cleaned up').to.be.true;
        expect(storeAppInstallingErrorMessage.called, 'no install-error stored - not a verdict on the app').to.be.false;
        expect(broadcastMessageToAll.called, 'no fluxappinstallingerror broadcast').to.be.false;
      });

      it('classifies an unissuable backend-TLS cert as DEFERRED — cleanup runs, nothing stored or broadcast', async () => {
        // Without the cert the app cannot serve the HTTPS its spec promises, so the
        // install aborts rather than leaving a container up and serving nothing that
        // peers would count as a live instance. The app itself is blameless, so this
        // defers and lets it place on a node that can provision it.
        const {
          installer, uninstallApplication, broadcastMessageToAll, storeAppInstallingErrorMessage,
        } = loadFresh({
          installComponentError: Object.assign(new Error('Could not provision the backend-TLS certificate for web_newapp: signer unreachable'), { code: 'BACKEND_TLS_UNAVAILABLE' }),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a node that cannot sign defers, never fails').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(uninstallApplication.called, 'the partial install is still cleaned up').to.be.true;
        expect(storeAppInstallingErrorMessage.called, 'no install-error stored - not a verdict on the app').to.be.false;
        expect(broadcastMessageToAll.called, 'no fluxappinstallingerror broadcast').to.be.false;
      });

      it('a genuine install failure (no cancel) still FAILS, tears down, and broadcasts the error', async () => {
        const {
          installer, uninstallApplication, broadcastMessageToAll,
        } = loadFresh({
          teardownOwed: false,
          installComponentError: new Error('image pull 500'),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a real failure fails').to.equal(appInstaller.InstallStatus.FAILED);
        expect(uninstallApplication.calledWith('newapp'), 'a real failure rolls back').to.be.true;
        // the rollback is a step of the install, under the install's hold of the app
        expect(uninstallApplication.firstCall.args[1].parent).to.include({ key: 'newapp', type: 'install' });
        expect(broadcastMessageToAll.called, 'a real failure broadcasts the install error').to.be.true;
      });

      // The headline defect: a free playground session held capacity, the gate
      // threw, the installer returned FAILED, and the spawner benched the app's
      // hash for SEVEN DAYS. A fifteen-minute session cost a paid app a week.
      describe('capacity held by reclaimable work', () => {

        afterEach(() => {
          admissionControl.setReclaimer(null);
          admissionControl.clear();
        });

        it('DEFERS and asks for the capacity back when a session is the only obstacle', async () => {
          // Short on the plain reading, fits once the reclaimable share is added back.
          hwRequirementsStub.capacityShortfall
            .onFirstCall().returns('Not enough cpu')
            .onSecondCall().returns(null);
          const asked = [];
          admissionControl.setReclaimer(async (totals) => { asked.push(totals); });

          const { installer, installComponent } = loadFresh();
          const result = await installer.installApplication(newappRegistered, {});

          expect(result.status, 'DEFERRED — FAILED is the 7-day poison').to.equal(appInstaller.InstallStatus.DEFERRED);
          expect(asked.length, 'asked for the capacity back').to.equal(1);
          expect(installComponent.called, 'provisioned nothing').to.be.false;
        });

        it('declines, touching nothing, an app the node has no room for', async () => {
          // Short on both readings: no session is holding it, the app does not fit.
          hwRequirementsStub.capacityShortfall.returns('Not enough cpu');
          const asked = [];
          admissionControl.setReclaimer(async (totals) => { asked.push(totals); });

          const { installer, installComponent, uninstallApplication } = loadFresh();
          const result = await installer.installApplication(newappRegistered, {});

          expect(result).to.deep.equal({ status: appInstaller.InstallStatus.REJECTED, reason: 'Not enough cpu' });
          expect(asked.length, 'nothing to reclaim, so nothing asked').to.equal(0);
          expect(installComponent.called, 'provisioned nothing').to.be.false;
          expect(uninstallApplication.called, 'tore nothing down').to.be.false;
        });

        it('does not hold the admission lock across the reclaim', async () => {
          // AsyncLock force-releases a slot held past 60s, so reclaiming under it
          // would silently drop the check-and-reserve atomicity. The reclaimer
          // must therefore be able to take the lock itself while it runs.
          hwRequirementsStub.capacityShortfall
            .onFirstCall().returns('Not enough cpu')
            .onSecondCall().returns(null);
          let lockWasFree = false;
          admissionControl.setReclaimer(async () => {
            await admissionControl.withLock(async () => { lockWasFree = true; });
          });

          const { installer } = loadFresh();
          await installer.installApplication(newappRegistered, {});

          expect(lockWasFree, 'the lock was free while reclaiming').to.equal(true);
        });
      });

      it('defers (not fails) when a dependency is not installed yet — no mutation, no rollback', async () => {
        const notReady = Object.assign(new Error("App 'collector' that 'newapp' depends on is not installed on this node. Installation aborted."), { code: 'NETWORK_DEPENDENCY_NOT_READY' });
        const {
          installer, installComponent, uninstallApplication, broadcastMessageToAll,
        } = loadFresh({
          checkAppDependencyRequirements: sinon.stub().rejects(notReady),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a missing dependency defers, never fails').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(result.reason).to.include('is not installed on this node');
        expect(installComponent.called, 'never provisioned anything').to.be.false;
        expect(uninstallApplication.called, 'nothing to roll back').to.be.false;
        expect(broadcastMessageToAll.called, 'no install-error broadcast for a transient ordering condition').to.be.false;
      });

      it('a code-less network-requirement error (owner mismatch) still fails hard', async () => {
        const { installer, installComponent } = loadFresh({
          checkAppDependencyRequirements: sinon.stub().rejects(new Error("App 'collector' that 'newapp' depends on is owned by a different owner. Installation aborted.")),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a misconfiguration is a real failure').to.equal(appInstaller.InstallStatus.FAILED);
        expect(installComponent.called, 'never provisioned anything').to.be.false;
      });

      it('defers (not fails) when a linked dependency vanishes MID-install — cleans up, no error broadcast', async () => {
        // Passes the pre-check, then the attach at connect-time finds the dependency's
        // network gone (reaped, or the dep's own cancel/expiry completed mid-install).
        const notReady = Object.assign(new Error("Linked app network fluxDockerNetwork_collector for 'newapp' disappeared during install; deferring"), { code: 'NETWORK_DEPENDENCY_NOT_READY' });
        const {
          installer, uninstallApplication, broadcastMessageToAll, storeAppInstallingErrorMessage,
        } = loadFresh({
          teardownOwed: false,
          connectComponentToLinkedApps: sinon.stub().rejects(notReady),
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'a mid-install dep-vanish defers, never fails').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(uninstallApplication.calledWith('newapp'), 'the partial install is cleaned up').to.be.true;
        expect(broadcastMessageToAll.called, 'no network-wide install error for a transient').to.be.false;
        expect(storeAppInstallingErrorMessage.called, 'no install-error stored either').to.be.false;
      });

      it('converge-rollback: a cancel landing during convergence defers instead of poisoning', async () => {
        const { installer, uninstallApplication } = loadFresh({
          converge: { converged: false, failed: ['web_newapp'] },
          // false at the entry interlock, true at the converge-rollback re-check
          teardownOwed: [false, true],
        });

        const result = await installer.installApplication(newappRegistered, {});

        expect(result.status, 'cancel during converge defers').to.equal(appInstaller.InstallStatus.DEFERRED);
        expect(uninstallApplication.called, 'no rollback teardown — the cancel owns it').to.be.false;
      });
    });
  });

});
