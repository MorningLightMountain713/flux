'use strict';

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const sinon = require('sinon');
const log = require('../../ZelBack/src/lib/log');

const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const operationRegistry = require('../../ZelBack/src/services/utils/operationRegistry');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const residentialNodeDosService = require('../../ZelBack/src/services/residentialNodeDosService');
const appEvacuationSafety = require('../../ZelBack/src/services/appLifecycle/appEvacuationSafety');
const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
const appReconciler = require('../../ZelBack/src/services/appMonitoring/appReconciler');
const appGiveUp = require('../../ZelBack/src/services/appLifecycle/appGiveUp');
const peerComponent = require('../../ZelBack/src/services/appMonitoring/peerComponent');
const strandedIndex = require('../../ZelBack/src/services/appMonitoring/strandedIndex');
const deploymentProvider = require('../../ZelBack/src/services/appRuntime/deploymentProvider');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const nodeDownStore = require('../../ZelBack/src/services/appMessaging/nodeDownStore');
const nodeDownService = require('../../ZelBack/src/services/nodeDownService');
const leavingCopy = require('../../ZelBack/src/services/appLifecycle/leavingCopy');
const syncthingIgnorePolicy = require('../../ZelBack/src/services/appSystem/syncthingIgnorePolicy');
const syncthingFolderStateMachine = require('../../ZelBack/src/services/appMonitoring/syncthingFolderStateMachine');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const domain = require('./fixtures/appDomain');
const { loadSpecLibrary, v9Spec, V9_SUBMISSION } = require('./fixtures/fluxSpec');
const { stubHostedInstances, stubRegistry, installedRecord } = require('./fixtures/appRecords');
const hwRequirements = require('../../ZelBack/src/services/appRequirements/hwRequirements');
const handbackTurns = require('../../ZelBack/src/services/utils/handbackTurns');
const updatePlan = require('../../ZelBack/src/services/appLifecycle/updatePlan');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('appGiveUp - handing an app back', () => {
  const LOCAL = '1.2.3.4:16127';
  let publish;
  let uninstall;
  let noteEvacuated;
  let mayEvacuate;
  let geoVerdict;
  let safety;

  const OWN_KEY = '04own';
  const HOLDERS = [
    { key: OWN_KEY, ip: LOCAL, expireAt: new Date(2_000_000_000_000) },
    { key: '04peer', ip: '5.6.7.8:16127', expireAt: new Date(2_000_000_000_000) },
  ];
  const DUE_HEIGHT = 1000;
  const PERIOD = 10;
  // The block times the pass and the one before it fell due on.
  const PASS = { timeMs: 1_800_000_000_000, previousTimeMs: 1_800_000_000_000 - 300_000 };
  let holdersOf;
  let blockCount;

  const deps = () => ({
    height: DUE_HEIGHT,
    pass: PASS,
    dueHeight: DUE_HEIGHT,
    period: PERIOD,
    isElectedPrimary: async () => false,
    runningLocally: async () => false,
  });

  const ok = { ok: true, code: 'READY', reason: 'its turn' };
  const notYet = { ok: false, code: 'DEPARTURE_INTERVAL', reason: 'next departure in 12m' };
  const safe = { safe: true, code: 'SYNCED_ELSEWHERE', reason: '1 synced component held by a peer' };

  const eventsOf = (name) => publish.getCalls()
    .filter((c) => c.args[0] === name).map((c) => c.args[1]);

  // The record appsRepository returns: an RegisteredSpec, whose instance count
  // lives on its spec.
  let installedAppOne;
  before(async () => {
    const spec = await domain.v9Spec({ name: 'appone', instances: 5 });
    installedAppOne = await domain.registeredSpec({ event: await domain.confirmedEvent({ spec }) });
  });

  beforeEach(() => {
    operationRegistry.clear();
    publish = sinon.stub(fluxEventBus, 'publish');
    sinon.stub(residentialNodeDosService, 'isEvacuating').returns(true);
    sinon.stub(residentialNodeDosService, 'listInstalledApps').resolves(['appone', 'apptwo']);
    mayEvacuate = sinon.stub(residentialNodeDosService, 'mayEvacuateApp').returns(ok);
    noteEvacuated = sinon.stub(residentialNodeDosService, 'noteEvacuated');
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves(LOCAL);
    sinon.stub(registryManager, 'appLocation').resolves([{ ip: LOCAL }, { ip: '5.6.7.8:16127' }]);
    holdersOf = sinon.stub(registryManager, 'signedHoldersOf').resolves(HOLDERS);
    sinon.stub(fluxNetworkHelper, 'getFluxNodePublicKey').resolves(OWN_KEY);
    blockCount = sinon.stub(daemonServiceUtils, 'executeCall').withArgs('getBlockCount')
      .resolves({ status: 'success', data: DUE_HEIGHT + 1 });
    stubHostedInstances().byName.resolves(installedRecord(installedAppOne));
    stubRegistry().byName.resolves(installedAppOne);
    geoVerdict = sinon.stub(hwRequirements, 'appGeolocationVerdict').resolves({ verdict: 'PASS', source: null, reason: null });
    safety = sinon.stub(appEvacuationSafety, 'canSafelyRemoveApp').resolves(safe);
    uninstall = sinon.stub(appUninstaller, 'uninstallApplication')
      .resolves({ status: appUninstaller.UninstallStatus.REMOVED, reason: null });
  });

  afterEach(() => {
    sinon.restore();
    operationRegistry.clear();
  });

  it('hands one app back and stops there', async () => {
    // Removing takes the app to N-1; every other draining holder then sees it
    // short and waits while the spawner fills the gap. Two departures in a pass
    // would take a second copy off an app already mid-replacement.
    const result = await appGiveUp.checkAndGiveUpAnApp(deps());

    expect(result.gaveUp).to.equal('appone');
    sinon.assert.calledOnce(uninstall);
    sinon.assert.calledOnceWithExactly(noteEvacuated, 'appone');
  });

  it('hands the safety gate this node\'s deployment and the election it was given', async () => {
    const given = deps();

    await appGiveUp.checkAndGiveUpAnApp(given);

    const safetyDeps = safety.firstCall.args[1];
    expect(safetyDeps.getInstalledDeployment).to.equal(deploymentProvider.getInstalledDeployment);
    expect(safetyDeps.isElectedPrimary).to.equal(given.isElectedPrimary);
  });

  it('paces a departure against the app\'s own instance count', async () => {
    await appGiveUp.checkAndGiveUpAnApp(deps());

    expect(mayEvacuate.firstCall.args[2]).to.equal(5);
  });

  describe('the hand-back turn', () => {
    it('asks the turn rule with the app\'s signed holders at the pass\'s block time, this node\'s key and the pass', async () => {
      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledWithExactly(holdersOf, 'appone', PASS.timeMs);
      expect(mayEvacuate.firstCall.args).to.deep.equal([HOLDERS, OWN_KEY, 5, PASS]);
    });

    it('says what it judged the turn on, for every app it considers', async () => {
      await appGiveUp.checkAndGiveUpAnApp(deps());

      const turn = residentialNodeDosService.turnOf(PASS.timeMs);
      const keys = HOLDERS.map((holder) => holder.key);
      expect(eventsOf('giveUp:turn')[0]).to.deep.equal({
        appName: 'appone',
        dueHeight: DUE_HEIGHT,
        turn,
        previousTurn: residentialNodeDosService.turnOf(PASS.previousTimeMs),
        owner: residentialNodeDosService.turnOwner(keys, turn),
        holders: keys,
      });
    });

    it('does not make a removal the chain has outrun since the pass decided it', async () => {
      blockCount.resolves({ status: 'success', data: DUE_HEIGHT + PERIOD });

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      expect(uninstall.called).to.be.false;
      expect(eventsOf('giveUp:decisionStale')).to.deep.equal([{ appName: 'appone', dueHeight: DUE_HEIGHT, tip: DUE_HEIGHT + PERIOD }]);
    });

    it('does not make a removal when the chain\'s height cannot be read', async () => {
      blockCount.resolves({ status: 'error', data: { message: 'down' } });

      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(uninstall.called).to.be.false;
    });
  });

  it('does nothing at all when the node is not evacuating and every app is placed', async () => {
    residentialNodeDosService.isEvacuating.returns(false);

    const result = await appGiveUp.checkAndGiveUpAnApp(deps());

    expect(result).to.deep.equal({ considered: 0, gaveUp: null });
    expect(uninstall.called).to.be.false;
  });

  describe('a node the location table places outside an app\'s geolocation', () => {
    const tableFail = { verdict: 'FAIL', source: 'table', reason: 'App specs of geolocation set is not matching to run on node geolocation. Aborting.' };
    let mayHandBack;

    beforeEach(() => {
      residentialNodeDosService.isEvacuating.returns(false);
      residentialNodeDosService.listInstalledApps.resolves(['appone']);
      mayHandBack = sinon.stub(handbackTurns, 'mayHandBack').returns(ok);
    });

    it('gives the app up in its turn, by the turn rule alone, and paces no evacuation', async () => {
      geoVerdict.resolves(tableFail);

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal('appone');
      sinon.assert.calledOnceWithExactly(mayHandBack, HOLDERS, OWN_KEY, 5, PASS, residentialNodeDosService.TURN_MS);
      sinon.assert.notCalled(mayEvacuate);
      sinon.assert.notCalled(noteEvacuated);
      expect(eventsOf('giveUp:considered')[0]).to.include({ appName: 'appone', giveUp: true, reason: 'MISPLACED' });
    });

    it('asks the verdict of the app\'s global specification', async () => {
      geoVerdict.resolves(tableFail);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledWithExactly(geoVerdict, installedAppOne.spec);
    });

    it('waits while its turn has not come', async () => {
      geoVerdict.resolves(tableFail);
      mayHandBack.returns({ ok: false, code: 'BELOW_INSTANCE_COUNT', reason: 'app is below its instance count (4/5)' });

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      expect(uninstall.called).to.be.false;
      expect(eventsOf('giveUp:considered')[0]).to.include({ giveUp: false, reason: 'MISPLACED', code: 'BELOW_INSTANCE_COUNT' });
    });

    it('judges an app it is not leaving, and says so', async () => {
      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result).to.deep.equal({ considered: 0, gaveUp: null });
      expect(eventsOf('giveUp:considered')).to.deep.equal([{
        appName: 'appone', giveUp: false, reason: 'NONE', code: null, detail: '',
      }]);
    });

    [
      ['a FAIL on the node\'s own report', { verdict: 'FAIL', source: 'self', reason: 'x' }],
      ['an unproven region', { verdict: 'UNKNOWN', source: null, reason: 'x' }],
    ].forEach(([name, verdict]) => {
      it(`moves nothing on ${name}`, async () => {
        geoVerdict.resolves(verdict);

        const result = await appGiveUp.checkAndGiveUpAnApp(deps());

        expect(result).to.deep.equal({ considered: 0, gaveUp: null });
        expect(uninstall.called).to.be.false;
      });
    });

    it('moves nothing when the app\'s specification cannot be read', async () => {
      stubRegistry().byName.rejects(new Error('database down'));

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result).to.deep.equal({ considered: 0, gaveUp: null });
    });
  });

  // A hand-back is taken now or not at all, and one app's operation holds no
  // other app: the pass passes over the app held and hands back the next.
  it('passes over an app another operation holds, and hands back the next', async () => {
    operationRegistry.acquire('someotherapp', 'install', 'test');
    operationRegistry.acquire('appone', 'backup', 'test');

    const result = await appGiveUp.checkAndGiveUpAnApp(deps());

    expect(result.gaveUp).to.equal('apptwo');
    sinon.assert.neverCalledWith(uninstall, 'appone');
  });

  // The copy the hand-back proves is the copy it removes: from its safety check to
  // its removal nothing else runs on the app.
  it('holds the app as its hand-back from the safety check to the removal, which runs as its step', async () => {
    const heldAt = {};
    safety.callsFake(async (appName) => {
      heldAt.safety = operationRegistry.get(appName)?.type;
      return safe;
    });
    uninstall.callsFake(async (appName, options) => {
      heldAt.removal = operationRegistry.get(appName)?.type;
      heldAt.step = Boolean(options.parent?.token);
      return { status: appUninstaller.UninstallStatus.REMOVED, reason: null };
    });

    const result = await appGiveUp.checkAndGiveUpAnApp(deps());

    expect(result.gaveUp).to.equal('appone');
    expect(heldAt).to.deep.equal({ safety: 'giveup', removal: 'giveup', step: true });
    expect(operationRegistry.isHeld('appone'), 'released once the hand-back ends').to.equal(false);
  });

  // An update this node has not taken because it cannot hold it, or because it is
  // not the kind of node it asks for: handed back in turn, as a misplaced app is.
  describe('a registered specification this node has not taken', () => {
    let updatedAppOne;
    let mayHandBack;
    let planned;
    let shortfall;
    let nodeKind;

    before(async () => {
      updatedAppOne = await domain.registeredSpec({
        event: await domain.confirmedEvent({ spec: await domain.v9Spec({ name: 'appone', instances: 5 }), hash: 'updatedHash' }),
      });
    });

    beforeEach(() => {
      residentialNodeDosService.isEvacuating.returns(false);
      residentialNodeDosService.listInstalledApps.resolves(['appone']);
      mayHandBack = sinon.stub(handbackTurns, 'mayHandBack').returns(ok);
      stubRegistry().byName.resolves(updatedAppOne);
      planned = sinon.stub(updatePlan, 'plannedReplacement').resolves({ replacing: ['the new deployment'] });
      shortfall = sinon.stub(hwRequirements, 'replacementShortfall').resolves(null);
      nodeKind = sinon.stub(hwRequirements, 'nodeKindShortfall').resolves(null);
    });

    it('hands an app it has outgrown back in its turn, counting the node without the app', async () => {
      shortfall.resolves('Insufficient RAM on Flux Node to spawn an application');

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal('appone');
      sinon.assert.calledOnceWithExactly(shortfall, 'appone', ['the new deployment']);
      sinon.assert.calledOnceWithExactly(mayHandBack, HOLDERS, OWN_KEY, 5, PASS, residentialNodeDosService.TURN_MS);
      sinon.assert.notCalled(mayEvacuate);
      sinon.assert.notCalled(noteEvacuated);
    });

    it('hands an app back in its turn when this node is not the kind of node it asks for', async () => {
      nodeKind.resolves('it requires a static IP address and this node is behind NAT');

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal('appone');
      sinon.assert.calledOnceWithExactly(nodeKind, updatedAppOne);
    });

    it('keeps running it until its turn has come', async () => {
      shortfall.resolves('Insufficient RAM on Flux Node to spawn an application');
      mayHandBack.returns({ ok: false, code: 'BELOW_INSTANCE_COUNT', reason: 'app is below its instance count (4/5)' });

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      sinon.assert.notCalled(uninstall);
    });

    it('keeps an app whose registered specification it can take', async () => {
      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      sinon.assert.calledOnce(planned);
      sinon.assert.notCalled(mayHandBack);
      sinon.assert.notCalled(uninstall);
    });

    it('asks nothing of a specification it has taken', async () => {
      stubRegistry().byName.resolves(installedAppOne);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.notCalled(planned);
      sinon.assert.notCalled(nodeKind);
    });

    it('has outgrown nothing when what the node has or holds cannot be read', async () => {
      shortfall.rejects(new Error('Unable to obtain locked system resources by Flux Apps. Aborting.'));

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      sinon.assert.notCalled(uninstall);
    });
  });

  describe('what it reports', () => {
    // The pass says nothing at all when it has nothing to give up, so without
    // these a reader cannot tell "declined" from "never ran".
    it('reports a decision for every app it considered, either way', async () => {
      mayEvacuate.returns(notYet);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(eventsOf('giveUp:considered')).to.deep.equal([
        {
          appName: 'appone', giveUp: false, reason: 'EVACUATION', code: 'DEPARTURE_INTERVAL', detail: 'next departure in 12m',
        },
        {
          appName: 'apptwo', giveUp: false, reason: 'EVACUATION', code: 'DEPARTURE_INTERVAL', detail: 'next departure in 12m',
        },
      ]);
      expect(eventsOf('giveUp:safety'), 'a declined app is never taken to the safety gate').to.have.lengthOf(0);
    });

    it('reports the safety verdict for an app whose turn it is', async () => {
      safety.resolves({ safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds fluxweb_appone in full' });

      await appGiveUp.checkAndGiveUpAnApp(deps());

      const verdicts = eventsOf('giveUp:safety');
      expect(verdicts[0]).to.include({ appName: 'appone', safe: false, code: 'NO_SYNCED_PEER' });
      expect(uninstall.called, 'an unsafe app is not removed').to.be.false;
    });
  });

  // A NODE STUCK HERE IS INVISIBLE WITHOUT THIS. The refusal is one info line,
  // so a node that has refused the same app for a week reads exactly like one
  // that had nothing to hand back. The duration is what separates them, and it
  // is on every line rather than behind a threshold.
  describe('a copy no peer holds', () => {
    const component = {
      name: 'server', identifier: 'server_appone', folderId: 'fluxserver_appone', activeStandby: true,
    };
    const noPeer = {
      safe: false, code: 'NO_SYNCED_PEER', reason: 'no peer', component,
    };
    let repair;
    let probe;

    beforeEach(() => {
      registryManager.appLocation.resolves([{ ip: '5.6.7.8:16127' }, { ip: '9.9.9.9:16127' }, { ip: LOCAL }]);
      safety.resolves(noPeer);
      repair = sinon.stub(strandedIndex, 'repairIfStranded').resolves({ code: 'NOTHING_STRANDED' });
      probe = sinon.stub(peerComponent, 'peerComponentState').resolves(peerComponent.PeerComponent.NOT_RUNNING);
    });

    const runningOn = (address) => probe.withArgs(address).resolves(peerComponent.PeerComponent.RUNNING);

    it('asks about the holder the probe shows running the component', async () => {
      runningOn('9.9.9.9:16127');

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledWithExactly(repair, component.folderId, '9.9.9.9:16127', LOCAL);
      expect(probe.calledWith(LOCAL)).to.equal(false);
      expect(eventsOf('giveUp:strandedIndex')[0]).to.deep.equal({ appName: 'appone', folderId: component.folderId, code: 'NOTHING_STRANDED' });
      sinon.assert.notCalled(uninstall);
    });

    it('does nothing more this pass once a folder has restarted', async () => {
      runningOn('5.6.7.8:16127');
      repair.resolves({ code: strandedIndex.StrandedCode.REFETCHED });

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledOnce(safety);
    });

    it('goes on to the next app when nothing restarted', async () => {
      runningOn('5.6.7.8:16127');

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledTwice(safety);
    });

    it('leaves a copy alone while no holder shows it runs the component', async () => {
      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.notCalled(repair);
      sinon.assert.notCalled(uninstall);
    });

    it('leaves a copy of a component that is not activeStandby alone', async () => {
      runningOn('5.6.7.8:16127');
      safety.resolves({ ...noPeer, component: { ...component, activeStandby: false } });

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.notCalled(repair);
    });

    it('leaves a refusal of any other kind alone', async () => {
      runningOn('5.6.7.8:16127');
      safety.resolves({ ...noPeer, code: 'ONLY_HOST' });

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.notCalled(repair);
    });
  });

  it('holds a pass at its checkpoint before it reads anything', async () => {
    const checkpoint = sinon.stub(fluxEventBus, 'checkpoint').resolves();

    await appGiveUp.checkAndGiveUpAnApp(deps());

    sinon.assert.calledWith(checkpoint, fluxEventBus.Checkpoint.GIVEUP_BEFORE_PASS);
    sinon.assert.callOrder(checkpoint, registryManager.appLocation);
  });

  describe('one pass at a time', () => {
    it('holds a pass at its checkpoint even on a node that is not evacuating', async () => {
      residentialNodeDosService.isEvacuating.returns(false);
      const checkpoint = sinon.stub(fluxEventBus, 'checkpoint').resolves();

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledWith(checkpoint, fluxEventBus.Checkpoint.GIVEUP_BEFORE_PASS);
    });

    it('skips a pass that falls due while one is running, and says so', async () => {
      let release;
      sinon.stub(fluxEventBus, 'checkpoint').onFirstCall().returns(new Promise((resolve) => { release = resolve; }))
        .resolves();
      const first = appGiveUp.checkAndGiveUpAnApp(deps());

      const second = await appGiveUp.checkAndGiveUpAnApp({ ...deps(), height: DUE_HEIGHT + PERIOD });

      expect(second).to.deep.equal({ considered: 0, gaveUp: null, skipped: true });
      expect(eventsOf('giveUp:passSkipped')).to.deep.equal([{ height: DUE_HEIGHT + PERIOD }]);
      release();
      await first;
    });

    it('runs the next pass once the running one has ended, whatever it threw', async () => {
      registryManager.appLocation.rejects(new Error('location read failed'));
      await expect(appGiveUp.checkAndGiveUpAnApp(deps())).to.be.rejectedWith('location read failed');
      registryManager.appLocation.resolves([{ ip: LOCAL }, { ip: '5.6.7.8:16127' }]);

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal('appone');
      expect(eventsOf('giveUp:passStarted')).to.have.lengthOf(2);
      expect(eventsOf('giveUp:passEnded')).to.have.lengthOf(2);
    });
  });

  describe('a refusal says how long it has been refusing', () => {
    let clock;

    beforeEach(() => {
      safety.resolves({ safe: false, code: 'PEER_INCOMPLETE', reason: 'no peer holds a complete copy' });
      appGiveUp.clearRefusals('appone');
      appGiveUp.clearRefusals('apptwo');
      clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    });

    afterEach(() => clock.restore());

    it('says nothing has elapsed on the first refusal', async () => {
      const info = sinon.stub(log, 'info');

      await appGiveUp.checkAndGiveUpAnApp(deps());

      const line = info.getCalls().map((c) => c.args[0]).find((l) => /appone not handed back yet/.test(l));
      expect(line, 'the refusal was not reported').to.not.equal(undefined);
      expect(line).to.include('(refused for 0m)');
    });

    it('reports the whole unbroken stretch, not the time since the last pass', async () => {
      await appGiveUp.checkAndGiveUpAnApp(deps());
      clock.tick(3 * 60 * 60 * 1000);
      const info = sinon.stub(log, 'info');

      await appGiveUp.checkAndGiveUpAnApp(deps());

      const line = info.getCalls().map((c) => c.args[0]).find((l) => /appone not handed back yet/.test(l));
      expect(line, 'a node stuck for hours must not read like one on its first pass').to.include('(refused for 180m)');
    });

    // The duration is an UNBROKEN stretch. Measured from the first refusal ever,
    // a node that refused once last month and is fine now reads as stuck.
    it('starts again when the app stops being a candidate', async () => {
      await appGiveUp.checkAndGiveUpAnApp(deps());
      clock.tick(3 * 60 * 60 * 1000);

      // Nothing to hand back this pass, which ends the stretch.
      mayEvacuate.returns(notYet);
      await appGiveUp.checkAndGiveUpAnApp(deps());
      mayEvacuate.returns(ok);

      const info = sinon.stub(log, 'info');
      await appGiveUp.checkAndGiveUpAnApp(deps());

      const line = info.getCalls().map((c) => c.args[0]).find((l) => /appone not handed back yet/.test(l));
      expect(line).to.include('(refused for 0m)');
    });
  });

  describe('the pacing and the safety halves must BOTH agree', () => {
    it('does not remove an app whose turn has not come, however safe it is', async () => {
      mayEvacuate.returns(notYet);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(safety.called, 'the safety gate is not even asked').to.be.false;
      expect(uninstall.called).to.be.false;
    });

    it('does not remove an app that is not safe, however overdue it is', async () => {
      safety.resolves({ safe: false, code: 'ONLY_HOST', reason: 'this is the only host holding it' });

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(uninstall.called).to.be.false;
      expect(result.gaveUp).to.equal(null);
      expect(noteEvacuated.called, 'and nothing paces a departure that did not happen').to.be.false;
    });
  });

  describe('a copy that can write is stopped and proven before it goes', () => {
    const stop = [{ identifier: 'web_appone', folderId: 'fluxweb_appone', deployComp: {} }];
    const stopRequired = {
      safe: false, code: 'STOP_REQUIRED', reason: 'a copy that can write is stopped and scanned before it is removed', stop,
    };
    let stopAndProve;
    let giveBack;
    let removed;

    beforeEach(() => {
      stopAndProve = sinon.stub(leavingCopy, 'stopAndProve').resolves({ proven: true, code: 'PROVEN', reason: 'stopped, scanned and held elsewhere' });
      giveBack = sinon.stub(leavingCopy, 'giveBack');
      removed = sinon.stub(leavingCopy, 'removed');
      safety.onFirstCall().resolves(stopRequired);
    });

    it('asks again with the proven copies handed back, removes, and ends the attempt as removed', async () => {
      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledOnceWithExactly(stopAndProve, stop, sinon.match.func);
      expect([...safety.secondCall.args[1].handedBack]).to.deep.equal(['web_appone']);
      expect(result.gaveUp).to.equal('appone');
      sinon.assert.calledOnceWithExactly(removed, stop);
      sinon.assert.notCalled(giveBack);
    });

    it('gives the copies back and ends the pass when the attempt cannot prove them held', async () => {
      stopAndProve.resolves({ proven: false, code: 'COPY_NOT_HELD', reason: 'no peer held fluxweb_appone' });

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      sinon.assert.calledOnceWithExactly(giveBack, stop);
      sinon.assert.notCalled(uninstall);
      expect(eventsOf('giveUp:attempt')[0]).to.include({ appName: 'appone', proven: false, code: 'COPY_NOT_HELD' });
    });

    it('gives the copies back when the removal does not complete', async () => {
      uninstall.resolves({ status: 'deferred', reason: 'busy' });

      const result = await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(result.gaveUp).to.equal(null);
      sinon.assert.calledOnceWithExactly(giveBack, stop);
      sinon.assert.notCalled(removed);
    });

    it('gives the copies back when the removal throws', async () => {
      uninstall.rejects(new Error('docker down'));

      await expect(appGiveUp.checkAndGiveUpAnApp(deps())).to.be.rejectedWith('docker down');
      sinon.assert.calledOnceWithExactly(giveBack, stop);
    });

    it('proves a copy held by a peer that is not leaving, or by its holding nothing', async () => {
      sinon.stub(syncthingService, 'getConfigDevices').resolves([]);
      sinon.stub(syncthingIgnorePolicy, 'ignoreLinesFor').resolves(['/lost+found']);
      const findSyncedPeer = sinon.stub(syncthingFolderStateMachine, 'findSyncedPeer').resolves(null);
      const holdsNothing = sinon.stub(syncthingFolderStateMachine, 'folderHoldsNothing').resolves(true);
      await appGiveUp.checkAndGiveUpAnApp(deps());
      const isHeldElsewhere = stopAndProve.firstCall.args[1];

      expect(await isHeldElsewhere(stop[0])).to.equal(true);
      expect(findSyncedPeer.lastCall.args).to.deep.equal(['fluxweb_appone', { exclude: new Set() }]);
      sinon.assert.calledWith(holdsNothing, 'fluxweb_appone', ['/lost+found']);
    });
  });

  describe('standing down', () => {
    // A v9 component identifier: the component's name and the app's minted identity.
    const IDENTIFIER = 'web_bq4xjzvhk2mfa7';
    const standDown = {
      safe: false,
      code: 'STAND_DOWN_REQUIRED',
      reason: 'this node is the elected primary; stop the component before handing the app back',
      standDown: [IDENTIFIER],
    };

    let untilStopped;

    beforeEach(() => {
      untilStopped = sinon.stub(leavingCopy, 'untilStopped').resolves({ reachable: true, exists: true, running: false });
    });

    afterEach(() => {
      appGiveUp.forgetStandDowns();
    });

    it('announces the stand-down only once the component is confirmed stopped', async () => {
      safety.resolves(standDown);
      const setDesired = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledWithExactly(untilStopped, IDENTIFIER);
      const announced = publish.getCalls().find((c) => c.args[0] === 'giveUp:standDown');
      expect(announced.calledAfter(untilStopped.firstCall), 'announced before the stop was confirmed').to.equal(true);
      expect(setDesired.firstCall.calledBefore(untilStopped.firstCall)).to.equal(true);
    });

    it('stays electable when the component is not confirmed stopped', async () => {
      safety.resolves(standDown);
      sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
      untilStopped.resolves({ reachable: true, exists: true, running: true });

      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(false);
    });

    it('tells the CONTROLLER to stop, not docker, and says why', async () => {
      // A container stopped behind the controller's back is restarted by the next
      // reconcile pass - the standby coming up against the election's intent.
      safety.resolves(standDown);
      const setDesired = sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      sinon.assert.calledWith(setDesired, IDENTIFIER, 'stopped', 'standing down to hand the app back');
      expect(uninstall.called, 'a stand-down is not a removal').to.be.false;
    });

    it('keeps a stood-down component out of the election until the app has left this node', async () => {
      // The election would otherwise find the component not running here and
      // start it again within a cycle, undoing the stand-down every cycle.
      safety.withArgs('appone').resolves(standDown);
      safety.withArgs('apptwo').resolves(safe);
      sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);

      await appGiveUp.checkAndGiveUpAnApp(deps());
      expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(true);

      // the app leaves this node by any route: the next pass no longer holds it
      residentialNodeDosService.listInstalledApps.resolves(['apptwo']);
      safety.resolves(safe);
      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(false);
    });

    it('stands for election again once it has owned a turn since it stood down without leaving', async () => {
      // Stopped here and running nowhere is worse than the stuck-but-serving
      // state a stand-down exists to end.
      safety.resolves(standDown);
      sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
      const owned = sinon.stub(residentialNodeDosService, 'ownedTurnSince').returns(false);
      await appGiveUp.checkAndGiveUpAnApp(deps());

      safety.resolves({ safe: false, code: 'NO_SYNCED_PEER', reason: 'no connected peer holds the folder in full' });
      await appGiveUp.checkAndGiveUpAnApp(deps());
      expect(appGiveUp.isStandingDown(IDENTIFIER), 'released before it owned a turn').to.equal(true);

      owned.returns(true);
      await appGiveUp.checkAndGiveUpAnApp(deps());

      const turn = residentialNodeDosService.turnOf(PASS.timeMs);
      sinon.assert.calledWithExactly(owned, HOLDERS.map((holder) => holder.key), OWN_KEY, turn, turn);
      expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(false);
      expect(eventsOf('giveUp:standDownReleased')).to.deep.equal([{ identifier: IDENTIFIER, reason: 'OWNED_TURN_PASSED' }]);
    });

    it('stands for election again once the node stops evacuating', async () => {
      safety.resolves(standDown);
      sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
      await appGiveUp.checkAndGiveUpAnApp(deps());

      residentialNodeDosService.isEvacuating.returns(false);
      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(false);
      expect(eventsOf('giveUp:standDownReleased')).to.deep.equal([{ identifier: IDENTIFIER, reason: 'NOT_LEAVING' }]);
    });

    describe('a misplaced primary', () => {
      const tableFail = { verdict: 'FAIL', source: 'table', reason: 'not matching' };

      beforeEach(() => {
        residentialNodeDosService.isEvacuating.returns(false);
        residentialNodeDosService.listInstalledApps.resolves(['appone']);
        sinon.stub(handbackTurns, 'mayHandBack').returns(ok);
        sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);
        geoVerdict.resolves(tableFail);
        safety.resolves(standDown);
      });

      it('stands down before it hands the app back', async () => {
        await appGiveUp.checkAndGiveUpAnApp(deps());

        expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(true);
        expect(eventsOf('giveUp:standDown')).to.deep.equal([{ appName: 'appone', identifiers: [IDENTIFIER], reason: 'MISPLACED' }]);
      });

      it('stands for election again once the table places the node inside the geolocation', async () => {
        await appGiveUp.checkAndGiveUpAnApp(deps());

        geoVerdict.resolves({ verdict: 'PASS', source: null, reason: null });
        await appGiveUp.checkAndGiveUpAnApp(deps());

        expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(false);
        expect(eventsOf('giveUp:standDownReleased')).to.deep.equal([{ identifier: IDENTIFIER, reason: 'NOT_LEAVING' }]);
      });

      it('keeps the stand-down while the placement cannot be read', async () => {
        await appGiveUp.checkAndGiveUpAnApp(deps());

        geoVerdict.resolves({ verdict: 'UNKNOWN', source: null, reason: 'Node Geolocation not set. Aborting.' });
        safety.resolves(safe);
        await appGiveUp.checkAndGiveUpAnApp(deps());

        expect(appGiveUp.isStandingDown(IDENTIFIER)).to.equal(true);
        expect(eventsOf('giveUp:standDownReleased')).to.deep.equal([]);
      });
    });

    it('announces the stand-down, naming what must stop', async () => {
      // Only the first app needs one, so the pass walks on to the second - which
      // is what proves a stand-down is not a full stop of the pass.
      safety.withArgs('appone').resolves(standDown);
      safety.withArgs('apptwo').resolves(safe);
      sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(eventsOf('giveUp:standDown')).to.deep.equal([
        { appName: 'appone', identifiers: [IDENTIFIER], reason: 'EVACUATION' },
      ]);
      // and the pass went on to hand back the app that was ready
      sinon.assert.calledOnceWithExactly(noteEvacuated, 'apptwo');
    });

    it('does not pace a departure for an app that only stood down', async () => {
      safety.resolves(standDown);
      sinon.stub(appReconciler, 'setControllerDesiredAndWait').resolves(true);

      await appGiveUp.checkAndGiveUpAnApp(deps());

      expect(noteEvacuated.called).to.be.false;
    });
  });

  describe('surplusVerdict - which copy stands aside', () => {

    const NEWEST = '1.2.3.4:16127';
    const OLDEST = '9.9.9.9:16127';
    // Junior end first: the newest instance stands aside.
    const twoCopies = [{ ip: OLDEST, runningSince: 1 }, { ip: NEWEST, runningSince: 9 }];
    const app = { name: 'gapp', deployment: {}, instances: 1 };

    const withWriter = (identifier) => sinon.stub(appEvacuationSafety, 'syncedComponents')
      .returns(identifier ? [{ name: 'web', activeStandby: true, identifier, folderId: `flux${identifier}` }] : []);

    it('says nothing when the app is not over-served', async () => {
      withWriter(null);
      const verdict = await appGiveUp.surplusVerdict(
        { ...app, instances: 3 }, twoCopies, NEWEST, { runningLocally: async () => false },
      );
      expect(verdict.giveUp).to.equal(false);
      expect(verdict.code).to.equal(null);
    });

    it('asks whether it runs the writer by the identifier its deployment carries', async function realDeployment() {
      this.timeout(30_000);
      const flux = await loadSpecLibrary();
      const spec = await v9Spec({
        name: 'gapp',
        components: {
          server: {
            ...V9_SUBMISSION.components.web,
            name: 'server',
            persistentStorage: {
              sizeGb: 5,
              mounts: { '/data': { source: 'data', destination: '/data' } },
              sync: { mode: 'activeStandby' },
            },
          },
        },
      });
      const deployment = flux.DeploymentSpec.fromSpec(spec, '/apps/', { replica: null, identity: 'bident', registrationVersion: 9 });
      const runningLocally = sinon.stub().resolves(true);

      const verdict = await appGiveUp.surplusVerdict({ name: 'gapp', deployment, instances: 1 }, twoCopies, NEWEST, { runningLocally });

      sinon.assert.calledOnceWithExactly(runningLocally, 'server_bident');
      expect(verdict.code).to.equal('NEWEST_HOLDS_WRITER');
    });

    it('the newest copy stands aside when it is not the writer', async () => {
      withWriter('web_gapp');
      const verdict = await appGiveUp.surplusVerdict(
        app, twoCopies, NEWEST, { runningLocally: async () => false },
      );
      expect(verdict.giveUp).to.equal(true);
    });

    // "The newest stands aside" is a stand-in for "the least valuable copy
    // stands aside", and when the newest IS the writer the stand-in is backwards
    // - that is the most valuable copy on the network. The count-only trim this
    // replaced could not see the difference.
    it('the newest copy STAYS when it holds the writer', async () => {
      withWriter('web_gapp');
      const verdict = await appGiveUp.surplusVerdict(
        app, twoCopies, NEWEST, { runningLocally: async (id) => id === 'web_gapp' },
      );
      expect(verdict.giveUp).to.equal(false);
      expect(verdict.code).to.equal('NEWEST_HOLDS_WRITER');
    });

    // A primary runs every g: component of its app; an owner can stop one of them
    // alone, and the copy still writes through the others.
    const withWriters = (identifiers) => sinon.stub(appEvacuationSafety, 'syncedComponents')
      .returns(identifiers.map((identifier) => ({ activeStandby: true, identifier, folderId: `flux${identifier}` })));

    it('the newest copy STAYS when it runs any g: component of the app', async () => {
      withWriters(['db_gapp', 'web_gapp']);
      const verdict = await appGiveUp.surplusVerdict(
        app, twoCopies, NEWEST, { runningLocally: async (id) => id === 'web_gapp' },
      );
      expect(verdict.giveUp).to.equal(false);
      expect(verdict.code).to.equal('NEWEST_HOLDS_WRITER');
    });

    it('the next copy asks the newest about every g: component of the app', async () => {
      withWriters(['db_gapp', 'web_gapp']);
      const probe = sinon.stub(peerComponent, 'peerComponentState').resolves(peerComponent.PeerComponent.RUNNING);

      await appGiveUp.surplusVerdict(app, twoCopies, OLDEST, { runningLocally: async () => false, liveness: {} });

      const { appIds, folderIds } = probe.firstCall.args[1];
      expect(appIds).to.include.members(['db_gapp', 'web_gapp', 'fluxdb_gapp', 'fluxweb_gapp']);
      expect(folderIds).to.have.members(['fluxdb_gapp', 'fluxweb_gapp']);
    });

    it('the next copy trims instead, but only on a confirmed writer', async () => {
      withWriter('web_gapp');
      sinon.stub(peerComponent, 'peerComponentState').resolves(peerComponent.PeerComponent.RUNNING);

      const verdict = await appGiveUp.surplusVerdict(
        app, twoCopies, OLDEST, { runningLocally: async () => false, liveness: {} },
      );

      expect(verdict.giveUp).to.equal(true);
      expect(verdict.code).to.equal('NEWEST_CONFIRMED_WRITER');
    });

    // FDM's registration lags a node actually starting by ~110s, so a second
    // node acting on a guess is how two copies leave at once. The rule can only
    // fail towards no trim, never towards two.
    ['UNKNOWN', 'NOT_RUNNING'].forEach((state) => {
      it(`the next copy does NOT trim when the newest answers ${state}`, async () => {
        withWriter('web_gapp');
        sinon.stub(peerComponent, 'peerComponentState').resolves(peerComponent.PeerComponent[state]);

        const verdict = await appGiveUp.surplusVerdict(
          app, twoCopies, OLDEST, { runningLocally: async () => false, liveness: {} },
        );

        expect(verdict.giveUp).to.equal(false);
        expect(verdict.code, 'declining is a decision and is reported as one').to.equal('WRITER_UNCONFIRMED');
      });
    });
  });

  it('does not pace a departure when the removal did not take', async () => {
    uninstall.resolves({ status: appUninstaller.UninstallStatus.DEFERRED, reason: 'an operation holds it' });

    const result = await appGiveUp.checkAndGiveUpAnApp(deps());

    expect(noteEvacuated.called, 'the next departure must not be delayed by one that did not happen').to.be.false;
    expect(result.gaveUp).to.equal(null);
  });
});

describe('appGiveUp - departingDevices', () => {
  const LISTED = { '5.5.5.5:16127': 'aa:0', '6.6.6.6:16127': 'bb:0', '7.7.7.7:16127': 'cc:0' };

  beforeEach(() => {
    sinon.stub(syncthingService, 'getConfigDevices').resolves([
      { deviceID: 'STAYING', name: '5.5.5.5:16127' },
      { deviceID: 'LOCKED', name: '6.6.6.6:16127' },
      { deviceID: 'CERTIFIED', name: '7.7.7.7:16127' },
      { deviceID: 'DELISTED', name: '8.8.8.8:16127' },
    ]);
    sinon.stub(nodeDownStore, 'listedSubjectAt').callsFake((address) => LISTED[address] ?? null);
    sinon.stub(nodeDownStore, 'lockoutFor').callsFake(async (subject) => ({ lockedOut: subject === 'bb:0', count: 0, liftsAt: null }));
    sinon.stub(nodeDownStore, 'standingCertificateFor').callsFake(async (subject) => (subject === 'cc:0' ? { subject } : null));
  });

  afterEach(() => sinon.restore());

  it('names the peers off the list, locked out or under a standing certificate, and no other', async () => {
    const departing = await appGiveUp.departingDevices();

    expect([...departing].sort()).to.deep.equal(['CERTIFIED', 'DELISTED', 'LOCKED']);
  });

  it('names nobody when every peer is listed and standing', async () => {
    nodeDownStore.lockoutFor.resolves({ lockedOut: false, count: 0, liftsAt: null });
    nodeDownStore.standingCertificateFor.resolves(null);
    syncthingService.getConfigDevices.resolves([{ deviceID: 'STAYING', name: '5.5.5.5:16127' }]);

    expect((await appGiveUp.departingDevices()).size).to.equal(0);
  });

  it('throws when the device list cannot be read, so the safety check refuses', async () => {
    syncthingService.getConfigDevices.rejects(new Error('syncthing unreachable'));

    await expect(appGiveUp.departingDevices()).to.be.rejectedWith('syncthing unreachable');
  });
});

describe('appGiveUp - answeringSyncedPeer', () => {
  let findSyncedPeer;
  let answers;

  beforeEach(() => {
    sinon.stub(syncthingService, 'getConfigDevices').resolves([
      { deviceID: 'LEAVING', name: '5.5.5.5:16127' },
      { deviceID: 'STAYING', name: '6.6.6.6:16127' },
      { deviceID: 'NAMELESS', name: 'not-an-address' },
    ]);
    answers = new Set(['6.6.6.6:16127']);
    sinon.stub(nodeDownService, 'probe').callsFake(async (socketAddress) => answers.has(socketAddress));
    const order = ['LEAVING', 'NAMELESS', 'STAYING'];
    findSyncedPeer = sinon.stub(syncthingFolderStateMachine, 'findSyncedPeer').callsFake(async (folderId, { exclude }) => {
      const deviceID = order.find((id) => !exclude.has(id));
      return deviceID ? { deviceID, globalBytes: 10 } : null;
    });
  });

  afterEach(() => sinon.restore());

  it('passes over a full peer whose FluxOS does not answer, and takes the next that does', async () => {
    expect(await appGiveUp.answeringSyncedPeer('f1', { exclude: new Set(['GONE']) })).to.deep.equal({ deviceID: 'STAYING', globalBytes: 10 });
    sinon.assert.calledWith(nodeDownService.probe, '5.5.5.5:16127');
    expect([...findSyncedPeer.lastCall.args[1].exclude].sort()).to.deep.equal(['GONE', 'LEAVING', 'NAMELESS']);
  });

  it('answers null when no full peer\'s FluxOS answers', async () => {
    answers = new Set();

    expect(await appGiveUp.answeringSyncedPeer('f1')).to.equal(null);
  });

  it('counts a probe that throws as no answer', async () => {
    nodeDownService.probe.rejects(new Error('not started'));

    expect(await appGiveUp.answeringSyncedPeer('f1')).to.equal(null);
  });
});
