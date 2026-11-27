'use strict';

// Set NODE_CONFIG_DIR before any requires
if (!process.env.NODE_CONFIG_DIR) {
  process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;
}

const sinon = require('sinon');
const axios = require('axios');
const log = require('../../ZelBack/src/lib/log');
const globalCommand = require('../../ZelBack/src/services/appManagement/globalCommand');
const appsRepository = require('../../ZelBack/src/services/appDatabase/appsRepository');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

describe('globalCommand tests', () => {
  let axiosStub;

  beforeEach(() => {
    // Every dependency the fan-out reaches is stubbed here rather than in the
    // individual tests: this runs un-awaited from the route handlers, so anything
    // left unstubbed is dialled for real the moment a test's stubs are restored.
    sinon.stub(fluxNetworkHelper, 'getLocalSocketAddress').resolves('192.168.1.9:16127');
    // the fan-out paces itself with a real delay per instance; the pacing is not
    // what these assert, and awaiting it makes the file take seconds.
    sinon.stub(serviceHelper, 'delay').resolves();
    axiosStub = sinon.stub(axios, 'get').resolves({ status: 200 });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('sends the command to every instance running the app', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.1:16127', name: 'TestApp' },
      { ip: '192.168.1.2:16127', name: 'TestApp' },
    ]);

    await globalCommand.executeAppGlobalCommand('TestApp', 'appstart', 'test-auth');

    sinon.assert.calledTwice(axiosStub);
    sinon.assert.calledWithMatch(axiosStub, 'http://192.168.1.1:16127/apps/appstart/TestApp');
    sinon.assert.calledWithMatch(axiosStub, 'http://192.168.1.2:16127/apps/appstart/TestApp');
  });

  // A node behind NAT reaches its own public address only through a router that
  // hairpins, so this node's share never goes over HTTP.
  it('runs this node\'s share in process and sends this node no request', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.9:16127', name: 'TestApp' },
      { ip: '192.168.1.2:16127', name: 'TestApp' },
    ]);
    const runHere = sinon.stub().resolves();

    await globalCommand.executeAppGlobalCommand('TestApp', 'redeploy', 'test-auth', true, runHere);

    sinon.assert.calledOnceWithExactly(runHere, 'TestApp', true);
    sinon.assert.calledOnce(axiosStub);
    sinon.assert.calledWithMatch(axiosStub, 'http://192.168.1.2:16127/apps/redeploy/TestApp/true');
  });

  it('leaves this node out of a command with no share for it', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.9:16127', name: 'TestApp' },
      { ip: '192.168.1.2:16127', name: 'TestApp' },
    ]);

    await globalCommand.executeAppGlobalCommand('TestApp', 'apprestart', 'test-auth');

    sinon.assert.calledOnce(axiosStub);
    sinon.assert.calledWithMatch(axiosStub, 'http://192.168.1.2:16127/apps/apprestart/TestApp');
  });

  it('logs a failure of this node\'s share and goes on to the others', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.9:16127', name: 'TestApp' },
      { ip: '192.168.1.2:16127', name: 'TestApp' },
    ]);
    const logged = sinon.stub(log, 'error');

    await globalCommand.executeAppGlobalCommand('TestApp', 'appstart', 'test-auth', undefined, sinon.stub().rejects(new Error('share failed')));
    await new Promise(setImmediate);

    sinon.assert.calledOnce(axiosStub);
    sinon.assert.calledWithMatch(logged, sinon.match.has('message', 'share failed'));
  });

  it('a replica-scoped command reaches only the node holding that replica', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.1:16127', name: 'TestApp', replica: 'r0' },
      { ip: '192.168.1.2:16127', name: 'TestApp', replica: 'r1' },
    ]);

    await globalCommand.executeAppGlobalCommand('TestApp', 'appstop', 'test-auth', undefined, undefined, 'r1');

    sinon.assert.calledOnce(axiosStub);
    sinon.assert.calledWithMatch(axiosStub, 'http://192.168.1.2:16127/apps/appstop/TestApp?replica=r1');
  });

  it('sends every other instance the query it is given, after the replica', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.2:16127', name: 'TestApp', replica: 'r1' },
    ]);

    await globalCommand.executeAppGlobalCommand('TestApp', 'apprestart', 'test-auth', undefined, undefined, 'r1', { query: 'unlessstopped=true' });

    sinon.assert.calledWithMatch(axiosStub, 'http://192.168.1.2:16127/apps/apprestart/TestApp?replica=r1&unlessstopped=true');
  });

  it('forwards the caller authorization so each peer re-authorizes', async () => {
    sinon.stub(appsRepository, 'appLocationFromEvents').resolves([
      { ip: '192.168.1.1:16127', name: 'TestApp' },
    ]);

    await globalCommand.executeAppGlobalCommand('TestApp', 'appstart', 'the-auth-header');

    sinon.assert.calledWithMatch(axiosStub, sinon.match.string, { headers: { zelidauth: 'the-auth-header' } });
  });

  // The fan-out does not await a delivery, so its outcome is read from the
  // delivery itself.
  it('records a refusal a node answers inside a 200, by the message it gives', async () => {
    axiosStub.resolves({ status: 200, data: { status: 'error', data: { name: 'Unauthorized', message: 'Unauthorized. Access denied.' } } });
    const warn = sinon.stub(log, 'warn');
    const info = sinon.stub(log, 'info');
    await globalCommand.deliverGlobalCommand('http://192.168.1.1:16127/apps/apprestart/TestApp', { headers: { zelidauth: 'the-auth-header' } });
    sinon.assert.calledWithMatch(warn, /refused by http:\/\/192\.168\.1\.1:16127\/apps\/apprestart\/TestApp: Unauthorized\. Access denied\./);
    sinon.assert.neverCalledWithMatch(info, /Successfully sent/);
  });

  it('records a success envelope as delivered', async () => {
    axiosStub.resolves({ status: 200, data: { status: 'success', data: { message: 'TestApp queried for restart' } } });
    const warn = sinon.stub(log, 'warn');
    const info = sinon.stub(log, 'info');
    await globalCommand.deliverGlobalCommand('http://192.168.1.1:16127/apps/apprestart/TestApp', { headers: { zelidauth: 'the-auth-header' } });
    sinon.assert.calledWithMatch(info, /Successfully sent command to http:\/\/192\.168\.1\.1:16127\/apps\/apprestart\/TestApp: 200/);
    sinon.assert.notCalled(warn);
  });

  it('swallows a location lookup failure rather than rejecting into the caller', async () => {
    // the handlers fire this without awaiting, so a rejection here would surface
    // as an unhandled rejection rather than an error anyone can act on.
    sinon.stub(appsRepository, 'appLocationFromEvents').rejects(new Error('db down'));

    await globalCommand.executeAppGlobalCommand('TestApp', 'appstart', 'test-auth');

    sinon.assert.notCalled(axiosStub);
  });
});
