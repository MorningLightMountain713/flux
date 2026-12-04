'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { load } = require('@runonflux/flux-spec-cjs');
const domain = require('./fixtures/appDomain');
const fluxSpec = require('./fixtures/fluxSpec');
const { asConfig } = require('./fixtures/config');

describe('confirmedMessageStore', () => {
  let records;
  let storedHashes;
  let inserted;
  let insertError;
  let blockTimes;
  let attestationValid;
  let storedMeanwhile;
  let writes;
  let store;
  // hashes the database refuses to write, alone or with others
  let unwritable;

  beforeEach(() => {
    records = new Map();
    storedHashes = new Set();
    inserted = [];
    insertError = null;
    blockTimes = [];
    attestationValid = true;
    storedMeanwhile = false;
    writes = 0;
    unwritable = new Set();
    store = proxyquire('../../ZelBack/src/services/appMessaging/confirmedMessageStore', {
      config: asConfig({ fluxapps: { gossipMessageMaxBytes: 64 * 1024 } }),
      '../../lib/log': { warn: sinon.stub(), info: sinon.stub(), error: sinon.stub() },
      // The app messages: the payments a test records, the hashes it holds
      // contents for, and the contents the store writes.
      '../appDatabase/appRecords': {
        messages: () => ({
          payments: async (hashes) => new Map(hashes
            .filter((hash) => records.has(hash) && records.get(hash).notOnChain !== true)
            .map((hash) => [hash, records.get(hash)])),
          byHashes: async (hashes) => hashes.filter((hash) => storedHashes.has(hash)).map((hash) => ({ hash, isHeld: true })),
          storeContentsMany: async (list) => {
            writes += 1;
            if (insertError) throw insertError;
            if (list.some((contents) => unwritable.has(contents.hash))) throw new Error('document too large');
            const written = { stored: [], alreadyStored: [] };
            for (const contents of list) {
              if (storedMeanwhile || storedHashes.has(contents.hash)) {
                written.alreadyStored.push(contents.hash);
              } else {
                inserted.push(contents);
                storedHashes.add(contents.hash);
                written.stored.push(contents.hash);
              }
            }
            return written;
          },
          setBlockTime: async (hash, blockTime) => { blockTimes.push([hash, blockTime]); },
        }),
      },
      '../daemonService/daemonServiceBlockchainRpcs': {
        lookupBlockTime: sinon.stub().resolves(1_750_000_000),
      },
      './appEventVerifier': { verifyAttestation: async () => attestationValid },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  function pay(message, facts = {}) {
    records.set(message.hash, {
      hash: message.hash, txid: 'own-txid', height: 2_000_100, txIndex: 4, value: 300_000_000, blockTime: 1_760_000_000, ...facts,
    });
  }

  it('stores the contents as signed, and the event carries this node\'s chain facts, never the ones it arrived with', async () => {
    const message = { ...await domain.paidTempMessage({ version: 1 }), txid: 'peer-txid', height: 5, valueSat: 1 };
    pay(message);
    const result = await store.storeConfirmedMessages([message]);
    expect(result.stored.map(({ event }) => event.hash)).to.deep.equal([message.hash]);
    expect(inserted).to.have.length(1);
    expect(inserted[0]).to.not.have.any.keys('txid', 'height', 'valueSat');
    expect(result.stored[0].record).to.include({ txid: 'own-txid', height: 2_000_100, value: 300_000_000 });
    expect(result.stored[0].event).to.include({ txid: 'own-txid', height: 2_000_100, valueSat: 300_000_000 });
  });

  it('takes a v9 term start from the payment record\'s block time', async () => {
    const message = await domain.paidTempMessage({ version: 2 });
    pay(message, { blockTime: 1_761_000_000 });
    const result = await store.storeConfirmedMessages([message]);
    expect(result.stored[0].event.registeredAt).to.equal(1_761_000_000);
    expect(blockTimes).to.deep.equal([]);
  });

  it('fills in the block time on a payment recorded without one', async () => {
    const message = await domain.paidTempMessage({ version: 2 });
    pay(message, { blockTime: null });
    const result = await store.storeConfirmedMessages([message]);
    expect(result.stored[0].event.registeredAt).to.equal(1_750_000_000);
    expect(blockTimes).to.deep.equal([[message.hash, 1_750_000_000]]);
  });

  // The payment positions migration marks a record whose transaction the chain
  // does not hold. It is no payment: the decider must not see a paid message.
  it('reads no payment record for a transaction the chain does not hold', async () => {
    records.set('onchain', { hash: 'onchain', txid: 't1', height: 10, txIndex: 1 });
    records.set('gone', { hash: 'gone', txid: 't2', height: 11, notOnChain: true });
    const found = await store.paymentRecords(['onchain', 'gone']);
    expect([...found.keys()]).to.deep.equal(['onchain']);
  });

  it('does not store a message whose payment this node has not recorded', async () => {
    const message = await domain.paidTempMessage({ version: 1 });
    const result = await store.storeConfirmedMessages([message]);
    expect(result.unpaid).to.deep.equal([message.hash]);
    expect(inserted).to.deep.equal([]);
  });

  it('holds the contents of a voided payment, for the decider to refuse while the void stands', async () => {
    const message = await domain.paidTempMessage({ version: 1 });
    pay(message, { voided: true });
    const result = await store.storeConfirmedMessages([message]);
    expect(result.refused).to.deep.equal([]);
    expect(result.stored.map(({ hash }) => hash)).to.deep.equal([message.hash]);
    expect(inserted.map(({ hash }) => hash)).to.deep.equal([message.hash]);
  });

  it('does not store contents that do not hash to the paid hash', async () => {
    const message = await domain.paidTempMessage({ version: 1 });
    const tampered = { ...message, timestamp: message.timestamp + 1 };
    pay(tampered);
    const result = await store.storeConfirmedMessages([tampered]);
    expect(result.refused).to.deep.equal([{ hash: message.hash, reason: 'contents do not hash to the paid hash' }]);
    expect(inserted).to.deep.equal([]);
  });

  async function sealedMessage() {
    const flux = await fluxSpec.loadSpecLibrary();
    const cleartext = await fluxSpec.v9Spec({}, { encrypted: true });
    const sealed = await cleartext.seal(await flux.SealedSpecV9.createProviderFor(cleartext.name, cleartext.owner));
    return domain.paidTempMessage({ version: 2, spec: sealed, contentHash: cleartext.contentHash() });
  }

  it('does not store an encrypted message whose attestation does not verify', async () => {
    const message = await sealedMessage();
    pay(message);
    attestationValid = false;
    const result = await store.storeConfirmedMessages([message]);
    expect(result.refused).to.deep.equal([{ hash: message.hash, reason: 'Arcane attestation does not verify' }]);
    expect(inserted).to.deep.equal([]);
  });

  it('keeps the manifest a v9 update carries with the stored message', async () => {
    const carried = {
      appName: 'myapp', identity: `b${'a'.repeat(52)}`, version: 2, ownedFrom: 2_400_000, slots: { sealed: { ciphertext: 'c' } }, rollout: { strategy: 'immediate' }, timestamp: 1_700_000_000_000, ownerSignature: 'owner-sig',
    };
    const message = await domain.paidTempMessage({ version: 2, type: 'fluxappupdate', contentManifest: carried });
    pay(message);
    await store.storeConfirmedMessages([message]);
    expect(inserted[0].contentManifest).to.deep.equal(carried);
  });

  it('stores an encrypted message whose attestation verifies', async () => {
    const message = await sealedMessage();
    pay(message);
    const result = await store.storeConfirmedMessages([message]);
    expect(result.stored.map(({ event }) => event.hash)).to.deep.equal([message.hash]);
  });

  // An attestation sits outside the message hash, so one added to a cleartext
  // message leaves its hash as it is.
  it('does not store a cleartext v9 message that carries an attestation', async () => {
    const message = { ...await domain.paidTempMessage({ version: 2 }), arcaneAttestation: 'attached-on-the-way' };
    pay(message);
    const result = await store.storeConfirmedMessages([message]);
    expect(result.refused.map(({ hash }) => hash)).to.deep.equal([message.hash]);
    expect(result.refused[0].reason).to.match(/carries no arcane attestation/);
    expect(inserted).to.deep.equal([]);
  });

  it('reports a message already held', async () => {
    const message = await domain.paidTempMessage({ version: 1 });
    pay(message);
    storedHashes.add(message.hash);
    const result = await store.storeConfirmedMessages([message]);
    expect(result.alreadyStored).to.deep.equal([message.hash]);
    expect(inserted).to.deep.equal([]);
  });

  it('tells its listeners every hash it resolved, stored now or already held, and none it refused', async () => {
    const fresh = await domain.paidTempMessage({ version: 1 });
    const held = await domain.paidTempMessage({ version: 1, timestamp: 1_760_000_000_001 });
    const unpaid = await domain.paidTempMessage({ version: 1, timestamp: 1_760_000_000_002 });
    pay(fresh);
    pay(held);
    storedHashes.add(held.hash);
    const heard = [];
    store.onStored((hashes) => heard.push(hashes));
    await store.storeConfirmedMessages([fresh, held, unpaid]);
    expect(heard).to.have.length(1);
    expect(heard[0]).to.have.members([fresh.hash, held.hash]);
  });

  it('writes the contents of every message that passes its checks in one call, in the order given', async () => {
    const first = await domain.paidTempMessage({ version: 1 });
    const second = await domain.paidTempMessage({ version: 1, timestamp: 1_760_000_000_001 });
    const unpaid = await domain.paidTempMessage({ version: 1, timestamp: 1_760_000_000_002 });
    pay(first);
    pay(second);
    const result = await store.storeConfirmedMessages([first, unpaid, second]);
    expect(writes).to.equal(1);
    expect(inserted.map((contents) => contents.hash)).to.deep.equal([first.hash, second.hash]);
    expect(result.stored.map(({ hash }) => hash)).to.deep.equal([first.hash, second.hash]);
    expect(result.unpaid).to.deep.equal([unpaid.hash]);
  });

  it('writes nothing when no message passes its checks', async () => {
    const unpaid = await domain.paidTempMessage({ version: 1 });
    await store.storeConfirmedMessages([unpaid]);
    expect(writes).to.equal(0);
  });

  it('tells its listeners nothing when it resolved nothing', async () => {
    const unpaid = await domain.paidTempMessage({ version: 1 });
    const heard = [];
    store.onStored((hashes) => heard.push(hashes));
    await store.storeConfirmedMessages([unpaid]);
    expect(heard).to.deep.equal([]);
  });

  describe('a message whose spec this library cannot read', () => {
    // A spec no version accepts: its compose is not a list.
    const unreadableSpec = { version: 8, name: 'broken', owner: '1EHNa6Q4Jz2uvNExL497mE43ikXhwF6kZm', compose: 'not-a-list' };

    async function legacyUnreadable(overrides = {}) {
      const { computeMessageHash } = await load();
      const message = {
        type: 'fluxappregister', version: 1, appSpecifications: unreadableSpec, timestamp: 1_760_000_000_000, signature: 'sig', ...overrides,
      };
      return {
        ...message,
        hash: computeMessageHash(message.type, message.version, message.appSpecifications, message.timestamp, message.signature),
      };
    }

    it('is stored as sent when it is a legacy message whose text hashes to the payment', async () => {
      const message = { ...await legacyUnreadable(), txid: 'peer-txid', height: 5, valueSat: 1 };
      pay(message);
      const result = await store.storeConfirmedMessages([message]);
      expect(result.stored).to.have.length(1);
      expect(result.stored[0]).to.include({ hash: message.hash, event: null });
      expect(result.stored[0].record).to.include({ txid: 'own-txid', height: 2_000_100, value: 300_000_000 });
      expect(inserted).to.deep.equal([{
        type: 'fluxappregister',
        version: 1,
        appSpecifications: unreadableSpec,
        hash: message.hash,
        timestamp: 1_760_000_000_000,
        signature: 'sig',
      }]);
    });

    it('is refused when its text does not hash to the payment', async () => {
      const message = { ...await legacyUnreadable(), appSpecifications: { ...unreadableSpec, name: 'other' } };
      pay(message);
      const result = await store.storeConfirmedMessages([message]);
      expect(result.stored).to.deep.equal([]);
      expect(result.refused.map((r) => r.hash)).to.deep.equal([message.hash]);
    });

    it('is refused when it is a v2 message: its hash does not cover its contents', async () => {
      const message = await domain.paidTempMessage({ version: 2 });
      const unreadable = { ...message, appSpecifications: unreadableSpec };
      pay(unreadable);
      const result = await store.storeConfirmedMessages([unreadable]);
      expect(result.stored).to.deep.equal([]);
      expect(inserted).to.deep.equal([]);
    });
  });

  it('counts contents another route stored meanwhile as already held', async () => {
    const message = await domain.paidTempMessage({ version: 1 });
    pay(message);
    // Held between the store's read and its write.
    storedMeanwhile = true;
    const result = await store.storeConfirmedMessages([message]);
    expect(result.stored).to.deep.equal([]);
    expect(result.alreadyStored).to.deep.equal([message.hash]);
  });

  // A batch failing on one message would fail it again on every retry, and the
  // rest with it.
  it('stores the rest of a batch when the database cannot store one message of it, and refuses only that one', async () => {
    const messages = await Promise.all([1, 2, 3].map((n) => domain.paidTempMessage({ version: 1, timestamp: 1_760_000_000_000 + n })));
    expect(new Set(messages.map((message) => message.hash)).size, 'fixture: three distinct messages').to.equal(3);
    messages.forEach((message) => pay(message));
    unwritable.add(messages[1].hash);

    const result = await store.storeConfirmedMessages(messages);

    expect(result.stored.map(({ hash }) => hash)).to.deep.equal([messages[0].hash, messages[2].hash]);
    expect(result.refused).to.deep.equal([{ hash: messages[1].hash, reason: 'the database cannot store it: document too large' }]);
    expect(result.alreadyStored).to.deep.equal([]);
  });

  // A legacy message whose spec this library cannot read is stored as sent, so
  // what the database can hold decides; the frame it arrived in, alone, stands.
  describe('a message the database cannot store, sent alone', () => {
    async function legacyWithSpec(appSpecifications) {
      const { computeMessageHash } = await load();
      const message = {
        type: 'zelappregister', version: 1, appSpecifications, timestamp: 1_560_000_000_000, signature: 'H'.padEnd(88, 'A'),
      };
      message.hash = computeMessageHash(message.type, message.version, appSpecifications, message.timestamp, message.signature);
      pay(message);
      return message;
    }

    let nested = { leaf: true };
    for (let depth = 0; depth < 40; depth += 1) nested = { nested };

    [
      ['with a field name holding a null character', { name: 'nulled', 'bad\u0000key': 1 }],
      ['with objects nested past the deepest a message nests', { name: 'deep', nested }],
      ['over the largest message a node takes from a peer', { name: 'large', padding: 'x'.repeat(65 * 1024) }],
    ].forEach(([what, spec]) => {
      it(`refuses one ${what}, and writes nothing`, async () => {
        const message = await legacyWithSpec(spec);

        const result = await store.storeConfirmedMessages([message]);

        expect(result.refused.map(({ hash }) => hash)).to.deep.equal([message.hash]);
        expect(result.refused[0].reason).to.match(/^the database cannot store it: /);
        expect(result.stored).to.deep.equal([]);
        expect(writes).to.equal(0);
      });
    });
  });

  it('raises any other failure to write', async () => {
    const message = await domain.paidTempMessage({ version: 1 });
    pay(message);
    insertError = new Error('write concern timeout');
    let raised = null;
    await store.storeConfirmedMessages([message]).catch((error) => { raised = error; });
    expect(raised?.message).to.equal('write concern timeout');
  });
});
