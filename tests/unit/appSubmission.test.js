'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const express = require('express');
const request = require('supertest');
const EventEmitter = require('events');
const WebSocket = require('ws');
const {
  loadSpecLibrary, V9_SUBMISSION, V8_SUBMISSION, v8Spec, sealedV8Spec, sealedV9Spec, assertAnswers,
} = require('./fixtures/fluxSpec');
const { FluxPeerManager, PEER_SOURCE } = require('../../ZelBack/src/services/utils/FluxPeerManager');
const { asConfig } = require('./fixtures/config');
const routeTable = require('../../ZelBack/src/routeTableV1');
const { fluxapps: shippedFluxapps } = require('../../ZelBack/config/default');
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const admissionQuorum = require('../../ZelBack/src/services/appMessaging/admissionQuorum');
const unpaidAdmission = require('../../ZelBack/src/services/appMessaging/unpaidAdmission');

// The spec library is real here, not stubbed — see tests/unit/fixtures/fluxSpec.js
// for why. What stays stubbed is I/O and FluxOS policy.
let flux;

// What a marketplace template stores: a v9 spec body with no owner, name or
// contacts, which the gate completes from the deployed spec before comparing.
const TEMPLATE_BODY = (() => {
  const body = { ...V9_SUBMISSION };
  // A template carries the app's shape, not its identity: the gate fills name,
  // owner and contacts in from the deployed spec before comparing.
  delete body.name;
  delete body.owner;
  delete body.contacts;
  return body;
})();

const TEMPLATE_ID = '3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8';
const UNKNOWN_CONFIG_ID = '00000000-1111-4222-8333-444444444444';
const CONFIG_ID = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';

describe('appSubmission tests', () => {
  let appSubmission;
  let stubs;

  before(async function loadLibrary() {
    // The first fromSubmission compiles the ajv schemas.
    this.timeout(30_000);
    flux = await loadSpecLibrary();
  });

  /** A real FluxAppSpecV9, with serialize spied so a test can assert it was never called. */
  function v9Spec(overrides = {}) {
    const spec = flux.FluxAppSpecV9.fromSubmission({ ...V9_SUBMISSION, ...overrides }, { chain: flux.Chain.MAIN });
    sinon.spy(spec, 'serialize');
    return spec;
  }

  function load(overrides = {}) {
    return proxyquire('../../ZelBack/src/services/appRequirements/appSubmission', {
      config: asConfig({ fluxapps: { latestSupportedSpecVersion: 9, minOutgoing: 0, minIncoming: 0 } }),
      '../appLifecycle/contentBlobService': stubs.contentBlobService,
      '../utils/transportHelper': stubs.transportHelper,
      '../utils/specCutover': stubs.specCutover,
      '../utils/specLibs': stubs.specLibs,
      '../appSecurity/imageArchitectureValidator': stubs.imageArchitectureValidator,
      '../entitlementsState': stubs.entitlementsState,
      '../marketplace/marketplaceTemplateCache': stubs.marketplaceTemplateCache,
      '../appDatabase/registryManager': stubs.registryManager,
      '../appPlacement/placementFeasibility': stubs.placementFeasibility,
      '../daemonService/daemonStatus': stubs.daemonStatus,
      '../appDatabase/appsRepository': stubs.appsRepository,
      '../appDatabase/appRecords': { registry: () => stubs.registry },
      '../appDecisions/appHistory': stubs.appHistory,
      '../appDatabase/appSpecHistory': stubs.appSpecHistory,
      '../utils/enterpriseNetwork': stubs.enterpriseNetwork,
      '../appMessaging/messageVerifier': {},
      '../appMessaging/appEventVerifier': {},
      '../appMessaging/ownMessages': { record: sinon.stub().resolves(null) },
      '../verificationHelper': {},
      '../utils/peerState': { peerManager: {} },
      '../../lib/log': { warn: sinon.stub(), info: sinon.stub(), error: sinon.stub() },
      ...overrides,
    });
  }

  beforeEach(() => {
    stubs = {
      // The placement gate. Unstubbed the real one loads, finds no node list and
      // answers null by its own never-refuse-on-a-failed-computation rule - so a
      // suite that did not stub it could not tell a wired gate from an absent
      // one, which is how it went uncalled for the life of this branch.
      placementFeasibility: { checkPlacementFeasibility: sinon.stub().resolves(null) },
      contentBlobService: {
        maxContentBytes: sinon.stub().resolves(64 * 1024 * 1024),
        maxBlobBytes: sinon.stub().resolves(2 * 1024 * 1024),
        specContentHashes: sinon.stub().returns(new Set()),
        encryptAndUploadBlobs: sinon.stub().resolves([]),
        sendKeepList: sinon.stub().resolves(false),
        assertKeepListCarried: sinon.stub(),
      },
      transportHelper: { openTransportEnvelope: sinon.stub(), openContentEnvelope: sinon.stub() },
      specCutover: {
        ensureProvidersRegistered: sinon.stub().resolves(),
        // the row's spec, cleartext — an update's prior state comes from the
        // active registry row, sealed for an enterprise app
        resolveRegisteredSpec: sinon.stub().callsFake((row) => Promise.resolve(row?.spec ?? null)),
      },
      specLibs: {
        // Real library behind FluxOS's own wrappers. assertVersionActivated stays
        // stubbed because it is FluxOS policy about fork heights, not spec shape.
        validateSubmissionSpec: sinon.stub().callsFake(async (blob) => (
          flux.versionClassFor(blob.version).fromSubmission(blob, { chain: flux.Chain.MAIN })
        )),
        validatePrivateSubmission: sinon.stub().callsFake(async (blob) => (
          flux.versionClassFor(blob.version).fromPrivateSubmission(blob, { chain: flux.Chain.MAIN })
        )),
        getSpec: sinon.stub().callsFake(async () => flux),
        getSpecBackend: sinon.stub(),
        assertUpdateInvariants: sinon.stub().resolves(),
        assertVersionActivated: sinon.stub(),
      },
      imageArchitectureValidator: { verifyImageRegistryAndArchitectures: sinon.stub().resolves() },
      entitlementsState: { assertSpecEntitled: sinon.stub().resolves() },
      marketplaceTemplateCache: {
        getTemplate: sinon.stub().resolves({
          uuid: TEMPLATE_ID, templateVersion: 2, spec: TEMPLATE_BODY, userConfigurable: [],
        }),
      },
      registryManager: { checkApplicationRegistrationNameConflicts: sinon.stub().resolves() },
      daemonStatus: { daemonSyncState: sinon.stub().returns({ synced: true, height: 100 }) },
      appsRepository: {},
      registry: { byName: sinon.stub().resolves(null) },
      appHistory: { latestApplied: sinon.stub().resolves(null) },
      appSpecHistory: { latestAppliedState: sinon.stub().resolves(null) },
      enterpriseNetwork: { isEnterpriseAppOwner: sinon.stub().returns(true) },
    };
    // resolveSubmission parses via the strict backend deserializer; the default
    // backend carries only that (a test needing sealForStorage adds it).
    stubs.parseSpec = sinon.stub();
    // SealedSpecV8 is the REAL class, not a stub of it. resolveSubmission
    // asks it whether a submission is a v8 enterprise envelope and holds it to
    // the sentinels if so; a hand-written stand-in here would be a second
    // statement of that shape, and the test would keep passing after the real
    // one changed underneath it.
    stubs.specLibs.getSpecBackend.resolves({
      deserializeSpec: stubs.parseSpec,
      SealedSpecV8: flux.SealedSpecV8,
    });
  });

  // A node past its acquisition window, which every case below assumes; the gate itself
  // is exercised in its own block.
  beforeEach(() => {
    capabilities.resetForTests();
    capabilities.setForTests('policyCurrent', true);
  });

  afterEach(() => {
    capabilities.resetForTests();
    sinon.restore();
  });

  // POLICY IS A PRECONDITION OF ANSWERING. The blocklist is in the signed bundle, so a
  // node that has not confirmed one cannot establish that an image is not banned - a
  // fact about the node, which the caller needs told so it can retry or ask another.
  describe('a submission while the network policy is unconfirmed', () => {
    const submit = async () => {
      appSubmission = load();
      const spec = v9Spec();
      const submission = { version: 9, name: 'myapp', owner: 'owner1' };
      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      return appSubmission.resolveSubmission(submission, {
        contentHash: spec.contentHash(), timestamp: 1, type: 'fluxappregister', daemonHeight: 100,
      });
    };

    it('is refused, and no image is judged', async () => {
      capabilities.setForTests('policyCurrent', false);
      let refused = null;
      await submit().catch((error) => { refused = error; });

      expect(refused, 'a live submission was answered on a list this node could not vouch for').to.be.an('error');
      expect(refused.message).to.equal('Cannot verify application images: network policy not yet obtained.');
      sinon.assert.notCalled(stubs.imageArchitectureValidator.verifyImageRegistryAndArchitectures);
    });

    // The canary: the same submission, confirmed, reaches the image check.
    it('reaches the image check once the policy is confirmed', async () => {
      await submit();
      sinon.assert.calledOnce(stubs.imageArchitectureValidator.verifyImageRegistryAndArchitectures);
    });
  });

  // A storage link a live submission carries addresses Flux storage over https, or the
  // submission is refused. What a node fetches is decided at the fetch, for every app;
  // this says so to the author of a new one before it reaches the chain.
  describe('a submission carrying storage links', () => {
    const withLinks = (environmentParameters, commands) => {
      const compose = JSON.parse(JSON.stringify(V8_SUBMISSION.compose));
      compose[0].environmentParameters = environmentParameters;
      compose[0].commands = commands;
      return { ...V8_SUBMISSION, compose };
    };
    const submit = async (blob) => {
      appSubmission = load();
      const spec = await v8Spec({ compose: blob.compose });
      stubs.transportHelper.openTransportEnvelope.resolves(blob);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      return appSubmission.resolveSubmission(blob, { timestamp: 1, type: 'fluxappregister', daemonHeight: 100 });
    };

    it('is refused when an environment link addresses anything else', async () => {
      let refused = null;
      await submit(withLinks(['F_S_ENV=http://storage.runonflux.io/v1/env/abc'], [])).catch((error) => { refused = error; });
      expect(refused, 'a foreign environment link was accepted').to.be.an('error');
      expect(refused.message).to.include('must address Flux storage over https');
    });

    it('is refused when a command link addresses anything else', async () => {
      let refused = null;
      await submit(withLinks([], ['run', 'F_S_CMD=https://attacker.example/c'])).catch((error) => { refused = error; });
      expect(refused, 'a foreign command link was accepted').to.be.an('error');
      expect(refused.message).to.include('must address Flux storage over https');
    });

    // The canary: the same submission linking Flux storage goes through.
    it('goes through when every link addresses Flux storage', async () => {
      await submit(withLinks(
        ['F_S_ENV=https://storage.runonflux.io/v1/env/abc'],
        ['run', 'F_S_CMD=https://storage.runonflux.io/v1/cmd/abc'],
      ));
      sinon.assert.calledOnce(stubs.imageArchitectureValidator.verifyImageRegistryAndArchitectures);
    });
  });

  // DATACENTER AND A v8 NODE PIN ARE ENTERPRISE PRIVILEGES. A live submission from an
  // owner off the enterprise list cannot acquire one, but may carry forward the one its
  // app already holds, so renewing or updating the app never costs it the placement it
  // was granted. Placing new instances stays the install-time check's to refuse.
  describe('placement privileges', () => {
    const ELIGIBLE = { isEnterpriseAppOwner: () => true };
    const INELIGIBLE = { isEnterpriseAppOwner: () => false };
    const UNKNOWN = { isEnterpriseAppOwner: () => null };
    const previousIs = (spec) => async () => spec;
    const check = (spec, enterprise, previous = previousIs(null)) => {
      appSubmission = load();
      return appSubmission.assertPlacementPrivileges(spec, { enterprise, previousSpec: previous });
    };
    const refusal = async (promise) => promise.then(() => null, (error) => error);
    const datacenterSpec = (owner) => v9Spec({ ...(owner ? { owner } : {}), placement: { dataCenter: true } });
    const pinnedV8 = (nodes) => sealedV8Spec({ nodes });

    it('lets an enterprise owner acquire datacenter', async () => {
      expect(await refusal(check(await datacenterSpec(), ELIGIBLE))).to.equal(null);
    });

    it('refuses datacenter to an owner off the list with nothing to carry forward', async () => {
      const error = await refusal(check(await datacenterSpec(), INELIGIBLE));
      expect(error, 'an ineligible owner acquired datacenter').to.be.an('error');
      expect(error.message).to.equal('Datacenter requirement is only available for enterprise app owners.');
    });

    it('lets an owner off the list carry forward the datacenter its app holds', async () => {
      const spec = await datacenterSpec();
      expect(await refusal(check(spec, INELIGIBLE, previousIs(await datacenterSpec())))).to.equal(null);
    });

    it('does not carry forward a datacenter the app did not hold', async () => {
      const error = await refusal(check(await datacenterSpec(), INELIGIBLE, previousIs(await v9Spec())));
      expect(error, 'an ineligible owner acquired datacenter on an update').to.be.an('error');
    });

    it('does not carry forward another owner\'s datacenter', async () => {
      const theirs = await v9Spec({ owner: '0x0000000000000000000000000000000000000001', placement: { dataCenter: true } });
      const error = await refusal(check(await datacenterSpec(), INELIGIBLE, previousIs(theirs)));
      expect(error, 'a previous owner\'s grant was inherited').to.be.an('error');
    });

    // A lookup that failed grants nothing: the rule grants a privilege, so it fails closed.
    it('refuses when the previous specification cannot be read', async () => {
      const error = await refusal(check(await datacenterSpec(), INELIGIBLE, async () => { throw new Error('db down'); }));
      expect(error).to.be.an('error');
      expect(error.message).to.equal('Datacenter requirement is only available for enterprise app owners.');
    });

    it('refuses while the enterprise owners are not known', async () => {
      const error = await refusal(check(await datacenterSpec(), UNKNOWN));
      expect(error).to.be.an('error');
      expect(error.message).to.include('network policy not yet obtained');
    });

    // The carry-forward reads what the chain last applied for the name, through the same
    // deserializer the submission path uses, so an expired app can still be renewed.
    it('reads the grant from the latest applied message for the name', async () => {
      appSubmission = load();
      const stored = { stored: 'the settled message' };
      stubs.appHistory.latestApplied.resolves({ message: { appSpecifications: stored }, decision: {} });
      stubs.parseSpec.withArgs(stored).resolves(await datacenterSpec());
      const spec = await datacenterSpec();

      const error = await refusal(appSubmission.assertPlacementPrivileges(spec, { enterprise: INELIGIBLE }));

      expect(error, 'the settled grant was not found').to.equal(null);
      sinon.assert.calledOnceWithExactly(stubs.appHistory.latestApplied, spec.name);
    });

    it('asks nothing of a submission that requests no privilege', async () => {
      const previous = sinon.stub().resolves(null);
      expect(await refusal(check(await v9Spec(), UNKNOWN, previous))).to.equal(null);
      sinon.assert.notCalled(previous);
    });

    describe('a v8 node pin', () => {
      it('is refused to an owner off the list with nothing to carry forward', async () => {
        const error = await refusal(check(await pinnedV8(['1.2.3.4:16127']), INELIGIBLE));
        expect(error, 'an ineligible owner pinned a v8 spec').to.be.an('error');
        expect(error.message).to.include('only available for enterprise app owners');
      });

      it('is carried forward unchanged', async () => {
        const previous = previousIs(await pinnedV8(['1.2.3.4:16127', '5.6.7.8:16127']));
        expect(await refusal(check(await pinnedV8(['5.6.7.8:16127', '1.2.3.4:16127']), INELIGIBLE, previous))).to.equal(null);
      });

      // Carrying a pin forward is not choosing where it points.
      it('is not redirected or widened', async () => {
        const previous = previousIs(await pinnedV8(['1.2.3.4:16127']));
        expect(await refusal(check(await pinnedV8(['9.9.9.9:16127']), INELIGIBLE, previous)), 'redirected').to.be.an('error');
        expect(await refusal(check(await pinnedV8(['1.2.3.4:16127', '9.9.9.9:16127']), INELIGIBLE, previous)), 'widened').to.be.an('error');
      });

      it('is open to an enterprise owner', async () => {
        expect(await refusal(check(await pinnedV8(['1.2.3.4:16127']), ELIGIBLE))).to.equal(null);
      });
    });

    // Wired into the live submission path, ahead of the image check.
    it('refuses a live submission that acquires datacenter', async () => {
      appSubmission = load();
      stubs.enterpriseNetwork.isEnterpriseAppOwner.returns(false);
      const spec = await datacenterSpec();
      const submission = { version: 9, name: 'myapp', owner: 'owner1' };
      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      const error = await refusal(appSubmission.resolveSubmission(submission, {
        contentHash: spec.contentHash(), timestamp: 1, type: 'fluxappregister', daemonHeight: 100,
      }));

      expect(error, 'the live path does not ask').to.be.an('error');
      expect(error.message).to.equal('Datacenter requirement is only available for enterprise app owners.');
      sinon.assert.notCalled(stubs.imageArchitectureValidator.verifyImageRegistryAndArchitectures);
    });
  });

  describe('resolveSubmission', () => {
    // An enterprise specification as a client sends it: name, owner and the
    // ciphertext, nothing in plain.
    const enterprise = (change = {}) => ({
      ...V8_SUBMISSION, enterprise: 'blob', compose: [], contacts: [], ...change,
    });
    const PLAIN = 'An enterprise app carries its compose and contacts encrypted in enterprise, and nothing in plain';
    [
      ['an invalid app name', { name: 'Submit-App!' }, 'Invalid app name or owner'],
      ['an invalid owner', { owner: 'my-owner' }, 'Invalid app name or owner'],
      ['compose in plain', { compose: [{ name: 'web', repotag: 'nginx:latest' }] }, PLAIN],
      ['contacts in plain', { contacts: ['owner@example.com'] }, PLAIN],
    ].forEach(([description, change, refusal]) => {
      it(`refuses an enterprise submission with ${description} before opening it`, async () => {
        appSubmission = load();

        const error = await appSubmission.resolveSubmission(enterprise(change), {
          timestamp: 1, type: 'fluxappupdate', daemonHeight: 100,
        }).catch((e) => e);

        expect(error.message).to.equal(refusal);
        sinon.assert.notCalled(stubs.transportHelper.openTransportEnvelope);
        sinon.assert.notCalled(stubs.parseSpec);
      });
    });

    it('takes an enterprise submission with empty compose and contacts on to opening it', async () => {
      appSubmission = load();
      stubs.transportHelper.openTransportEnvelope.rejects(new Error('opened'));

      const error = await appSubmission.resolveSubmission(enterprise(), {
        timestamp: 1, type: 'fluxappupdate', daemonHeight: 100,
      }).catch((e) => e);

      expect(error.message).to.equal('opened');
    });

    it('validates a cleartext v9 submission and broadcasts the cleartext wire form', async () => {
      appSubmission = load();
      const spec = v9Spec();
      const submission = { version: 9, name: 'myapp', owner: 'owner1' };
      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      const result = await appSubmission.resolveSubmission(submission, {
        contentHash: spec.contentHash(), timestamp: 1, type: 'fluxappregister', daemonHeight: 100,
      });

      expect(result.isEncrypted).to.be.false;
      // v9 cleartext is gated and not backend-encrypted: the wire form is the
      // spec's own serialization (the stubbed backend has no sealForStorage,
      // so reaching it would throw).
      expect(result.broadcastBlob).to.deep.equal(spec.serialize());
      expect(result.broadcastBlob.components, 'a cleartext app broadcasts its components')
        .to.have.property('web');
      expect(result.broadcastBlob).to.not.have.property('encrypted');
      sinon.assert.calledOnce(stubs.entitlementsState.assertSpecEntitled);
    });

    it('refuses a registration whose component names renamedFrom: it continues nothing', async () => {
      appSubmission = load();
      const spec = v9Spec({ components: { site: { ...V9_SUBMISSION.components.web, name: 'site', renamedFrom: 'web' } } });
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      let caught;
      try {
        await appSubmission.resolveSubmission({ version: 9 }, {
          contentHash: spec.contentHash(), timestamp: 1, type: 'fluxappregister', daemonHeight: 100,
        });
      } catch (error) { caught = error; }

      expect(caught).to.be.instanceOf(flux.ValidationError);
      expect(caught.errors.map((e) => e.path)).to.deep.equal([['components', 'site', 'renamedFrom']]);
    });

    it('leaves an update\'s renamedFrom to the update invariants', async () => {
      appSubmission = load();
      const spec = v9Spec({ components: { site: { ...V9_SUBMISSION.components.web, name: 'site', renamedFrom: 'web' } } });
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      const result = await appSubmission.resolveSubmission({ version: 9 }, {
        contentHash: spec.contentHash(), timestamp: 1, type: 'fluxappupdate', daemonHeight: 100,
      });
      expect(result.spec).to.equal(spec);
    });

    // The rules a legacy version gates by height - the expire ceiling and
    // floor, the instance floor, the host port range - are the class's, and
    // the class judges them at the height it is given. This node's part is to
    // give it the daemon height; the rules themselves are pinned in flux-spec.
    it('judges a cleartext legacy submission at the daemon height', async () => {
      appSubmission = load();
      const spec = await v8Spec();
      stubs.transportHelper.openTransportEnvelope.resolves(V8_SUBMISSION);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      await appSubmission.resolveSubmission(V8_SUBMISSION, {
        timestamp: 1, type: 'fluxappregister', daemonHeight: 2_500_000,
      });

      sinon.assert.calledWith(stubs.specLibs.validateSubmissionSpec, V8_SUBMISSION, sinon.match({ height: 2_500_000 }));
    });

    it('holds a transport-encrypted v9 submission as a private spec, seals it for storage and never broadcasts cleartext', async () => {
      appSubmission = load();
      const opened = { ...V9_SUBMISSION };
      const submission = {
        version: 9, name: V9_SUBMISSION.name, owner: V9_SUBMISSION.owner, transportEncrypted: { algorithm: 'x' },
      };
      stubs.transportHelper.openTransportEnvelope.resolves(opened);
      // The real sealed form the node broadcasts, not a marker object.
      const encryptedSpec = await sealedV9Spec({ name: V9_SUBMISSION.name });
      const sealForStorage = sinon.stub().resolves(encryptedSpec);
      stubs.specLibs.getSpecBackend.resolves({
        deserializeSpec: stubs.parseSpec, sealForStorage, SealedSpecV8: flux.SealedSpecV8,
      });

      const result = await appSubmission.resolveSubmission(submission, {
        contentHash: flux.FluxAppSpecV9.fromPrivateSubmission({ ...V9_SUBMISSION }, { chain: flux.Chain.MAIN }).contentHash(),
        timestamp: 1,
        type: 'fluxappregister',
        daemonHeight: 100,
      });

      expect(result.isEncrypted).to.be.true;
      // A private spec from the moment it is one: never parsed to a plain spec,
      // and holding no wire form of its own.
      sinon.assert.calledOnceWithExactly(stubs.specLibs.validatePrivateSubmission, opened, { height: 100 });
      sinon.assert.notCalled(stubs.parseSpec);
      sinon.assert.notCalled(stubs.specLibs.validateSubmissionSpec);
      expect(result.spec).to.be.instanceOf(flux.OpenedSpec);
      expect(result.spec.serialize).to.equal(undefined);
      expect(result.broadcastBlob).to.deep.equal(encryptedSpec.serialize());
      expect(result.broadcastBlob.encrypted, 'the sealed form carries ciphertext').to.be.an('object');
      expect(result.broadcastBlob, 'and never the components').to.not.have.property('components');
      sinon.assert.calledOnceWithExactly(sealForStorage, result.spec);
    });

    it('refuses a v8 enterprise submission whose envelope carries a compose', async () => {
      // The sealed blob is the wire document for v8 — the owner signs THAT — so a
      // v8 enterprise submission is the only one that reaches deserializeSpec on
      // the way in, and deserialize keeps the ciphertext and the named metadata
      // and drops everything else. A populated `compose` beside the blob was
      // therefore accepted, signed onto the chain, and then ignored by every node
      // reading it back. Held to the sentinels here, at the submission door only.
      appSubmission = load();
      const cleartext = await v8Spec({}, { encrypted: true });
      const wireSpec = await cleartext.seal(await flux.SealedSpecV8.createProviderFor(cleartext.name, cleartext.owner));
      const submission = wireSpec.serialize();
      expect(submission.compose, 'the honest form leaves it empty').to.deep.equal([]);
      submission.compose = [{ name: 'web', repotag: 'nginx:latest' }];

      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves(wireSpec);

      try {
        await appSubmission.resolveSubmission(submission, {
          contentHash: undefined, timestamp: 1, type: 'fluxappregister', daemonHeight: 2_000_000,
        });
        expect.fail('a stuffed envelope was accepted');
      } catch (err) {
        expect(err.message, err.message).to.match(/compose/i);
      }
    });

    it('accepts the same submission once the envelope is honest', async () => {
      // The companion. A check that refused every v8 enterprise submission would
      // satisfy the test above just as well, and would take the whole version
      // down with it.
      appSubmission = load();
      const cleartext = await v8Spec({}, { encrypted: true });
      const wireSpec = await cleartext.seal(await flux.SealedSpecV8.createProviderFor(cleartext.name, cleartext.owner));
      const submission = wireSpec.serialize();
      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves(wireSpec);

      const result = await appSubmission.resolveSubmission(submission, {
        contentHash: undefined, timestamp: 1, type: 'fluxappregister', daemonHeight: 2_000_000,
      });
      expect(result.isEncrypted).to.equal(true);
    });

    it('decrypts a v8 enterprise blob, validates the inner spec, and keeps the encrypted wire form', async () => {
      appSubmission = load();
      // A REAL sealed v8, decrypted by the real classes through the registered
      // provider. The double this replaced gave its inner spec only `serialize`
      // and `version`, and appSubmission grew `spec.spec || spec` to cope with a
      // wrapper shaped like that — a shape the real OpenedSpec has
      // never had.
      const cleartext = await v8Spec({}, { encrypted: true });
      const wireSpec = await cleartext.seal(await flux.SealedSpecV8.createProviderFor(cleartext.name, cleartext.owner));
      const validateContents = sinon.spy(flux.OpenedSpec.prototype, 'validateContents');
      const submission = wireSpec.serialize();
      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves(wireSpec);

      // With a signed contentHash, so the guard actually runs against a
      // OpenedSpec — the only path that uses its contentHash
      // delegation, and otherwise unexercised anywhere in this repo.
      const result = await appSubmission.resolveSubmission(submission, {
        contentHash: cleartext.contentHash(),
        timestamp: 1,
        type: 'fluxappregister',
        daemonHeight: 100,
      });

      expect(result.isEncrypted).to.be.true;
      // The submitted blob IS the stored form for v8 — the owner sealed it, so
      // the node re-broadcasts those exact bytes rather than resealing.
      expect(result.broadcastBlob).to.deep.equal(submission);
      expect(result.broadcastBlob.enterprise, 'the ciphertext is the wire form')
        .to.be.a('string').and.not.equal('');
      expect(result.broadcastBlob.compose, 'cleartext components never reach the wire')
        .to.deep.equal([]);
      // Submission rules applied through the wrapper at the daemon height, and
      // the activation gate separately: the node owns activation heights, the
      // class the rules it gates by height.
      sinon.assert.calledWith(validateContents, { purpose: 'submission', height: 100 });
      sinon.assert.calledWith(stubs.specLibs.assertVersionActivated, 8, 100);
      // A decrypted spec has no wire form. `result.spec` is the WRAPPER -
      // resolveSubmission returns it as a plain property - not an inner spec
      // reached through it, so this survives flux-spec dropping its `spec`
      // accessor and is not a guard on that.
      //
      // What refuses is the wrapper not carrying `serialize` at all: flux-spec
      // withholds it deliberately and its own completeness test fails if it is
      // ever delegated by accident. So this throws a TypeError, NOT an error
      // from the inner spec. Left without a message argument on purpose: the guarantee
      // asserted is that no wire form is reachable here by any route.
      expect(() => result.spec.serialize()).to.throw();
      // the entitlements gate runs for every version now (no version branch); v8
      // carries no gated features, so it is a no-op rather than skipped
      sinon.assert.calledOnce(stubs.entitlementsState.assertSpecEntitled);

      // Stubbing a collaborator hides whether what we hand it is usable. The
      // gate calls toCanonical() on whatever arrives, and what arrives here is a
      // OpenedSpec — so assert it can answer, or a delegation could
      // disappear from flux-spec with this suite still green. It did, and this
      // suite was.
      //
      // All three of these collaborators receive the spec object, and all three
      // are stubbed here. assertAnswers calls what the real ones call.
      const [gated] = stubs.entitlementsState.assertSpecEntitled.firstCall.args;
      assertAnswers(gated, ['toCanonical']);
      expect(gated.toCanonical()).to.have.property('version', 8);

      const [imaged] = stubs.imageArchitectureValidator
        .verifyImageRegistryAndArchitectures.firstCall.args;
      assertAnswers(imaged, ['allImages', 'componentEntries']);
    });

    it('runs the entitlements gate for a legacy v8 spec without a version branch', async () => {
      appSubmission = load();
      const spec = await v8Spec();
      stubs.transportHelper.openTransportEnvelope.resolves(V8_SUBMISSION);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      const result = await appSubmission.resolveSubmission(V8_SUBMISSION, {
        timestamp: 1, type: 'fluxappregister', daemonHeight: 100,
      });

      expect(result.broadcastBlob).to.deep.equal(spec.serialize());
      // the gate executes for v8 (proving no version branch) and no-ops: it is
      // entitlement-checked but carries no marketplace block to verify
      sinon.assert.calledOnceWithExactly(
        stubs.entitlementsState.assertSpecEntitled, spec, spec.owner, 100, false,
      );
      sinon.assert.notCalled(stubs.marketplaceTemplateCache.getTemplate);
    });

    it('rejects when the signed contentHash does not match the decrypted content', async () => {
      appSubmission = load();
      // A real spec computes a real hash; the envelope claims a different one.
      const spec = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      try {
        await appSubmission.resolveSubmission({ version: 9 }, { contentHash: 'EXPECTED', daemonHeight: 100 });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('contentHash does not match');
        expect(err.code).to.equal('DECRYPT_FAILED');
      }
    });

    // The guard compares whatever the spec answers, and a sealed container
    // answers null. It used to SKIP the comparison when the object could not
    // answer, so a spec with no hash passed a check that exists to refuse it.
    // Every real spec that reaches this line today can answer — the perimeter
    // opens a sealed one first — which is why no ordinary fixture exercises the
    // fail-closed shape: the real class is made to answer as a sealed container
    // would, and the guard has to refuse rather than step aside.
    it('refuses a spec that cannot produce a content hash, rather than skipping the comparison', async () => {
      appSubmission = load();
      const spec = v9Spec();
      sinon.stub(flux.FluxAppSpecV9.prototype, 'contentHash').returns(null);
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);

      try {
        await appSubmission.resolveSubmission({ version: 9 }, { contentHash: 'EXPECTED', daemonHeight: 100 });
        expect.fail('a spec with no content hash was accepted against a signed one');
      } catch (err) {
        expect(err.message).to.include('contentHash does not match');
        expect(err.code).to.equal('DECRYPT_FAILED');
      }
    });

    it('propagates a feature-entitlement denial from the STAGE 4 gate', async () => {
      appSubmission = load();
      const spec = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      const denial = new Error('feature networkSharing not entitled');
      denial.code = 'FEATURE_NOT_ENTITLED';
      stubs.entitlementsState.assertSpecEntitled.rejects(denial);

      try {
        await appSubmission.resolveSubmission({ version: 9 }, { daemonHeight: 100 });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.code).to.equal('FEATURE_NOT_ENTITLED');
      }
    });
  });

  describe('validateAppUpdate', () => {
    it('enforces registration-locked invariants via assertUpdateInvariants', async () => {
      appSubmission = load();
      const spec = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      stubs.registry.byName.resolves({ spec: v9Spec() });
      const lockErr = new Error('referral is registration-locked and cannot change');
      stubs.specLibs.assertUpdateInvariants.rejects(lockErr);

      try {
        await appSubmission.validateAppUpdate({ version: 9 }, {});
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('registration-locked');
        sinon.assert.calledOnce(stubs.specLibs.assertUpdateInvariants);
      }
    });

    it('validates a renewal of an expired app, one the list no longer carries, against the state it last held', async () => {
      appSubmission = load();
      const spec = v9Spec();
      const held = { spec: v9Spec() };
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      stubs.registry.byName.resolves(null);
      stubs.appSpecHistory.latestAppliedState.resolves(held);
      const lockErr = new Error('referral is registration-locked and cannot change');
      stubs.specLibs.assertUpdateInvariants.rejects(lockErr);

      try {
        await appSubmission.validateAppUpdate({ version: 9 }, {});
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('registration-locked');
        sinon.assert.calledOnceWithExactly(stubs.appSpecHistory.latestAppliedState, spec.name);
        expect(stubs.specLibs.assertUpdateInvariants.firstCall.args[0], 'the invariants compare against what the app last held').to.equal(held.spec);
      }
    });

    it('rejects when no app of the name is listed or was ever applied', async () => {
      appSubmission = load();
      const spec = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      stubs.registry.byName.resolves(null);

      try {
        await appSubmission.validateAppUpdate({ version: 9 }, {});
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('does not exist and cannot be updated');
        sinon.assert.calledOnceWithExactly(stubs.appSpecHistory.latestAppliedState, spec.name);
      }
    });

    it('delegates the version-transition gate to UpdatePolicy and propagates its rejection', async () => {
      const assertVersionTransition = sinon.stub().throws(
        new Error('Application update rejected: Version changes are only allowed when updating to version 9 (current latest supported version).'),
      );
      stubs.specLibs.getSpec = sinon.stub().resolves({
        FluxAppSpecV9: { fromSubmission: sinon.stub().returns({ templateSpec: true }) },
        UpdatePolicy: { assertVersionTransition },
      });
      appSubmission = load();
      const updateSpec = await v8Spec();
      const v7Blob = { ...V8_SUBMISSION, version: 7 };
      delete v7Blob.enterprise; // v8's field
      const previousSpec = flux.versionClassFor(7).fromSubmission(v7Blob, { chain: flux.Chain.MAIN });
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 8 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(updateSpec);
      stubs.registry.byName.resolves({ spec: previousSpec });

      try {
        await appSubmission.validateAppUpdate({ version: 8 }, {});
        expect.fail('should have thrown');
      } catch (err) {
        expect(err.message).to.include('Version changes are only allowed');
      }
      // the gate is delegated to flux-spec with the prior spec, the proposed
      // spec, and the network's latest supported version.
      sinon.assert.calledOnceWithExactly(assertVersionTransition, previousSpec, updateSpec, 9);
    });

    it('lets a v7 or v8 app move to v9 under the shipped config, and to no other version', async () => {
      const latest = shippedFluxapps.latestSupportedSpecVersion;
      const ofVersion = (version) => {
        const blob = { ...V8_SUBMISSION, version };
        delete blob.enterprise; // v8's field
        return flux.versionClassFor(version).fromSubmission(blob, { chain: flux.Chain.MAIN });
      };
      const v7 = ofVersion(7);
      const v8 = await v8Spec();
      const v9 = flux.versionClassFor(9).fromSubmission(V9_SUBMISSION, { chain: flux.Chain.MAIN });
      expect(() => flux.UpdatePolicy.assertVersionTransition(v7, v9, latest)).to.not.throw();
      expect(() => flux.UpdatePolicy.assertVersionTransition(v8, v9, latest)).to.not.throw();
      expect(() => flux.UpdatePolicy.assertVersionTransition(v7, v8, latest)).to.throw(/Version changes are only allowed/);
    });
  });

  describe('the placement gate is reached', () => {
    // D9. The gate was written, exported and fully tested, and no production
    // path called it: a spec the network provably cannot place was registered
    // and paid for. These assert the caller exists, which is the whole of it.
    it('validateAppUpdate asks it, and passes the previous spec so a renewal is not gated', async () => {
      appSubmission = load();
      const spec = v9Spec();
      const previous = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      stubs.registry.byName.resolves({ spec: previous });

      await appSubmission.validateAppUpdate({ version: 9 }, {});

      sinon.assert.calledOnce(stubs.placementFeasibility.checkPlacementFeasibility);
      const [handed, caller, handedPrevious] = stubs.placementFeasibility.checkPlacementFeasibility.firstCall.args;
      expect(handed, 'the spec itself - the gate reads its Placement').to.equal(spec);
      expect(caller).to.equal('validateAppUpdate');
      expect(handedPrevious, 'without this every renewal is gated').to.equal(previous);
    });

    it('a refusal stops the update rather than being logged', async () => {
      appSubmission = load();
      const spec = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      stubs.registry.byName.resolves({ spec: v9Spec() });
      stubs.placementFeasibility.checkPlacementFeasibility
        .rejects(new Error('App x requests 5 instances but only 2 eligible nodes exist'));

      await appSubmission.validateAppUpdate({ version: 9 }, {}).then(
        () => { throw new Error('expected rejection'); },
        (error) => expect(error.message).to.include('eligible nodes exist'),
      );
    });

    it('the registration preflight asks it before quoting a price', async () => {
      appSubmission = load({
        '../daemonService/daemonStatus': {
          daemonSyncState: () => ({ synced: true, height: 2_000_000 }),
        },
      });
      const spec = v9Spec();
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      const res = { json: sinon.stub() };

      await appSubmission.verifyAppRegistrationParameters({ inputs: { body: { version: 9 } } }, res);

      sinon.assert.calledOnce(stubs.placementFeasibility.checkPlacementFeasibility);
      expect(stubs.placementFeasibility.checkPlacementFeasibility.firstCall.args[1])
        .to.equal('validateAppRegistration');
      // and the price was quoted, not an error
      expect(res.json.firstCall.args[0].status).to.equal('success');
    });

    it('a refused registration is answered as an error, with the reason', async () => {
      appSubmission = load({
        '../daemonService/daemonStatus': {
          daemonSyncState: () => ({ synced: true, height: 2_000_000 }),
        },
      });
      stubs.transportHelper.openTransportEnvelope.resolves({ version: 9 });
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(v9Spec());
      stubs.placementFeasibility.checkPlacementFeasibility
        .rejects(new Error('App x requests 5 instances but names only 2 node(s)'));
      const res = { json: sinon.stub() };

      await appSubmission.verifyAppRegistrationParameters({ inputs: { body: { version: 9 } } }, res);

      const answered = res.json.firstCall.args[0];
      expect(answered.status).to.equal('error');
      expect(answered.data.message).to.include('names only 2 node(s)');
    });
  });

  describe('marketplace template verification', () => {
    // A real spec carrying a real marketplace block. Only the COMPARISON is
    // stubbed, and on the instance — these tests are about how appSubmission
    // reacts to a match or a mismatch, not about flux-spec's matching rules.
    // Stubbing the method on a real object keeps the member set honest.
    function marketplaceSpec(matchesResult) {
      const spec = v9Spec({ marketplace: { templateId: TEMPLATE_ID, templateVersion: 2 } });
      sinon.stub(spec, 'matchesTemplate').returns(matchesResult);
      return spec;
    }

    async function submit(spec, submission = { version: 9, name: 'myapp', owner: 'owner1' }) {
      appSubmission = load();
      stubs.transportHelper.openTransportEnvelope.resolves(submission);
      stubs.parseSpec.resolves({ isEncrypted: false });
      stubs.specLibs.validateSubmissionSpec.resolves(spec);
      return appSubmission.resolveSubmission(submission, {
        contentHash: spec.contentHash(), timestamp: 1, type: 'fluxappregister', daemonHeight: 100,
      });
    }

    it('accepts a marketplace app whose spec matches the template', async () => {
      const spec = marketplaceSpec({ matches: true, mismatches: [], unresolved: [] });
      const result = await submit(spec);
      sinon.assert.calledWith(stubs.marketplaceTemplateCache.getTemplate, TEMPLATE_ID, 2);
      sinon.assert.calledOnce(spec.matchesTemplate);
      expect(result.spec).to.equal(spec);
    });

    it('hard-rejects when a userConfigurable entry names nothing in the template, naming the entry', async () => {
      const spec = marketplaceSpec({ matches: false, mismatches: [], unresolved: ['plaecment.geoAllow'] });
      let err;
      try { await submit(spec); } catch (e) { err = e; }
      expect(err).to.exist;
      expect(err.code).to.equal('TEMPLATE_MISMATCH');
      expect(err.message).to.include('userConfigurable names nothing in the template: plaecment.geoAllow');
    });

    it('hard-rejects when the spec does not match the template', async () => {
      const spec = marketplaceSpec({ matches: false, mismatches: ['components.web.cpu'], unresolved: [] });
      let err;
      try { await submit(spec); } catch (e) { err = e; }
      expect(err).to.exist;
      expect(err.message).to.match(/does not match marketplace template/);
      expect(err.message).to.include('components.web.cpu');
    });

    it('rejects (retry) when the template is unavailable', async () => {
      const spec = marketplaceSpec({ matches: true, mismatches: [], unresolved: [] });
      stubs.marketplaceTemplateCache.getTemplate = sinon.stub().rejects(new Error(`Marketplace template ${TEMPLATE_ID} v2 not available, try again later`));
      let err;
      try { await submit(spec); } catch (e) { err = e; }
      expect(err).to.exist;
      expect(err.message).to.match(/not available/);
    });

    it('hard-rejects a template the marketplace served that is not one', async () => {
      const spec = marketplaceSpec({ matches: true, mismatches: [], unresolved: [] });
      stubs.marketplaceTemplateCache.getTemplate = sinon.stub().resolves({ spec: TEMPLATE_BODY, userConfigurable: [] });
      let err;
      try { await submit(spec); } catch (e) { err = e; }
      expect(err).to.exist;
      expect(err.code).to.equal('TEMPLATE_MISMATCH');
      expect(err.message).to.include(`marketplace template ${TEMPLATE_ID} v2 is not a template this node can judge`);
      sinon.assert.notCalled(spec.matchesTemplate);
    });

    it('skips verification for a non-marketplace app', async () => {
      const spec = v9Spec();
      await submit(spec);
      sinon.assert.notCalled(stubs.marketplaceTemplateCache.getTemplate);
    });

    describe('tiered templates (configs)', () => {
      function tieredTemplate(extra = {}) {
        return {
          uuid: TEMPLATE_ID,
          templateVersion: 2,
          spec: TEMPLATE_BODY,
          useConfig: true,
          configs: [{ id: CONFIG_ID, overrides: { instances: 2 } }],
          userConfigurable: [],
          ...extra,
        };
      }

      function configuredSpec(configId, matchesResult) {
        const spec = v9Spec({
          marketplace: { templateId: TEMPLATE_ID, templateVersion: 2, configId },
        });
        sinon.stub(spec, 'matchesTemplate').returns(matchesResult);
        return spec;
      }

      it('compares the spec with the deployed tier\'s spec', async () => {
        stubs.marketplaceTemplateCache.getTemplate = sinon.stub().resolves(tieredTemplate());

        const spec = configuredSpec(CONFIG_ID, { matches: true, mismatches: [], unresolved: [] });
        const result = await submit(spec);

        sinon.assert.calledOnce(spec.matchesTemplate);
        expect(spec.matchesTemplate.firstCall.args[0].instances, 'the tier\'s override').to.equal(2);
        expect(result.spec).to.equal(spec);
      });

      it('hard-rejects a tiered template deploy with no configId', async () => {
        stubs.marketplaceTemplateCache.getTemplate = sinon.stub().resolves(tieredTemplate());
        const spec = configuredSpec(null, { matches: true, mismatches: [], unresolved: [] });
        let err;
        try { await submit(spec); } catch (e) { err = e; }
        expect(err).to.exist;
        expect(err.code).to.equal('TEMPLATE_MISMATCH');
        expect(err.message).to.match(/configId is required/);
      });

      it('hard-rejects an unknown configId', async () => {
        stubs.marketplaceTemplateCache.getTemplate = sinon.stub().resolves(tieredTemplate());
        const spec = configuredSpec(UNKNOWN_CONFIG_ID, { matches: true, mismatches: [], unresolved: [] });
        let err;
        try { await submit(spec); } catch (e) { err = e; }
        expect(err).to.exist;
        expect(err.code).to.equal('TEMPLATE_MISMATCH');
        expect(err.message).to.include(UNKNOWN_CONFIG_ID);
      });

      it('hard-rejects a configId on a non-tiered template', async () => {
        stubs.marketplaceTemplateCache.getTemplate = sinon.stub().resolves({
          uuid: TEMPLATE_ID, templateVersion: 2, spec: { version: 9 }, useConfig: false, userConfigurable: [],
        });
        const spec = configuredSpec(CONFIG_ID, { matches: true, mismatches: [], unresolved: [] });
        let err;
        try { await submit(spec); } catch (e) { err = e; }
        expect(err).to.exist;
        expect(err.code).to.equal('TEMPLATE_MISMATCH');
        expect(err.message).to.match(/not tiered/);
      });
    });
  });

  describe('parseMultipartSubmission', () => {
    // Drive a real multipart request through formidable to confirm the wire
    // contract: the `spec` field, ONE sealed `content` file part (an HPKE
    // TransportEnvelope over { blobs, manifest? } — never plaintext content), and
    // the `ownerSigs` JSON map.
    function appWithParser() {
      appSubmission = load();
      const app = express();
      app.post('/submit', (req, res) => {
        appSubmission.parseMultipartSubmission(req).then((parsed) => res.json({
          spec: parsed.spec,
          content: parsed.content,
          ownerSigs: Object.fromEntries(parsed.ownerSigs),
        })).catch((err) => res.status(500).json({ error: err.message }));
      });
      return app;
    }

    it('extracts the spec field, the sealed content envelope, and the ownerSigs map', async () => {
      const specJson = JSON.stringify({ type: 'fluxappregister', version: 2 });
      const ha = `sha256:${'a'.repeat(64)}`;
      const ownerSigs = JSON.stringify({ [ha]: { sig: 'owner-sig', timestamp: '1700000000' } });
      // A stand-in TransportEnvelope; parseMultipartSubmission does not open it.
      const envelope = { algorithm: 'x', encapsulatedKey: 'k', nonce: 'n', ciphertext: 'c' };

      const res = await request(appWithParser())
        .post('/submit')
        .field('spec', specJson)
        .field('ownerSigs', ownerSigs)
        .attach('content', Buffer.from(JSON.stringify(envelope)), { filename: 'content.json' });

      expect(res.status).to.equal(200);
      expect(res.body.spec).to.equal(specJson);
      expect(res.body.content).to.deep.equal(envelope);
      expect(res.body.ownerSigs[ha]).to.deep.equal({ sig: 'owner-sig', timestamp: '1700000000' });
    });

    it('returns null content and an empty ownerSigs map for a spec-only multipart post', async () => {
      const res = await request(appWithParser())
        .post('/submit')
        .field('spec', JSON.stringify({ type: 'fluxappregister' }));

      expect(res.status).to.equal(200);
      expect(res.body.content).to.equal(null);
      expect(res.body.ownerSigs).to.deep.equal({});
    });
  });

  describe('uploadSealedContent', () => {
    const HA = `sha256:${'a'.repeat(64)}`;
    const HSLOT = `sha256:${'b'.repeat(64)}`;
    const envelope = { algorithm: 'x', encapsulatedKey: 'k', nonce: 'n', ciphertext: 'c' };
    const spec = { name: 'myapp', owner: '1id' };
    const IDENTITY = `b${'a'.repeat(52)}`;
    // The hash of the message the submission gossips, which every FluxDrive write names.
    const MSG = 'f'.repeat(64);
    const bind = (overrides = {}) => ({
      ref: 'HASH123', timestamp: 1, identity: IDENTITY, owner: '1id', messageHash: MSG, ...overrides,
    });

    it('transport-opens the sealed envelope (never plaintext) bound to the submission, and uploads only contentRef blobs by identity', async () => {
      appSubmission = load();
      // Sealed payload carries a contentRef blob (HA) and a slot blob (HSLOT).
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({
        blobs: { [HA]: Buffer.from('ref-bytes').toString('base64'), [HSLOT]: Buffer.from('slot-bytes').toString('base64') },
      })));
      stubs.contentBlobService.specContentHashes.returns(new Set([HA])); // only HA is a contentRef

      const ownerSigs = new Map([[HA, { sig: 's', timestamp: '1700000000' }]]);
      const out = await appSubmission.uploadSealedContent(spec, envelope, ownerSigs, bind());

      // Opened toward this node's per-app transport key, AAD-bound to the submission.
      sinon.assert.calledOnceWithExactly(stubs.transportHelper.openContentEnvelope, envelope, {
        appName: 'myapp', owner: '1id', ref: 'HASH123', timestamp: 1,
      });
      // Only the contentRef blob (HA) is uploaded; the slot blob (HSLOT) is left for the slot path.
      sinon.assert.calledOnce(stubs.contentBlobService.encryptAndUploadBlobs);
      const { blobs: refBlobs, priorSpec, identity } = stubs.contentBlobService.encryptAndUploadBlobs.firstCall.args[0];
      expect([...refBlobs.keys()]).to.deep.equal([HA]);
      expect(refBlobs.get(HA).toString()).to.equal('ref-bytes');
      expect(identity).to.equal(IDENTITY);
      expect(priorSpec).to.equal(undefined); // register — nothing carried over
      // The full opened payload (incl. the slot blob) is returned for the manifest path.
      expect([...out.blobs.keys()]).to.have.members([HA, HSLOT]);
    });

    it('refuses content with no identity or no message hash before opening anything', async () => {
      appSubmission = load();
      for (const [missing, pattern] of [['identity', /keyed by the identity/], ['messageHash', /names the hash/]]) {
        const error = await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ [missing]: undefined })).catch((e) => e);
        expect(error.message, missing).to.match(pattern);
      }
      sinon.assert.notCalled(stubs.transportHelper.openContentEnvelope);
    });

    function slotPath() {
      const contentSlotService = {
        processManifestSubmission: sinon.stub().resolves({ sealed: true, version: 2 }),
        takeManifest: sinon.stub().resolves({ outcome: 'held' }),
        backstopManifest: sinon.stub().resolves(false),
      };
      const send = sinon.stub().resolves();
      const ownMessages = {
        record: sinon.stub().callsFake(async (data, { apply }) => {
          await apply({ signed: true });
          return { message: { signed: true }, send };
        }),
      };
      appSubmission = load({ '../appLifecycle/contentSlotService': contentSlotService, '../appMessaging/ownMessages': ownMessages });
      stubs.contentBlobService.specContentHashes.returns(new Set());
      return { contentSlotService, ownMessages, send };
    }
    const envelopeWith = (manifest) => stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({
      blobs: { [HSLOT]: Buffer.from('slot-bytes').toString('base64') }, manifest, manifestPutSig: 'put-sig',
    })));

    it('verifies a registration\'s first manifest for the identity and owner it was given, hands FluxDrive the write naming the registration, then stores and gossips it', async () => {
      const { contentSlotService, ownMessages, send } = slotPath();
      const firstManifest = {
        appName: 'myapp', version: 1, timestamp: 1_700_000_000_000, slots: { s: { hash: HSLOT } },
      };
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({
        blobs: { [HSLOT]: Buffer.from('slot-bytes').toString('base64') }, manifest: firstManifest, manifestPutSig: 'put-sig',
      })));
      const v9 = { name: 'myapp', owner: '1id', version: 9 };

      const out = await appSubmission.uploadSealedContent(v9, envelope, new Map(), bind());

      const [input] = contentSlotService.processManifestSubmission.firstCall.args;
      expect(input.identity).to.equal(IDENTITY);
      expect(input.owner).to.equal('1id');
      expect(input.ownedFrom, 'a registration\'s manifest is signed before its height exists').to.equal(0);
      expect(input.manifest).to.deep.equal(firstManifest);
      // FluxDrive holds the write until the nodes answer that this registration applied;
      // the plaintext manifest is what its kept list is derived from.
      const [plaintext, putManifest, putCtx] = contentSlotService.backstopManifest.firstCall.args;
      expect(plaintext).to.deep.equal(firstManifest);
      expect(putManifest).to.deep.equal({ sealed: true, version: 2 });
      expect(putCtx).to.deep.equal({
        appName: 'myapp', identity: IDENTITY, version: 1, timestamp: 1_700_000_000_000, manifestPutSig: 'put-sig', pendingMessageHash: MSG,
      });
      sinon.assert.calledOnce(ownMessages.record);
      expect(ownMessages.record.firstCall.args[0]).to.deep.equal({ type: 'fluxappcontentmanifest', appName: 'myapp', manifest: { sealed: true, version: 2 } });
      // Held under the broadcast it is sent as, and sent only once held: this node holds
      // it until the registration applies, and never takes a peer's relay of it.
      sinon.assert.calledOnceWithExactly(contentSlotService.takeManifest, { sealed: true, version: 2 }, { broadcast: { signed: true } });
      sinon.assert.callOrder(contentSlotService.takeManifest, send);
      expect(out.carriedManifest).to.equal(null);
    });

    it('returns an update\'s manifest to ride in the update\'s message, verified for the listed owner, hands FluxDrive the write naming the update, and stores or gossips nothing', async () => {
      const { contentSlotService, ownMessages } = slotPath();
      stubs.appHistory.ownerships = sinon.stub().resolves([{ owner: '1id', from: 2_400_000 }]);
      envelopeWith({ appName: 'myapp', version: 2, slots: { s: { hash: HSLOT } } });
      const buyer = { name: 'myapp', owner: '1buyer', version: 9 };

      const out = await appSubmission.uploadSealedContent(buyer, envelope, new Map(), bind({ priorSpec: { name: 'myapp', owner: '1id' } }));

      const [input] = contentSlotService.processManifestSubmission.firstCall.args;
      expect(input.identity).to.equal(IDENTITY);
      expect(input.owner, 'the listed owner signed the update and its manifest').to.equal('1id');
      expect(input.ownedFrom, 'the height the listed owner took the app').to.equal(2_400_000);
      expect(input.original, 'the first ownership: the registration\'s list counts in the sequence').to.equal(true);
      expect(input.spec).to.equal(buyer);
      expect(out.carriedManifest).to.deep.equal({ sealed: true, version: 2 });
      expect(contentSlotService.backstopManifest.firstCall.args[2]).to.include({ identity: IDENTITY, pendingMessageHash: MSG });
      sinon.assert.notCalled(ownMessages.record);
      sinon.assert.notCalled(contentSlotService.takeManifest);
    });

    it('an update\'s manifest under a later ownership is not original: its versions count from 1', async () => {
      const { contentSlotService } = slotPath();
      stubs.appHistory.ownerships = sinon.stub().resolves([{ owner: '1first', from: 2_400_000 }, { owner: '1id', from: 2_500_000 }]);
      envelopeWith({ appName: 'myapp', version: 1, slots: { s: { hash: HSLOT } } });
      await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: { name: 'myapp', owner: '1id' } }));
      const [input] = contentSlotService.processManifestSubmission.firstCall.args;
      expect(input).to.include({ ownedFrom: 2_500_000, original: false });
    });

    it('refuses an update\'s manifest when the signing owner has no applied ownership of the app', async () => {
      const { contentSlotService } = slotPath();
      stubs.appHistory.ownerships = sinon.stub().resolves([{ owner: '1other', from: 5 }]);
      envelopeWith({ appName: 'myapp', version: 2, slots: { s: { hash: HSLOT } } });
      const error = await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: { name: 'myapp', owner: '1id' } })).catch((e) => e);
      expect(error.message).to.match(/no applied ownership/);
      sinon.assert.notCalled(contentSlotService.processManifestSubmission);
    });

    it('hands FluxDrive an update\'s keep list under the listed ownership, naming the update', async () => {
      appSubmission = load();
      stubs.appHistory.ownerships = sinon.stub().resolves([{ owner: '1first', from: 2_400_000 }, { owner: '1id', from: 2_500_000 }]);
      const keepList = { timestamp: 1_700_000_000_000, ownerSig: 'osig' };
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {}, keepList })));
      const prior = { name: 'myapp', owner: '1id' };
      await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: prior }));
      sinon.assert.calledOnce(stubs.contentBlobService.sendKeepList);
      const [input, deps] = stubs.contentBlobService.sendKeepList.firstCall.args;
      expect(input).to.deep.equal({
        appName: 'myapp', spec, priorSpec: prior, identity: IDENTITY, ownedFrom: 2_500_000, keepList, pendingMessageHash: MSG,
      });
      expect(deps.uploader).to.have.property('putKeepList');
    });

    it('refuses an update\'s keep list when the signing owner has no applied ownership of the app', async () => {
      appSubmission = load();
      stubs.appHistory.ownerships = sinon.stub().resolves([{ owner: '1other', from: 5 }]);
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {}, keepList: { timestamp: 1, ownerSig: 'o' } })));
      const error = await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: { name: 'myapp', owner: '1id' } })).catch((e) => e);
      expect(error.message).to.match(/no applied ownership/);
      sinon.assert.notCalled(stubs.contentBlobService.sendKeepList);
    });

    it('a registration sends no keep list, and an update carrying neither a manifest nor a keep list reads no ownership', async () => {
      appSubmission = load();
      stubs.appHistory.ownerships = sinon.stub().resolves([]);
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {}, keepList: { timestamp: 1, ownerSig: 'o' } })));
      await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind());
      sinon.assert.notCalled(stubs.contentBlobService.sendKeepList);

      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {} })));
      await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: { name: 'myapp', owner: '1id' } }));
      sinon.assert.notCalled(stubs.appHistory.ownerships);
      expect(stubs.contentBlobService.sendKeepList.firstCall.args[0]).to.include({ ownedFrom: 0, keepList: undefined });
    });

    it('refuses a manifest that carries no FluxDrive signature over it, before uploading anything', async () => {
      const { contentSlotService } = slotPath();
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({
        blobs: { [HSLOT]: Buffer.from('slot-bytes').toString('base64') }, manifest: { appName: 'myapp', version: 1, slots: { s: { hash: HSLOT } } },
      })));
      const error = await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind()).catch((e) => e);
      expect(error.message).to.match(/carries the owner's FluxDrive signature over it \(manifestPutSig\)/);
      sinon.assert.notCalled(stubs.contentBlobService.encryptAndUploadBlobs);
      sinon.assert.notCalled(contentSlotService.processManifestSubmission);
    });

    it('an update is judged for its keep list against the spec it supersedes before anything is uploaded, and a refusal uploads nothing', async () => {
      appSubmission = load();
      stubs.appHistory.ownerships = sinon.stub().resolves([{ owner: '1id', from: 2_400_000 }]);
      const keepList = { timestamp: 1, ownerSig: 'o' };
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {}, keepList })));
      const prior = { name: 'myapp', owner: '1id' };
      await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: prior }));
      sinon.assert.calledOnceWithExactly(stubs.contentBlobService.assertKeepListCarried, spec, prior, keepList);
      sinon.assert.callOrder(stubs.contentBlobService.assertKeepListCarried, stubs.contentBlobService.encryptAndUploadBlobs);

      stubs.contentBlobService.assertKeepListCarried.throws(new Error('carries the owner\'s keep list'));
      stubs.contentBlobService.encryptAndUploadBlobs.resetHistory();
      const error = await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: prior })).catch((e) => e);
      expect(error.message).to.match(/keep list/);
      sinon.assert.notCalled(stubs.contentBlobService.encryptAndUploadBlobs);
    });

    it('a registration is not judged for a keep list', async () => {
      appSubmission = load();
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {} })));
      await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind());
      sinon.assert.notCalled(stubs.contentBlobService.assertKeepListCarried);
    });

    it('forwards the superseded spec on update so unchanged content is carried over', async () => {
      appSubmission = load();
      stubs.transportHelper.openContentEnvelope.resolves(Buffer.from(JSON.stringify({ blobs: {} })));
      stubs.contentBlobService.specContentHashes.returns(new Set([HA]));

      const prior = { name: 'myapp', owner: '1id' };
      const out = await appSubmission.uploadSealedContent(spec, envelope, new Map(), bind({ priorSpec: prior }));

      const input = stubs.contentBlobService.encryptAndUploadBlobs.firstCall.args[0];
      expect(input.priorSpec).to.equal(prior);
      expect(out.carriedManifest).to.equal(null);
    });
  });

  // A registration's content is uploaded only once its signature is known to
  // be the owner's: a forged registration costs the node no upload.
  describe('a registration carrying content', () => {
    let calls;
    let authorize;
    let alreadyAdmitted;
    let appSubmission;
    const envelope = { algorithm: 'x', encapsulatedKey: 'k', nonce: 'n', ciphertext: 'c' };

    beforeEach(() => {
      calls = [];
      const spec = flux.FluxAppSpecV9.fromSubmission({ ...V9_SUBMISSION }, { chain: flux.Chain.MAIN });
      stubs.parseSpec.resolves(spec);
      stubs.transportHelper.openTransportEnvelope.callsFake(async (blob) => blob);
      stubs.transportHelper.openContentEnvelope.callsFake(async () => {
        calls.push('open');
        return Buffer.from(JSON.stringify({ blobs: {} }));
      });
      stubs.contentBlobService.encryptAndUploadBlobs.callsFake(async () => { calls.push('upload'); return []; });
      authorize = sinon.stub().callsFake(async () => { calls.push('authorize'); });
      alreadyAdmitted = sinon.stub().resolves(false);
      appSubmission = load({
        '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
        '../utils/peerState': { peerManager: { getNumberOfPeers: () => 100 } },
        '../appMessaging/appEventVerifier': {
          computeOutboundHash: sinon.stub().resolves('f'.repeat(64)),
          deserializeTempMessage: sinon.stub().resolves({ requiresArcaneAttestation: () => false }),
          authorize,
        },
        '../appMessaging/admissionQuorum': {
          ...admissionQuorum,
          requireQuorum: sinon.stub().returns(true),
          alreadyAdmitted,
          admit: sinon.stub().callsFake(async () => { calls.push('admit'); }),
        },
        '../appMessaging/unpaidAdmission': { ...unpaidAdmission, tagSubmission: sinon.stub().resolves({ clientTag: 'tag', clientTagHeight: 1 }) },
        '../appMessaging/ingressAttestationService': { emit: sinon.stub().resolves() },
        '../utils/globalState': { isArcane: () => true },
      });
    });

    // A real multipart registration through the route, as a wallet sends one.
    const register = () => {
      const app = express();
      app.post('/apps/appregister', (req, res) => appSubmission.registerAppGlobalyApi(req, res));
      const specField = JSON.stringify({
        appSpecification: { ...V9_SUBMISSION }, timestamp: Date.now(), signature: 'sig', type: 'fluxappregister', version: 2, extend: true,
      });
      return request(app).post('/apps/appregister')
        .field('spec', specField)
        .field('ownerSigs', '{}')
        .attach('content', Buffer.from(JSON.stringify(envelope)), { filename: 'content.json' });
    };

    it('a registration whose signature is refused opens and uploads nothing', async () => {
      authorize.callsFake(async () => { calls.push('authorize'); throw new Error('signature is not the owner\'s'); });
      const res = await register();
      expect(res.body.status, JSON.stringify(res.body)).to.equal('error');
      expect(res.body.data.message).to.match(/not the owner/);
      expect(calls).to.deep.equal(['authorize']);
    });

    it('answers the hash of a registration the network already holds, and opens, uploads and admits nothing', async () => {
      alreadyAdmitted.resolves(true);
      const hash = await appSubmission.registerAppGlobaly({
        appSpecification: { ...V9_SUBMISSION }, timestamp: Date.now(), signature: 'sig', type: 'fluxappregister', version: 2, extend: true, client: { headers: {} },
      });
      expect(hash).to.equal('f'.repeat(64));
      expect(calls).to.deep.equal([]);
    });

    it('a signed registration uploads its content after the signature is checked and before it is admitted', async () => {
      const res = await register();
      expect(res.body.status, JSON.stringify(res.body)).to.equal('success');
      expect(calls).to.deep.equal(['authorize', 'open', 'upload', 'admit']);
    });
  });

  describe('registration peer gate', () => {
    // Duty pairs are reciprocal and one connection serves a pair, so which
    // end wears the outbound label is a dial-race outcome: a well-connected
    // node can hold every pair inbound-labelled. The gate counts peers held.
    const MIN_OUTGOING = 2;
    const MIN_INCOMING = 2;
    let manager;

    function heldSocket(ip) {
      const ws = new EventEmitter();
      ws.readyState = WebSocket.OPEN;
      ws.ping = sinon.stub();
      ws.send = sinon.stub();
      ws.close = sinon.stub();
      ws.terminate = sinon.stub();
      ws._socket = { remoteAddress: ip, _peername: { address: ip } };
      return ws;
    }

    function holdInboundPeers(count) {
      for (let i = 1; i <= count; i += 1) {
        const ip = `10.0.${i}.1`;
        manager.add(heldSocket(ip), ip, '16127', { source: PEER_SOURCE.INBOUND });
      }
    }

    // An empty body: the peer gate is the first check after privilege and the
    // field check comes right after it, so the answer names which door the
    // submission reached.
    async function registerEmptyBody(body = {}) {
      const appSubmission = load({
        config: asConfig({ fluxapps: { latestSupportedSpecVersion: 9, minOutgoing: MIN_OUTGOING, minIncoming: MIN_INCOMING } }),
        '../utils/peerState': { peerManager: manager },
        '../verificationHelper': { verifyPrivilege: sinon.stub().resolves(true) },
        '../appMessaging/admissionQuorum': { ...admissionQuorum, requireQuorum: sinon.stub().returns(true) },
      });
      const res = { json: sinon.stub() };
      await appSubmission.registerAppGlobalyApi({ headers: {}, inputs: { body } }, res);
      sinon.assert.calledOnce(res.json);
      return res.json.firstCall.args[0].data.message;
    }

    beforeEach(() => {
      manager = new FluxPeerManager();
    });

    afterEach(() => {
      manager.reset();
    });

    it('passes with minOutgoing + minIncoming peers held and none of them outbound-labelled', async () => {
      holdInboundPeers(MIN_OUTGOING + MIN_INCOMING);
      expect(manager.outboundCount).to.equal(0);
      expect(manager.getNumberOfPeers()).to.equal(MIN_OUTGOING + MIN_INCOMING);

      expect(await registerEmptyBody()).to.match(/^Incomplete message received/);
    });

    it('refuses one peer short of the sum', async () => {
      holdInboundPeers(MIN_OUTGOING + MIN_INCOMING - 1);

      expect(await registerEmptyBody()).to.match(/does not hold enough peer connections/);
    });

    it('accepts a registration only under fluxappregister', async () => {
      holdInboundPeers(MIN_OUTGOING + MIN_INCOMING);
      const body = (type) => ({
        appSpecification: {}, timestamp: 1, signature: 's', type, version: 1,
      });

      expect(await registerEmptyBody(body('zelappregister'))).to.equal('Invalid type of message');
      expect(await registerEmptyBody(body('fluxappupdate'))).to.equal('Invalid type of message');
      expect(await registerEmptyBody(body('fluxappregister'))).to.not.equal('Invalid type of message');
    });

    it('refuses a timestamp that is not a whole number', async () => {
      holdInboundPeers(MIN_OUTGOING + MIN_INCOMING);

      expect(await registerEmptyBody({
        appSpecification: {}, timestamp: '1700000000000', signature: 's', type: 'fluxappregister', version: 1,
      })).to.equal('timestamp is not a whole number');
    });
  });

  describe('the submission routes', () => {
    it('declare an object body', () => {
      const handlers = ['verifyAppRegistrationParameters', 'verifyAppUpdateApi', 'registerAppGlobalyApi'];
      const bodies = handlers.map((name) => routeTable.find((entry) => entry.handler === `appRequirements/appSubmission#${name}`).body);
      expect(bodies).to.deep.equal(['object', 'object', 'object']);
    });
  });
});
