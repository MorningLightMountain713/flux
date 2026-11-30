'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { EventEmitter } = require('node:events');

// fluxShutdowndClient talks newline-delimited JSON-RPC over a unix socket. The
// tests mock `node:net` with a driveable fake socket and `globalState` for the
// Arcane gate + LB-state seam; everything else is the real client.

function makeFakeSocket() {
  const sock = new EventEmitter();
  sock.write = sinon.stub();
  sock.destroy = sinon.stub();
  return sock;
}

function load({ isArcane = true } = {}) {
  const sockets = [];
  const netStub = {
    createConnection: sinon.stub().callsFake(() => {
      const sock = makeFakeSocket();
      sockets.push(sock);
      return sock;
    }),
  };
  const globalStateStub = {
    isArcane: sinon.stub().returns(isArcane),
    setAppShutdownPipelineState: sinon.stub(),
    clearAppShutdownPipelineState: sinon.stub(),
  };
  const client = proxyquire('../../ZelBack/src/services/utils/fluxShutdowndClient', {
    'node:net': netStub,
    './globalState': globalStateStub,
    '../../lib/log': { warn: sinon.stub(), info: sinon.stub(), error: sinon.stub() },
  });
  return {
    client, netStub, globalStateStub, sockets,
  };
}

const okLine = (result) => `${JSON.stringify({ jsonrpc: '2.0', id: 1, result })}\n`;
const errLine = (code, message) => `${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } })}\n`;
const futureDeadline = () => Math.floor(Date.now() / 1000) + 30;

describe('fluxShutdowndClient', () => {
  afterEach(() => sinon.restore());

  describe('SHUTDOWN_REASON (wire-string mirror of the daemon ReasonCode)', () => {
    it('carries exactly the per-app reasons FluxOS emits, kebab-cased', () => {
      const { client } = load();
      expect(client.SHUTDOWN_REASON).to.deep.equal({
        TTL_EXPIRED: 'ttl-expired',
        USER_CANCEL: 'user-cancel',
        REDEPLOY: 'redeploy',
        EVICTION: 'eviction',
        MANUAL: 'manual',
      });
    });

    it('does not expose node-wide-only reasons (e.g. system)', () => {
      const { client } = load();
      expect(Object.values(client.SHUTDOWN_REASON)).to.not.include('system');
    });
  });

  describe('callRpc', () => {
    it('honors a custom timeoutMs over the 10s default', async () => {
      const clock = sinon.useFakeTimers();
      try {
        const { client, sockets } = load();
        const p = client.callRpc('noop', {}, { timeoutMs: 50 });
        let err;
        const done = p.catch((e) => { err = e; }); // attach before the reject fires
        sockets[0].emit('connect'); // connected, but the daemon never replies
        await clock.tickAsync(60);
        await done;
        expect(err).to.be.an('error');
        expect(err.isTimeout).to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('attaches the JSON-RPC error code to the rejection', async () => {
      const { client, sockets } = load();
      const p = client.callRpc('noop', {});
      let err;
      const done = p.catch((e) => { err = e; }); // attach before the reject fires
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(errLine(-32_010, 'node-pipeline-active')));
      await done;
      expect(err.rpcCode).to.equal(-32_010);
    });
  });

  describe('beginAppStop', () => {
    it('short-circuits to not_arcane without opening a socket or touching the gate', async () => {
      const { client, netStub, globalStateStub } = load({ isArcane: false });
      const res = await client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline() });
      expect(res).to.deep.equal({ outcome: 'not_arcane' });
      expect(netStub.createConnection.called).to.equal(false);
      expect(globalStateStub.setAppShutdownPipelineState.called).to.equal(false);
    });

    it('seeds the stopping LB gate synchronously, before the first await', async () => {
      const { client, globalStateStub, sockets } = load();
      const deadline = futureDeadline();
      const stopping = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline });
      expect(globalStateStub.setAppShutdownPipelineState.calledOnce).to.equal(true);
      const [name, state, expiresAt] = globalStateStub.setAppShutdownPipelineState.firstCall.args;
      expect(name).to.equal('app');
      expect(state).to.equal('stopping');
      expect(expiresAt).to.be.greaterThan(deadline * 1000); // deadline ms + slack

      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(okLine({ end_state: 'complete' })));
      await stopping;
    });

    it('returns the daemon end_state (complete)', async () => {
      const { client, sockets } = load();
      const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline() });
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(okLine({ end_state: 'complete' })));
      expect(await p).to.deep.equal({ outcome: 'complete' });
    });

    it('names the app to the daemon by its identity, and carries its name beside it', async () => {
      const { client, sockets } = load();
      const deadline = futureDeadline();
      const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline });
      sockets[0].emit('connect');
      const request = JSON.parse(sockets[0].write.firstCall.args[0]);
      expect(request.method).to.equal('begin_app_stop');
      expect(request.params).to.deep.equal({
        identity: 'bident', app_name: 'app', replica: null, component: null, reason: 'ttl-expired', force: false, deadline,
      });
      sockets[0].emit('data', Buffer.from(okLine({ end_state: 'complete' })));
      await p;
    });

    it('always sends replica on the wire: null for a whole-app stop, the name for one replica', async () => {
      for (const [opts, wire] of [[{}, null], [{ replica: 's1' }, 's1']]) {
        const { client, sockets } = load();
        // eslint-disable-next-line no-await-in-loop
        const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline(), ...opts });
        sockets[0].emit('connect');
        const request = JSON.parse(sockets[0].write.firstCall.args[0]);
        expect(request.params.replica).to.equal(wire);
        sockets[0].emit('data', Buffer.from(okLine({ end_state: 'complete' })));
        // eslint-disable-next-line no-await-in-loop
        await p;
      }
    });

    it('passes through deadline and superseded end-states', async () => {
      for (const endState of ['deadline', 'superseded']) {
        const { client, sockets } = load();
        // eslint-disable-next-line no-await-in-loop
        const p = client.beginAppStop('bident', 'app', 'eviction', { deadline: futureDeadline() });
        sockets[0].emit('connect');
        sockets[0].emit('data', Buffer.from(okLine({ end_state: endState })));
        // eslint-disable-next-line no-await-in-loop
        expect(await p).to.deep.equal({ outcome: endState });
      }
    });

    it('maps a node-pipeline-active reject to rejected_pipeline_active', async () => {
      const { client, sockets } = load();
      const p = client.beginAppStop('bident', 'app', 'redeploy', { deadline: futureDeadline() });
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(errLine(-32_010, 'node-pipeline-active')));
      expect(await p).to.deep.equal({ outcome: 'rejected_pipeline_active' });
    });

    it('always sends component on the wire: null for a whole-identity stop, the name for one component', async () => {
      for (const [opts, wire] of [[{}, null], [{ component: 'web' }, 'web']]) {
        const { client, sockets } = load();
        // eslint-disable-next-line no-await-in-loop
        const p = client.beginAppStop('bident', 'app', 'redeploy', { deadline: futureDeadline(), ...opts });
        sockets[0].emit('connect');
        const request = JSON.parse(sockets[0].write.firstCall.args[0]);
        expect(request.params.component).to.equal(wire);
        sockets[0].emit('data', Buffer.from(okLine({ end_state: 'complete' })));
        // eslint-disable-next-line no-await-in-loop
        await p;
      }
    });

    it('a component-scoped stop never touches the app-wide stopping gate', async () => {
      // The gate exists to hold the reconciler off a whole app mid-drain; on a
      // component swap the app keeps running and the update flow owns the
      // component through its operation lease.
      const { client, globalStateStub, sockets } = load();
      const p = client.beginAppStop('bident', 'app', 'redeploy', { deadline: futureDeadline(), component: 'web' });
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(okLine({ end_state: 'complete' })));
      await p;
      expect(globalStateStub.setAppShutdownPipelineState.called).to.equal(false);
    });

    it('maps a component-stop-busy reject to component_busy', async () => {
      const { client, sockets } = load();
      const p = client.beginAppStop('bident', 'app', 'redeploy', { deadline: futureDeadline(), component: 'web' });
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(errLine(-32_011, 'component-stop-busy')));
      expect(await p).to.deep.equal({ outcome: 'component_busy' });
    });

    it('a completed stop leaves the gate to the drain socket: the daemon ends the stop there, in order, and this reply cannot be ordered against it', async () => {
      for (const endState of ['complete', 'deadline', 'superseded', 'forced']) {
        const { client, sockets, globalStateStub } = load();
        const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline() });
        sockets[0].emit('connect');
        sockets[0].emit('data', Buffer.from(okLine({ end_state: endState, stop_id: 7 })));
        // eslint-disable-next-line no-await-in-loop
        expect(await p).to.deep.equal({ outcome: endState, stopId: 7 });
        expect(globalStateStub.clearAppShutdownPipelineState.called, endState).to.equal(false);
      }
    });

    it('rejected_pipeline_active keeps the gate: the node-wide pipeline owns the stop', async () => {
      const { client, sockets, globalStateStub } = load();
      const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline() });
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(errLine(-32_010, 'node pipeline active')));
      const res = await p;
      expect(res.outcome).to.equal('rejected_pipeline_active');
      expect(globalStateStub.clearAppShutdownPipelineState.called).to.equal(false);
    });

    it('an unreachable daemon un-seeds the gate it seeded: no drain-socket callback will ever clear it', async () => {
      // The uninstaller (a deferred mesh install's cleanup among its callers) neither
      // clears the gate nor waits for the daemon; with the gate left standing the
      // reconciler withholds the next install's first start for COMPLETION_SLACK_MS
      // and the app is announced "stopping" (1102/1106 on chud, 2026-09-07).
      const { client, sockets, globalStateStub } = load();
      const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline() });
      const enoent = Object.assign(new Error('connect ENOENT /run/flux-shutdownd/daemon.sock'), { code: 'ENOENT' });
      sockets[0].emit('error', enoent);
      expect(await p).to.deep.equal({ outcome: 'unreachable' });
      expect(globalStateStub.setAppShutdownPipelineState.calledOnce).to.equal(true);
      expect(globalStateStub.clearAppShutdownPipelineState.calledOnceWith('app')).to.equal(true);
    });

    it('a component-scoped stop that cannot reach the daemon clears nothing: it seeded nothing', async () => {
      const { client, sockets, globalStateStub } = load();
      const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline(), component: 'web' });
      sockets[0].emit('error', Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));
      expect(await p).to.deep.equal({ outcome: 'unreachable' });
      expect(globalStateStub.setAppShutdownPipelineState.called).to.equal(false);
      expect(globalStateStub.clearAppShutdownPipelineState.called).to.equal(false);
    });

    it('maps a socket error to unreachable', async () => {
      const { client, sockets } = load();
      const p = client.beginAppStop('bident', 'app', 'user-cancel', { deadline: futureDeadline() });
      const enoent = new Error('connect ENOENT');
      enoent.code = 'ENOENT';
      sockets[0].emit('error', enoent);
      expect(await p).to.deep.equal({ outcome: 'unreachable' });
    });

    it('maps a no-reply within the budget to timeout', async () => {
      const clock = sinon.useFakeTimers();
      try {
        const { client, sockets } = load();
        const p = client.beginAppStop('bident', 'app', 'manual', { deadline: 0 }); // deadline 0 -> timeout = slack
        sockets[0].emit('connect');
        await clock.tickAsync(120_001); // past COMPLETION_SLACK_MS
        expect(await p).to.deep.equal({ outcome: 'timeout' });
      } finally {
        clock.restore();
      }
    });

    it('never rejects, even on a malformed daemon reply', async () => {
      const { client, sockets } = load();
      const p = client.beginAppStop('bident', 'app', 'ttl-expired', { deadline: futureDeadline() });
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from('not json\n'));
      expect(await p).to.deep.equal({ outcome: 'unreachable' });
    });
  });

  describe('forceAppStop', () => {
    it('short-circuits to not_arcane without opening a socket', async () => {
      const { client, netStub } = load({ isArcane: false });
      const res = await client.forceAppStop('bident');
      expect(res).to.deep.equal({ outcome: 'not_arcane' });
      expect(netStub.createConnection.called).to.equal(false);
    });

    it('maps the daemon end_state to the outcome (forced)', async () => {
      const { client, sockets } = load();
      const p = client.forceAppStop('bident');
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(okLine({ end_state: 'forced' })));
      expect(await p).to.deep.equal({ outcome: 'forced' });
    });

    it('reports no_run when nothing was draining', async () => {
      const { client, sockets } = load();
      const p = client.forceAppStop('bident');
      sockets[0].emit('connect');
      sockets[0].emit('data', Buffer.from(okLine({ end_state: 'no_run' })));
      expect(await p).to.deep.equal({ outcome: 'no_run' });
    });

    it('returns unreachable when the socket errors', async () => {
      const { client, sockets } = load();
      const p = client.forceAppStop('bident');
      sockets[0].emit('error', new Error('ECONNREFUSED'));
      expect(await p).to.deep.equal({ outcome: 'unreachable' });
    });

    it('names the app by its identity and always sends replica: null escalates the whole app\'s drain, a name that replica\'s', async () => {
      for (const [args, wire] of [[['bident'], null], [['bident', 's2'], 's2']]) {
        const { client, sockets } = load();
        // eslint-disable-next-line no-await-in-loop
        const p = client.forceAppStop(...args);
        sockets[0].emit('connect');
        const request = JSON.parse(sockets[0].write.firstCall.args[0]);
        expect(request.method).to.equal('force_app_stop');
        expect(request.params).to.deep.equal({ identity: 'bident', replica: wire });
        sockets[0].emit('data', Buffer.from(okLine({ end_state: 'forced' })));
        // eslint-disable-next-line no-await-in-loop
        await p;
      }
    });
  });

  describe('deleteAppPlan', () => {
    it('names the app by its identity and always sends replica: null deletes the loose deployment\'s plan, a name that replica\'s', async () => {
      for (const [args, wire] of [[['bident'], null], [['bident', 's2'], 's2']]) {
        const { client, sockets } = load();
        // eslint-disable-next-line no-await-in-loop
        const p = client.deleteAppPlan(...args);
        sockets[0].emit('connect');
        const request = JSON.parse(sockets[0].write.firstCall.args[0]);
        expect(request.method).to.equal('delete_app_plan');
        expect(request.params).to.deep.equal({ identity: 'bident', replica: wire });
        sockets[0].emit('data', Buffer.from(okLine({ deleted: true })));
        // eslint-disable-next-line no-await-in-loop
        await p;
      }
    });

    it('the best-effort form deletes the same plan and swallows a daemon that cannot be reached', async () => {
      const { client, sockets } = load();
      const p = client.deleteAppPlanBestEffort('bident', 's2');
      sockets[0].emit('connect');
      const request = JSON.parse(sockets[0].write.firstCall.args[0]);
      expect(request.params).to.deep.equal({ identity: 'bident', replica: 's2' });
      sockets[0].emit('error', new Error('ECONNREFUSED'));
      await p;
    });
  });
});
