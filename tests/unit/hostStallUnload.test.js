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
  let canSendMessages;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    bus = { publish: sinon.stub() };
    logStub = { error: sinon.stub(), info: sinon.stub(), warn: sinon.stub() };
    appKill = {
      readContainers: sinon.stub().resolves([]),
      appsOnDisk: sinon.stub().resolves([]),
      containersOf: sinon.stub().callsFake((name) => [`flux${name}`]),
      stillRunnable: sinon.stub().resolves([]),
      kill: sinon.stub().resolves([]),
      killOutsideSlices: sinon.stub().resolves([]),
      stillRunnableOutsideSlices: sinon.stub().resolves([]),
    };
    dockerService = { appDockerStop: sinon.stub().resolves('stopped') };
    uninstallApplication = sinon.stub().resolves({ status: UninstallStatus.REMOVED, reason: null });
    hostedNames = sinon.stub().resolves([]);
    canSendMessages = sinon.stub().returns(true);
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
      '../nodeConfirmationService': { canSendMessages },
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

  it('asks docker to stop every container of every app at once', async () => {
    appKill.containersOf.withArgs('one').returns(['fluxweb_one', 'fluxdb_one']);
    dockerService.appDockerStop.callsFake(never);

    const unload = unloader.unloadForHostStall(installed('one', 'two'), sinon.stub().resolves('removed'));
    await clock.tickAsync(0);

    expect(dockerService.appDockerStop.getCalls().map((call) => call.args[0])).to.have.members(['fluxweb_one', 'fluxdb_one', 'fluxtwo']);
    await clock.tickAsync(STOP_WINDOW);
    await unload;
  });

  it('waits one stop window for every app together, then kills what can still run', async () => {
    dockerService.appDockerStop.callsFake(never);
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
    dockerService.appDockerStop.callsFake(never);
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

    sinon.assert.calledOnceWithExactly(appKill.kill, 'stuck', []);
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

  it('reads docker\'s records once, and finds, stops, checks and kills every app from that one read', async () => {
    const records = [{ id: '1', name: 'fluxa', app: 'a' }];
    appKill.readContainers.resolves(records);
    appKill.stillRunnable.onFirstCall().resolves(['41']);

    await unloader.unloadForHostStall(installed('a', 'b'), sinon.stub().resolves('removed'));

    sinon.assert.calledOnce(appKill.readContainers);
    sinon.assert.calledWithExactly(appKill.appsOnDisk, records);
    ['containersOf', 'stillRunnable'].forEach((call) => appKill[call].getCalls().forEach(({ args }) => expect(args[1], call).to.equal(records)));
    sinon.assert.calledOnceWithExactly(appKill.kill, 'a', records);
  });

  it('stops and kills every app through its slice when docker\'s records do not answer within the stop window', async () => {
    appKill.readContainers.callsFake(never);
    appKill.appsOnDisk.withArgs(null).resolves(['ondisk']);
    dockerService.appDockerStop.callsFake(never);
    appKill.stillRunnable.callsFake(async (name) => (appKill.kill.calledWith(name) ? [] : ['41']));

    const unload = unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));
    await clock.tickAsync(STOP_WINDOW * 2);

    sinon.assert.calledWithMatch(logStub.error, /container records could not be read \(no answer\)/);
    expect(appKill.kill.getCalls().map(({ args }) => args)).to.deep.equal([['a', null], ['ondisk', null]]);
    sinon.assert.calledWithMatch(bus.publish, 'hostStall:appsStopped');
    await unload;
  });

  it('reads the installed apps and docker\'s records at once, so a stall that holds both delays the stop by one wait', async () => {
    const after = (ms, value) => () => new Promise((resolve) => { setTimeout(resolve, ms, value); });
    const listNames = sinon.stub().callsFake(after(STOP_WINDOW - 1, ['a']));
    appKill.readContainers.callsFake(after(STOP_WINDOW - 1, []));
    dockerService.appDockerStop.callsFake(never);

    const unload = unloader.unloadForHostStall(listNames, sinon.stub().resolves('removed'));
    await clock.tickAsync(STOP_WINDOW - 1);

    sinon.assert.calledWith(dockerService.appDockerStop, 'fluxa');
    await clock.tickAsync(STOP_WINDOW);
    await unload;
  });

  describe('when docker\'s records cannot be read', () => {
    beforeEach(() => {
      appKill.readContainers.resolves(null);
    });

    // A disk the database and docker share stalls both: no app is listed, and the
    // containers made before the slices are found by no name.
    it('kills every container outside the slices though no app is found, and says what can still run of them', async () => {
      appKill.killOutsideSlices.resolves(['/sys/fs/cgroup/system.slice/docker-1.scope']);
      appKill.stillRunnableOutsideSlices.resolves([]);

      const unload = unloader.unloadForHostStall(sinon.stub().callsFake(never), sinon.stub().resolves('removed'));
      await clock.tickAsync(DEADLINE + STOP_WINDOW);
      await unload;

      sinon.assert.calledOnce(appKill.killOutsideSlices);
      sinon.assert.calledWithExactly(bus.publish, 'hostStall:appsStopped', { apps: [], outsideSlices: { containers: 1, runnable: [] } });
    });

    it('kills them once whatever the number of apps, after the stop window', async () => {
      dockerService.appDockerStop.callsFake(never);

      const unload = unloader.unloadForHostStall(installed('a', 'b', 'c'), sinon.stub().resolves('removed'));
      await clock.tickAsync(STOP_WINDOW - 1);
      sinon.assert.notCalled(appKill.killOutsideSlices);
      await clock.tickAsync(1);
      await unload;

      sinon.assert.calledOnce(appKill.killOutsideSlices);
    });

    it('names what of them can still run, or that it cannot be known', async () => {
      appKill.stillRunnableOutsideSlices.onFirstCall().resolves(['77']);

      await unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));

      sinon.assert.calledWithMatch(logStub.error, /processes 77 of containers outside the app slices can still run/);
      sinon.assert.calledWithMatch(bus.publish, 'hostStall:appsStopped', { outsideSlices: { runnable: ['77'] } });
    });
  });

  it('kills nothing outside the slices when docker\'s records name every container', async () => {
    await unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));

    sinon.assert.notCalled(appKill.killOutsideSlices);
    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appsStopped', { apps: [{ app: 'a', killed: false, runnable: [] }] });
  });

  it('names a refusal to list docker\'s records', async () => {
    appKill.readContainers.resolves(null);

    await unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));

    sinon.assert.calledWithMatch(logStub.error, /container records could not be read \(refused\)/);
    sinon.assert.calledWithExactly(appKill.appsOnDisk, null);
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
    dockerService.appDockerStop.callsFake(never);

    const unload = unloader.unloadForHostStall(installed('a'), sinon.stub().resolves('removed'));
    await clock.tickAsync(0);
    expect(unloader.isUnloading()).to.equal(true);
    await clock.tickAsync(STOP_WINDOW);
    await unload;
    expect(unloader.isUnloading()).to.equal(false);
  });

  it('unloads this node\'s installed apps, each removal telling the network when the node can send', async () => {
    hostedNames.resolves(['one']);
    canSendMessages.returns(false);

    await unloader.unload();

    sinon.assert.calledOnceWithExactly(uninstallApplication, 'one', { forceKill: true, broadcastRemoval: false });
    sinon.assert.calledWithExactly(bus.publish, 'hostStall:appUnloaded', {
      app: 'one', removal: 'removed', killed: false, runnable: [],
    });
  });
});
