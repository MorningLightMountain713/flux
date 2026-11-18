'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');

// Self-defence: this node removes every app it runs the moment it is no longer
// a member. Three events, no loop; a sweep re-lists until nothing is left and
// says what stayed.
describe('nodeSelfDefense', () => {
  let nodeSelfDefense;
  let logStub;
  let hostedNames;
  let uninstallApplication;
  let listeners;
  // Holds set before initialize, and what replaying them started.
  let held = [];
  let replayed;
  let unloading;
  let unload;
  let deadlineAnswer;
  const UninstallStatus = Object.freeze({
    REMOVED: 'removed', SKIPPED: 'skipped', DEFERRED: 'deferred', FAILED: 'failed',
  });

  beforeEach(() => {
    logStub = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
    hostedNames = sinon.stub();
    uninstallApplication = sinon.stub().resolves({ status: UninstallStatus.REMOVED, reason: null });
    listeners = {
      confirmation: null, confirmationUp: null, stale: null, dos: null, sticky: null,
    };
    replayed = [];
    unloading = false;
    unload = sinon.stub().resolves();
    deadlineAnswer = null;

    nodeSelfDefense = proxyquire('../../ZelBack/src/services/appMonitoring/nodeSelfDefense', {
      config: asConfig({ fluxapps: { nodeMonitorRemovalDelayMs: 0 } }),
      '../serviceHelper': { delay: sinon.stub().resolves() },
      '../nodeDosState': {
        onNodeDos: (cb) => { listeners.dos = cb; },
        StickyDosOwner: { HOST_STALL: 'hostStall' },
        onStickyDos: (cb) => {
          listeners.sticky = cb;
          held.forEach(([owner, reason]) => replayed.push(cb(owner, reason)));
        },
      },
      '../utils/capabilities': {
        onDown: (name, cb) => { if (name === 'nodeConfirmed') listeners.confirmation = cb; },
        onUp: (name, cb) => { if (name === 'nodeConfirmed') listeners.confirmationUp = cb; },
      },
      '../nodeConfirmationService': {
        onDaemonStale: (cb) => { listeners.stale = cb; },
        canSendMessages: sinon.stub().returns(false),
      },
      '../appLifecycle/appUninstaller': { uninstallApplication, UninstallStatus },
      '../appDatabase/appRecords': { hostedInstances: () => ({ names: hostedNames }) },
      '../appLifecycle/hostStallUnload': { unload, isUnloading: () => unloading },
      // the removal itself unless a test answers for the deadline
      '../appLifecycle/removalDeadline': {
        removeWithinDeadline: (name, remove) => (deadlineAnswer ? Promise.resolve(deadlineAnswer) : remove(name)),
      },
      '../../lib/log': logStub,
    });
    nodeSelfDefense.initialize();
  });

  afterEach(() => {
    sinon.restore();
    held = [];
  });

  const apps = (...names) => names;
  const removedNames = () => uninstallApplication.args.map(([name]) => name);

  it('subscribes to the membership events and the out-of-service holds, and nothing else', () => {
    expect(listeners.confirmation).to.be.a('function');
    expect(listeners.stale).to.be.a('function');
    expect(listeners.dos).to.be.a('function');
    expect(listeners.sticky).to.be.a('function');
    expect(nodeSelfDefense.monitorNodeStatus).to.equal(undefined);
  });

  it('losing confirmation removes every installed app, re-listing until nothing is left', async () => {
    // A and B at the first read; C installed while the sweep ran; then nothing.
    hostedNames.onCall(0).resolves(apps('A', 'B'));
    hostedNames.onCall(1).resolves(apps('C'));
    hostedNames.onCall(2).resolves(apps());

    const result = await listeners.confirmation();

    expect(removedNames()).to.deep.equal(['A', 'B', 'C']);
    expect(uninstallApplication.firstCall.args[1]).to.deep.equal({ forceKill: true, broadcastRemoval: false });
    expect(result).to.deep.equal({ removed: 3, remaining: [] });
    expect(hostedNames.callCount).to.equal(3);
  });

  it('gaining confirmation removes nothing: only the down edge is watched', () => {
    expect(listeners.confirmationUp).to.equal(null);
  });

  it('a pass that removes nothing ends the sweep and names what stayed and why', async () => {
    hostedNames.resolves(apps('A', 'B'));
    uninstallApplication.withArgs('A').resolves({ status: UninstallStatus.DEFERRED, reason: 'An operation is already in progress for A' });
    uninstallApplication.withArgs('B').resolves({ status: UninstallStatus.FAILED, reason: 'teardown errored' });

    const result = await listeners.confirmation();

    // one pass, not a spin
    expect(hostedNames.callCount).to.equal(1);
    expect(result.removed).to.equal(0);
    expect(result.remaining).to.deep.equal([
      { name: 'A', status: 'deferred', reason: 'An operation is already in progress for A' },
      { name: 'B', status: 'failed', reason: 'teardown errored' },
    ]);
    const said = logStub.error.args.map(([line]) => line).join('\n');
    expect(said).to.include('A=deferred');
    expect(said).to.include('B=failed');
  });

  it('an app the uninstaller no longer finds is not counted as remaining, and does not keep the sweep going', async () => {
    hostedNames.resolves(apps('A'));
    uninstallApplication.resolves({ status: UninstallStatus.SKIPPED, reason: 'Flux App not found' });

    const result = await listeners.confirmation();

    expect(hostedNames.callCount).to.equal(1);
    expect(result).to.deep.equal({ removed: 0, remaining: [] });
  });

  it('a daemon gone stale removes every app', async () => {
    hostedNames.onCall(0).resolves(apps('A'));
    hostedNames.onCall(1).resolves(apps());
    await listeners.stale();
    expect(removedNames()).to.deep.equal(['A']);
  });

  it('the DOS score crossing the limit removes every app', async () => {
    hostedNames.onCall(0).resolves(apps('A'));
    hostedNames.onCall(1).resolves(apps());
    await listeners.dos();
    expect(removedNames()).to.deep.equal(['A']);
  });

  it('a host stall\'s hold is its unload\'s, and starts no sweep', async () => {
    hostedNames.resolves(apps('A'));
    await listeners.sticky('hostStall', 'Host stall: thread 12 stuck');
    sinon.assert.calledOnce(unload);
    sinon.assert.notCalled(uninstallApplication);
  });

  it('a sweep gives way to a host stall\'s unload', async () => {
    unloading = true;
    hostedNames.resolves(apps('A'));
    await listeners.dos();
    sinon.assert.notCalled(uninstallApplication);
  });

  it('a removal still running past its deadline is named as staying, and the sweep moves on', async () => {
    hostedNames.onCall(0).resolves(apps('A'));
    deadlineAnswer = 'timedOut';
    await listeners.dos();
    sinon.assert.calledWithMatch(logStub.error, /stayed after the sweep .*A=timedOut/);
  });

  it('a hold set later removes every app', async () => {
    hostedNames.onCall(0).resolves(apps('A'));
    hostedNames.onCall(1).resolves(apps());
    await listeners.sticky('nodejsFloor', 'NodeJS below the floor');
    expect(removedNames()).to.deep.equal(['A']);
  });

  it('a hold set before it subscribes is replayed: every app is removed', async () => {
    held = [['nodejsFloor', 'NodeJS below the floor']];
    hostedNames.resetBehavior();
    hostedNames.onCall(0).resolves(apps('A', 'B'));
    hostedNames.onCall(1).resolves(apps());
    uninstallApplication.resetHistory();
    replayed = [];
    nodeSelfDefense.initialize();
    await Promise.all(replayed);
    expect(removedNames()).to.deep.equal(['A', 'B']);
  });

  it('a sweep that cannot list the apps is logged, and the trigger never rejects', async () => {
    hostedNames.rejects(new Error('db down'));
    const outcome = await listeners.confirmation();
    expect(outcome).to.equal(undefined);
    expect(logStub.error.args.some(([line]) => line.includes('db down'))).to.equal(true);
  });

  it('a second trigger during a sweep is folded into it', async () => {
    let releaseFirst;
    hostedNames.onCall(0).returns(new Promise((resolve) => { releaseFirst = () => resolve(apps('A')); }));
    hostedNames.onCall(1).resolves(apps());

    const first = listeners.confirmation();
    const second = await listeners.stale();
    expect(second).to.deep.equal({ removed: 0, remaining: [], folded: true });
    releaseFirst();
    const result = await first;

    expect(removedNames()).to.deep.equal(['A']);
    expect(result).to.deep.equal({ removed: 1, remaining: [] });
  });
});
