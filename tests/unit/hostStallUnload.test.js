const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');
const withinDeadline = require('../../ZelBack/src/services/utils/withinDeadline');

describe('hostStallUnload', () => {
  const DEADLINE = 300_000;
  const STOP_WINDOW = 60_000;
  const UninstallStatus = Object.freeze({
    REMOVED: 'removed', SKIPPED: 'skipped', DEFERRED: 'deferred', FAILED: 'failed',
  });
  const never = () => new Promise(() => {});
  const installed = (...names) => sinon.stub().resolves(names);
  let clock;
  let unloader;
  let appKill;
  let dockerService;
  let bus;
  let logStub;
  let uninstallApplication;
  let hostedNames;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    bus = { publish: sinon.stub() };
    logStub = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
    appKill = {
      appsOnDisk: sinon.stub().resolves([]),
      containersOf: sinon.stub().callsFake(async (name) => [`id-${name}`]),
      stillRunnable: sinon.stub().resolves([]),
      kill: sinon.stub().resolves([]),
    };
    dockerService = { appDockerStopById: sinon.stub().resolves() };
    uninstallApplication = sinon.stub().resolves({ status: UninstallStatus.REMOVED, reason: null });
    hostedNames = sinon.stub().resolves([]);
    const config = asConfig({ fluxapps: { appRemovalDeadlineMs: DEADLINE }, hostStall: { stopWindowMs: STOP_WINDOW } });
    const removalDeadline = proxyquire('../../ZelBack/src/services/appLifecycle/removalDeadline', {
      config,
      '../utils/withinDeadline': withinDeadline,
    });
    unloader = proxyquire('../../ZelBack/src/services/appLifecycle/hostStallUnload', {
      config,
      './appKill': appKill,
      './appUninstaller': { uninstallApplication, UninstallStatus },
      '../appDatabase/appRecords': { hostedInstances: () => ({ names: hostedNames }) },
      '../dockerService': dockerService,
      './removalDeadline': removalDeadline,
      '../utils/withinDeadline': withinDeadline,
      '../utils/fluxEventBus': bus,
      '../../lib/log': logStub,
    });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  it('publishes an app its removal removed, with nothing left to run', async () => {
    await unloader.unloadForHostStall(installed('gone'), sinon.stub().resolves('removed'));

    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appUnloaded', {
      app: 'gone', removal: 'removed', killed: false, runnable: [],
    });
  });

  it('publishes an app it killed, and what of it can still run, once it has stopped every app', async () => {
    appKill.stillRunnable.onFirstCall().resolves(['41', '42']).onSecondCall().resolves(['42']);

    const unload = unloader.unloadForHostStall(installed('stuck'), sinon.stub().callsFake(never));
    await clock.tickAsync(STOP_WINDOW + DEADLINE);
    await unload;

    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appsStopped', {
      apps: [{ app: 'stuck', killed: true, runnable: ['42'] }],
    });
    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appUnloaded', {
      app: 'stuck', removal: 'timedOut', killed: true, runnable: ['42'],
    });
  });

  it('asks docker to stop every container of every app at once, by the id its slice holds it under', async () => {
    appKill.containersOf.withArgs('one').resolves(['web1', 'db1']);
    dockerService.appDockerStopById.callsFake(never);

    const unload = unloader.unloadForHostStall(installed('one', 'two'), sinon.stub().resolves('removed'));
    await clock.tickAsync(0);

    expect(dockerService.appDockerStopById.getCalls().map((call) => call.args[0])).to.have.members(['web1', 'db1', 'id-two']);
    await clock.tickAsync(STOP_WINDOW);
    await unload;
  });

  it('waits one stop window for every app together, then kills what can still run', async () => {
    dockerService.appDockerStopById.callsFake(never);
    appKill.stillRunnable.callsFake(async (name) => (appKill.kill.calledWith(name) ? [] : ['41']));

    const unload = unloader.unloadForHostStall(installed('a', 'b', 'c'), sinon.stub().resolves('removed'));
    await clock.tickAsync(STOP_WINDOW - 1);
    sinon.assert.notCalled(appKill.kill);
    await clock.tickAsync(1);
    await unload;

    expect(appKill.kill.getCalls().map((call) => call.args[0])).to.deep.equal(['a', 'b', 'c']);
  });

  it('goes on as soon as docker has stopped every app, without waiting out the window', async () => {
    const remove = sinon.stub().resolves('removed');

    await unloader.unloadForHostStall(installed('a', 'b'), remove);

    sinon.assert.calledTwice(remove);
    sinon.assert.notCalled(appKill.kill);
  });

  it('removes no app, and so tells the network of none, until every app has stopped or been killed', async () => {
    dockerService.appDockerStopById.callsFake(never);
    appKill.stillRunnable.callsFake(async (name) => (appKill.kill.calledWith(name) ? [] : ['41']));
    const remove = sinon.stub().resolves('removed');

    const unload = unloader.unloadForHostStall(installed('a', 'b'), remove);
    await clock.tickAsync(STOP_WINDOW - 1);
    sinon.assert.notCalled(remove);
    await clock.tickAsync(1);
    await unload;

    sinon.assert.callOrder(appKill.kill.withArgs('b'), remove.withArgs('a'));
  });

  it('moves past a removal that does not return within the deadline', async () => {
    const remove = sinon.stub();
    remove.withArgs('stuck').callsFake(never);
    remove.withArgs('next').resolves('removed');

    const unload = unloader.unloadForHostStall(installed('stuck', 'next'), remove);
    await clock.tickAsync(DEADLINE - 1);
    sinon.assert.neverCalledWith(remove, 'next');
    await clock.tickAsync(1);
    await unload;

    sinon.assert.calledWith(remove, 'next');
  });

  it('says an app it killed can no longer run', async () => {
    appKill.stillRunnable.onFirstCall().resolves(['41']).onSecondCall().resolves([]);

    await unloader.unloadForHostStall(installed('stuck'), sinon.stub().resolves('removed'));

    sinon.assert.calledOnceWithExactly(appKill.kill, 'stuck');
    sinon.assert.calledWithMatch(logStub.warn, /stuck can no longer run/);
  });

  it('says an app its removal could not finish can no longer run, when nothing of it is left to kill', async () => {
    const unload = unloader.unloadForHostStall(installed('stopped'), sinon.stub().callsFake(never));
    await clock.tickAsync(DEADLINE);
    await unload;

    sinon.assert.notCalled(appKill.kill);
    sinon.assert.calledWithMatch(logStub.warn, /stopped was not removed \(timedOut\), and can no longer run/);
  });

  it('says nothing more of an app its removal removed, or found already gone', async () => {
    await unloader.unloadForHostStall(installed('gone', 'absent'), sinon.stub().callsFake(async (name) => (name === 'gone' ? 'removed' : 'skipped')));

    sinon.assert.neverCalledWithMatch(logStub.warn, /can no longer run/);
  });

  it('names the processes a kill could not stop', async () => {
    appKill.stillRunnable.resolves(['41', '42']);

    await unloader.unloadForHostStall(installed('app'), sinon.stub().resolves('failed'));

    sinon.assert.calledWithMatch(logStub.error, /app could not be stopped: processes 41, 42 can still run/);
  });

  it('removes the apps found on disk when the database cannot list them', async () => {
    appKill.appsOnDisk.resolves(['ondisk']);
    const remove = sinon.stub().resolves('removed');

    await unloader.unloadForHostStall(sinon.stub().rejects(new Error('timed out')), remove);

    sinon.assert.calledOnceWithMatch(remove, 'ondisk');
  });

  it('removes each app once when the database and the disk both name it', async () => {
    appKill.appsOnDisk.resolves(['both']);
    const remove = sinon.stub().resolves('removed');

    await unloader.unloadForHostStall(installed('both'), remove);

    sinon.assert.calledOnce(remove);
  });

  it('stops nothing of an app whose slice systemd does not answer for, and goes on to the others', async () => {
    appKill.containersOf.withArgs('dark').resolves(null);

    await unloader.unloadForHostStall(installed('dark', 'lit'), sinon.stub().resolves('removed'));

    expect(dockerService.appDockerStopById.getCalls().map((call) => call.args[0])).to.deep.equal(['id-lit']);
  });

  it('goes on with the apps the database lists when the slices do not answer within the stop window', async () => {
    appKill.appsOnDisk.callsFake(never);
    const remove = sinon.stub().resolves('removed');

    const unload = unloader.unloadForHostStall(installed('a'), remove);
    await clock.tickAsync(STOP_WINDOW);
    await unload;

    sinon.assert.calledOnceWithMatch(remove, 'a');
  });

  it('reads the installed apps and the slices at once, so a stall that holds both delays the stop by one wait', async () => {
    const after = (ms, value) => () => new Promise((resolve) => { setTimeout(resolve, ms, value); });
    const listNames = sinon.stub().callsFake(after(STOP_WINDOW - 1, ['a']));
    appKill.appsOnDisk.callsFake(after(STOP_WINDOW - 1, []));
    dockerService.appDockerStopById.callsFake(never);

    const unload = unloader.unloadForHostStall(listNames, sinon.stub().resolves('removed'));
    await clock.tickAsync(STOP_WINDOW - 1);

    sinon.assert.calledWith(dockerService.appDockerStopById, 'id-a');
    await clock.tickAsync(STOP_WINDOW);
    await unload;
  });

  it('publishes every app it stopped, and what of each can still run', async () => {
    await unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));

    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appsStopped', { apps: [{ app: 'a', killed: false, runnable: [] }] });
  });

  it('reports an app whose processes cannot all be found as unknown, never as unable to run', async () => {
    appKill.stillRunnable.resolves(null);

    await unloader.unloadForHostStall(installed('app'), sinon.stub().resolves('timedOut'));

    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appsStopped', { apps: [{ app: 'app', killed: false, runnable: null }] });
    sinon.assert.calledWithMatch(logStub.error, /app: whether it can still run cannot be known/);
    sinon.assert.neverCalledWithMatch(logStub.warn, /can no longer run/);
  });

  it('starts no second removal of an app whose removal is still running, and still checks it', async () => {
    let finish;
    const remove = sinon.stub().callsFake(() => new Promise((resolve) => { finish = resolve; }));
    const first = unloader.unloadForHostStall(installed('stuck'), remove);
    await clock.tickAsync(DEADLINE);
    await first;
    appKill.stillRunnable.resetHistory();

    await unloader.unloadForHostStall(installed('stuck'), remove);

    sinon.assert.calledOnce(remove);
    sinon.assert.calledWith(appKill.stillRunnable, 'stuck');
    finish('removed');
    await clock.tickAsync(0);
    const third = unloader.unloadForHostStall(installed('stuck'), remove);
    await clock.tickAsync(0);
    sinon.assert.calledTwice(remove);
    finish('removed');
    await third;
  });

  it('has the node while it runs, so every other removal gives way', async () => {
    dockerService.appDockerStopById.callsFake(never);

    const unload = unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));
    await clock.tickAsync(0);
    expect(unloader.isUnloading()).to.equal(true);
    await clock.tickAsync(STOP_WINDOW);
    await unload;
    expect(unloader.isUnloading()).to.equal(false);
  });

  // The uninstaller decides as the message goes out: a removal it cannot send now
  // it keeps and sends once it can.
  it('unloads this node\'s installed apps, each removal told to the network', async () => {
    hostedNames.resolves(['one']);

    await unloader.unload();

    sinon.assert.calledOnceWithExactly(uninstallApplication, 'one', { forceKill: true, skipGuard: true, broadcastRemoval: true });
    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appUnloaded', {
      app: 'one', removal: 'removed', killed: false, runnable: [],
    });
  });
});
