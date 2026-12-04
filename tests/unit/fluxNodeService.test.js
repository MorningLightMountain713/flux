'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const messageHelper = require('../../ZelBack/src/services/messageHelper');

describe('fluxNodeService — the mesh surface', () => {
  let fluxNodeService;
  let stubs;

  const DB_KEY = `c${'d'.repeat(52)}`;

  const SNAPSHOT = {
    schemaVersion: 1,
    generation: 42,
    nodeId: 'a1b2c3d4',
    apps: [
      {
        name: 'myblog',
        members: [
          { component: 'db', nodeId: 'a1b2c3d4', ip: '10.127.0.5', ordinal: 1 },
          { component: 'db', nodeId: '9f21c377', ip: '10.127.0.7', ordinal: 0 },
          { component: 'db', nodeId: '77aa88bb', ip: '10.127.0.9' },
        ],
        containers: [{ component: 'db', sourceIp: '172.23.0.2' }],
      },
      {
        name: 'other',
        members: [{ component: 'api', nodeId: 'a1b2c3d4', ip: '10.90.1.4', ordinal: 0 }],
        containers: [{ component: 'api', sourceIp: '172.24.0.2' }],
      },
    ],
  };

  beforeEach(() => {
    stubs = {
      snapshot: SNAPSHOT,
      readCurrentSnapshot: sinon.stub().callsFake(async () => stubs.snapshot),
      waitForGeneration: sinon.stub().callsFake(async () => stubs.snapshot?.generation ?? 0),
      founderAsk: sinon.stub().resolves({ answer: 'wait' }),
      // The app installed here under the caller's name.
      getInstalledApp: sinon.stub().callsFake(async (name) => (name === 'myblog' ? { name, identity: 'ab12cd34ef56', replica: null } : null)),
      // Its deployment: each component's key, as the hosted instance gives it.
      buildDeployment: sinon.stub().callsFake(async () => ({
        getComponent: (name) => (name === 'db' ? { componentKey: DB_KEY } : undefined),
      })),
    };
    fluxNodeService = proxyquire('../../ZelBack/src/services/fluxNodeService', {
      './appMesh/meshSnapshot': {
        readCurrentSnapshot: stubs.readCurrentSnapshot,
        waitForGeneration: stubs.waitForGeneration,
      },
      './appMesh/foundingService': {
        founderAsk: stubs.founderAsk,
      },
      './appDatabase/appRecords': { hostedInstances: () => ({ byName: stubs.getInstalledApp }) },
      './appRuntime/deploymentProvider': { buildDeployment: stubs.buildDeployment },
    });
  });

  afterEach(() => sinon.restore());

  function request(remoteAddress, query = {}) {
    const res = { json: sinon.stub() };
    return {
      req: { socket: { remoteAddress }, query },
      res,
      body: () => res.json.firstCall.args[0],
    };
  }

  it('answers the caller its own app level: generation, self, canonical names, no addresses', async () => {
    const { req, res, body } = request('::ffff:172.23.0.2');
    await fluxNodeService.getMeshMembership(req, res);
    const { status, data } = body();
    expect(status).to.equal('success');
    expect(data.generation).to.equal(42);
    expect(data.app).to.equal('myblog');
    expect(data.self).to.deep.equal({
      component: 'db', member: 'db-1', ordinal: 1, fqdn: 'db-1.myblog.mesh.flux',
    });
    expect(data.members).to.deep.equal([
      {
        component: 'db', member: 'db-1', ordinal: 1, fqdn: 'db-1.myblog.mesh.flux',
      },
      {
        component: 'db', member: 'db-0', ordinal: 0, fqdn: 'db-0.myblog.mesh.flux',
      },
      // The standby: present in the membership, nodeid name, no ordinal.
      {
        component: 'db', member: 'db-77aa88bb', ordinal: null, fqdn: 'db-77aa88bb.myblog.mesh.flux',
      },
    ]);
    // Identity only — the presented addresses stay in DNS where they belong.
    expect(JSON.stringify(data)).to.not.include('10.127');
  });

  it('scopes by source address: another app sees only its own membership', async () => {
    const { req, res, body } = request('172.24.0.2');
    await fluxNodeService.getMeshMembership(req, res);
    expect(body().data.app).to.equal('other');
    expect(body().data.members).to.have.length(1);
  });

  it('refuses a caller the snapshot does not scope', async () => {
    const { req, res, body } = request('172.99.0.9');
    await fluxNodeService.getMeshMembership(req, res);
    expect(body().status).to.equal('error');
    expect(stubs.waitForGeneration.called).to.equal(false);
  });

  it('refuses everything when no snapshot exists yet', async () => {
    stubs.snapshot = null;
    const { req, res, body } = request('172.23.0.2');
    await fluxNodeService.getMeshMembership(req, res);
    expect(body().status).to.equal('error');
  });

  it('long-polls via waitForGeneration with the clamped timeout, then answers the fresh level', async () => {
    stubs.waitForGeneration.callsFake(async () => {
      stubs.snapshot = { ...SNAPSHOT, generation: 43 };
      return 43;
    });
    const { req, res, body } = request('172.23.0.2', { waitAfter: '42', timeoutS: '9999' });
    await fluxNodeService.getMeshMembership(req, res);
    expect(stubs.waitForGeneration.calledOnceWith(42, 600 * 1000)).to.equal(true);
    expect(body().data.generation).to.equal(43);
  });

  it('a plain read never parks, and a malformed waitAfter reads as plain', async () => {
    for (const query of [{}, { waitAfter: 'soon' }, { waitAfter: '-3' }]) {
      stubs.waitForGeneration.resetHistory();
      const { req, res, body } = request('172.23.0.2', query);
      // eslint-disable-next-line no-await-in-loop
      await fluxNodeService.getMeshMembership(req, res);
      expect(stubs.waitForGeneration.called, JSON.stringify(query)).to.equal(false);
      expect(body().data.generation).to.equal(42);
    }
  });

  it('refuses after the wait when the app left the mesh meanwhile', async () => {
    stubs.waitForGeneration.callsFake(async () => {
      stubs.snapshot = { ...SNAPSHOT, apps: [] };
      return 43;
    });
    const { req, res, body } = request('172.23.0.2', { waitAfter: '42' });
    await fluxNodeService.getMeshMembership(req, res);
    expect(body().status).to.equal('error');
  });

  describe('/mesh/founder', () => {
    it('asks for the caller app and its component\'s key, and relays the answer verbatim', async () => {
      stubs.founderAsk.resolves({ answer: 'yes' });
      const { req, res, body } = request('::ffff:172.23.0.2');
      await fluxNodeService.postMeshFounder(req, res);
      expect(stubs.buildDeployment.calledOnce).to.equal(true);
      expect(stubs.buildDeployment.firstCall.args[0].identity).to.equal('ab12cd34ef56');
      expect(stubs.buildDeployment.firstCall.args[1]).to.deep.equal({ replica: null });
      expect(stubs.founderAsk.calledOnceWith('ab12cd34ef56', DB_KEY)).to.equal(true);
      expect(body().status).to.equal('success');
      expect(body().data).to.deep.equal({ answer: 'yes' });
    });

    it('refuses a caller the snapshot does not scope — founding is never probed across tenants', async () => {
      const { req, res, body } = request('172.99.0.9');
      await fluxNodeService.postMeshFounder(req, res);
      expect(body().status).to.equal('error');
      expect(stubs.founderAsk.called).to.equal(false);
    });

    it('refuses a caller whose app is not installed here', async () => {
      stubs.getInstalledApp.resolves(null);
      const { req, res, body } = request('172.23.0.2');
      await fluxNodeService.postMeshFounder(req, res);
      expect(body()).to.deep.equal(messageHelper.errUnauthorizedMessage());
      expect(stubs.founderAsk.called).to.equal(false);
    });

    it('refuses a caller whose component the installed app does not declare', async () => {
      stubs.buildDeployment.callsFake(async () => ({ getComponent: () => undefined }));
      const { req, res, body } = request('172.23.0.2');
      await fluxNodeService.postMeshFounder(req, res);
      expect(body()).to.deep.equal(messageHelper.errUnauthorizedMessage());
      expect(stubs.founderAsk.called).to.equal(false);
    });

    it('a thrown ask answers an error, never a hang', async () => {
      stubs.founderAsk.rejects(new Error('register unavailable'));
      const { req, res, body } = request('172.23.0.2');
      await fluxNodeService.postMeshFounder(req, res);
      expect(body().status).to.equal('error');
    });
  });
  describe('start', () => {
    let app;
    let systemdSockets;

    function service() {
      app = {
        use: sinon.stub(), get: sinon.stub(), post: sinon.stub(), all: sinon.stub(), listen: sinon.stub().returns({ close: sinon.stub() }),
      };
      const express = sinon.stub().returns(app);
      express.json = sinon.stub();
      return proxyquire('../../ZelBack/src/services/fluxNodeService', {
        express,
        './utils/systemdSockets': systemdSockets,
      });
    }

    beforeEach(() => {
      systemdSockets = { NODE_SERVICE: 'fluxos-node-service', fd: sinon.stub() };
    });

    it('listens on the socket the image passed', () => {
      systemdSockets.fd.withArgs('fluxos-node-service').returns(3);
      service().start();
      sinon.assert.calledOnce(app.listen);
      expect(app.listen.firstCall.args[0]).to.deep.equal({ fd: 3 });
    });

    it('binds the node service address itself when no socket was passed', () => {
      service().start();
      sinon.assert.calledOnce(app.listen);
      expect(app.listen.firstCall.args.slice(0, 2)).to.deep.equal([16_101, '169.254.43.43']);
    });
  });
});
