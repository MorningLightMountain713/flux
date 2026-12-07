'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { installedRecord } = require('./fixtures/appRecords');
const proxyquire = require('proxyquire').noCallThru();
const routeTable = require('../../ZelBack/src/routeTableV1');
const telemetrySinkCache = require('../../ZelBack/src/services/telemetrySinkCache');
const appTamperingDetectionService = require('../../ZelBack/src/services/appTamperingDetectionService');
// Real registry singleton - un-stubbed in proxyquire, so the uninstaller and the test share it.
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const { asConfig } = require('./fixtures/config');
const { AsyncLock } = require('../../ZelBack/src/services/utils/asyncLock');
const { departingApps: realDepartingApps } = require('../../ZelBack/src/services/utils/globalState');

describe('appUninstaller tests', () => {
  let runtimeStateStub;
  let folderStatesStub;
  let runCommandStub;
  let volumeServiceStub;
  let fileOperationRecoveryStub;
  let reopenVolumeStub;
  let appUninstaller;
  let verificationHelperStub;
  let messageHelperStub;
  let logStub;
  let configStub;
  let globalStateStub;
  let broadcastAllStub;
  let canSendMessagesStub;
  let keepRemovalStub;
  let recordUnannouncedStub;
  let dockerServiceStub;
  let installedStub;
  let registryStub;
  let instanceResourcesStub;
  let fluxNetworkHelperStub;
  let upnpServiceStub;
  let portReconcilerStub;
  let syncthingMonitorHelpersStub;
  let fluxShutdowndClientStub;
  let relationshipResolverStub;
  let pendingTeardownStoreStub;
  let mastershipGrantGateStub;
  let meshOrdinalsStub;
  let contentStoreStub;
  let fluxosTrialStub;

  beforeEach(() => {
    configStub = {
      database: {
        url: 'mongodb://localhost:27017',
        daemon: {
          collections: { scannedHeight: 'scannedHeight', appsHashes: 'appsHashes' },
          database: 'daemon',
        },
        appslocal: {
          collections: { appsInformation: 'localAppsInformation' },
          database: 'localapps',
        },
        appsglobal: {
          collections: {
            appsMessages: 'appsMessages',
            appsInformation: 'globalAppsInformation',
            appsTemporaryMessages: 'appsTemporaryMessages',
          },
          database: 'globalapps',
        },
      },
      fluxapps: {
        manageCollectorLifecycle: false,
      },
    };

    verificationHelperStub = {
      verifyPrivilege: sinon.stub(),
    };

    messageHelperStub = {
      createErrorMessage: sinon.stub(),
      errUnauthorizedMessage: sinon.stub(),
      createSuccessMessage: sinon.stub().returns({ status: 'success' }),
    };

    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    // sendRemoval's answer: whether the removal was sent
    broadcastAllStub = sinon.stub().resolves(true);
    canSendMessagesStub = sinon.stub().returns(true);
    keepRemovalStub = sinon.stub().resolves();
    recordUnannouncedStub = sinon.stub().resolves();
    globalStateStub = {
      runningAppsCache: new Set(),
      trySpawningGlobalAppCache: new Map(),
      // The real marks, which peerNotification reads, and a cycle lock of the shape it holds.
      departingApps: realDepartingApps,
      unconfirmedApps: new Map(),
      announceCycle: new AsyncLock(1, { maxHoldMs: 0 }),
      seedMarks: new Map(),
    };
    folderStatesStub = { removed: sinon.stub() };

    runtimeStateStub = {
      setCondemned: sinon.stub().resolves(),
      setRemovedByFluxOs: sinon.stub().resolves(),
      remove: sinon.stub().resolves(true),
      removeControllerState: sinon.stub().resolves(),
    };
    dockerServiceStub = {
      appDockerStop: sinon.stub().resolves(),
      appDockerKill: sinon.stub().resolves(),
      appDockerRemove: sinon.stub().resolves(),
      appDockerForceRemove: sinon.stub().resolves(),
      // container gone after a successful remove: the teardown reclaims host storage
      getDockerContainer: sinon.stub().resolves(null),
      appDockerImageRemove: sinon.stub().resolves(),
      dockerListContainers: sinon.stub().resolves([]),
      forceRemoveFluxAppDockerNetwork: sinon.stub().resolves(),
      removeFluxAppDockerNetwork: sinon.stub().resolves(),
      getAppIdentifier: sinon.stub().returns('testapp'),
      getBaseAppName: sinon.stub().callsFake((id) => id),
    };

    fluxShutdowndClientStub = {
      SHUTDOWN_REASON: {
        TTL_EXPIRED: 'ttl-expired', USER_CANCEL: 'user-cancel', REDEPLOY: 'redeploy', EVICTION: 'eviction', MANUAL: 'manual',
      },
      beginAppStop: sinon.stub().resolves({ outcome: 'not_arcane' }),
      forceAppStop: sinon.stub().resolves({ outcome: 'forced' }),
      deleteAppPlanBestEffort: sinon.stub().resolves(),
    };

    registryStub = { byName: sinon.stub().resolves(null) };
    // Nothing installed until a test says otherwise, and no resources for what is.
    installedStub = {
      byName: sinon.stub().resolves(null),
      byReplica: sinon.stub().resolves(null),
      instancesOf: sinon.stub().resolves([]),
      apps: sinon.stub().resolves([]),
      keys: sinon.stub().resolves([]),
      owed: sinon.stub().resolves([]),
      markOwed: sinon.stub().resolves(),
      remove: sinon.stub().resolves(),
    };
    instanceResourcesStub = { byInstance: sinon.stub().resolves(null), remove: sinon.stub().resolves() };

    relationshipResolverStub = {
      isPureFollowerApp: sinon.stub().resolves(false),
      findCascadeWorkloadsRequiring: sinon.stub().resolves([]),
      findUnrequiredInstalledDependencies: sinon.stub().resolves([]),
    };

    pendingTeardownStoreStub = {
      readAllTeardowns: sinon.stub().resolves([]),
      getTeardown: sinon.stub().resolves(null),
      clearTeardown: sinon.stub().resolves(),
      bumpAttempts: sinon.stub().resolves(),
    };

    mastershipGrantGateStub = {
      onComponentTeardown: sinon.stub().resolves(),
    };
    meshOrdinalsStub = { releaseOrdinal: sinon.stub().resolves() };
    contentStoreStub = { removeApp: sinon.stub().resolves() };
    fluxNetworkHelperStub = {
      closeConnection: sinon.stub().resolves(),
      isFirewallActive: sinon.stub().resolves(false),
      allowPort: sinon.stub().resolves(true),
      deleteAllowPortRule: sinon.stub().resolves(),
      getLocalSocketAddress: sinon.stub().resolves('7.7.7.7:16127'),
      getFluxNodePublicKey: sinon.stub().resolves('nodepubkey'),
    };
    upnpServiceStub = { isUPNP: sinon.stub().returns(false) };
    portReconcilerStub = { release: sinon.stub().resolves(), unwant: sinon.stub() };
    syncthingMonitorHelpersStub = { removeSyncthingFolder: sinon.stub().resolves() };

    runCommandStub = sinon.stub().resolves({ error: null, stdout: '', stderr: '' });
    volumeServiceStub = { isPathMounted: sinon.stub().resolves(false) };
    reopenVolumeStub = sinon.stub();
    fileOperationRecoveryStub = { endFileOperationsOn: sinon.stub().resolves(reopenVolumeStub) };
    fluxosTrialStub = { settled: sinon.stub().resolves() };
    // The real reaper on the same docker seam, so the uninstaller's image removals
    // are decided by its rule.
    const imageReaper = proxyquire('../../ZelBack/src/services/appLifecycle/imageReaper', {
      '../dockerService': dockerServiceStub,
      './imageCacheRetention': { shouldRetainImage: sinon.stub().resolves(false) },
    });
    appUninstaller = proxyquire('../../ZelBack/src/services/appLifecycle/appUninstaller', {
      './imageReaper': imageReaper,
      '../utils/fluxosTrial': fluxosTrialStub,
      config: asConfig(configStub),
      '../verificationHelper': verificationHelperStub,
      '../messageHelper': messageHelperStub,
      '../serviceHelper': {
        delay: sinon.stub().resolves(),
        runCommand: runCommandStub,
      },
      '../dockerService': dockerServiceStub,
      // isPathMounted runs through the real serviceHelper and spawns a process.
      '../utils/volumeService': volumeServiceStub,
      '../appSystem/fileOperationRecovery': fileOperationRecoveryStub,
      // Left real, this reads the developer's own crontab.
      crontab: { load: (cb) => cb(null, null) },
      '../../lib/log': logStub,
      '../utils/globalState': globalStateStub,
      '../appMonitoring/folderStates': folderStatesStub,
      // Stubbed so the standalone run never reaches the real imageCacheStore,
      // whose DB fail-safe ("keep") would mask the reference-gated GC under test.
      './imageCacheRetention': {
        shouldRetainImage: sinon.stub().resolves(false),
      },
      '../upnpService': upnpServiceStub,
      '../portReconciler': portReconcilerStub,
      '../fluxNetworkHelper': fluxNetworkHelperStub,
      '../nodeConfirmationService': { ownCollateral: sinon.stub().resolves({ txhash: 'txh', txindex: 0 }), canSendMessages: canSendMessagesStub },
      // The message itself, onto the sender stub the announcement tests read.
      './keptRemovals': {
        sendRemoval: async (appName, ip) => broadcastAllStub({
          type: 'fluxappremoved', version: 1, appName, ip,
        }),
        keepRemoval: keepRemovalStub,
        recordUnannouncedRemoval: recordUnannouncedStub,
      },
      '../appDatabase/appRecords': {
        registry: () => registryStub,
        instanceResources: () => instanceResourcesStub,
        hostedInstances: () => installedStub,
        instanceKey: ({ name, replica }) => `${String(name).toLowerCase()}\u0000${replica ?? ''}`,
      },
      '../appMonitoring/syncthingMonitorHelpers': syncthingMonitorHelpersStub,
      './relationshipResolver': relationshipResolverStub,
      './pendingTeardownStore': pendingTeardownStoreStub,
      '../appManagement/appsRuntimeState': runtimeStateStub,
      '../appRuntime/deploymentProvider': {
        getInstalledDeployment: sinon.stub().resolves(null),
        buildDeployment: sinon.stub().resolves(null),
        localIdentities: sinon.stub().resolves([null]),
      },
      '../appManagement/appInspector': {
        stopAppMonitoring: sinon.stub().resolves(),
      },
      '../utils/fluxShutdowndClient': fluxShutdowndClientStub,
      './mastershipGrantGate': mastershipGrantGateStub,
      '../appMesh/meshOrdinals': meshOrdinalsStub,
      './contentStore': contentStoreStub,
      '../appMesh/meshReconciler': { removeAppMesh: sinon.stub().resolves() },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  /** A teardown's target: the records' facts and one block per component the resources name. */
  const target = (doc) => ({
    name: doc.name,
    replica: doc.replica ?? null,
    identity: doc.identity ?? null,
    networkName: doc.networkName ?? null,
    components: doc.components.map((c) => ({
      componentName: c.label,
      identifier: c.identifier,
      image: { reference: c.image ?? null, digest: null },
      hostPorts: (c.ports || []).map((port) => ({ port, opened: [] })),
      volume: c.volume ?? null,
      mountSources: [],
      syncFolder: null,
      aliases: [],
      mesh: null,
      tls: null,
    })),
    owed: {
      since: 1, reason: doc.reason ?? null, force: Boolean(doc.forceKill), broadcast: false, budgetSeconds: doc.shutdownBudgetSeconds ?? 0, attempts: 0,
    },
    source: 'record',
  });

  /** resources stand-in holding the given blocks. */
  const resourcesOf = (components, network = { name: 'fluxDockerNetwork_TestApp' }) => ({
    network,
    components,
    component: (name) => components[name] ?? null,
    identifiers: () => Object.values(components).map((block) => block.identifier),
  });

  /** The instances this node hosts of any app asked for: one per replica named. */
  const hosting = (spec, replicas = [null]) => {
    installedStub.instancesOf.callsFake(async (name) => replicas.map((replica) => installedRecord(spec(name), { replica })));
    installedStub.byReplica.callsFake(async (name, replica) => installedRecord(spec(name), { replica }));
  };

  describe('removeAppLocallyApi', () => {
    // The route parses its inputs (lib/routeInputs): an absent appname, or a force
    // or global that is not a boolean, never reaches the handler.
    it('is routed with appname required and force and global optional booleans', () => {
      const route = routeTable.find((entry) => entry.handler === 'appLifecycle/appUninstaller#removeAppLocallyApi');
      expect(route.inputs).to.deep.equal({ appname: 'string', force: 'boolean?', global: 'boolean?' });
    });

    it('rejects a component name before asking who is calling', async () => {
      const req = { inputs: { appname: 'component_app' } };
      const res = {
        json: sinon.stub(),
      };

      messageHelperStub.createErrorMessage.returns({ status: 'error' });

      await appUninstaller.removeAppLocallyApi(req, res);

      expect(messageHelperStub.createErrorMessage.firstCall.args[0]).to.equal('Components cannot be removed manually');
      expect(verificationHelperStub.verifyPrivilege.called).to.be.false;
    });

    it('should reject unauthorized users', async () => {
      const req = { inputs: { appname: 'testapp' }, headers: {} };
      const res = {
        json: sinon.stub(),
      };

      verificationHelperStub.verifyPrivilege.resolves(false);
      messageHelperStub.errUnauthorizedMessage.returns({ status: 'error' });

      await appUninstaller.removeAppLocallyApi(req, res);

      expect(res.json.calledOnce).to.be.true;
      expect(verificationHelperStub.verifyPrivilege.called).to.be.true;
    });
  });

  describe('uninstallComponent: the grant release keys on the data', () => {
    // The component's key, deliberately unlike its name: the resources are keyed by it.
    const COMPONENT_KEY = `c${'k'.repeat(52)}`;
    const component = () => ({
      identifier: 'web_TestApp',
      appName: 'TestApp',
      identity: 'ab12cd34ef56',
      name: 'web',
      componentKey: COMPONENT_KEY,
      hasActiveStandbySyncthing: () => true,
    });

    it('a volume-preserving teardown (rebuild-in-place) holds the term', async () => {
      await appUninstaller.uninstallComponent(component(), { removeVolumes: false }).catch(() => {});
      sinon.assert.notCalled(mastershipGrantGateStub.onComponentTeardown);
    });

    it('a volume-destroying teardown releases the grant', async () => {
      await appUninstaller.uninstallComponent(component(), { removeVolumes: true }).catch(() => {});
      sinon.assert.calledOnceWithExactly(
        mastershipGrantGateStub.onComponentTeardown, 'web_TestApp', 'ab12cd34ef56',
      );
    });

    describe('the file operations on a volume it removes', () => {
      const umountCall = () => runCommandStub.getCalls().find((call) => call.args[0] === 'umount');

      it('are ended on the mount it unmounts, before the unmount, and the volume reopened after its removal', async () => {
        volumeServiceStub.isPathMounted.resolves(true);
        await appUninstaller.uninstallComponent(component(), { removeVolumes: true });

        const umount = umountCall();
        expect(umount, 'the volume was unmounted').to.not.equal(undefined);
        expect(umount.args[1].hostMountNamespace, 'unmounted in the host\'s namespace, where it was mounted').to.equal(true);
        sinon.assert.calledOnceWithExactly(fileOperationRecoveryStub.endFileOperationsOn, umount.args[1].params[0], 'The app was removed from this node');
        expect(fileOperationRecoveryStub.endFileOperationsOn.firstCall.calledBefore(umount)).to.equal(true);
        sinon.assert.calledOnce(reopenVolumeStub);
        const removals = runCommandStub.getCalls().filter((call) => call.args[0] === 'rm');
        expect(removals, 'the data was removed').to.not.deep.equal([]);
        expect(reopenVolumeStub.firstCall.calledAfter(removals[removals.length - 1]), 'reopened once the removal is over').to.equal(true);
      });

      it('are left alone by a teardown that keeps the volume', async () => {
        await appUninstaller.uninstallComponent(component(), { removeVolumes: false });
        sinon.assert.notCalled(fileOperationRecoveryStub.endFileOperationsOn);
      });

      it('let operations back onto the volume when its removal fails', async () => {
        volumeServiceStub.isPathMounted.resolves(true);
        runCommandStub.withArgs('umount').rejects(new Error('busy'));
        await appUninstaller.uninstallComponent(component(), { removeVolumes: true }).catch(() => {});
        sinon.assert.calledOnce(reopenVolumeStub);
      });

      // Nothing is deleted under an operation this node could not end: the
      // teardown stays owed and is retried.
      it('keep the volume in place when they cannot be ended', async () => {
        volumeServiceStub.isPathMounted.resolves(true);
        fileOperationRecoveryStub.endFileOperationsOn.rejects(new Error('docker down'));
        await appUninstaller.uninstallComponent(component(), { removeVolumes: true }).catch(() => {});
        expect(umountCall()).to.equal(undefined);
        expect(runCommandStub.getCalls().some((call) => call.args[0] === 'rm')).to.equal(false);
      });
    });

    // A redeploy is an explicit "make it run": neither the operator's stop lock nor a
    // stale controller verdict survives it. Never remove(): that takes the run facts
    // too, and a rebuild that then fails would read an established component as one
    // that never ran.
    describe('the component\'s runtime state', () => {
      [false, true].forEach((removeVolumes) => {
        it(`clears the controller state and nothing the component proved, volume ${removeVolumes ? 'recreated' : 'kept'}`, async () => {
          await appUninstaller.uninstallComponent(component(), { removeVolumes });
          sinon.assert.calledOnceWithExactly(runtimeStateStub.removeControllerState, 'web_TestApp');
          sinon.assert.notCalled(runtimeStateStub.remove);
        });
      });

      it('has the reconciler forget the component it removed', async () => {
        const forgotten = sinon.stub();
        appUninstaller.setOnComponentRemoved(forgotten);
        try {
          await appUninstaller.uninstallComponent(component(), { removeVolumes: false });
        } finally {
          appUninstaller.setOnComponentRemoved(null);
        }
        sinon.assert.calledOnceWithExactly(forgotten, 'web_TestApp');
      });

      it('keeps it while the container survives the teardown', async () => {
        dockerServiceStub.getDockerContainer.resolves({ Id: 'still-here' });
        await appUninstaller.uninstallComponent(component(), { removeVolumes: false }).catch(() => {});
        sinon.assert.notCalled(runtimeStateStub.removeControllerState);
        sinon.assert.notCalled(runtimeStateStub.remove);
      });
    });

    // What goes with the component is what the resources name for it: its ports
    // by the methods they were opened with, its folder by its id, its image file.
    describe('what the resources name for the component', () => {
      const imageRemovals = () => runCommandStub.getCalls()
        .filter((c) => c.args[0] === 'rm' && String(c.args[1].params[1]).endsWith('FLUXFSVOL'))
        .map((c) => c.args[1].params[1]);

      it('tears down the ports, the folder and the image file the block names', async () => {
        instanceResourcesStub.byInstance.resolves(resourcesOf({
          [COMPONENT_KEY]: {
            identifier: 'web_TestApp',
            image: { reference: 'img', digest: null },
            hostPorts: [{ port: 31_001, opened: ['upnp'] }, { port: 31_002, opened: ['ufw'] }],
            volume: {
              file: '/dat/fluxweb_TestAppFLUXFSVOL', disk: '/dat', fsUuid: 'u', mountDir: '/x/web_TestApp',
            },
            mountSources: [],
            syncFolder: { id: 'fluxweb_TestApp', path: '/x/web_TestApp' },
            aliases: [],
            mesh: null,
            tls: null,
          },
        }));

        await appUninstaller.uninstallComponent(component(), { removeVolumes: true });

        sinon.assert.calledOnceWithExactly(instanceResourcesStub.byInstance, 'TestApp', null);
        sinon.assert.calledOnceWithExactly(portReconcilerStub.release, 31_001, 'Flux_App_TestApp');
        sinon.assert.calledOnceWithExactly(fluxNetworkHelperStub.deleteAllowPortRule, 31_002);
        sinon.assert.calledOnceWithExactly(syncthingMonitorHelpersStub.removeSyncthingFolder, 'fluxweb_TestApp');
        expect(imageRemovals()).to.deep.equal(['/dat/fluxweb_TestAppFLUXFSVOL']);
      });

      it('removes no port, no folder and no image file when the resources name no block for it', async () => {
        await appUninstaller.uninstallComponent(component(), { removeVolumes: true });

        sinon.assert.notCalled(portReconcilerStub.release);
        sinon.assert.notCalled(fluxNetworkHelperStub.deleteAllowPortRule);
        sinon.assert.notCalled(syncthingMonitorHelpersStub.removeSyncthingFolder);
        expect(imageRemovals()).to.deep.equal([]);
        sinon.assert.calledWithMatch(logStub.warn, /name no block/);
      });
    });

    it('a true removal releases the grant - a removed app must not shield its term', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
      await appUninstaller.runTeardown(target({
        name: 'myapp',
        networkName: 'myapp',
        forceKill: false,
        reason: 'user-cancel',
        shutdownBudgetSeconds: 30,
        identity: 'ab12cd34ef56',
        components: [{ identifier: 'web_myapp', label: 'web', ports: [] }],
      }));
      sinon.assert.calledOnceWithExactly(
        mastershipGrantGateStub.onComponentTeardown, 'web_myapp', 'ab12cd34ef56',
      );
      // The app's ordinal goes back under its identity, and its content store goes with it.
      sinon.assert.calledOnceWithExactly(meshOrdinalsStub.releaseOrdinal, 'ab12cd34ef56');
      sinon.assert.calledOnceWithExactly(contentStoreStub.removeApp, 'ab12cd34ef56');
    });
  });

  // The published claim goes with the data it describes: one kept past the removal
  // offers peers a volume this node no longer has. It is kept under the folder id,
  // which for an app registered before v9 is not the component's identifier.
  describe('a teardown that removes the volume', () => {
    const KEY = `c${'q'.repeat(52)}`;
    beforeEach(() => {
      globalStateStub.seedMarks = new Map([['fluxweb_TestApp', { stage: 'intent' }], ['fluxother_App', { stage: 'intent' }]]);
      instanceResourcesStub.byInstance.resolves(resourcesOf({
        [KEY]: {
          identifier: 'web_TestApp',
          image: { reference: 'img', digest: null },
          hostPorts: [],
          volume: null,
          mountSources: [],
          syncFolder: { id: 'fluxweb_TestApp', path: '/x/web_TestApp' },
          aliases: [],
          mesh: null,
          tls: null,
        },
      }));
    });

    const comp = () => ({
      identifier: 'web_TestApp', appName: 'TestApp', name: 'web', componentKey: KEY,
    });

    it('withdraws what this node said about the folder whose data it deletes', async () => {
      await appUninstaller.uninstallComponent(comp(), { removeVolumes: true }).catch(() => {});
      sinon.assert.calledOnceWithExactly(folderStatesStub.removed, 'fluxweb_TestApp');
      expect(globalStateStub.seedMarks.has('fluxweb_TestApp'), 'a seed mark outlived the data').to.equal(false);
      expect(globalStateStub.seedMarks.has('fluxother_App'), 'another folder lost its mark').to.equal(true);
    });

    it('keeps it when the volume stays', async () => {
      await appUninstaller.uninstallComponent(comp(), { removeVolumes: false }).catch(() => {});
      sinon.assert.notCalled(folderStatesStub.removed);
      expect(globalStateStub.seedMarks.has('fluxweb_TestApp')).to.equal(true);
    });
  });

  describe('the teardown removes the image file the resources name', () => {
    const teardown = (volume) => appUninstaller.runTeardown(target({
      name: 'myapp',
      networkName: 'myapp',
      forceKill: false,
      reason: 'user-cancel',
      shutdownBudgetSeconds: 30,
      components: [{
        identifier: 'web_myapp', label: 'web', ports: [], volume,
      }],
    }));
    const imageRemovals = () => runCommandStub.getCalls()
      .filter((c) => c.args[0] === 'rm' && String(c.args[1].params[1]).endsWith('FLUXFSVOL'));

    beforeEach(() => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
    });

    it('removes the file the resources name, and looks nowhere else', async () => {
      await teardown({
        file: '/mnt/data2/fluxweb_myappFLUXFSVOL', disk: '/mnt/data2', fsUuid: 'u', mountDir: '/x/web_myapp',
      });
      expect(imageRemovals().map((c) => c.args[1].params)).to.deep.equal([['-rf', '/mnt/data2/fluxweb_myappFLUXFSVOL']]);
    });

    describe('a component the resources name no image for', () => {
      const component = (isStateless) => ({
        identifier: 'web_myapp', appName: 'myapp', identity: null, name: 'web', componentKey: 'web', isStateless,
      });
      beforeEach(() => {
        instanceResourcesStub.byInstance.resolves({ component: () => ({ hostPorts: [], volume: null, syncFolder: null }) });
      });

      it('says the image is left on disk for a component with state', async () => {
        await appUninstaller.uninstallComponent(component(false), { removeVolumes: true });
        expect(imageRemovals()).to.deep.equal([]);
        sinon.assert.calledWithMatch(logStub.warn, /could not be located and is left on disk/);
      });

      it('says nothing of an image for a stateless one', async () => {
        await appUninstaller.uninstallComponent(component(true), { removeVolumes: true });
        sinon.assert.neverCalledWithMatch(logStub.warn, /could not be located/);
      });
    });

    it('looks for no image for a stateless component', async () => {
      await teardown(null);
      expect(imageRemovals()).to.deep.equal([]);
      sinon.assert.neverCalledWithMatch(logStub.warn, /left on disk/);
    });
  });

  describe('uninstallApplication tests', () => {
    it('reports the error via onStatus and returns FAILED if no app name is specified', async () => {
      const messages = [];
      const result = await appUninstaller.uninstallApplication(undefined, { onStatus: (msg) => messages.push(msg) });
      expect(messages.some((m) => m.includes('No App specified'))).to.be.true;
      expect(result.status).to.equal(appUninstaller.UninstallStatus.FAILED);
    });

    it('returns SKIPPED when a forced removal can find the app nowhere', async () => {
      const result = await appUninstaller.uninstallApplication('nonexistent', { forceKill: true });
      expect(result.status).to.equal(appUninstaller.UninstallStatus.SKIPPED);
    });

    it('reports not found via onStatus and returns SKIPPED when the app is missing', async () => {
      const messages = [];
      const result = await appUninstaller.uninstallApplication('nonexistent', { onStatus: (msg) => messages.push(msg) });
      expect(messages.some((m) => m.includes('Flux App not found'))).to.be.true;
      expect(result.status).to.equal(appUninstaller.UninstallStatus.SKIPPED);
    });

    // While FluxOS's own version is on trial, a removal waits: a restore of the
    // trial's snapshot must find the data of every container it knows.
    it('attempts nothing until the FluxOS trial has ended', async () => {
      let endTrial;
      fluxosTrialStub.settled.returns(new Promise((resolve) => { endTrial = resolve; }));
      const token = operationRegistry.acquire('anyapp', 'install', 'test');
      try {
        let settled = false;
        const removal = appUninstaller.uninstallApplication('anyapp', {}).then((result) => { settled = true; return result; });
        await new Promise(setImmediate);
        expect(settled, 'the removal answered during the trial').to.equal(false);
        expect(operationRegistry.signalOf('anyapp', token).aborted, 'the install was stopped during the trial').to.equal(false);

        endTrial();
        expect((await removal).status).to.equal(appUninstaller.UninstallStatus.PENDING);
      } finally {
        operationRegistry.clear();
      }
    });

    // A removal stops the operation holding the app and runs once it has; a caller
    // that does not wait is answered at once.
    it('stops the operation holding the app, answers PENDING, and removes once it ends', async () => {
      const token = operationRegistry.acquire('anyapp', 'install', 'test');
      try {
        const result = await appUninstaller.uninstallApplication('anyapp', {});
        expect(result.status).to.equal(appUninstaller.UninstallStatus.PENDING);
        expect(operationRegistry.signalOf('anyapp', token).aborted, 'the install was asked to stop').to.equal(true);
        sinon.assert.neverCalledWith(installedStub.instancesOf, 'anyapp');

        operationRegistry.release('anyapp', token);
        await new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
        sinon.assert.calledWith(installedStub.instancesOf, 'anyapp');
      } finally {
        operationRegistry.clear();
      }
    });

    it('a caller that waits gets the outcome of the removal once the operation holding the app ends', async () => {
      const token = operationRegistry.acquire('anyapp', 'redeploy', 'test');
      try {
        const removal = appUninstaller.uninstallApplication('anyapp', { wait: true });
        await new Promise(setImmediate);
        operationRegistry.release('anyapp', token);
        expect((await removal).status).to.equal(appUninstaller.UninstallStatus.SKIPPED);
      } finally {
        operationRegistry.clear();
      }
    });

    // Two teardowns of one app would destroy the same records twice.
    it('a removal of an app already being removed gets that removal\'s outcome and starts no teardown', async () => {
      let finish;
      const running = operationRegistry.submit('anyapp', 'remove', () => new Promise((resolve) => { finish = resolve; }), { target: 'anyapp' });
      try {
        const second = appUninstaller.uninstallApplication('anyapp', { forceKill: true });
        await new Promise(setImmediate);
        finish({ status: appUninstaller.UninstallStatus.REMOVED, reason: null });
        expect(await second).to.deep.equal({ status: appUninstaller.UninstallStatus.REMOVED, reason: null });
        await running;
        sinon.assert.neverCalledWith(installedStub.instancesOf, 'anyapp');
      } finally {
        operationRegistry.clear();
      }
    });

    // A removal whose prelude marked the instance and then died before its
    // teardown leaves an owed instance; the next removal finds it.
    it('finds an instance already marked owed, by name and by replica', async () => {
      const owedMark = {
        since: 1, reason: null, force: true, broadcast: false, budgetSeconds: 0, attempts: 0,
      };
      installedStub.instancesOf.callsFake(async (name, opts) => (opts?.includeOwed ? [installedRecord({ name, owner: '1own' }, { owed: owedMark })] : []));
      installedStub.byReplica.callsFake(async (name, replica, opts) => (opts?.includeOwed ? installedRecord({ name, owner: '1own' }, { replica, owed: owedMark }) : null));

      const whole = await appUninstaller.uninstallApplication('owedapp', { forceKill: true, background: true });
      const one = await appUninstaller.uninstallApplication('owedreplica', { forceKill: true, background: true, replica: 's1' });

      expect(whole.status).to.equal(appUninstaller.UninstallStatus.REMOVED);
      expect(one.status).to.equal(appUninstaller.UninstallStatus.REMOVED);
      sinon.assert.calledWith(installedStub.markOwed, 'owedapp', null);
      sinon.assert.calledWith(installedStub.markOwed, 'owedreplica', 's1');
    });

    it('operatorForce on a removal in progress with nothing draining joins it', async () => {
      let finish;
      operationRegistry.submit('anyapp', 'remove', () => new Promise((resolve) => { finish = resolve; }), { target: 'anyapp' });
      try {
        const forced = appUninstaller.uninstallApplication('anyapp', { forceKill: true, operatorForce: true });
        await new Promise(setImmediate);
        sinon.assert.notCalled(fluxShutdowndClientStub.forceAppStop);
        finish({ status: appUninstaller.UninstallStatus.REMOVED, reason: null });
        expect((await forced).status).to.equal(appUninstaller.UninstallStatus.REMOVED);
      } finally {
        operationRegistry.clear();
      }
    });
  });

  // A REMOVAL THAT TELLS THE NETWORK AND AN ANNOUNCEMENT MUST NOT CROSS. An
  // announcement that read the table before the row went still names the app, so the
  // node stops claiming it at the decision, and the removal message waits for a cycle
  // already sending - the claim lands first and the removal clears it.
  describe('a broadcast removal and the announcement', () => {
    const spec = (name) => ({ name, owner: '1own' });
    const tick = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
    let broadcast;
    let markedDuring;

    beforeEach(() => {
      realDepartingApps.clear();
      hosting(spec);
      broadcast = broadcastAllStub;
      markedDuring = null;
      // Read at the removal's durable write: the instance marked owed.
      installedStub.markOwed.callsFake(async (name, replica) => {
        markedDuring = { app: realDepartingApps.has(name), replica: replica ? realDepartingApps.has(name, replica) : null };
      });
    });

    afterEach(() => {
      operationRegistry.clear();
      realDepartingApps.clear();
    });

    // The mark belongs to the removal that took it. A duplicate joins the running
    // removal and takes none, so it cannot hand back the claim that removal is withdrawing.
    it('a joined duplicate leaves the running removal\'s mark in place', async () => {
      realDepartingApps.enter('leaving');
      let finish;
      operationRegistry.submit('leaving', 'remove', () => new Promise((resolve) => { finish = resolve; }), { target: 'leaving' });
      try {
        const duplicate = appUninstaller.uninstallApplication('leaving', { broadcastRemoval: true });
        await tick();
        expect(realDepartingApps.has('leaving'), 'a joined duplicate released a live removal\'s mark').to.equal(true);
        finish({ status: appUninstaller.UninstallStatus.REMOVED, reason: null });
        await duplicate;
        expect(realDepartingApps.has('leaving'), 'the duplicate released a mark it never took').to.equal(true);
      } finally {
        realDepartingApps.leave('leaving');
      }
    });

    it('stops claiming the app from the decision, and claims nothing once it is done', async () => {
      const result = await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, background: true });

      expect(result.status).to.equal(appUninstaller.UninstallStatus.REMOVED);
      expect(markedDuring.app, 'the app was still claimed while it was being handed back').to.equal(true);
      // answered at its prelude: the removal holds the app through its teardown
      await operationRegistry.whenNoneHeldOfType('remove');
      expect(realDepartingApps.has('leaving'), 'the mark outlived the removal').to.equal(false);
      sinon.assert.calledOnce(broadcast);
    });

    it('leaves boot nothing to decide about an app it has removed', async () => {
      globalStateStub.unconfirmedApps.set('leaving', {});

      await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true });

      expect(globalStateStub.unconfirmedApps.has('leaving')).to.equal(false);
    });

    it('keeps the removal, sending nothing, while peers would not accept this node\'s messages', async () => {
      canSendMessagesStub.returns(false);

      const result = await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, background: true });

      expect(result.status, 'the removal itself stands').to.equal(appUninstaller.UninstallStatus.REMOVED);
      sinon.assert.called(canSendMessagesStub);
      sinon.assert.notCalled(broadcast);
      sinon.assert.calledOnceWithExactly(keepRemovalStub, 'leaving', null);
      sinon.assert.calledOnceWithExactly(recordUnannouncedStub, 'leaving', '7.7.7.7:16127');
    });

    it('keeps the removal of the replica it names, while this node\'s address is unknown', async () => {
      fluxNetworkHelperStub.getLocalSocketAddress.resolves(null);

      await appUninstaller.uninstallApplication('pinned', {
        forceKill: true, broadcastRemoval: true, background: true, replica: 's1',
      });

      sinon.assert.notCalled(broadcast);
      sinon.assert.calledOnceWithExactly(keepRemovalStub, 'pinned', 's1');
      sinon.assert.notCalled(recordUnannouncedStub);
    });

    it('keeps nothing for a removal it sends', async () => {
      await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, background: true });

      sinon.assert.calledOnceWithMatch(broadcast, { type: 'fluxappremoved', appName: 'leaving', ip: '7.7.7.7:16127' });
      sinon.assert.notCalled(keepRemovalStub);
    });

    it('keeps a removal this node could not sign', async () => {
      broadcast.resolves(false);

      await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, background: true });
      await operationRegistry.whenNoneHeldOfType('remove');
      await tick();

      sinon.assert.calledOnceWithExactly(keepRemovalStub, 'leaving', null);
    });

    it('keeps a removal whose send failed', async () => {
      broadcast.rejects(new Error('no peers'));

      await appUninstaller.uninstallApplication('pinned', {
        forceKill: true, broadcastRemoval: true, background: true, replica: 's1',
      });
      await operationRegistry.whenNoneHeldOfType('remove');
      await tick();

      sinon.assert.calledOnceWithExactly(keepRemovalStub, 'pinned', 's1');
    });

    // A removal that joins one already pending or running gets its outcome and runs
    // nothing itself; asked to tell the network, it has that removal tell it.
    describe('a removal that joins another', () => {
      const announced = () => broadcast.getCalls().filter((call) => call.args[0]?.appName === 'leaving').length;

      it('answers its caller that the app was being removed already, with the outcome of the removal it joined', async () => {
        const said = [];
        const first = appUninstaller.uninstallApplication('leaving', { forceKill: true, wait: true });
        const second = appUninstaller.uninstallApplication('leaving', { forceKill: true, wait: true, onStatus: (msg) => said.push(msg) });
        const [, outcome] = await Promise.all([first, second]);

        expect(outcome.status).to.equal(appUninstaller.UninstallStatus.REMOVED);
        expect(said.map((msg) => msg.status ?? msg)).to.include(`Flux App leaving was being removed already. Result: ${appUninstaller.UninstallStatus.REMOVED}`);
      });

      it('tells the network once the removal it joined, which tells nothing, is done', async () => {
        const quiet = appUninstaller.uninstallApplication('leaving', { forceKill: true, wait: true });
        const telling = appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, wait: true });
        await Promise.all([quiet, telling]);
        await operationRegistry.whenNoneHeldOfType('remove');
        await tick();

        expect(announced()).to.equal(1);
      });

      it('tells the network for a removal that stopped waiting behind another operation', async () => {
        const token = operationRegistry.acquire('leaving', 'backup', 'test');
        const quiet = await appUninstaller.uninstallApplication('leaving', { forceKill: true });
        const telling = await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true });
        expect([quiet.status, telling.status]).to.deep.equal([appUninstaller.UninstallStatus.PENDING, appUninstaller.UninstallStatus.PENDING]);

        operationRegistry.release('leaving', token);
        await tick();
        await operationRegistry.whenNoneHeldOfType('remove');
        await tick();

        expect(announced()).to.equal(1);
      });

      it('a canary: a removal joining one that tells the network does not tell it again', async () => {
        const first = appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, wait: true });
        const second = appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, wait: true });
        await Promise.all([first, second]);
        await operationRegistry.whenNoneHeldOfType('remove');
        await tick();

        expect(announced()).to.equal(1);
      });
    });

    it('keeps nothing for a removal that tells the network nothing', async () => {
      canSendMessagesStub.returns(false);

      await appUninstaller.uninstallApplication('quiet', { forceKill: true, background: true });

      sinon.assert.notCalled(keepRemovalStub);
    });

    // A removal can wait for an announcement cycle, and the answer changes.
    it('reads whether this node can be heard as the message goes out', async () => {
      canSendMessagesStub.returns(false);
      const { waitReady } = globalStateStub.announceCycle;
      globalStateStub.announceCycle.waitReady = async () => { canSendMessagesStub.returns(true); };
      try {
        await appUninstaller.uninstallApplication('leaving', { forceKill: true, broadcastRemoval: true, background: true });
      } finally {
        globalStateStub.announceCycle.waitReady = waitReady;
      }

      sinon.assert.calledOnce(broadcast);
    });

    it('hands back only the replica a replica removal names', async () => {
      await appUninstaller.uninstallApplication('pinned', {
        forceKill: true, broadcastRemoval: true, background: true, replica: 's1',
      });

      expect(markedDuring, 'a sibling that stays was handed back with it').to.deep.equal({ app: false, replica: true });
      expect(realDepartingApps.has('pinned', 's2')).to.equal(false);
    });

    it('marks nothing for a removal that tells the network nothing', async () => {
      await appUninstaller.uninstallApplication('quiet', { forceKill: true, background: true });
      expect(markedDuring.app, 'a removal that announces nothing withdrew the claim').to.equal(false);
    });

    it('clears the mark when the removal fails', async () => {
      installedStub.markOwed.rejects(new Error('db down'));
      const result = await appUninstaller.uninstallApplication('broken', { forceKill: true, broadcastRemoval: true, background: true });
      expect(result.status).to.equal(appUninstaller.UninstallStatus.FAILED);
      expect(realDepartingApps.has('broken'), 'a failed removal kept the app unclaimed').to.equal(false);
    });

    it('does not announce the removal while an announcement cycle is still sending', async () => {
      const release = await globalStateStub.announceCycle.acquire();
      const removal = appUninstaller.uninstallApplication('racing', { forceKill: true, broadcastRemoval: true, background: true });
      await tick();
      sinon.assert.notCalled(broadcast);

      release();
      await removal;
      // The canary: without it the assertion above passes for a removal that never
      // got as far as the wait.
      sinon.assert.calledOnce(broadcast);
    });

    it('does not wait for a cycle when the removal tells the network nothing', async () => {
      await globalStateStub.announceCycle.acquire();
      const outcome = await Promise.race([
        appUninstaller.uninstallApplication('silent', { forceKill: true, background: true }).then(() => 'removed'),
        new Promise((resolve) => { setTimeout(() => resolve('waited'), 40); }),
      ]);
      expect(outcome, 'a silent removal queued behind an announcement it cannot contradict').to.equal('removed');
    });
  });

  describe('denyPorts closes each port by the methods it was opened with', () => {
    it('asks the firewall for a ufw-opened port, the router for a upnp-opened one, both for both, neither for none', async () => {
      await appUninstaller.denyPorts([
        { port: 1, opened: ['ufw'] }, { port: 2, opened: ['upnp'] }, { port: 3, opened: ['ufw', 'upnp'] }, { port: 4, opened: [] },
      ], 'app');

      expect(fluxNetworkHelperStub.deleteAllowPortRule.args.map(([port]) => port)).to.deep.equal([1, 3]);
      expect(portReconcilerStub.release.args).to.deep.equal([[2, 'Flux_App_app'], [3, 'Flux_App_app']]);
    });
  });

  describe('runTeardown stop routing through flux-shutdownd', () => {
    const doc = () => ({
      key: 'myapp',
      name: 'myapp',
      networkName: 'fluxDockerNetwork_myapp',
      forceKill: false,
      reason: 'user-cancel',
      shutdownBudgetSeconds: 30,
      components: [{
        identifier: 'web_myapp', appId: 'fluxweb_myapp', label: 'web', ports: [],
      }],
    });

    it('names the app to the daemon by its identity, and passes the persisted reason + force to beginAppStop', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'rejected_pipeline_active' });
      await appUninstaller.runTeardown(target({ ...doc(), identity: 'bident' }));
      expect(fluxShutdowndClientStub.beginAppStop.calledOnce).to.equal(true);
      const [identity, name, reason, opts] = fluxShutdowndClientStub.beginAppStop.firstCall.args;
      expect(identity).to.equal('bident');
      expect(name).to.equal('myapp');
      expect(reason).to.equal('user-cancel');
      expect(opts.force).to.equal(false);
      // A doc with no replica is a whole-app stop: replica must arrive as
      // definite null, never undefined.
      expect(opts.replica).to.equal(null);
    });

    it('names an app with no identity minted to the daemon by its name', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'rejected_pipeline_active' });
      await appUninstaller.runTeardown(target(doc()));
      expect(fluxShutdowndClientStub.beginAppStop.firstCall.args.slice(0, 2)).to.deep.equal(['myapp', 'myapp']);
    });

    it('scopes the daemon stop to the teardown doc identity (a scale-down never drains the sibling)', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'rejected_pipeline_active' });
      await appUninstaller.runTeardown(target({ ...doc(), replica: 's2' }));
      const opts = fluxShutdowndClientStub.beginAppStop.firstCall.args[3];
      expect(opts.replica).to.equal('s2');
    });

    it('defers (no local stop, no remove) when a node-wide shutdown owns the stop', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'rejected_pipeline_active' });
      await appUninstaller.runTeardown(target(doc()));
      expect(dockerServiceStub.appDockerStop.called).to.equal(false);
      expect(dockerServiceStub.appDockerKill.called).to.equal(false);
      expect(dockerServiceStub.appDockerRemove.called).to.equal(false);
    });

    it('stops locally (appDockerStop, never kill) when the daemon is absent (non-Arcane)', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'not_arcane' });
      // the host teardown after the stop loop touches unmocked deps; the stop loop runs first.
      await appUninstaller.runTeardown(target(doc())).catch(() => {});
      // The BARE identifier: dockerService owns physical naming and prefixes it
      // itself, so handing it the already-prefixed appId asks for fluxfluxweb_myapp.
      expect(dockerServiceStub.appDockerStop.calledWith('web_myapp')).to.equal(true);
      expect(dockerServiceStub.appDockerKill.called).to.equal(false);
    });

    it('skips the local stop when the daemon already drained it (Arcane)', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
      await appUninstaller.runTeardown(target(doc())).catch(() => {});
      expect(dockerServiceStub.appDockerStop.called).to.equal(false);
      expect(dockerServiceStub.appDockerKill.called).to.equal(false);
    });

    // The identity work made getAppIdentifier always-prefix (it used to return an
    // already-prefixed value unchanged), so handing a docker call the physical name
    // now asks for `fluxflux...` and silently matches nothing: the container is left
    // running, the remove is reported as success, and - worst - the presence probe
    // that gates reclaiming host storage also answers "gone" and the volume is
    // unmounted and the appdata deleted under a live container. Both call sites take
    // the BARE identifier, and this pins that contract on the docker seam itself.
    it('hands docker the bare identifier, never the flux-prefixed physical name', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'not_arcane' });
      await appUninstaller.runTeardown(target(doc())).catch(() => {});

      const passed = []
        .concat(dockerServiceStub.appDockerStop.args.map((a) => a[0]))
        .concat(dockerServiceStub.appDockerRemove.args.map((a) => a[0]))
        .concat(dockerServiceStub.getDockerContainer.args.map((a) => a[0]));
      expect(passed.length, 'the teardown reached the docker seam').to.be.greaterThan(0);
      const prefixed = passed.filter((v) => typeof v === 'string' && v.startsWith('flux'));
      expect(prefixed, `physical names passed to dockerService: ${prefixed}`).to.deep.equal([]);
    });

    describe('the app\'s images', () => {
      const withImage = () => ({
        ...doc(),
        components: doc().components.map((c) => ({ ...c, image: 'repo/web:v1' })),
      });

      it('removes the image nothing uses once the app is gone', async () => {
        fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
        dockerServiceStub.dockerListContainers.resolves([]);

        await appUninstaller.runTeardown(target(withImage())).catch(() => {});

        sinon.assert.calledWith(dockerServiceStub.appDockerImageRemove, 'repo/web:v1');
      });

      // Another app's install may have pulled the image and not yet created its
      // container: the image is left for a later pass.
      it('leaves the image while another app is being installed', async () => {
        fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
        dockerServiceStub.dockerListContainers.resolves([]);
        const token = operationRegistry.acquire('otherapp', 'install', 'test');
        try {
          await appUninstaller.runTeardown(target(withImage())).catch(() => {});
        } finally {
          operationRegistry.release('otherapp', token);
        }

        sinon.assert.notCalled(dockerServiceStub.appDockerImageRemove);
      });
    });

    it('force-disconnects endpoints and removes the network even on a graceful teardown (no leak)', async () => {
      fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
      await appUninstaller.runTeardown(target(doc())).catch(() => {});
      // the teardown record carries the resolved network name; removal takes it as the
      // option, so a record that outlives the row still names the right network
      expect(dockerServiceStub.forceRemoveFluxAppDockerNetwork.calledWith(
        null, { networkName: 'fluxDockerNetwork_myapp' },
      )).to.equal(true);
      expect(dockerServiceStub.removeFluxAppDockerNetwork.called).to.equal(false);
    });

    describe('what a replica teardown leaves for a sibling', () => {
      const replicaDoc = () => ({
        ...doc(), replica: 's2', identity: 'bident',
      });
      let deleteSink;
      let forgetApp;
      beforeEach(() => {
        fluxShutdowndClientStub.beginAppStop.resolves({ outcome: 'complete' });
        deleteSink = sinon.spy(telemetrySinkCache, 'deleteSink');
        forgetApp = sinon.spy(appTamperingDetectionService, 'forgetApp');
      });
      afterEach(() => {
        deleteSink.restore();
        forgetApp.restore();
      });

      it('keeps the app\'s network, telemetry sink and content store while a sibling replica stays', async () => {
        installedStub.instancesOf.resolves([installedRecord({ name: 'myapp', owner: '1own' }, { replica: 's1' })]);

        await appUninstaller.runTeardown(target(replicaDoc())).catch(() => {});

        sinon.assert.notCalled(dockerServiceStub.forceRemoveFluxAppDockerNetwork);
        sinon.assert.notCalled(deleteSink);
        sinon.assert.notCalled(forgetApp);
        sinon.assert.notCalled(contentStoreStub.removeApp);
      });

      // The instance being removed is marked owed and still stored: it is not a
      // sibling that stays.
      it('removes them with the last replica', async () => {
        installedStub.instancesOf.callsFake(async (name, opts) => (opts?.includeOwed
          ? [installedRecord({ name, owner: '1own' }, { replica: 's2', owed: target(replicaDoc()).owed })]
          : []));

        await appUninstaller.runTeardown(target(replicaDoc())).catch(() => {});

        sinon.assert.calledWith(dockerServiceStub.forceRemoveFluxAppDockerNetwork, null, { networkName: 'fluxDockerNetwork_myapp' });
        sinon.assert.calledWith(deleteSink, 'myapp');
        sinon.assert.calledOnceWithExactly(forgetApp, 'myapp');
        sinon.assert.calledOnceWithExactly(contentStoreStub.removeApp, 'bident');
      });

      it('deletes the daemon\'s plan of the replica it tore down, by the app\'s identity', async () => {
        installedStub.instancesOf.resolves([installedRecord({ name: 'myapp', owner: '1own' }, { replica: 's1' })]);

        await appUninstaller.runTeardown(target(replicaDoc())).catch(() => {});

        sinon.assert.calledOnceWithExactly(fluxShutdowndClientStub.deleteAppPlanBestEffort, 'bident', 's2');
      });

      it('deletes the plan of an app with no identity minted under its name', async () => {
        await appUninstaller.runTeardown(target({ ...doc(), replica: 's2' })).catch(() => {});

        sinon.assert.calledOnceWithExactly(fluxShutdowndClientStub.deleteAppPlanBestEffort, 'myapp', 's2');
      });

      it('keeps them when the store cannot say whether a sibling stays', async () => {
        installedStub.instancesOf.rejects(new Error('mongo down'));

        await appUninstaller.runTeardown(target(replicaDoc())).catch(() => {});

        sinon.assert.notCalled(dockerServiceStub.forceRemoveFluxAppDockerNetwork);
        sinon.assert.notCalled(contentStoreStub.removeApp);
      });
    });

    it('refuses a second concurrent teardown of the same app (single-flight)', async () => {
      // Hold the first teardown open at the shutdownd stop so the second overlaps it.
      let releaseStop;
      fluxShutdowndClientStub.beginAppStop.onFirstCall().returns(new Promise((resolve) => { releaseStop = resolve; }));
      fluxShutdowndClientStub.beginAppStop.onSecondCall().resolves({ outcome: 'not_arcane' });

      const first = appUninstaller.runTeardown(target(doc())).catch(() => {});
      await appUninstaller.runTeardown(target(doc())); // same key -> single-flight bail, returns at once

      expect(fluxShutdowndClientStub.beginAppStop.callCount, 'the second teardown must not start a second stop').to.equal(1);
      releaseStop({ outcome: 'not_arcane' });
      await first;
    });

    it('an operator force-remove escalates the in-flight graceful drain via the daemon', async () => {
      const settle = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
      // A graceful teardown in flight, held at the drain, registers its escalation.
      let releaseStop;
      fluxShutdowndClientStub.beginAppStop.onFirstCall().returns(new Promise((resolve) => { releaseStop = resolve; }));
      const draining = appUninstaller.runTeardown(target({ ...doc(), identity: 'bident' })).catch(() => {});
      await settle();

      // The in-flight teardown's removal holds the app; an operator force-remove of the
      // same app escalates it and joins it rather than starting a second teardown.
      let finish;
      operationRegistry.submit('myapp', 'remove', () => new Promise((resolve) => { finish = resolve; }), { target: 'myapp' });
      const forced = appUninstaller.uninstallApplication('myapp', { forceKill: true, operatorForce: true });
      await settle();
      sinon.assert.calledOnceWithExactly(fluxShutdowndClientStub.forceAppStop, 'bident', null);

      finish({ status: appUninstaller.UninstallStatus.REMOVED, reason: null });
      expect((await forced).status).to.equal(appUninstaller.UninstallStatus.REMOVED);
      operationRegistry.clear();

      releaseStop({ outcome: 'forced' });
      await draining;
    });
  });

  describe('clearSpawnThrottleForPinnedReinstall (throttle clear on operator removal)', () => {
    const pinnedSpec = (matches = true, hasTargets = true) => ({
      hash: 'pinhash',
      placement: {
        hasTargets: () => hasTargets,
        matchesTarget: () => matches,
        isPinnedTo(nodeInfo) { return this.hasTargets() && this.matchesTarget(nodeInfo); },
      },
    });

    it('clears the throttle for a foreground non-force removal of an app pinned to this node', async () => {
      registryStub.byName.resolves(pinnedSpec());
      globalStateStub.trySpawningGlobalAppCache = new Map([['pinhash', '']]);

      await appUninstaller.clearSpawnThrottleForPinnedReinstall('pinApp', { forceKill: false, background: false });

      expect(globalStateStub.trySpawningGlobalAppCache.has('pinhash')).to.equal(false);
    });

    it('does NOT clear (and does not even look up) for a force removal', async () => {
      registryStub.byName.resolves(pinnedSpec());
      globalStateStub.trySpawningGlobalAppCache = new Map([['pinhash', '']]);

      await appUninstaller.clearSpawnThrottleForPinnedReinstall('pinApp', { forceKill: true, background: false });

      expect(globalStateStub.trySpawningGlobalAppCache.has('pinhash')).to.equal(true);
      expect(registryStub.byName.called).to.equal(false);
    });

    it('does NOT clear (and does not even look up) for a background removal (expiry/cancel)', async () => {
      registryStub.byName.resolves(pinnedSpec());
      globalStateStub.trySpawningGlobalAppCache = new Map([['pinhash', '']]);

      await appUninstaller.clearSpawnThrottleForPinnedReinstall('pinApp', { forceKill: false, background: true });

      expect(globalStateStub.trySpawningGlobalAppCache.has('pinhash')).to.equal(true);
      expect(registryStub.byName.called).to.equal(false);
    });

    it('does NOT clear when the app is not pinned to this node', async () => {
      registryStub.byName.resolves(pinnedSpec(false)); // matchesTarget -> false
      globalStateStub.trySpawningGlobalAppCache = new Map([['pinhash', '']]);

      await appUninstaller.clearSpawnThrottleForPinnedReinstall('pinApp', { forceKill: false, background: false });

      expect(globalStateStub.trySpawningGlobalAppCache.has('pinhash')).to.equal(true);
    });

    it('does NOT clear for an unpinned app (no placement targets)', async () => {
      registryStub.byName.resolves(pinnedSpec(true, false)); // hasTargets -> false
      globalStateStub.trySpawningGlobalAppCache = new Map([['pinhash', '']]);

      await appUninstaller.clearSpawnThrottleForPinnedReinstall('pinApp', { forceKill: false, background: false });

      expect(globalStateStub.trySpawningGlobalAppCache.has('pinhash')).to.equal(true);
    });

    it('is a no-op when the app is no longer globally registered', async () => {
      registryStub.byName.resolves(null);
      globalStateStub.trySpawningGlobalAppCache = new Map([['pinhash', '']]);

      await appUninstaller.clearSpawnThrottleForPinnedReinstall('gone', { forceKill: false, background: false });

      expect(globalStateStub.trySpawningGlobalAppCache.has('pinhash')).to.equal(true);
    });
  });

  describe('collector lifecycle: reverse cascade + orphan sweep', () => {
    const spec = (name) => ({ name, owner: '1own' });

    function warnLogged(substr) {
      return logStub.warn.getCalls().some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    }
    function infoLogged(substr) {
      return logStub.info.getCalls().some((c) => typeof c.args[0] === 'string' && c.args[0].includes(substr));
    }
    const tick = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });

    afterEach(() => {
      operationRegistry.clear();
    });

    it('graceful removal of a follower uninstalls its requiring workload FIRST (the order of the owed marks proves it)', async () => {
      configStub.fluxapps.manageCollectorLifecycle = true;
      hosting(spec);
      relationshipResolverStub.findCascadeWorkloadsRequiring.withArgs('collector').resolves([spec('workload')]);

      await appUninstaller.uninstallApplication('collector', { forceKill: false, background: true });

      expect(infoLogged('Reverse dependency cascade: uninstalling workload workload'), 'cascade announced').to.equal(true);
      expect(warnLogged('APP REMOVAL TRIGGERED: workload'), 'nested workload removal ran').to.equal(true);
      // The workload's instance is marked owed before the collector's own.
      const keys = installedStub.markOwed.getCalls().map((c) => c.args[0]);
      expect(keys.indexOf('workload'), 'workload marked owed').to.be.at.least(0);
      expect(keys.indexOf('workload')).to.be.lessThan(keys.indexOf('collector'));
    });

    // A consumer mid-operation stops for its removal like any app, and the follower
    // waits for it: a consumer never outlives its dependency, drained or killed.
    [false, true].forEach((forceKill) => {
      it(`a ${forceKill ? 'forced' : 'graceful'} cascade stops a consumer's operation and removes the consumer before the follower`, async () => {
        configStub.fluxapps.manageCollectorLifecycle = true;
        hosting(spec);
        relationshipResolverStub.findCascadeWorkloadsRequiring.withArgs('collector').resolves([spec('workload')]);
        const token = operationRegistry.acquire('workload', 'redeploy', 'the-redeploy');
        const removal = appUninstaller.uninstallApplication('collector', { forceKill, background: true });
        await tick();
        expect(operationRegistry.signalOf('workload', token).aborted, 'the consumer\'s redeploy was asked to stop').to.equal(true);
        expect(installedStub.markOwed.getCalls().map((c) => c.args[0]), 'the follower waits for its consumer').to.not.include('collector');

        operationRegistry.release('workload', token);
        expect((await removal).status).to.equal(appUninstaller.UninstallStatus.REMOVED);
        const keys = installedStub.markOwed.getCalls().map((c) => c.args[0]);
        expect(keys.indexOf('workload'), 'consumer marked owed').to.be.at.least(0);
        expect(keys.indexOf('workload')).to.be.lessThan(keys.indexOf('collector'));
      });
    });

    it('a removal that names no replica marks every instance owed - pinned included', async () => {
      // A pinned app's instances carry replica names: a removal of the app
      // takes each of them, not a loose instance it never had.
      hosting(spec, ['s1', 's2']);

      await appUninstaller.uninstallApplication('pinnedapp', { forceKill: true, background: true });

      expect(installedStub.markOwed.getCalls().map((c) => c.args.slice(0, 2))).to.deep.equal([['pinnedapp', 's1'], ['pinnedapp', 's2']]);
      sinon.assert.notCalled(installedStub.byReplica);
    });

    it('wants none of the app\'s router ports from the commit, before its teardown releases them', async () => {
      hosting(spec);
      instanceResourcesStub.byInstance.resolves(resourcesOf({
        [`c${'w'.repeat(52)}`]: {
          identifier: 'web_pinnedapp',
          image: { reference: 'img', digest: null },
          hostPorts: [{ port: 31_001, opened: ['upnp'] }, { port: 31_002, opened: ['ufw'] }],
          volume: null,
          mountSources: [],
          syncFolder: null,
          aliases: [],
          mesh: null,
          tls: null,
        },
      }));

      await appUninstaller.uninstallApplication('pinnedapp', { forceKill: true, background: true });

      sinon.assert.calledOnceWithExactly(portReconcilerStub.unwant, 31_001);
      if (portReconcilerStub.release.called) {
        expect(portReconcilerStub.unwant.calledBefore(portReconcilerStub.release), 'unwanted before the release').to.equal(true);
      }
    });

    it('a replica-named removal marks only that instance owed', async () => {
      hosting(spec, ['s1', 's2']);

      await appUninstaller.uninstallApplication('pinnedapp', { forceKill: true, background: true, replica: 's1' });

      sinon.assert.calledOnce(installedStub.markOwed);
      sinon.assert.calledWith(installedStub.markOwed, 'pinnedapp', 's1');
    });

    // The cascade is a correctness invariant - a consumer must never outlive
    // its dependency - so it fires whatever the removal's urgency. Force
    // decides the MANNER, and it propagates: the consumers come down
    // consumer-first like any cascade, but killed rather than drained.
    it('a force-kill cascades too, and the force propagates to the consumers', async () => {
      configStub.fluxapps.manageCollectorLifecycle = true;
      hosting(spec);
      relationshipResolverStub.findCascadeWorkloadsRequiring.withArgs('collector').resolves([spec('workload')]);

      await appUninstaller.uninstallApplication('collector', { forceKill: true, background: true });

      expect(warnLogged('APP REMOVAL TRIGGERED: workload | forceKill=true'), 'the consumer is removed in the same manner').to.equal(true);
      const keys = installedStub.markOwed.getCalls().map((c) => c.args[0]);
      expect(keys.indexOf('workload'), 'consumer-first ordering holds under force').to.be.at.least(0);
      expect(keys.indexOf('workload')).to.be.lessThan(keys.indexOf('collector'));
    });

    // The installer's failed-install cleanups remove an app the network still
    // wants here - the spawner retries it - so tearing its consumers down
    // would churn them for nothing. Intent is its own axis: those callers say
    // so explicitly, and everyone else keeps the invariant by default.
    it('a caller stating cascade:false skips the cascade', async () => {
      configStub.fluxapps.manageCollectorLifecycle = true;
      hosting(spec);

      await appUninstaller.uninstallApplication('collector', { forceKill: true, background: true, cascade: false });

      expect(relationshipResolverStub.findCascadeWorkloadsRequiring.called).to.equal(false);
    });

    // A replica removal leaves the app present on the node - nothing a
    // consumer depends on has gone, so there is nothing to cascade.
    it('a replica-scoped removal never cascades', async () => {
      configStub.fluxapps.manageCollectorLifecycle = true;
      hosting(spec);

      await appUninstaller.uninstallApplication('collector', { forceKill: false, background: true, replica: 's1' });

      expect(relationshipResolverStub.findCascadeWorkloadsRequiring.called).to.equal(false);
    });

    it('does not cascade with the lifecycle toggle off (default)', async () => {
      hosting(spec);

      await appUninstaller.uninstallApplication('collector', { forceKill: false, background: true });

      expect(relationshipResolverStub.findCascadeWorkloadsRequiring.called).to.equal(false);
    });

    it('a graceful workload removal triggers the deferred orphan sweep', async () => {
      configStub.fluxapps.manageCollectorLifecycle = true;
      hosting(spec);
      relationshipResolverStub.isPureFollowerApp.resolves(false);

      const result = await appUninstaller.uninstallApplication('workload', { forceKill: false, background: true });
      expect(result.status).to.equal(appUninstaller.UninstallStatus.REMOVED);
      await tick();

      expect(relationshipResolverStub.findUnrequiredInstalledDependencies.called, 'sweep ran after the removal settled').to.equal(true);
    });

    it('a force-kill of a follower does NOT trigger the sweep', async () => {
      configStub.fluxapps.manageCollectorLifecycle = true;
      hosting(spec);
      relationshipResolverStub.isPureFollowerApp.resolves(true);

      await appUninstaller.uninstallApplication('collector', { forceKill: true, background: true });
      await tick();

      expect(relationshipResolverStub.findUnrequiredInstalledDependencies.called).to.equal(false);
    });

    it('removeUnrequiredDependencies unwinds a chain until no orphans remain, consumer-first', async () => {
      const datadog = spec('datadog');
      const alloy = spec('alloy');
      // The resolver returns orphans already ordered consumer-first — it holds
      // the resolved views the ordering depends on. This exercises the unwind
      // loop; the ordering itself is covered in the resolver's own suite.
      relationshipResolverStub.findUnrequiredInstalledDependencies.onCall(0).resolves([datadog, alloy]);
      relationshipResolverStub.findUnrequiredInstalledDependencies.onCall(1).resolves([alloy]);
      relationshipResolverStub.findUnrequiredInstalledDependencies.onCall(2).resolves([]);

      await appUninstaller.removeUnrequiredDependencies();

      const removals = logStub.info.getCalls()
        .map((c) => c.args[0])
        .filter((m) => typeof m === 'string' && m.startsWith('Dependency cleanup: removing'));
      expect(removals[0]).to.include('datadog');
      expect(removals[1]).to.include('alloy');
    });

    it('re-runs the sweep when a trigger arrives mid-pass (dirty flag), never dropping it', async () => {
      let releaseFind;
      relationshipResolverStub.findUnrequiredInstalledDependencies.returns(new Promise((resolve) => { releaseFind = resolve; }));

      const first = appUninstaller.removeUnrequiredDependencies();
      await tick(); // past the identity reads, parked inside the first find pass
      const second = appUninstaller.removeUnrequiredDependencies();
      await second; // the concurrent trigger returns immediately, marking the running sweep dirty
      expect(relationshipResolverStub.findUnrequiredInstalledDependencies.callCount).to.equal(1);

      releaseFind([]); // first pass finds nothing to remove...
      await first;
      // ...but the dirty flag forces one more pass instead of dropping the concurrent trigger.
      expect(relationshipResolverStub.findUnrequiredInstalledDependencies.callCount).to.equal(2);
    });

    it('the sweep passes this node\'s identity so a standalone self-hold can be judged', async () => {
      relationshipResolverStub.findUnrequiredInstalledDependencies.resolves([]);

      await appUninstaller.removeUnrequiredDependencies();

      const { nodeIdentity } = relationshipResolverStub.findUnrequiredInstalledDependencies.firstCall.args[0];
      expect(nodeIdentity).to.eql({ ip: '7.7.7.7:16127', outpoint: 'txh:0', operator: 'nodepubkey' });
    });
  });

});
