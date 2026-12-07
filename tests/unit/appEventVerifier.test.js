'use strict';

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const domain = require('./fixtures/appDomain');
const fluxSpecCjs = require('@runonflux/flux-spec-cjs');

chai.use(chaiAsPromised);
const { expect } = chai;

const { nodeChain } = require('../../ZelBack/src/services/utils/nodeChain');

describe('appEventVerifier', () => {
  let specLibsStub;
  let signatureVerifierStub;
  let benchmarkServiceStub;
  let arcaneAttestationStub;
  let appEventVerifier;
  let realBackend;

  before(async () => {
    realBackend = await fluxSpecCjs.load();
  });

  // Mainnet's support and renewal signers, as flux-spec names them.
  const SUPPORT = '16iJqiVbHptCx87q6XQwNpKdgEZnFtKcyP';
  const SUPPORT_LISTED_LATER = '16dNCFf7nR3nx5iwn2RQMBw6KcJXkE3JC1';
  const EXTENDER = '1MCBJn6qsy3YRY2YasdYMYdJcdhy1ev8Rd';

  // The members of a spec authorize() and flux-spec's signer rules read: a
  // marketplace-named v1-v8 deployment lets support sign its updates.
  const specOf = (owner, name) => ({
    owner, name, chain: realBackend.Chain.MAIN, supportMaySignUpdates: () => /\d{13}/.test(name),
  });

  // Minimal AppEvent class double — just enough surface for authorize() to
  // exercise the FluxOS authority logic without needing a real spec class.
  class FakeAppEvent {
    constructor({
      spec, hashValid = true, isUpdate = false,
      validSignersByIteration = [], renewalVerdict = 'changed',
      hash = 'not-a-grandfathered-hash',
    }) {
      this.spec = spec;
      this.hash = hash;
      this.isUpdate = isUpdate;
      this.isRegistration = !isUpdate;
      this._hashValid = hashValid;
      this._validSignersByIteration = validSignersByIteration;
      this._iteration = 0;
      this._renewalVerdict = renewalVerdict;
    }

    verifyHash() {
      return { valid: this._hashValid };
    }

    async assessRenewal() {
      return this._renewalVerdict;
    }

    async verifySignature(verifyFn, signers) {
      const validSet = this._validSignersByIteration[this._iteration] || new Set();
      this._iteration += 1;
      for (const signer of signers) {
        if (validSet.has(signer)) {
          return { valid: true, signer };
        }
      }
      return { valid: false, signer: null };
    }
  }


  beforeEach(() => {
    specLibsStub = {
      // The real event classes, because which one a message is dispatched to is
      // only worth asserting on a message that class would actually accept — a
      // marker double accepts anything, including documents neither class could
      // ever deserialize. Hashing and attestation stay stubbed: those reach the
      // crypto and benchmark surfaces, which do leave the process.
      getSpecBackend: sinon.stub().resolves({
        SignedAppEventLegacy: realBackend.SignedAppEventLegacy,
        ConfirmedAppEventLegacy: realBackend.ConfirmedAppEventLegacy,
        SignedAppEvent: realBackend.SignedAppEvent,
        ConfirmedAppEvent: realBackend.ConfirmedAppEvent,
        // The real rule for who may sign: these tests are about what the node
        // hands it, and a double would answer whatever the test assumed.
        authorizeAppEvent: realBackend.authorizeAppEvent,
        computeMessageHash: sinon.stub().returns('v1-hash-abc'),
        computeMessageHashV2: sinon.stub().returns('v2-hash-xyz'),
        // The payload the node sends to be signed: both hashes, no domain — the
        // secure backend prefixes that itself under the `app` purpose.
        buildArcaneAttestPayload: sinon.stub().callsFake((h, e) => `${h}${e}`),
        envelopeHash: sinon.stub().callsFake(() => 'e'.repeat(64)),
        ARCANE_ATTEST_PURPOSE: 'app',
      }),
    };

    benchmarkServiceStub = {
      attest: sinon.stub(),
    };

    arcaneAttestationStub = {
      verifyEd25519OpenSsl: sinon.stub(),
    };

    signatureVerifierStub = {
      verifySignature: sinon.stub().returns(false),
    };

    appEventVerifier = proxyquire(
      '../../ZelBack/src/services/appMessaging/appEventVerifier',
      {
        '../utils/specLibs': specLibsStub,
        '../signatureVerifier': signatureVerifierStub,
        '../benchmarkService': benchmarkServiceStub,
        '../utils/arcaneAttestation': arcaneAttestationStub,
      },
    );
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('deserializeMessage', () => {
    // Asserted on the type that comes back rather than on a marker, and over
    // messages each class will really accept: a v1 envelope carries a v8 spec,
    // a v2 envelope a v9 one. A marker double answers for any document at all,
    // so it can show a message routed somewhere that would have refused it.
    it('dispatches envelope version 1 to ConfirmedAppEventLegacy', async () => {
      const msg = await domain.tempMessage({ version: 1 });
      const result = await appEventVerifier.deserializeMessage(msg);
      expect(result).to.be.instanceOf(realBackend.ConfirmedAppEventLegacy);
    });

    it('dispatches envelope version 2 to ConfirmedAppEvent', async () => {
      const msg = await domain.tempMessage({ version: 2 });
      const result = await appEventVerifier.deserializeMessage(msg);
      expect(result).to.be.instanceOf(realBackend.ConfirmedAppEvent);
    });

    it('falls back to ConfirmedAppEventLegacy for any other/legacy envelope version', async () => {
      // Wire history has some zel*register messages with non-integer version
      // fields. The legacy event is the compatibility path.
      const msg = await domain.tempMessage({ version: 0, type: 'zelappregister' });
      const result = await appEventVerifier.deserializeMessage(msg);
      expect(result).to.be.instanceOf(realBackend.ConfirmedAppEventLegacy);
    });
  });

  describe('deserializeTempMessage', () => {
    it('dispatches envelope version 1 to SignedAppEventLegacy, which serializes without chain facts', async () => {
      const msg = await domain.tempMessage({ version: 1 });
      const result = await appEventVerifier.deserializeTempMessage({
        ...msg, txid: 'a'.repeat(64), height: 1_000_000, valueSat: 1,
      });
      expect(result).to.be.instanceOf(realBackend.SignedAppEventLegacy);
      expect(result).not.to.be.instanceOf(realBackend.ConfirmedAppEventLegacy);
      expect(result.serialize()).to.not.have.any.keys('txid', 'height', 'valueSat');
    });

    it('dispatches envelope version 2 to SignedAppEvent', async () => {
      const msg = await domain.tempMessage({ version: 2 });
      const result = await appEventVerifier.deserializeTempMessage(msg);
      expect(result).to.be.instanceOf(realBackend.SignedAppEvent);
    });
  });

  describe('authorize', () => {
    it('throws if verifyHash reports invalid', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        hashValid: false,
      });

      await expect(
        appEventVerifier.authorize({ appEvent, daemonHeight: 1000 }),
      ).to.be.rejectedWith(/Invalid Flux App hash/);
    });

    it('accepts a registration signed by the spec owner', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        isUpdate: false,
        validSignersByIteration: [new Set(['ownerA'])],
      });
      const result = await appEventVerifier.authorize({ appEvent, daemonHeight: 1000 });
      expect(result).to.deep.equal({ valid: true, signer: 'ownerA' });
    });

    it('accepts an update signed by the previous owner (ownership transfer)', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('newOwner', 'myapp'),
        isUpdate: true,
        validSignersByIteration: [new Set(['oldOwner'])],
      });
      const previousState = { owner: 'oldOwner' };
      const result = await appEventVerifier.authorize({
        appEvent, previousState, daemonHeight: 1000,
      });
      expect(result.signer).to.equal('oldOwner');
    });

    // The owner named in an incoming update is a claim, not an authority. If it
    // were a signer, anyone could take an app over by naming themselves in an
    // update and signing it with their own key.
    it('refuses an update signed by the owner it names rather than the owner it has', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('attacker', 'myapp'),
        isUpdate: true,
        validSignersByIteration: [new Set(['attacker']), new Set(['attacker'])],
      });

      await expect(appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'realOwner' },
        daemonHeight: 1000,
      })).to.be.rejectedWith(/does not correspond with Flux App owner/);
    });

    it('refuses an update with no app to update, however it is signed', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('anyone', 'myapp'),
        isUpdate: true,
        validSignersByIteration: [new Set(['anyone'])],
      });

      await expect(appEventVerifier.authorize({
        appEvent, previousState: null, daemonHeight: 1000,
      })).to.be.rejectedWith(/no registration to update/);
    });

    it('lets the support address in force sign a marketplace update', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'wordpress1735018430692'),
        isUpdate: true,
        validSignersByIteration: [new Set([SUPPORT])],
      });
      const result = await appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 2_000_000,
      });
      expect(result.signer).to.equal(SUPPORT);
    });

    it('lets any support address a later list names sign a marketplace update from its height', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'wordpress1735018430692'),
        isUpdate: true,
        validSignersByIteration: [new Set([SUPPORT_LISTED_LATER])],
      });
      const result = await appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 2_951_000,
      });
      expect(result.signer).to.equal(SUPPORT_LISTED_LATER);
    });

    it('lets no support address sign before the first list is in force', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'wordpress1735018430692'),
        isUpdate: true,
        validSignersByIteration: [new Set([SUPPORT]), new Set()],
      });
      await expect(appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 1_851_658,
      })).to.be.rejectedWith(/does not correspond with Flux App owner/);
    });

    it('lets no support address sign an update to an app that is not a marketplace deployment', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        isUpdate: true,
        validSignersByIteration: [new Set([SUPPORT]), new Set()],
      });
      await expect(appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 2_000_000,
      })).to.be.rejectedWith(/does not correspond with Flux App owner/);
    });

    it('accepts a renewal signer for a content-unchanged renewal', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        isUpdate: true,
        renewalVerdict: 'unchanged',
        // First pass (the owner and support) fails; the renewal signers' pass succeeds.
        validSignersByIteration: [new Set(), new Set([EXTENDER])],
      });
      const result = await appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 1000,
      });
      expect(result.signer).to.equal(EXTENDER);
    });

    it('rejects a renewal signer when the renewal changes content', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        isUpdate: true,
        renewalVerdict: 'changed',
        validSignersByIteration: [new Set(), new Set([EXTENDER])],
      });
      await expect(appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 1000,
      })).to.be.rejectedWith(/does not correspond with Flux App owner/);
    });

    it('throws on an unauthorized signature after all passes', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        isUpdate: false,
        validSignersByIteration: [new Set()],
      });
      await expect(
        appEventVerifier.authorize({ appEvent, daemonHeight: 1000 }),
      ).to.be.rejectedWith(/does not correspond with Flux App owner/);
    });
  });

  describe('authorize (which door)', () => {
    // Canonical signature form is an ingress rule. A message already on chain
    // is replayed, and refusing one because of how its signature is spelled
    // describes a node that cannot sync — seven on chain carry the bare 0/1
    // spelling of v. The caller decides which door it is; authorize's job is
    // to carry that decision as far as the verifier.
    //
    // FakeAppEvent above ignores the verifyFn it is handed, so this one calls
    // it: the option is only useful if it survives the whole way down.
    class CallingAppEvent extends FakeAppEvent {
      async verifySignature(verifyFn, signers) {
        await verifyFn('payload', signers[0], 'sig');
        return super.verifySignature(verifyFn, signers);
      }
    }

    const optionsOfLastCall = () => signatureVerifierStub.verifySignature.lastCall.args[3];

    it('asks the ingress door by default', async () => {
      const appEvent = new CallingAppEvent({
        spec: specOf('ownerA', 'myapp'),
        validSignersByIteration: [new Set(['ownerA'])],
      });
      await appEventVerifier.authorize({ appEvent, daemonHeight: 1000 });

      sinon.assert.calledOnce(signatureVerifierStub.verifySignature);
      expect(optionsOfLastCall()).to.satisfy(
        (opts) => opts === undefined || opts.allowLegacyEncoding !== true,
      );
    });

    it('asks the replay door when the caller says the message is already on chain', async () => {
      const appEvent = new CallingAppEvent({
        spec: specOf('ownerA', 'myapp'),
        validSignersByIteration: [new Set(['ownerA'])],
      });
      await appEventVerifier.authorize({
        appEvent, daemonHeight: 1000, allowLegacyEncoding: true,
      });

      sinon.assert.calledOnce(signatureVerifierStub.verifySignature);
      expect(optionsOfLastCall()).to.deep.equal({ allowLegacyEncoding: true });
    });

    it('carries the door into the extension-signer retry as well', async () => {
      // The second verification pass — a renewal authorized by a renewal signer —
      // runs against the same message, so it is the same door.
      const appEvent = new CallingAppEvent({
        spec: specOf('ownerA', 'myapp'),
        isUpdate: true,
        renewalVerdict: 'unchanged',
        validSignersByIteration: [new Set(), new Set([EXTENDER])],
      });

      await appEventVerifier.authorize({
        appEvent,
        previousState: { owner: 'ownerA' },
        daemonHeight: 1000,
        allowLegacyEncoding: true,
      });

      expect(signatureVerifierStub.verifySignature.callCount).to.be.greaterThan(1);
      for (const call of signatureVerifierStub.verifySignature.getCalls()) {
        expect(call.args[3]).to.deep.equal({ allowLegacyEncoding: true });
      }
    });
  });

  describe('authorize (verifyHash option)', () => {
    it('skips the hash check when verifyHash: false is passed (origination path)', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        hashValid: false, // would normally fail
        validSignersByIteration: [new Set(['ownerA'])],
      });
      const result = await appEventVerifier.authorize({
        appEvent, daemonHeight: 1000, verifyHash: false,
      });
      expect(result.valid).to.be.true;
    });

    it('still runs the hash check by default (receiving path)', async () => {
      const appEvent = new FakeAppEvent({
        spec: specOf('ownerA', 'myapp'),
        hashValid: false,
      });
      await expect(
        appEventVerifier.authorize({ appEvent, daemonHeight: 1000 }),
      ).to.be.rejectedWith(/Invalid Flux App hash/);
    });
  });

  describe('computeOutboundHash', () => {
    it('delegates envelope v1 to computeMessageHash with the spec blob', async () => {
      const hash = await appEventVerifier.computeOutboundHash({
        type: 'fluxappregister',
        envelopeVersion: 1,
        specBlob: { name: 'myapp', version: 8 },
        timestamp: 12_345,
        signature: 'sig',
      });
      expect(hash).to.equal('v1-hash-abc');

      const backend = await specLibsStub.getSpecBackend();
      expect(backend.computeMessageHash.calledOnce).to.be.true;
      const { args } = backend.computeMessageHash.firstCall;
      expect(args).to.deep.equal([
        'fluxappregister', 1, { name: 'myapp', version: 8 }, 12_345, 'sig',
      ]);
    });

    it('delegates envelope v2 to computeMessageHashV2 with the content hash and extend flag', async () => {
      const hash = await appEventVerifier.computeOutboundHash({
        type: 'fluxappregister',
        envelopeVersion: 2,
        contentHash: 'deadbeef',
        timestamp: 12_345,
        extend: true,
        signature: 'sig',
      });
      expect(hash).to.equal('v2-hash-xyz');

      const backend = await specLibsStub.getSpecBackend();
      expect(backend.computeMessageHashV2.calledOnce).to.be.true;
      const { args } = backend.computeMessageHashV2.firstCall;
      // extend must sit between timestamp and signature — its omission was a real
      // hash-mismatch bug (signature landed in the extend slot).
      expect(args).to.deep.equal([
        'fluxappregister', 2, 'deadbeef', 12_345, true, 'sig',
      ]);
    });

    it('rejects envelope v1 without a spec blob', async () => {
      await expect(appEventVerifier.computeOutboundHash({
        type: 'fluxappregister',
        envelopeVersion: 1,
        timestamp: 12_345,
        signature: 'sig',
      })).to.be.rejectedWith(/envelope v1 requires specBlob/);
    });

    it('rejects envelope v2 without a content hash', async () => {
      await expect(appEventVerifier.computeOutboundHash({
        type: 'fluxappregister',
        envelopeVersion: 2,
        timestamp: 12_345,
        signature: 'sig',
      })).to.be.rejectedWith(/envelope v2 requires contentHash/);
    });
  });

  describe('requestAttestation', () => {
    it('signs the content hash AND the envelope hash, under the app purpose', async () => {
      benchmarkServiceStub.attest.resolves({ status: 'success', data: JSON.stringify({ status: 'ok', signature: 'attest-signature-b64' }) });

      const signature = await appEventVerifier.requestAttestation('deadbeef', { encrypted: {} });

      expect(signature).to.equal('attest-signature-b64');
      // The envelope hash is the half a node without a secure backend can check
      // for itself, so it has to reach the signer. And the purpose has to ride
      // along, or the backend signs verbatim under the wrong key.
      expect(benchmarkServiceStub.attest.calledOnceWithExactly({
        message: `deadbeef${'e'.repeat(64)}`,
        purpose: 'app',
      })).to.be.true;
    });

    it('throws when the attestation call does not succeed', async () => {
      benchmarkServiceStub.attest.resolves({ status: 'error', data: 'attestation unavailable' });

      await expect(appEventVerifier.requestAttestation('deadbeef', { encrypted: {} }))
        .to.be.rejectedWith(/Failed to obtain arcane attestation/);
    });

    it('throws when the attestation response omits a signature', async () => {
      benchmarkServiceStub.attest.resolves({ status: 'success', data: JSON.stringify({ status: 'ok' }) });

      await expect(appEventVerifier.requestAttestation('deadbeef', { encrypted: {} }))
        .to.be.rejectedWith(/Failed to obtain arcane attestation/);
    });
  });

  describe('verifyAttestation', () => {
    it('delegates to the event with this node\'s chain and its OpenSSL verifier', async () => {
      const appEvent = { verifyArcaneAttestation: sinon.stub().resolves(true) };

      const result = await appEventVerifier.verifyAttestation(appEvent);

      expect(result).to.be.true;
      expect(appEvent.verifyArcaneAttestation.calledOnceWithExactly(
        nodeChain(), { verify: arcaneAttestationStub.verifyEd25519OpenSsl },
      )).to.be.true;
    });

    it('returns false when the event reports an invalid attestation', async () => {
      const appEvent = { verifyArcaneAttestation: sinon.stub().resolves(false) };
      expect(await appEventVerifier.verifyAttestation(appEvent)).to.be.false;
    });

    // The reason the library change and this one had to move together. The
    // library's verifyArcaneAttestation is async now, so this returns a Promise,
    // and a Promise is truthy however it resolves. A caller writing
    // `if (!verifyAttestation(event))` therefore has a gate that never fires —
    // on the check that decides whether an encrypted message is stored and
    // relayed at all. Awaiting is not a style preference here.
    it('answers falsy only once awaited — the bare call is truthy either way', async () => {
      const refuses = { verifyArcaneAttestation: sinon.stub().resolves(false) };

      const unawaited = appEventVerifier.verifyAttestation(refuses);
      expect(unawaited).to.be.a('promise');
      expect(Boolean(unawaited), 'a refusal read as truthy before awaiting').to.equal(true);
      expect(await unawaited).to.be.false;
    });
  });

});
