'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');
const portManagerModule = require('../../ZelBack/src/services/appNetwork/portManager');
const upnpService = require('../../ZelBack/src/services/upnpService');
const portReconciler = require('../../ZelBack/src/services/portReconciler');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const localRemovalQueue = require('../../ZelBack/src/services/appLifecycle/localRemovalQueue');

// what portReconciler.keep answers for a port mapped, and for one the router refused
const MAPPED = {
  mapped: true, code: null, reason: null, routerWide: false,
};
const REFUSED = {
  mapped: false, code: 728, reason: 'TCP 31000 not mapped: UPnP error 728: NoPortMapsAvailable (action: AddPortMapping)', routerWide: true,
};

// ── Mock helpers ──────────────────────────────────────────────────

/**
 * Given a raw/plain spec object (v1, v2-3, or v4+), extract ports the way
 * the real DeploymentSpec does.
 */
function extractPorts(spec) {
  if (!spec) return [];
  if (spec.compose) {
    const all = [];
    for (const c of spec.compose) {
      if (c.ports) all.push(...c.ports);
    }
    return [...new Set(all)].sort((a, b) => a - b);
  }
  if (spec.ports) return [...spec.ports];
  if (spec.port) return [spec.port];
  return [];
}

function mockDeployment(spec) {
  const ports = extractPorts(spec);
  return {
    appName: spec.name,
    // Resolved, never null: an app that stated no identity had its identifiers
    // built from its name, so that is what DeploymentSpec.identity reports.
    identity: spec.identity ?? spec.name,
    allHostPorts() { return ports; },
  };
}

function makeStubs() {
  const registryStub = {
    byNames: sinon.stub().resolves([]),
  };

  const deploymentProviderStub = {
    listInstalledDeployments: sinon.stub().resolves([]),
    buildDeployment: sinon.stub().callsFake(async (inst) => mockDeployment(inst)),
    // Delegates at call time so per-test overrides of buildDeployment flow
    // through the plural entry the port collector uses.
    get buildDeployments() {
      const single = this.buildDeployment;
      return async (inst) => {
        const deployment = await single(inst);
        return deployment ? [deployment] : [];
      };
    },
  };

  const verificationHelperStub = {
    signMessage: sinon.stub().resolves('test-signature'),
  };

  return { registryStub, deploymentProviderStub, verificationHelperStub };
}

function buildProxyquireMap(stubs, overrides = {}) {
  const fluxNet = overrides.fluxNetworkHelper || {};
  const upnp = overrides.upnpService || {};
  return {
    config: asConfig({
      server: { apiport: 16_127 },
      fluxapps: {
        // The reachability probe's knobs. Read through config.get, so a probe
        // test without them throws rather than silently taking a default.
        portTestPeerTimeoutMs: 5,
        portTestBindDelayMs: 0,
        portTestPropagationDelayMs: 0,
        portTestMaxAttempts: 5,
        portTestPeerQueryCount: 3,
        portTestMaxRounds: 3,
        portTestPrefixLength: 16,
        ...(overrides.fluxapps || {}),
      },
    }),
    axios: overrides.axios || { post: sinon.stub().resolves({ data: { status: 'success' } }) },
    '../dbHelper': {},
    '../appDatabase/appRecords': { registry: () => stubs.registryStub },
    '../appRuntime/deploymentProvider': stubs.deploymentProviderStub,
    '../utils/appConstants': {
      localAppsInformation: 'zelappsinformation',
      globalAppsInformation: 'zelappsglobalinformation',
      appsFolder: '/tmp/fluxapps/',
    },
    '../utils/socketAddressUtils': {
      extractIp: (addr) => (addr ? addr.split(':')[0] : null),
      extractPort: (addr) => (addr && addr.includes(':') ? Number(addr.split(':')[1]) : 16_127),
    },
    '../utils/fluxHttpTestServer': {
      // The real one listens on the port and serves the token back. These tests
      // are about what the probe CONCLUDES from peer answers, so the bind is
      // faked - but it has to emit 'listening', or the probe never gets past it.
      FluxHttpTestServer: overrides.FluxHttpTestServer || class {
        constructor(token) { this.token = token; this.handlers = {}; }

        once(event, handler) { this.handlers[event] = handler; return this; }

        removeAllListeners() { return this; }

        listen() { setImmediate(() => this.handlers.listening && this.handlers.listening()); }

        close(cb) { if (cb) cb(); }
      },
    },
    '../utils/fluxUdpTestServer': {
      // The UDP half of the same fake: nothing is bound, and the probe's
      // conclusions come from the peers' answers.
      FluxUdpTestServer: overrides.FluxUdpTestServer || class {
        allow() { return this; }

        async listen() { return this; }

        close() { return this; }
      },
    },
    '../fluxNetworkHelper': {
      getLocalSocketAddress: sinon.stub().resolves('127.0.0.1:16127'),
      setUdpReachability: sinon.stub(),
      getFluxNodePrivateKey: sinon.stub().resolves('testprivkey'),
      getFluxNodePublicKey: sinon.stub().resolves('testpubkey'),
      isFirewallActive: sinon.stub().resolves(false),
      allowPort: sinon.stub().resolves(true),
      deleteAllowPortRule: sinon.stub().resolves(true),
      isPortBanned: sinon.stub().returns(false),
      isPortUPNPBanned: sinon.stub().returns(false),
      ...fluxNet,
    },
    '../upnpService': {
      isUPNP: sinon.stub().returns(false),
      setupUPNP: sinon.stub().resolves(true),
      ...upnp,
    },
    '../verificationHelper': stubs.verificationHelperStub,
    '../networkStateService': {
      getRandomSocketAddress: sinon.stub().resolves('192.168.1.1:16127'),
      getRandomExternalObserver: sinon.stub().resolves('192.168.1.1:16127'),
      // The reachability probe draws a diverse SAMPLE per round, not one peer.
      getRandomSocketAddressSample: sinon.stub().resolves([]),
      ...(overrides.networkStateService || {}),
    },
    '../utils/nodeSigner': {
      nodeSigner: sinon.stub().resolves({ pubKey: 'testpubkey', sign: () => 'testsig' }),
      ...(overrides.nodeSigner || {}),
    },
    '../utils/fluxEventBus': {
      publish: sinon.stub(),
      checkpoint: sinon.stub().resolves(),
      Checkpoint: { INSTALL_PORT_TEST_LISTENING: 'install:portTestListening' },
      ...(overrides.fluxEventBus || {}),
    },
    '../serviceHelper': {
      ensureNumber: (v) => Number(v),
      delay: sinon.stub().resolves(),
      ...(overrides.serviceHelper || {}),
    },
    // lazily required inside restoreAppsPortsSupport's sustained-failure removal
    '../appLifecycle/appUninstaller': overrides.appUninstaller || { uninstallApplication: sinon.stub().resolves() },
    '../../lib/log': {
      info: sinon.stub(),
      warn: sinon.stub(),
      error: sinon.stub(),
    },
  };
}

function loadPortManager(stubs, overrides = {}) {
  return proxyquire('../../ZelBack/src/services/appNetwork/portManager',
    buildProxyquireMap(stubs, overrides));
}

// ── Tests ─────────────────────────────────────────────────────────

describe('portManager tests', () => {
  let portManager;
  let stubs;
  let originalUserConfig;

  before(() => {
    originalUserConfig = globalThis.userconfig;
    globalThis.userconfig = {
      initial: { apiport: 16_127 },
    };
  });

  after(() => {
    globalThis.userconfig = originalUserConfig;
  });

  beforeEach(() => {
    stubs = makeStubs();
    portManager = loadPortManager(stubs);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('port conflicts across two apps sharing one name', () => {
    // A name is briefly held by two apps at once - the one expiring and the one
    // re-registering it. They are different apps with different data, and only
    // their identity says so.
    it('refuses the port when a leftover install of the PREVIOUS holder still has it', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'myapp', identity: 'myapp', version: 3, ports: [30_001] },
      ].map(mockDeployment));

      const incoming = mockDeployment({ name: 'myapp', identity: 'a1b2c3d4e5f6', version: 3, ports: [30_001] });

      let err;
      try {
        await portManager.ensureApplicationPortsNotUsed(incoming, []);
      } catch (e) { err = e; }

      expect(err, 'a name match must not read as "myself"').to.be.an('error');
      expect(err.message).to.include('port 30001 already used');
    });

    // The co-located case: one replica installed here, a second assigned to the
    // same node with its own hostPort override. The app's GLOBAL spec carries
    // every replica's port, so the incoming replica meets its own app in the
    // port map — a match on the app it IS, not a different one.
    it('allows a second co-located replica whose port its own global spec already lists', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'myapp', identity: 'a1b2c3d4e5f6', version: 3, ports: [36_020] },
      ].map(mockDeployment));
      stubs.registryStub.byNames.resolves([
        { name: 'myapp', identity: 'a1b2c3d4e5f6', version: 3, ports: [36_020, 36_021] },
      ]);

      const incomingReplica = mockDeployment({
        name: 'myapp', identity: 'a1b2c3d4e5f6', version: 3, ports: [36_021],
      });

      expect(await portManager.ensureApplicationPortsNotUsed(incomingReplica, ['myapp'])).to.equal(true);
    });

    it('still allows an app to keep its own ports across an update', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'myapp', identity: 'a1b2c3d4e5f6', version: 3, ports: [30_001] },
      ].map(mockDeployment));

      const sameApp = mockDeployment({ name: 'myapp', identity: 'a1b2c3d4e5f6', version: 3, ports: [30_001] });

      expect(await portManager.ensureApplicationPortsNotUsed(sameApp, [])).to.equal(true);
    });
  });

  describe('assignedPortsInstalledApps tests', () => {
    it('should return ports assigned by installed apps', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'App1', version: 3, ports: [30_001, 30_002] },
        { name: 'App2', version: 3, ports: [30_003, 30_004] },
      ].map(mockDeployment));

      const result = await portManager.assignedPortsInstalledApps();

      expect(result).to.be.an('array').with.lengthOf(2);
      const app1 = result.find((app) => app.name === 'App1');
      expect(app1).to.exist;
      expect(app1.ports).to.include(30_001);
      expect(app1.ports).to.include(30_002);
    });

    it('should handle version 1 apps', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'OldApp', version: 1, port: 30_005 },
      ].map(mockDeployment));

      const result = await portManager.assignedPortsInstalledApps();

      const oldApp = result.find((app) => app.name === 'OldApp');
      expect(oldApp).to.exist;
      expect(oldApp.ports).to.include(30_005);
    });

    it('should handle version 4+ compose apps', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        {
          name: 'ComposedApp',
          version: 4,
          compose: [
            { name: 'Component1', ports: [30_006, 30_007] },
            { name: 'Component2', ports: [30_008] },
          ],
        },
      ].map(mockDeployment));

      const result = await portManager.assignedPortsInstalledApps();

      const composedApp = result.find((app) => app.name === 'ComposedApp');
      expect(composedApp).to.exist;
      expect(composedApp.ports).to.include(30_006);
      expect(composedApp.ports).to.include(30_007);
      expect(composedApp.ports).to.include(30_008);
    });
  });

  describe('ensureApplicationPortsNotUsed tests', () => {
    it('should pass if ports are not used', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'ExistingApp', version: 3, ports: [30_001, 30_002] },
      ].map(mockDeployment));

      const deployment = mockDeployment({ name: 'NewApp', version: 3, ports: [30_010, 30_011] });
      const result = await portManager.ensureApplicationPortsNotUsed(deployment, []);

      expect(result).to.be.true;
    });

    it('should throw error if port is already used by different app', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'ExistingApp', version: 3, ports: [30_001, 30_002] },
      ].map(mockDeployment));

      const deployment = mockDeployment({ name: 'NewApp', version: 3, ports: [30_001, 30_011] });

      try {
        await portManager.ensureApplicationPortsNotUsed(deployment, []);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('port 30001 already used');
      }
    });

    it('should allow same app to use its own ports', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'ExistingApp', version: 3, ports: [30_001, 30_002] },
      ].map(mockDeployment));

      const deployment = mockDeployment({ name: 'ExistingApp', version: 3, ports: [30_001, 30_002] });
      const result = await portManager.ensureApplicationPortsNotUsed(deployment, []);

      expect(result).to.be.true;
    });

    it('should handle version 1 apps with conflicting port', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'ExistingApp', version: 3, ports: [30_001, 30_002] },
      ].map(mockDeployment));

      const deployment = mockDeployment({ name: 'OldNewApp', version: 1, port: 30_001 });

      try {
        await portManager.ensureApplicationPortsNotUsed(deployment, []);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('port 30001 already used');
      }
    });

    it('should handle version 4+ compose apps with conflicting port', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'ExistingApp', version: 3, ports: [30_001, 30_002] },
      ].map(mockDeployment));

      const deployment = mockDeployment({
        name: 'NewComposedApp',
        version: 4,
        compose: [
          { name: 'Component1', ports: [30_001] },
          { name: 'Component2', ports: [30_020] },
        ],
      });

      try {
        await portManager.ensureApplicationPortsNotUsed(deployment, []);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('port 30001 already used');
      }
    });
  });



  describe('getAllUsedPorts tests', () => {
    it('should return all used ports without duplicates', async () => {
      stubs.deploymentProviderStub.listInstalledDeployments.resolves([
        { name: 'App1', version: 3, ports: [30_001, 30_002] },
        { name: 'App2', version: 3, ports: [30_002, 30_003] },
      ].map(mockDeployment));

      const result = await portManager.getAllUsedPorts();

      expect(result).to.be.an('array');
      expect(result).to.include(30_001);
      expect(result).to.include(30_002);
      expect(result).to.include(30_003);
      expect(result.length).to.equal(new Set(result).size);
    });
  });

  describe('restoreFluxPortsSupport tests', () => {
    it('should setup firewall rules when firewall is active', async () => {
      const fluxNetOverride = {
        isFirewallActive: sinon.stub().resolves(true),
        allowPort: sinon.stub().resolves(true),
      };

      const localPm = loadPortManager(stubs, { fluxNetworkHelper: fluxNetOverride });

      await localPm.restoreFluxPortsSupport();

      sinon.assert.called(fluxNetOverride.allowPort);
    });

    it('should setup UPNP when UPNP is active', async () => {
      const upnpOverride = {
        isUPNP: sinon.stub().returns(true),
        setupUPNP: sinon.stub().resolves(true),
      };

      const localPm = loadPortManager(stubs, { upnpService: upnpOverride });

      await localPm.restoreFluxPortsSupport();

      sinon.assert.called(upnpOverride.setupUPNP);
    });

    it('should handle errors gracefully', async () => {
      const fluxNetOverride = {
        isFirewallActive: sinon.stub().rejects(new Error('Firewall error')),
      };

      const localPm = loadPortManager(stubs, { fluxNetworkHelper: fluxNetOverride });

      // Should not throw
      await localPm.restoreFluxPortsSupport();
    });
  });

  describe('restoreAppsPortsSupport tests', () => {
    afterEach(() => {
      sinon.restore();
      portManagerModule.upnpMapFailures.clear();
    });

    beforeEach(() => {
      // what installations want mapped: App1's one port
      sinon.stub(portReconciler, 'desiredAppPorts').returns([{ port: 30_001, description: 'Flux_App_App1' }]);
      sinon.stub(upnpService, 'isUPNP').returns(false);
      sinon.stub(fluxNetworkHelper, 'isFirewallActive').resolves(false);
      sinon.stub(fluxNetworkHelper, 'allowPort').resolves(true);
      sinon.stub(portReconciler, 'keep').resolves(MAPPED);
      sinon.stub(serviceHelper, 'delay').resolves();
      sinon.stub(localRemovalQueue, 'queueRemovals');
      portManagerModule.upnpMapFailures.clear();
    });

    it('should write no host firewall rule for app ports, even with the firewall active', async () => {
      fluxNetworkHelper.isFirewallActive.resolves(true);
      upnpService.isUPNP.returns(true);

      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.notCalled(fluxNetworkHelper.allowPort);
      sinon.assert.called(portReconciler.keep);
    });

    it('renews each port installations want, by its port, app by app', async () => {
      portReconciler.desiredAppPorts.returns([
        { port: 30_001, description: 'Flux_App_App1' },
        { port: 30_003, description: 'Flux_App_App2' },
        { port: 30_002, description: 'Flux_App_App1' },
      ]);
      upnpService.isUPNP.returns(true);

      await portManagerModule.restoreAppsPortsSupport();

      expect(portReconciler.keep.getCalls().map((call) => call.args[0])).to.deep.equal([30_001, 30_002, 30_003]);
    });

    it('renews nothing installations do not want, whatever the installed apps hold', async () => {
      portReconciler.desiredAppPorts.returns([]);
      upnpService.isUPNP.returns(true);

      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.notCalled(portReconciler.keep);
    });

    it('should handle errors gracefully', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.rejects(new Error('UPnP error'));

      // Should not throw
      await portManagerModule.restoreAppsPortsSupport();
    });

    it('counts no failure of an app whose port no installation wants by its turn', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves({
        mapped: false, code: null, reason: '30_001 not wanted by an installation', routerWide: false, released: true,
      });

      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.calledOnce(portReconciler.keep);
      sinon.assert.notCalled(serviceHelper.delay);
      expect(portManagerModule.upnpMapFailures.has('App1')).to.equal(false);
    });

    it('should NOT remove an app on a single UPNP mapping failure', async () => {
      // the incident regression: one failed map used to escalate straight to
      // removeAppLocally(force, sendMessage) - a transient router blip nuked
      // a running app and broadcast its removal to the network
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);

      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      expect(portManagerModule.upnpMapFailures.get('App1').cycles).to.equal(1);
    });

    it('asks for each port once a pass, and counts a refusal as the app\'s failed cycle', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.onFirstCall().resolves(REFUSED);
      portReconciler.keep.resolves(MAPPED);

      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.calledOnce(portReconciler.keep);
      sinon.assert.notCalled(serviceHelper.delay);
      expect(portManagerModule.upnpMapFailures.get('App1').cycles).to.equal(1);
    });

    it('should not remove before the sustained window even after enough failing cycles', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);

      await portManagerModule.restoreAppsPortsSupport();
      await portManagerModule.restoreAppsPortsSupport();
      await portManagerModule.restoreAppsPortsSupport();

      // 3 consecutive cycles, but wall-clock window not yet elapsed
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
      expect(portManagerModule.upnpMapFailures.get('App1').cycles).to.equal(3);
    });

    it('should remove and broadcast only after sustained failure (cycles AND window)', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);
      const nowMonotonicMs = Number(process.hrtime.bigint() / 1_000_000n);
      portManagerModule.upnpMapFailures.set('App1', {
        cycles: 2,
        firstFailureAtMs: nowMonotonicMs - (31 * 60 * 1000),
      });

      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.calledOnceWithExactly(localRemovalQueue.queueRemovals, ['App1']);
      expect(portManagerModule.upnpMapFailures.has('App1')).to.be.false;
    });

    it('queues each app past its limit for removal, and waits for nothing', async () => {
      portReconciler.desiredAppPorts.returns([
        { port: 30_001, description: 'Flux_App_App1' },
        { port: 30_002, description: 'Flux_App_App2' },
      ]);
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);
      const longAgoMs = Number(process.hrtime.bigint() / 1_000_000n) - (31 * 60 * 1000);
      portManagerModule.upnpMapFailures.set('App1', { cycles: 2, firstFailureAtMs: longAgoMs });
      portManagerModule.upnpMapFailures.set('App2', { cycles: 2, firstFailureAtMs: longAgoMs });

      await portManagerModule.restoreAppsPortsSupport();

      expect(localRemovalQueue.queueRemovals.getCalls().map((call) => call.args[0])).to.deep.equal([['App1'], ['App2']]);
      sinon.assert.notCalled(serviceHelper.delay);
      expect(portReconciler.keep.callCount).to.equal(2);
    });

    it('should clear the failure tracker once mapping succeeds again', async () => {
      upnpService.isUPNP.returns(true);
      portReconciler.keep.resolves(REFUSED);
      await portManagerModule.restoreAppsPortsSupport();
      expect(portManagerModule.upnpMapFailures.get('App1').cycles).to.equal(1);

      portReconciler.keep.resolves(MAPPED);
      await portManagerModule.restoreAppsPortsSupport();

      expect(portManagerModule.upnpMapFailures.has('App1')).to.be.false;
      sinon.assert.notCalled(localRemovalQueue.queueRemovals);
    });

    // boot starts a pass without waiting on it, and the refresh may come round
    // while it runs
    it('should join a pass in progress, so the router is asked once', async () => {
      upnpService.isUPNP.returns(true);
      let answer;
      const asked = new Promise((resolveAsked) => {
        portReconciler.keep.callsFake(() => new Promise((resolve) => { answer = resolve; resolveAsked(); }));
      });

      const first = portManagerModule.restoreAppsPortsSupport();
      await asked;
      const second = portManagerModule.restoreAppsPortsSupport();
      answer(MAPPED);
      await Promise.all([first, second]);

      sinon.assert.calledOnce(portReconciler.keep);
      expect(second).to.equal(first);
    });

    it('should run a new pass once the one in progress has ended', async () => {
      upnpService.isUPNP.returns(true);

      await portManagerModule.restoreAppsPortsSupport();
      await portManagerModule.restoreAppsPortsSupport();

      sinon.assert.calledTwice(portReconciler.keep);
    });
  });

  // THE REACHABILITY PROBE. This file had no coverage of it at all, which is how
  // a rewrite of it could look safe. The property it exists to hold: the peer
  // reads each port and hands back what it found, and the comparison happens
  // HERE against a token the peer was never given - so a neighbour at the same
  // public address cannot pass itself off as this node, and a peer that is old,
  // broken or lying cannot manufacture a token it never saw.
  describe('checkInstallingAppPortAvailable', () => {
    // The peer echoes what it read on each port. Our own token coming back is
    // the proof; anything else is one peer's report. `udp` is what it heard over
    // UDP, absent for a peer that does not probe it.
    const echoes = (ports, token, udp) => ({
      status: 'success',
      data: {
        answered: Object.fromEntries(ports.map((port) => [port, token])),
        ...(udp === undefined ? {} : { udpAnswered: Object.fromEntries(ports.map((port) => [port, udp])) }),
      },
    });

    it('probes nothing at all for an app with no ports', async () => {
      const axiosPost = sinon.stub().resolves({ data: { status: 'success' } });
      const sample = sinon.stub().resolves(['10.1.0.1:16127']);
      portManager = loadPortManager(stubs, {
        axios: { post: axiosPost },
        networkStateService: { getRandomSocketAddressSample: sample },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([]);

      // A portless app has nothing that a peer's silence could be about, and the
      // probe can spend every round's timeout before answering "nothing was
      // learned". Its install must not hinge on reaching a random peer.
      expect(verdict.ok).to.equal(true);
      expect(verdict.reason).to.equal('noPorts');
      sinon.assert.notCalled(sample);
      sinon.assert.notCalled(axiosPost);
    });

    it('one peer returning this node\'s own token over TCP and UDP settles it', async () => {
      let token = null;
      const FakeServer = class {
        constructor(t) { token = t; this.handlers = {}; }

        once(event, handler) { this.handlers[event] = handler; return this; }

        removeAllListeners() { return this; }

        listen() { setImmediate(() => this.handlers.listening()); }

        close(cb) { if (cb) cb(); }
      };
      const axiosPost = sinon.stub().callsFake(async () => ({ data: echoes([31_000], token, token) }));
      portManager = loadPortManager(stubs, {
        FluxHttpTestServer: FakeServer,
        axios: { post: axiosPost },
        networkStateService: {
          getRandomSocketAddressSample: sinon.stub().resolves(['10.1.0.1:16127']),
        },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([31_000]);

      expect(verdict.ok).to.equal(true);
      expect(verdict.reason).to.equal('proven');
    });

    it('asks a whole round of peers at once, not one at a time', async () => {
      const peers = ['10.1.0.1:16127', '10.2.0.1:16127', '10.3.0.1:16127'];
      let concurrent = 0;
      let peak = 0;
      const axiosPost = sinon.stub().callsFake(async () => {
        concurrent += 1;
        peak = Math.max(peak, concurrent);
        await new Promise((resolve) => { setImmediate(resolve); });
        concurrent -= 1;
        return null;
      });
      const sample = sinon.stub().resolves(peers);
      portManager = loadPortManager(stubs, {
        axios: { post: axiosPost },
        networkStateService: { getRandomSocketAddressSample: sample },
        fluxapps: { portTestMaxRounds: 1 },
      });

      await portManager.checkInstallingAppPortAvailable([31_000]);

      // Reachability is external, so the peer round-trip is the only signal and
      // there is nothing local to wait for. Serially, a round of silent peers
      // costs their timeouts end to end before the install can start.
      expect(peak, 'the round was asked in series').to.equal(3);
      expect(sample.firstCall.args[1]).to.include({ distinctPrefixes: true });
      expect(sample.firstCall.args[1].excludeSocketAddress).to.equal('127.0.0.1:16127');
    });

    it('two peers reading something other than this node refuses the install', async () => {
      const axiosPost = sinon.stub().resolves({ data: echoes([31_000], 'someone-elses-token') });
      portManager = loadPortManager(stubs, {
        axios: { post: axiosPost },
        networkStateService: {
          getRandomSocketAddressSample: sinon.stub().resolves(['10.1.0.1:16127', '10.2.0.1:16127']),
        },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([31_000]);

      expect(verdict.ok).to.equal(false);
      expect(verdict.reason).to.equal('notOurs');
      expect(verdict.port).to.equal(31_000);
      expect(verdict.peers).to.have.lengthOf(2);
    });

    it('one peer alone is a witness, not a verdict', async () => {
      const axiosPost = sinon.stub().resolves({ data: echoes([31_000], 'someone-elses-token') });
      portManager = loadPortManager(stubs, {
        axios: { post: axiosPost },
        networkStateService: {
          // one peer this round, and none left after it
          getRandomSocketAddressSample: sinon.stub().resolves(['10.1.0.1:16127']),
        },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([31_000]);

      // What was not corroborated does not refuse an install - that is what
      // stops the first nodes to upgrade refusing everything while the rest of
      // the network catches up.
      expect(verdict.ok).to.equal(true);
      expect(verdict.reason).to.equal('noOtherObserver');
      expect(verdict.port).to.equal(31_000);
    });

    it('peers that never answer decide nothing', async () => {
      const axiosPost = sinon.stub().rejects(new Error('unreachable'));
      portManager = loadPortManager(stubs, {
        axios: { post: axiosPost },
        networkStateService: {
          getRandomSocketAddressSample: sinon.stub().resolves(['10.1.0.1:16127', '10.2.0.1:16127']),
        },
        // One round, so the loop ends on its own bound. Left to run, it would
        // redraw the same two peers, filter them as already asked and end on
        // "nobody left to ask" - which is a different fact and reads as one.
        fluxapps: { portTestMaxRounds: 1 },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([31_000]);

      expect(verdict.ok).to.equal(true);
      expect(verdict.reason).to.equal('noneAnswered');
      expect(verdict.silent).to.equal(true);
    });

    it('a peer on older code that cannot read ports back is not a witness', async () => {
      const axiosPost = sinon.stub().resolves({ data: { status: 'success', data: {} } });
      portManager = loadPortManager(stubs, {
        axios: { post: axiosPost },
        networkStateService: {
          getRandomSocketAddressSample: sinon.stub().resolves(['10.1.0.1:16127', '10.2.0.1:16127']),
        },
        fluxapps: { portTestMaxRounds: 1 },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([31_000]);

      expect(verdict.ok).to.equal(true);
      expect(verdict.reason).to.equal('noReader');
    });

    it('a banned port is refused before any peer is asked', async () => {
      const sample = sinon.stub().resolves(['10.1.0.1:16127']);
      portManager = loadPortManager(stubs, {
        fluxNetworkHelper: { isPortBanned: sinon.stub().returns(true) },
        networkStateService: { getRandomSocketAddressSample: sample },
      });

      const verdict = await portManager.checkInstallingAppPortAvailable([31_000]);

      expect(verdict.ok).to.equal(false);
      expect(verdict.reason).to.equal('portBanned');
      sinon.assert.notCalled(sample);
    });
  });
});
