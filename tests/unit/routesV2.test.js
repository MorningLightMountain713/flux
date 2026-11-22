'use strict';

// The /v2 surface, and the routing rule that keeps it portable.
//
// Express 5 compatibility is asserted STATICALLY over the route table, because
// the failure it guards is silent: express 5's optional-group form `/x{/:id}`
// registers on express 4 WITHOUT THROWING and then matches nothing. A dead
// route looks exactly like a working one until a caller gets a 404, and the
// route table still lists it. So the rule is checked where it can be seen - in
// the path strings themselves - rather than by calling the routes and hoping a
// missing one is noticed.

const fs = require('node:fs');
const nodePath = require('node:path');

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const express = require('express');
const sinon = require('sinon');
const supertest = require('supertest');

chai.use(chaiAsPromised);
const { expect } = chai;

const routeTable = require('../../ZelBack/src/routeTableV2');
const routesV2 = require('../../ZelBack/src/routesV2');
const appsRepository = require('../../ZelBack/src/services/appDatabase/appsRepository');
const confirmedMessageStore = require('../../ZelBack/src/services/appMessaging/confirmedMessageStore');
const { stubDecisions } = require('./fixtures/appRecords');
const appDomain = require('./fixtures/appDomain');
const messageDelivery = require('../../ZelBack/src/services/appMessaging/messageDelivery');
const temporaryPoolSweep = require('../../ZelBack/src/services/appMessaging/temporaryPoolSweep');
const appHistory = require('../../ZelBack/src/services/appDecisions/appHistory');
const operationsController = require('../../ZelBack/src/services/appManagement/operationsController');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const capabilityHistory = require('../../ZelBack/src/services/capabilityHistory');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const appSubmission = require('../../ZelBack/src/services/appRequirements/appSubmission');
const appOperations = require('../../ZelBack/src/services/appLifecycle/appOperations');
const ingressAttestationService = require('../../ZelBack/src/services/appMessaging/ingressAttestationService');

const ROOT = nodePath.join(__dirname, '../..');

/** Every route of the v2 table, as the router registers it. */
function v2Paths() {
  return routeTable.map((route) => ({ method: route.method, path: route.path }));
}

describe('routesV2 - the /v2 surface', () => {
  describe('every path is written in the express 4 AND 5 subset', () => {
    const paths = v2Paths();

    // A sweep that resolves nothing passes every assertion below it.
    it('found the routes to check', () => {
      expect(paths.length, 'no v2 routes were read out of the source').to.be.greaterThan(0);
      expect(paths.map((p) => p.path)).to.include('/operations/:id');
    });

    // `/x/:id?` is express 4 only - express 5's parser rejects it outright.
    it('declares no optional path parameter', () => {
      const offenders = paths.filter((p) => /:[A-Za-z0-9_]+\?/.test(p.path))
        .map((p) => `${p.method.toUpperCase()} ${p.path}`);
      expect(offenders, 'express 5 rejects `:param?`; take the operand from the query or the body').to.deep.equal([]);
    });

    // `/x{/:id}` is express 5 only - on express 4 it registers and matches
    // nothing, which is why this is the rule that matters most here.
    it('declares no optional group', () => {
      const offenders = paths.filter((p) => p.path.includes('{') || p.path.includes('}'))
        .map((p) => `${p.method.toUpperCase()} ${p.path}`);
      expect(offenders, 'an express 5 optional group silently matches NOTHING on express 4').to.deep.equal([]);
    });

    // Express 5 requires a named wildcard.
    it('declares no bare wildcard and no inline regex', () => {
      const offenders = paths.filter((p) => /\*(?![A-Za-z])/.test(p.path) || /\(/.test(p.path))
        .map((p) => `${p.method.toUpperCase()} ${p.path}`);
      expect(offenders, 'express 5 needs `/*name`, and drops inline regex params').to.deep.equal([]);
    });

    // NO CUSTOM VERBS (design §4a-bis). A state you can be IN is a state, and a
    // thing that HAPPENS is an operation, so every v2 mutation is PUT a state
    // or POST into a collection. A path whose last segment is a verb is the
    // shape this replaced, and it erodes one endpoint at a time unless the rule
    // is enforced rather than written down.
    it('declares no path ending in a verb', () => {
      const VERBS = /^(stop|start|restart|pause|unpause|resume|redeploy|rebuild|install|uninstall|remove|update|cancel|exec|backup|restore|reindex|rescan|enable|disable|create|delete|kill|reboot)$/i;
      const offenders = paths
        .filter((p) => VERBS.test(p.path.split('/').filter(Boolean).pop() || ''))
        .map((p) => `${p.method.toUpperCase()} ${p.path}`);
      expect(offenders, 'a state is PUT to /state; anything else is POSTed to /operations').to.deep.equal([]);
    });

    // The same rule from the other side: /actions/ was the shape this replaced.
    it('declares no /actions/ segment', () => {
      const offenders = paths.filter((p) => p.path.split('/').includes('actions'))
        .map((p) => `${p.method.toUpperCase()} ${p.path}`);
      expect(offenders, 'v2 has no custom verbs - see design §4a-bis').to.deep.equal([]);
    });

    // The proof that the subset above is really the intersection: every path
    // this surface declares is accepted by express's own parser as it stands.
    it('registers on the express in this tree without matching nothing', () => {
      paths.forEach((p) => {
        const probe = express.Router();
        expect(() => probe[p.method](p.path, (req, res) => res.end()), `${p.path} did not register`).to.not.throw();
      });
    });
  });

  // §5a's rule is that every v2 route lands with its OpenAPI entry. A contract
  // nothing checks is a document that drifts, so the two are compared here and
  // in BOTH directions - a stale entry for a route that no longer exists is as
  // misleading to a client as a missing one.
  describe('the OpenAPI contract matches the surface', () => {
    const spec = JSON.parse(fs.readFileSync(nodePath.join(ROOT, 'ZelBack/src/apiV2.openapi.json'), 'utf8'));
    const declared = v2Paths();
    // express `/operations/:id` is OpenAPI `/operations/{id}`
    const asOpenApi = (p) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

    it('has an entry for every route the router declares', () => {
      const missing = declared
        .filter((r) => !(spec.paths[asOpenApi(r.path)] || {})[r.method])
        .map((r) => `${r.method.toUpperCase()} ${asOpenApi(r.path)} is routed and undocumented`);
      expect(missing).to.deep.equal([]);
    });

    it('documents no route the router does not declare', () => {
      const routed = new Set(declared.map((r) => `${r.method} ${asOpenApi(r.path)}`));
      const orphans = [];
      Object.entries(spec.paths).forEach(([path, methods]) => {
        Object.keys(methods).forEach((method) => {
          if (!routed.has(`${method} ${path}`)) orphans.push(`${method.toUpperCase()} ${path} is documented and not routed`);
        });
      });
      expect(orphans).to.deep.equal([]);
    });

    // The error code enum IS the contract, so it cannot say something the
    // surface cannot answer.
    it('documents exactly the error codes the surface can answer', () => {
      const documented = spec.components.schemas.Error.properties.error.properties.code.enum;
      expect([...documented].sort()).to.deep.equal(Object.keys(routesV2.CODE_TO_STATUS).sort());
    });

    it('is served under the /v2 prefix, so a documented path is not doubled', () => {
      expect(spec.servers.map((server) => server.url)).to.deep.equal(['/v2']);
      Object.keys(spec.paths).forEach((path) => {
        expect(path, 'the prefix belongs to the server, not the path').to.not.match(/^\/v2\//);
      });
    });
  });

  describe('POST /apps/messages', () => {
    let app;
    let deliverMessage;

    beforeEach(() => {
      deliverMessage = sinon.stub(messageDelivery, 'deliverMessage').resolves({ outcome: 'stored' });
      capabilities.resetForTests();
      capabilities.setForTests(['localDbPrepared', 'chainStateConsistent'], true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    const body = { hash: 'paidhash', type: 'fluxappregister', version: 1 };

    it('answers 201 for a message it stored', async () => {
      const res = await supertest(app).post('/v2/apps/messages').send(body);

      expect(res.status).to.equal(201);
      expect(res.body.data).to.deep.equal({ hash: 'paidhash' });
      sinon.assert.calledOnceWithExactly(deliverMessage, body);
    });

    it('answers 200 for a message it already holds', async () => {
      deliverMessage.resolves({ outcome: 'held' });

      const res = await supertest(app).post('/v2/apps/messages').send(body);

      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal({ hash: 'paidhash', held: true });
    });

    it('answers 404 for a hash it has recorded no payment for', async () => {
      deliverMessage.resolves({ outcome: 'unpaid' });

      const res = await supertest(app).post('/v2/apps/messages').send(body);

      expect(res.status).to.equal(404);
      expect(res.body.error.code).to.equal('NOT_FOUND');
    });

    it('answers 422 with the reason for contents that fail a check', async () => {
      deliverMessage.resolves({ outcome: 'refused', reason: 'contents do not hash to the paid hash' });

      const res = await supertest(app).post('/v2/apps/messages').send(body);

      expect(res.status).to.equal(422);
      expect(res.body.error.message).to.equal('contents do not hash to the paid hash');
    });

    it('answers 503 naming what is not up, and delivers nothing', async () => {
      capabilities.setForTests('chainStateConsistent', false);

      const res = await supertest(app).post('/v2/apps/messages').send(body);

      expect(res.status).to.equal(503);
      expect(res.body.error.code).to.equal('UNAVAILABLE');
      expect(res.body.error.message).to.equal('Node is rebuilding its chain state (chainStateConsistent is not up)');
      expect(res.headers['retry-after']).to.equal('15');
      sinon.assert.notCalled(deliverMessage);
    });

    it('takes a body as large as the largest encrypted spec a message can carry', async () => {
      const res = await supertest(app).post('/v2/apps/messages')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ ...body, appSpecifications: { payload: 'x'.repeat(2_797_227) } }));

      expect(res.status).to.equal(201);
    });

    it('refuses a body over 3 MiB before reading it as a message', async () => {
      const res = await supertest(app).post('/v2/apps/messages')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ ...body, pad: 'x'.repeat(3 * 1024 * 1024) }));

      expect(res.status).to.equal(422);
      expect(res.body.error.message).to.equal('request body too large');
      sinon.assert.notCalled(deliverMessage);
    });
  });

  describe('GET /apps/messages/:hash/decision', () => {
    let app;
    let decisionsFor;
    let unpayableRecord;
    let getPermanentMessage;
    let getTempMessage;
    let paymentRecords;

    beforeEach(() => {
      decisionsFor = stubDecisions().byHashes.resolves(new Map());
      unpayableRecord = sinon.stub(temporaryPoolSweep, 'unpayableRecord').resolves(null);
      getPermanentMessage = sinon.stub(appsRepository, 'getPermanentMessage').resolves(null);
      getTempMessage = sinon.stub(appsRepository, 'getTempMessage').resolves(null);
      paymentRecords = sinon.stub(confirmedMessageStore, 'paymentRecords').resolves(new Map());
      capabilities.resetForTests();
      capabilities.setForTests(['localDbPrepared', 'chainStateConsistent'], true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    const read = () => supertest(app).get('/v2/apps/messages/abc123/decision');

    it('answers the decision of a message this node applied, with the owner and the identity it gave the app', async () => {
      decisionsFor.resolves(new Map([['abc123', await appDomain.appDecision({ hash: 'abc123', height: 500, identity: 'bident' })]]));
      getPermanentMessage.resolves({ hash: 'abc123', appSpecifications: { name: 'app', owner: '1OwnerAddress' } });

      const res = await read();

      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'applied', owner: '1OwnerAddress', identity: 'bident' });
      sinon.assert.calledOnceWithExactly(decisionsFor, ['abc123']);
    });

    it('answers an applied decision whose message it no longer holds with no owner', async () => {
      decisionsFor.resolves(new Map([['abc123', await appDomain.appDecision({ hash: 'abc123', identity: 'bident' })]]));

      const res = await read();

      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'applied', owner: null, identity: 'bident' });
    });

    it('answers a refusal with its reason', async () => {
      decisionsFor.resolves(new Map([['abc123', await appDomain.appDecision({ hash: 'abc123', decision: 'refused', reason: 'paid-late' })]]));

      const res = await read();

      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'refused', reason: 'paid-late' });
      sinon.assert.notCalled(getPermanentMessage);
    });

    it('answers unpayable for a message it dropped unpaid, over a copy it still holds', async () => {
      unpayableRecord.resolves({ hash: 'abc123', droppedAtHeight: 600 });
      getTempMessage.resolves({ hash: 'abc123' });

      const res = await read();

      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'unpayable' });
    });

    it('answers undecided for a message waiting in the pool', async () => {
      getTempMessage.resolves({ hash: 'abc123' });

      const res = await read();

      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'undecided' });
    });

    it('answers undecided for a stored message the decider has not reached', async () => {
      getPermanentMessage.resolves({ hash: 'abc123' });

      const res = await read();

      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'undecided' });
    });

    it('answers undecided for a recorded payment whose message it has yet to receive', async () => {
      paymentRecords.resolves(new Map([['abc123', { hash: 'abc123', height: 500 }]]));

      const res = await read();

      expect(res.body.data).to.deep.equal({ hash: 'abc123', decision: 'undecided' });
      sinon.assert.calledOnceWithExactly(paymentRecords, ['abc123']);
    });

    it('answers 404 for a hash it holds nothing about', async () => {
      const res = await read();

      expect(res.status).to.equal(404);
      expect(res.body.error.code).to.equal('NOT_FOUND');
    });

    it('answers 503 while chain state is rebuilding, and reads nothing', async () => {
      capabilities.setForTests('chainStateConsistent', false);

      const res = await read();

      expect(res.status).to.equal(503);
      expect(res.body.error.code).to.equal('UNAVAILABLE');
      sinon.assert.notCalled(decisionsFor);
    });
  });

  describe('GET /apps/:name/ownerships', () => {
    let app;
    let ownershipRecord;

    beforeEach(() => {
      ownershipRecord = sinon.stub(appHistory, 'ownershipRecord').resolves(null);
      capabilities.resetForTests();
      capabilities.setForTests(['localDbPrepared', 'chainStateConsistent'], true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    it('answers the identity of the app holding the name and its owners with the height each took it', async () => {
      ownershipRecord.resolves({ identity: 'bident', ownerships: [{ owner: '1Seller', from: 100 }, { owner: '1Buyer', from: 400 }] });
      const res = await supertest(app).get('/v2/apps/MyApp/ownerships');
      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal({
        name: 'MyApp', identity: 'bident', ownerships: [{ owner: '1Seller', from: 100 }, { owner: '1Buyer', from: 400 }],
      });
      sinon.assert.calledOnceWithExactly(ownershipRecord, 'MyApp');
    });

    it('answers 404 for a name no app has applied under', async () => {
      const res = await supertest(app).get('/v2/apps/nothing/ownerships');
      expect(res.status).to.equal(404);
      expect(res.body.error.code).to.equal('NOT_FOUND');
    });

    it('answers 503 while chain state is rebuilding, and reads nothing', async () => {
      capabilities.setForTests('chainStateConsistent', false);
      const res = await supertest(app).get('/v2/apps/MyApp/ownerships');
      expect(res.status).to.equal(503);
      sinon.assert.notCalled(ownershipRecord);
    });
  });

  describe('POST /apps/verifications', () => {
    const READS = ['appRegistryConsistent', 'explorerSynced', 'chainStateConsistent'];
    let app;
    let validateAppRegistration;
    let validateAppUpdate;

    beforeEach(() => {
      validateAppRegistration = sinon.stub(appSubmission, 'validateAppRegistration').resolves('registration-blob');
      validateAppUpdate = sinon.stub(appSubmission, 'validateAppUpdate').resolves('update-blob');
      capabilities.resetForTests();
      capabilities.setForTests(READS, true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    const message = (over = {}) => ({
      type: 'fluxappregister', version: 2, appSpecification: { name: 'myapp' }, contentHash: 'c'.repeat(64), timestamp: 1_760_000_000_000, extend: false, ...over,
    });
    const verify = (body) => supertest(app).post('/v2/apps/verifications').send(body);

    it('holds a registration to the registration checks and answers the spec as it will be broadcast', async () => {
      const res = await verify(message());
      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal({ appSpecification: 'registration-blob' });
      sinon.assert.calledOnceWithExactly(validateAppRegistration, { name: 'myapp' }, { contentHash: 'c'.repeat(64), timestamp: 1_760_000_000_000, type: 'fluxappregister' });
      sinon.assert.notCalled(validateAppUpdate);
    });

    it('holds an update to the update checks', async () => {
      const res = await verify(message({ type: 'fluxappupdate' }));
      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal({ appSpecification: 'update-blob' });
      sinon.assert.calledOnceWithExactly(validateAppUpdate, { name: 'myapp' }, { contentHash: 'c'.repeat(64), timestamp: 1_760_000_000_000, type: 'fluxappupdate' });
      sinon.assert.notCalled(validateAppRegistration);
    });

    for (const [what, over] of [
      ['no type', { type: undefined }],
      ['a type that is not a message type', { type: 'zelappregister' }],
      ['no specification', { appSpecification: undefined }],
      ['a specification that is not an object', { appSpecification: 'myapp' }],
      ['a timestamp given as text', { timestamp: '1760000000000' }],
    ]) {
      it(`refuses ${what} as a bad request, and checks nothing`, async () => {
        const res = await verify(message(over));
        expect(res.status).to.equal(400);
        expect(res.body.error.code).to.equal('BAD_REQUEST');
        sinon.assert.notCalled(validateAppRegistration);
        sinon.assert.notCalled(validateAppUpdate);
      });
    }

    // The surface's bodies are JSON: a field is held to its JSON type, and the
    // refusal names it.
    it('names the field a refusal is for', async () => {
      const res = await verify(message({ timestamp: '1760000000000' }));
      expect(res.body.error.message).to.equal('timestamp is not a whole number');
    });

    it('answers 422 with the reason for a message its submission would refuse', async () => {
      validateAppRegistration.rejects(new Error('App x requests 5 instances but only 2 eligible nodes exist'));
      const res = await verify(message());
      expect(res.status).to.equal(422);
      expect(res.body.error).to.deep.include({ code: 'UNPROCESSABLE', message: 'App x requests 5 instances but only 2 eligible nodes exist' });
    });

    for (const capability of READS) {
      it(`answers 503 while ${capability} is down, and checks nothing`, async () => {
        capabilities.setForTests(capability, false);
        const res = await verify(message());
        expect(res.status).to.equal(503);
        sinon.assert.notCalled(validateAppRegistration);
      });
    }
  });

  describe('POST /apps/submissions', () => {
    const READS = ['appRegistryConsistent', 'explorerSynced', 'chainStateConsistent'];
    const HASH = 'f'.repeat(64);
    let app;
    let verifyPrivilege;
    let holdsEnoughPeersToSubmit;
    let registerAppGlobaly;
    let updateAppGlobaly;
    let emit;

    beforeEach(() => {
      verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      holdsEnoughPeersToSubmit = sinon.stub(appSubmission, 'holdsEnoughPeersToSubmit').returns(true);
      registerAppGlobaly = sinon.stub(appSubmission, 'registerAppGlobaly').resolves(HASH);
      updateAppGlobaly = sinon.stub(appOperations, 'updateAppGlobaly').resolves(HASH);
      emit = sinon.stub(ingressAttestationService, 'emit').resolves();
      capabilities.resetForTests();
      capabilities.setForTests(READS, true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    const FIELDS = {
      version: 2, appSpecification: { name: 'myapp' }, contentHash: 'c'.repeat(64), timestamp: 1_760_000_000_000, extend: true, signature: 'sig',
    };
    const submit = (body) => supertest(app).post('/v2/apps/submissions').set('zelidauth', 'the-header-value').send(body);

    it('submits a registration, records where it entered, and answers its hash and where its decision is read', async () => {
      const res = await submit({ type: 'fluxappregister', ...FIELDS });
      expect(res.status).to.equal(201);
      expect(res.body.data).to.deep.equal({ hash: HASH });
      expect(res.headers.location).to.equal(`/v2/apps/messages/${HASH}/decision`);
      sinon.assert.calledOnceWithExactly(registerAppGlobaly, { type: 'fluxappregister', ...FIELDS });
      sinon.assert.notCalled(updateAppGlobaly);
      sinon.assert.calledOnce(emit);
      expect(emit.firstCall.args[0]).to.equal(HASH);
    });

    it('submits an update as an update', async () => {
      const res = await submit({ type: 'fluxappupdate', ...FIELDS });
      expect(res.status).to.equal(201);
      sinon.assert.calledOnceWithExactly(updateAppGlobaly, { type: 'fluxappupdate', ...FIELDS });
      sinon.assert.notCalled(registerAppGlobaly);
    });

    it('hands on only the message\'s own fields, never content a body names', async () => {
      await submit({ type: 'fluxappregister', ...FIELDS, contentCtx: { content: 'x' } });
      expect(registerAppGlobaly.firstCall.args[0]).to.not.have.property('contentCtx');
    });

    it('is for a signed-in user, judged on the zelidauth header, and submits nothing otherwise', async () => {
      verifyPrivilege.resolves(false);
      const res = await submit({ type: 'fluxappregister', ...FIELDS });
      expect(res.status).to.equal(401);
      expect(res.body.error.code).to.equal('UNAUTHORIZED');
      sinon.assert.calledOnceWithExactly(verifyPrivilege, 'user', 'the-header-value');
      sinon.assert.notCalled(registerAppGlobaly);
    });

    it('refuses a type that is not a message type as a bad request', async () => {
      const res = await submit({ type: 'zelappregister', ...FIELDS });
      expect(res.status).to.equal(400);
      sinon.assert.notCalled(registerAppGlobaly);
      sinon.assert.notCalled(updateAppGlobaly);
    });

    it('answers 503 when this node holds too few peers to broadcast, and submits nothing', async () => {
      holdsEnoughPeersToSubmit.returns(false);
      const res = await submit({ type: 'fluxappregister', ...FIELDS });
      expect(res.status).to.equal(503);
      expect(res.body.error.code).to.equal('UNAVAILABLE');
      sinon.assert.notCalled(registerAppGlobaly);
    });

    it('answers 503 for a message it broadcast and does not hold yet, and records no entry', async () => {
      registerAppGlobaly.resolves(null);
      const res = await submit({ type: 'fluxappregister', ...FIELDS });
      expect(res.status).to.equal(503);
      expect(res.body.error.code).to.equal('UNAVAILABLE');
      sinon.assert.notCalled(emit);
    });

    it('answers 422 with the reason for a refused message, and records no entry', async () => {
      updateAppGlobaly.rejects(new Error('Invalid version of message'));
      const res = await submit({ type: 'fluxappupdate', ...FIELDS });
      expect(res.status).to.equal(422);
      expect(res.body.error).to.deep.include({ code: 'UNPROCESSABLE', message: 'Invalid version of message' });
      sinon.assert.notCalled(emit);
    });

    it('answers 503 while chain state is rebuilding, and submits nothing', async () => {
      capabilities.setForTests('chainStateConsistent', false);
      const res = await submit({ type: 'fluxappregister', ...FIELDS });
      expect(res.status).to.equal(503);
      sinon.assert.notCalled(registerAppGlobaly);
    });
  });

  describe('the surface', () => {
    let app;
    let readOperation;
    let callerFluxId;

    beforeEach(() => {
      readOperation = sinon.stub(operationsController, 'readOperation').resolves(null);
      callerFluxId = sinon.stub(operationsController, 'callerFluxId').resolves(null);

      app = express();
      app.use('/v2', routesV2);
      // A v1 route BELOW the mount, so a /v2 path that fell through would be
      // visible as this answering instead of the surface's own 404.
      app.get('/v2/operations/leaked', (req, res) => res.json({ v1: true }));
    });

    afterEach(() => sinon.restore());

    it('answers an operation in the v2 envelope, with a requestId', async () => {
      readOperation.resolves({ jobId: 'op_1', status: 'Running' });

      const res = await supertest(app).get('/v2/operations/op_1');

      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal({ jobId: 'op_1', status: 'Running' });
      expect(res.body.meta.requestId, 'every answer carries one').to.be.a('string');
      expect(res.headers['x-request-id']).to.equal(res.body.meta.requestId);
      expect(res.body).to.not.have.property('error');
    });

    it('echoes a caller-supplied request id rather than minting its own', async () => {
      readOperation.resolves({ jobId: 'op_1' });

      const res = await supertest(app).get('/v2/operations/op_1').set('X-Request-Id', 'given-by-the-caller');

      expect(res.body.meta.requestId).to.equal('given-by-the-caller');
    });

    // v1 answered 200 with the error in the body. The status code IS the answer
    // here, and it is derived from the code so the two cannot disagree.
    it('answers a missing operation 404, not 200', async () => {
      readOperation.resolves(null);

      const res = await supertest(app).get('/v2/operations/op_nope');

      expect(res.status).to.equal(404);
      expect(res.body.error.code).to.equal('NOT_FOUND');
      expect(res.body).to.not.have.property('data');
    });

    it('refuses a since cursor that is not a number', async () => {
      const res = await supertest(app).get('/v2/operations/op_1?since=soon');

      expect(res.status).to.equal(400);
      expect(res.body.error.code).to.equal('BAD_REQUEST');
      sinon.assert.notCalled(readOperation);
    });

    // Unknown, expired and not-yours are one answer, so a caller cannot learn
    // from the status code that someone else has an operation running.
    it('does not distinguish an operation that is not the caller\'s from one that does not exist', async () => {
      readOperation.resolves(null);
      callerFluxId.resolves('1SomeoneElse');

      const res = await supertest(app).get('/v2/operations/op_theirs');

      expect(res.status).to.equal(404);
      expect(JSON.stringify(res.body)).to.not.match(/forbid|denied|owner/i);
    });

    // Without the terminating 404 a typo under /v2 reaches a v1 handler and
    // answers in the wrong envelope.
    it('terminates its own surface rather than falling through to v1', async () => {
      const res = await supertest(app).get('/v2/operations/leaked/extra');

      expect(res.status).to.equal(404);
      expect(res.body.error.code).to.equal('NOT_FOUND');
      expect(res.body.v1, 'a v2 path reached a v1 handler').to.equal(undefined);
    });

    it('answers an unparseable body 400 rather than crashing the surface', async () => {
      const res = await supertest(app)
        .post('/v2/operations/op_1')
        .set('Content-Type', 'application/json')
        .send('{not json');

      expect(res.status).to.equal(400);
      expect(res.body.error.code).to.equal('BAD_REQUEST');
    });
  });

  describe('GET /node/boot', () => {
    let verifyPrivilege;
    let app;

    beforeEach(() => {
      verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege');
      capabilities.resetForTests();
      capabilities.setForTests('apiListening', true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    it('is for the node operator and the Flux team, judged on the zelidauth header', async () => {
      verifyPrivilege.resolves(false);
      const res = await supertest(app).get('/v2/node/boot').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(401);
      expect(res.body.error.code).to.equal('UNAUTHORIZED');
      sinon.assert.calledOnceWithExactly(verifyPrivilege, 'adminandfluxteam', 'the-header-value');
    });

    it('answers the process start, every capability\'s state and every transition since', async () => {
      verifyPrivilege.resolves(true);
      const before = Date.now();
      const res = await supertest(app).get('/v2/node/boot').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(200);
      const { data } = res.body;
      expect(data.startedAt, 'the process started before the answer').to.be.at.most(data.now);
      expect(data.now).to.be.at.least(before);
      const api = data.capabilities.find((c) => c.name === 'apiListening');
      expect(api).to.include({ state: 'up', waitingOn: null });
      expect(api.needs).to.be.an('array');
      const raised = data.transitions.find((t) => t.name === 'apiListening' && t.to === 'up');
      expect(raised, 'the raise this test made is in the history').to.exist;
      expect(raised.tookMs).to.be.at.least(0);
      expect(raised.at - raised.tookMs, 'a bar begins where the previous state began').to.be.at.least(data.startedAt);
    });
  });

  describe('GET /node/capabilities and its readouts', () => {
    let verifyPrivilege;
    let app;

    beforeEach(() => {
      verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege');
      capabilities.resetForTests();
      capabilities.setForTests('apiListening', true);
      capabilities.setForTests('localDbPrepared', true);
      app = express();
      app.use('/v2', routesV2);
    });

    afterEach(() => {
      sinon.restore();
      capabilities.resetForTests();
    });

    const paths = ['/v2/node/capabilities', '/v2/node/capabilities/blame', '/v2/node/capabilities/critical-chain'];

    it('is for the node operator and the Flux team, judged on the zelidauth header', async () => {
      verifyPrivilege.resolves(false);
      for (const path of paths) {
        // eslint-disable-next-line no-await-in-loop
        const res = await supertest(app).get(path).set('zelidauth', 'the-header-value');
        expect(res.status, path).to.equal(401);
      }
      expect(verifyPrivilege.callCount).to.equal(paths.length);
      verifyPrivilege.getCalls().forEach((call) => expect(call.args).to.deep.equal(['adminandfluxteam', 'the-header-value']));
    });

    it('answers every present capability\'s state, with its first rise', async () => {
      verifyPrivilege.resolves(true);
      const res = await supertest(app).get('/v2/node/capabilities').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(200);
      const local = res.body.data.find((c) => c.name === 'localDbPrepared');
      expect(local).to.include({ state: 'up', waitingOn: null });
      expect(local.firstUp.at).to.be.a('number');
      expect(res.body.data.find((c) => c.name === 'policyVerified').firstUp).to.equal(null);
      expect(res.body.data.map((c) => c.name)).to.not.include('upnpMapped');
    });

    it('blames what never came up first, and names what each risen one waited on', async () => {
      verifyPrivilege.resolves(true);
      const res = await supertest(app).get('/v2/node/capabilities/blame').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(200);
      const rows = res.body.data;
      expect(rows[0].upAfterMs, 'something never came up and is not first').to.equal(null);
      const local = rows.find((r) => r.name === 'localDbPrepared');
      expect(local.waitedOn).to.equal('mongoReachable');
      expect(local.upAfterMs).to.be.at.least(0);
    });

    it('answers the chain to the last capability up', async () => {
      verifyPrivilege.resolves(true);
      const res = await supertest(app).get('/v2/node/capabilities/critical-chain').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(200);
      expect(res.body.data.map((link) => link.name)).to.deep.equal(['mongoReachable', 'localDbPrepared']);
    });

    it('answers the transitions of this process and earlier ones', async () => {
      verifyPrivilege.resolves(true);
      const boots = [{ startedAt: 2, transitions: [] }, { startedAt: 1, transitions: [] }];
      sinon.stub(capabilityHistory, 'history').resolves(boots);
      const res = await supertest(app).get('/v2/node/capabilities/history').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(200);
      expect(res.body.data).to.deep.equal(boots);
    });

    it('refuses the history while the local database is not prepared', async () => {
      verifyPrivilege.resolves(true);
      const read = sinon.stub(capabilityHistory, 'history').resolves([]);
      capabilities.setForTests('localDbPrepared', false);
      const res = await supertest(app).get('/v2/node/capabilities/history').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(503);
      sinon.assert.notCalled(read);
    });

    it('keeps the history for the node operator and the Flux team', async () => {
      verifyPrivilege.resolves(false);
      const res = await supertest(app).get('/v2/node/capabilities/history').set('zelidauth', 'the-header-value');
      expect(res.status).to.equal(401);
    });
  });

  describe('requireTier / requireAppTier', () => {
    let verifyPrivilege;
    let routerModule;
    let app;

    beforeEach(() => {
      verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege');
      routerModule = routesV2;

      const probe = express.Router();
      probe.use(routerModule.envelope);
      probe.get('/guarded/:appname', routerModule.requireAppTier(
        routerModule.Privilege.APP_OWNER,
        (req) => req.params.appname,
      ), (req, res) => res.ok({ reached: true }));
      probe.get('/unscoped', routerModule.requireTier(
        routerModule.Privilege.FLUX_TEAM,
      ), (req, res) => res.ok({ reached: true }));

      app = express();
      app.use('/v2', probe);
    });

    afterEach(() => sinon.restore());

    // The header value, never the request: verifyPrivilege throws a TypeError
    // on a request object so a wiring mistake cannot arrive looking like a
    // failed check.
    it('hands verifyPrivilege the zelidauth header and the app scope', async () => {
      verifyPrivilege.resolves(true);

      await supertest(app).get('/v2/guarded/myapp').set('zelidauth', 'the-header-value');

      sinon.assert.calledOnceWithExactly(verifyPrivilege, 'appowner', 'the-header-value', { appName: 'myapp' });
    });

    // The app-scoped form is separate rather than an optional argument, so
    // privilegeCallShape can see which call sites carry an app name. A computed
    // options object is an expression it cannot read.
    it('passes no app name for a privilege that reads none', async () => {
      verifyPrivilege.resolves(true);

      await supertest(app).get('/v2/unscoped').set('zelidauth', 'the-header-value');

      sinon.assert.calledOnceWithExactly(verifyPrivilege, 'fluxteam', 'the-header-value');
    });

    it('answers 401 and does not reach the handler when the tier is refused', async () => {
      verifyPrivilege.resolves(false);

      const res = await supertest(app).get('/v2/guarded/myapp');

      expect(res.status).to.equal(401);
      expect(res.body.error.code).to.equal('UNAUTHORIZED');
      expect(res.body.data).to.equal(undefined);
    });

    // A check that THREW is not a check that said no, and answering 401 for it
    // would tell a caller their credentials were wrong when the node is broken.
    it('answers 500 when the privilege check itself throws', async () => {
      verifyPrivilege.rejects(new TypeError('not a Privilege'));

      const res = await supertest(app).get('/v2/guarded/myapp');

      expect(res.status).to.equal(500);
      expect(res.body.error.code).to.equal('INTERNAL');
    });
  });

  describe('the error code is the contract', () => {

    it('maps every code to a status in its own class', () => {
      const map = routesV2.CODE_TO_STATUS;
      expect(map.NOT_FOUND).to.equal(404);
      expect(map.UNAUTHORIZED).to.equal(401);
      expect(map.CONFLICT).to.equal(409);
      expect(map.INTERNAL).to.equal(500);
      Object.entries(map).forEach(([code, status]) => {
        expect(status, `${code} is not a 4xx or 5xx`).to.be.within(400, 599);
      });
    });

    it('is frozen, so a caller cannot add a code to it', () => {
      expect(Object.isFrozen(routesV2.CODE_TO_STATUS)).to.be.true;
    });
  });
});
