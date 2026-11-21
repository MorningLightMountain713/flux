'use strict';

const { expect } = require('chai');
const { authOf, sessionOf } = require('../../ZelBack/src/services/utils/privileges');

describe('privileges', () => {
  describe('sessionOf', () => {
    const SESSION = { zelid: '1abc', signature: 'H+/a=', loginPhrase: '1700000000000abc' };

    it('reads the form the frontend stores and sends, its encoded signature decoded', () => {
      expect(sessionOf('zelid=1abc&signature=H%2B%2Fa%3D&loginPhrase=1700000000000abc')).to.deep.equal(SESSION);
    });

    it('reads a header sent as JSON', () => {
      expect(sessionOf(JSON.stringify(SESSION))).to.deep.equal(SESSION);
    });

    it('takes fields already read as they are', () => {
      expect(sessionOf(SESSION)).to.equal(SESSION);
    });

    it('is null for a header that states no fields', () => {
      [null, undefined, '', '[1]', 'null', 42].forEach((value) => expect(sessionOf(value), JSON.stringify(value)).to.equal(null));
    });

    it('reads a request\'s header with authOf', () => {
      expect(sessionOf(authOf({ headers: { zelidauth: 'zelid=1abc' } }))).to.deep.equal({ zelid: '1abc' });
      expect(sessionOf(authOf({ headers: {} }))).to.equal(null);
    });
  });
});
