'use strict';

process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const { inMemoryMessages } = require('./fixtures/appRecords');
const { loadSpecLibrary } = require('./fixtures/fluxSpec');
const { insertTemporaryMessage, holdsTemporaryMessage } = require('../../ZelBack/src/services/appMessaging/temporaryMessageRecord');

const HASH = 'a'.repeat(64);
const V1 = {
  type: 'fluxappregister', version: 1, appSpecifications: { name: 'App' }, hash: HASH, timestamp: Date.now(), signature: 's',
};

describe('temporaryMessageRecord tests', () => {
  let messages;

  beforeEach(async () => {
    await loadSpecLibrary();
    ({ messages } = await inMemoryMessages());
  });

  afterEach(() => {
    sinon.restore();
  });

  it('holds a message in the pool, unpaid', async () => {
    expect(await insertTemporaryMessage(V1)).to.equal(true);

    expect(await holdsTemporaryMessage(HASH)).to.equal(true);
    const record = await messages.byHash(HASH);
    expect(record.isPaid).to.equal(false);
    expect(record.contents).to.eql({
      type: V1.type, version: 1, appSpecifications: V1.appSpecifications, timestamp: V1.timestamp, signature: 's',
    });
  });

  it('holds a v9 message with its signed fields and attestation', async () => {
    const v9 = {
      ...V1,
      version: 2,
      contentHash: 'c'.repeat(64),
      extend: false,
      arcaneAttestation: 'YXR0ZXN0YXRpb24=',
      contentManifest: {
        appName: V1.appSpecifications.name,
        identity: `b${'a'.repeat(52)}`,
        version: 1,
        ownedFrom: 0,
        slots: { config: { hash: `sha256:${'d'.repeat(64)}` } },
        rollout: { strategy: 'immediate' },
        timestamp: 1_760_000_000_000,
        ownerSignature: 'owner-sig',
      },
    };

    await insertTemporaryMessage(v9);

    const { contents } = await messages.byHash(HASH);
    expect(contents.contentHash).to.equal(v9.contentHash);
    expect(contents.extend).to.equal(false);
    expect(contents.arcaneAttestation).to.equal(v9.arcaneAttestation);
    expect(contents.contentManifest).to.eql(v9.contentManifest);
  });

  it('answers false for a copy stored first', async () => {
    await insertTemporaryMessage(V1);

    expect(await insertTemporaryMessage({ ...V1, signature: 'other' })).to.equal(false);
    expect((await messages.byHash(HASH)).contents.signature).to.equal('s');
  });
});
