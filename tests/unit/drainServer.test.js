'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');

// drainServer is loaded against the REAL globalState so these tests cover the
// drain socket handlers and the LB-state store as one behavioral unit.
const globalState = require('../../ZelBack/src/services/utils/globalState');

describe('drainServer tests', () => {
  let drainServer;
  let rebroadcastStub;
  let enqueueAllStub;
  let clock;

  const TEST_APPS = ['myapp', 'otherapp'];

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: 1_000_000_000_000 });
    rebroadcastStub = sinon.stub();
    enqueueAllStub = sinon.stub().resolves();
    drainServer = proxyquire('../../ZelBack/src/services/appMessaging/drainServer', {
      './peerNotification': { checkAndNotifyPeersOfRunningApps: rebroadcastStub },
      '../appMonitoring/appReconciler': { enqueueAll: enqueueAllStub },
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
    });
  });

  afterEach(() => {
    drainServer.stop();
    TEST_APPS.forEach((app) => globalState.clearAppShutdownPipelineState(app));
    clock.restore();
    sinon.restore();
  });

  function call(method, params, id = 1) {
    return drainServer.handleRequest(JSON.stringify({
      jsonrpc: '2.0', id, method, params,
    }));
  }

  function futureDeadline(seconds) {
    const deadlineUnixSeconds = Math.floor(Date.now() / 1000) + seconds;
    return deadlineUnixSeconds;
  }

  describe('handleRequest', () => {
    it('marks the app draining and triggers a rebroadcast on drain_app', () => {
      const response = call('drain_app', {
        app_name: 'myapp', component_name: 'web', identity: 'idmyapp', reason: 'reboot', deadline: futureDeadline(600),
      }, 7);

      expect(response).to.deep.equal({ jsonrpc: '2.0', id: 7, result: { ok: true } });
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('draining');
      expect(rebroadcastStub.calledOnce).to.be.true;
    });

    it('marks the app stopping on stop_app', () => {
      call('stop_app', { app_name: 'myapp', deadline: futureDeadline(600) });

      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('stopping');
      expect(rebroadcastStub.calledOnce).to.be.true;
    });

    it('stop_app overrides a prior draining state', () => {
      call('drain_app', { app_name: 'myapp', deadline: futureDeadline(600) });
      call('stop_app', { app_name: 'myapp', deadline: futureDeadline(600) });

      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('stopping');
    });

    it('clears the state and rebroadcasts on clear_app', () => {
      call('drain_app', { app_name: 'myapp', deadline: futureDeadline(600) });
      rebroadcastStub.resetHistory();

      const response = call('clear_app', { app_name: 'myapp' });

      expect(response.result).to.deep.equal({ ok: true, existed: true });
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal(null);
      expect(rebroadcastStub.calledOnce).to.be.true;
      // recovery is reconciler-driven: the clear sweeps the app back to life
      expect(enqueueAllStub.calledOnceWith('drain-cleared')).to.be.true;
    });

    it('app_stop_done lifts the state, rebroadcasts and re-drives: the end of a stop travels this socket, in order', () => {
      call('stop_app', { app_name: 'myapp', deadline: futureDeadline(60), stop_id: 4 });
      rebroadcastStub.resetHistory();
      const response = call('app_stop_done', { app_name: 'myapp', stop_id: 4, end_state: 'complete' });
      expect(response.result).to.deep.equal({ ok: true, existed: true });
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal(null);
      expect(rebroadcastStub.calledOnce).to.equal(true);
      expect(enqueueAllStub.calledOnceWith('app-stop-done')).to.equal(true);
    });

    it('a message from a stop older than the newest seen is refused: a late stopping cannot re-seed what its done lifted', () => {
      call('stop_app', { app_name: 'myapp', deadline: futureDeadline(60), stop_id: 4 });
      call('app_stop_done', { app_name: 'myapp', stop_id: 5, end_state: 'complete' });
      const late = call('stop_app', { app_name: 'myapp', deadline: futureDeadline(60), stop_id: 4 });
      expect(late.result).to.deep.equal({ ok: true, stale: true });
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal(null);
      // and a done from that older stop lifts nothing either
      call('stop_app', { app_name: 'myapp', deadline: futureDeadline(60), stop_id: 6 });
      const staleDone = call('app_stop_done', { app_name: 'myapp', stop_id: 5, end_state: 'complete' });
      expect(staleDone.result).to.deep.equal({ ok: true, stale: true });
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('stopping');
    });

    it('a message without a stop id is taken as before, and keeps the id the app already carries', () => {
      call('drain_app', { app_name: 'myapp', deadline: futureDeadline(60), stop_id: 9 });
      call('stop_app', { app_name: 'myapp', deadline: futureDeadline(60) });
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('stopping');
      expect(globalState.getAppShutdownPipelineStopId('myapp')).to.equal(9);
      const done = call('app_stop_done', { app_name: 'myapp', end_state: 'complete' });
      expect(done.result).to.deep.equal({ ok: true, existed: true });
    });

    it('clear_app of an unknown app reports existed false and stays quiet', () => {
      const response = call('clear_app', { app_name: 'myapp' });

      expect(response.result).to.deep.equal({ ok: true, existed: false });
      expect(rebroadcastStub.called).to.be.false;
    });

    it('errors when drain_app omits app_name', () => {
      const response = call('drain_app', {});

      expect(response.error.code).to.equal(-32_000);
      expect(response.error.message).to.contain('app_name required');
      expect(rebroadcastStub.called).to.be.false;
    });

    it('errors on an unknown method', () => {
      const response = call('nope', {});

      expect(response.error.code).to.equal(-32_601);
      expect(globalState.hasAppShutdownPipelineStates()).to.be.false;
    });

    it('errors on malformed JSON', () => {
      const response = drainServer.handleRequest('{ not json');

      expect(response.error.code).to.equal(-32_700);
    });
  });

  describe('state expiry', () => {
    it('keeps the state through the pipeline deadline plus slack, then expires it', () => {
      call('drain_app', { app_name: 'myapp', deadline: futureDeadline(600) });

      clock.tick((600 + 119) * 1000);
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('draining');

      clock.tick(2 * 1000);
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal(null);
    });

    it('falls back to a bounded TTL when the deadline is missing or already past', () => {
      call('drain_app', { app_name: 'myapp', deadline: 0 });
      call('stop_app', { app_name: 'otherapp' });

      clock.tick(29 * 60 * 1000);
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('draining');
      expect(globalState.getAppShutdownPipelineState('otherapp')).to.equal('stopping');

      clock.tick(2 * 60 * 1000);
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal(null);
      expect(globalState.getAppShutdownPipelineState('otherapp')).to.equal(null);
    });

    it('the sweep rebroadcasts expired apps so the network reverts to active', () => {
      call('drain_app', { app_name: 'myapp', deadline: futureDeadline(60) });
      rebroadcastStub.resetHistory();

      clock.tick((60 + 121) * 1000);

      // the interval sweep already fired via the fake clock; expired entry is
      // gone and the reversion was broadcast
      expect(globalState.hasAppShutdownPipelineStates()).to.be.false;
      expect(rebroadcastStub.called).to.be.true;
      expect(enqueueAllStub.calledWith('drain-expired')).to.be.true;
    });

    it('the sweep stays quiet while states are still live', () => {
      call('drain_app', { app_name: 'myapp', deadline: futureDeadline(600) });
      rebroadcastStub.resetHistory();

      const expired = drainServer.sweepExpiredStates();

      expect(expired).to.deep.equal([]);
      expect(rebroadcastStub.called).to.be.false;
      expect(globalState.getAppShutdownPipelineState('myapp')).to.equal('draining');
    });
  });

  describe('daemonAccessGid', () => {
    function loadWithEtcGroup(readFile) {
      return proxyquire('../../ZelBack/src/services/appMessaging/drainServer', {
        'node:fs': { promises: { readFile } },
        './peerNotification': { checkAndNotifyPeersOfRunningApps: rebroadcastStub },
        '../appMonitoring/appReconciler': { enqueueAll: enqueueAllStub },
        '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      });
    }

    it('resolves the gid of flux-daemon-access from /etc/group', async () => {
      const etcGroup = 'docker:x:986:fluxadm\nflux-daemon-access:x:1000:fluxadm\n';
      const loaded = loadWithEtcGroup(sinon.stub().resolves(etcGroup));

      expect(await loaded.daemonAccessGid()).to.equal(1000);
    });

    it('returns null when the group is absent (dev boxes)', async () => {
      const loaded = loadWithEtcGroup(sinon.stub().resolves('docker:x:986:fluxadm\n'));

      expect(await loaded.daemonAccessGid()).to.equal(null);
    });

    it('returns null when /etc/group is unreadable', async () => {
      const loaded = loadWithEtcGroup(sinon.stub().rejects(new Error('EACCES')));

      expect(await loaded.daemonAccessGid()).to.equal(null);
    });
  });

  describe('start', () => {
    let dir;
    let loaded;

    beforeEach(() => {
      // a real socket's listen and fs calls run on the event loop's own timers
      clock.restore();
      clock = sinon.useFakeTimers({ now: 1_000_000_000_000, toFake: ['Date'] });
      dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'drain-'));
      fs.chmodSync(dir, 0o755);
      process.env.FLUX_DRAIN_SOCKET = nodePath.join(dir, 'drain.sock');
      sinon.stub(globalState, 'isArcane').returns(true);
      loaded = proxyquire('../../ZelBack/src/services/appMessaging/drainServer', {
        './peerNotification': { checkAndNotifyPeersOfRunningApps: rebroadcastStub },
        '../appMonitoring/appReconciler': { enqueueAll: enqueueAllStub },
        '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      });
    });

    afterEach(() => {
      loaded.stop();
      delete process.env.FLUX_DRAIN_SOCKET;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('limits the socket to owner and group, and leaves the port file\'s directory readable by everyone', async () => {
      await loaded.start();

      expect(fs.statSync(loaded.SOCKET_PATH).isSocket()).to.equal(true);
      expect(fs.statSync(loaded.SOCKET_PATH).mode & 0o777).to.equal(0o660);
      expect(fs.statSync(dir).mode & 0o777).to.equal(0o755);
    });
  });
});
