'use strict';

const { expect } = require('chai');
const nodeSignatures = require('../../ZelBack/src/services/utils/nodeSignatures');
const fixtures = require('./data/bitcoinMessageFixtures.json');
const verifyPool = require('../../ZelBack/src/services/utils/verifyPool');

// A node signs text with its key, and is checked against the key's P2PKH
// address. These are the cases of the rule released nodes run that are that:
// a text message and a `1...` address. A case it accepted verifies here; one it
// refused, or threw on, does not. A text with an unpaired surrogate is refused
// whatever it was signed with: flux-spec's digest is over well-formed text, and
// no node signs one (every message it signs is built with JSON.stringify, which
// escapes them).
function textOf(message) {
  if (typeof message === 'string') return message;
  if (message.repeat !== undefined) return message.repeat.repeat(message.count);
  return null;
}
const unpairedSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const releasedCases = fixtures.verify
  .map((fixture, i) => ({ ...fixture, i, text: textOf(fixture.message) }))
  .filter((fixture) => fixture.text !== null && fixture.address.startsWith('1'))
  .map((fixture) => ({ ...fixture, accepted: fixture.expected === 'true' && !unpairedSurrogate.test(fixture.text) }));

describe('nodeSignatures', () => {
  it('answers every P2PKH case of the released rule as it did', async () => {
    expect(releasedCases.filter((c) => c.accepted).length, 'fixture: accepted cases').to.be.at.least(10);
    expect(releasedCases.filter((c) => !c.accepted).length, 'fixture: refused cases').to.be.at.least(10);
    expect(releasedCases.filter((c) => c.expected === 'true' && !c.accepted).length, 'fixture: unpaired-surrogate cases').to.be.at.least(1);

    const results = await nodeSignatures.verifyAll(releasedCases.map(({ text, address, signature }) => ({
      messageToVerify: text, pubKey: address, signature,
    })));

    releasedCases.forEach((c, k) => {
      expect(results[k], `case ${c.i} (${c.tag}): released ${c.expected}`).to.equal(c.accepted);
    });
  });

  describe('verify', () => {
    const message = 'test';
    const publicKey = '0474eb4690689bb408139249eda7f361b7881c4254ccbe303d3b4d58c2b48897d0f070b44944941998551f9ea0e1befd96f13adf171c07c885e62d0c2af56d3dab';
    const signature = 'G6wvdaMqtuQYqa5BAtKsLHFCYQwB4PXoTwG0YSGtWU6ude/brDNM5MraSBfT64HU3XPhObGohFjLLo6KjtMgnlc=';
    const address = '1KoXq8mLxpNt3BSnNLq2HzKC39Ne2pVJtF';

    it('verifies a message signed by a node\'s key, given the key', async () => {
      expect(await nodeSignatures.verify(message, publicKey, signature)).to.equal(true);
    });

    it('verifies it given the key\'s P2PKH address', async () => {
      expect(await nodeSignatures.verify(message, address, signature)).to.equal(true);
    });

    it('refuses another message', async () => {
      expect(await nodeSignatures.verify(`${message}.`, publicKey, signature)).to.equal(false);
    });

    it('refuses another address', async () => {
      expect(await nodeSignatures.verify(message, '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', signature)).to.equal(false);
    });

    it('refuses a key or an address that is not one', async () => {
      expect(await nodeSignatures.verify(message, '0474eb4690689bb408139249eda7f361b7881c4254ccbe30', signature)).to.equal(false);
      expect(await nodeSignatures.verify(message, '12355', signature)).to.equal(false);
    });

    it('refuses a signature that is not one, and a missing one', async () => {
      expect(await nodeSignatures.verify(message, address, '1234567ASDFG')).to.equal(false);
      expect(await nodeSignatures.verify(message, address, undefined)).to.equal(false);
    });
  });

  // The idle release the pool arms after this file's verifications.
  after(() => {
    verifyPool.stop();
    verifyPool.start();
  });
});
