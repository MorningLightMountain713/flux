'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { inputStage, inputParserFor, PARSERS } = require('../../ZelBack/src/lib/routeInputs');

const route = (fields) => ({ method: 'get', path: '/test/:name?', ...fields });
const request = ({ params = {}, query = {}, body } = {}) => ({ params, query, body });

describe('routeInputs', () => {
  describe('the types', () => {
    it('reads true, false, 1 and 0 as booleans, in either form, and nothing else', () => {
      expect([true, 'true', 1, '1', false, 'false', 0, '0'].map(PARSERS.boolean))
        .to.deep.equal([true, true, true, true, false, false, false, false]);
      ['yes', 'TRUE', 2, '', {}].forEach((value) => expect(() => PARSERS.boolean(value), JSON.stringify(value)).to.throw());
    });

    it('reads a whole number, and refuses a fraction, text and a number past the safe range', () => {
      expect([5, '5', '-3'].map(PARSERS.integer)).to.deep.equal([5, 5, -3]);
      ['5.5', 5.5, 'five', '1e3', `${2 ** 60}`].forEach((value) => expect(() => PARSERS.integer(value), String(value)).to.throw());
    });

    it('reads a finite number, and refuses NaN, Infinity and text', () => {
      expect([1.5, '1.5', '-2'].map(PARSERS.number)).to.deep.equal([1.5, 1.5, -2]);
      [Number.NaN, Infinity, 'abc', '1,5', ''].forEach((value) => expect(() => PARSERS.number(value), String(value)).to.throw());
    });

    it('reads an object from JSON or a form, and refuses null, an array and plain text', () => {
      expect(PARSERS.object('{"a":1}')).to.deep.equal({ a: 1 });
      expect(PARSERS.object('a=1&b=2')).to.deep.equal({ a: '1', b: '2' });
      expect(PARSERS.object({ a: 1 })).to.deep.equal({ a: 1 });
      [null, [], '[1]', 'null', 42].forEach((value) => expect(() => PARSERS.object(value), JSON.stringify(value)).to.throw());
      // text that is not JSON is read as a form: one bare field
      expect(PARSERS.object('plain')).to.deep.equal({ plain: '' });
    });

    it('reads a json value, and keeps text that is not JSON as text', () => {
      expect(PARSERS.json('["t1a","t1b"]')).to.deep.equal(['t1a', 't1b']);
      expect(PARSERS.json('{"a":1}')).to.deep.equal({ a: 1 });
      expect(PARSERS.json('t1abc')).to.equal('t1abc');
      expect(PARSERS.json(['t1a'])).to.deep.equal(['t1a']);
    });

    it('takes text as text and a finite number as its text, and refuses an object', () => {
      expect(PARSERS.string('abc')).to.equal('abc');
      expect(PARSERS.string(42)).to.equal('42');
      expect(() => PARSERS.string({})).to.throw();
    });
  });

  describe('a route\'s inputs', () => {
    it('reads each input from the path, then the query', () => {
      const parse = inputParserFor(route({ inputs: { name: 'string', force: 'boolean?' } }));

      expect(parse(request({ params: { name: 'fromPath' }, query: { name: 'fromQuery', force: '1' } })))
        .to.deep.equal({ name: 'fromPath', force: true });
      expect(parse(request({ query: { name: 'fromQuery' } }))).to.deep.equal({ name: 'fromQuery', force: undefined });
    });

    it('refuses a required input that is absent, and one that is not its type, naming it', () => {
      const parse = inputParserFor(route({ inputs: { name: 'string', force: 'boolean?' } }));

      expect(() => parse(request())).to.throw('name is required');
      expect(() => parse(request({ params: { name: 'x' }, query: { force: 'maybe' } }))).to.throw('force is not true, false, 1 or 0');
    });

    it('reads a whole body as JSON, and as a form when it is not JSON', () => {
      const parse = inputParserFor(route({ body: 'object' }));

      expect(parse(request({ body: '{"spec":{"name":"a"}}' })).body).to.deep.equal({ spec: { name: 'a' } });
      expect(parse(request({ body: 'zelid=1abc&signature=s' })).body).to.deep.equal({ zelid: '1abc', signature: 's' });
      expect(() => parse(request({ body: '' }))).to.throw('body is required');
    });

    it('reads the named fields of a body, each of its type', () => {
      const parse = inputParserFor(route({ body: { appname: 'string', count: 'integer?' } }));

      expect(parse(request({ body: '{"appname":"a","count":"3","other":1}' })).body).to.deep.equal({ appname: 'a', count: 3 });
      expect(() => parse(request({ body: '{"count":3}' }))).to.throw('appname is required');
    });

    it('throws at registration for a type it does not know', () => {
      expect(() => inputParserFor(route({ inputs: { name: 'text' } }))).to.throw('declares unknown input type text');
    });

    it('builds nothing for a route that declares no input', () => {
      expect(inputParserFor(route({}))).to.equal(null);
      expect(inputStage(route({}), sinon.stub())).to.equal(null);
    });
  });

  describe('the stage', () => {
    it('puts the inputs on the request and calls the handler next', () => {
      const stage = inputStage(route({ inputs: { name: 'string' } }), sinon.stub());
      const req = request({ params: { name: 'a' } });
      const next = sinon.stub();

      stage(req, {}, next);

      expect(req.inputs).to.deep.equal({ name: 'a' });
      sinon.assert.calledOnce(next);
    });

    it('refuses a bad input through the surface and does not call the handler', () => {
      const reject = sinon.stub().returns('refused');
      const stage = inputStage(route({ inputs: { count: 'integer' } }), reject);
      const res = {};
      const next = sinon.stub();

      const answer = stage(request({ query: { count: 'many' } }), res, next);

      expect(answer).to.equal('refused');
      sinon.assert.calledOnceWithExactly(reject, res, 'count is not a whole number');
      sinon.assert.notCalled(next);
    });
  });
  // A surface whose bodies are JSON holds each body field to its JSON type; its
  // path and query inputs, always text, are read as text is.
  describe('a JSON body', () => {
    const quote = route({
      method: 'post', inputs: { name: 'integer?' }, body: { timestamp: 'integer', extend: 'boolean?', share: 'number?', note: 'string?', spec: 'object?' },
    });
    const parse = inputParserFor(quote, { jsonBody: true });

    it('takes each field as JSON carries it', () => {
      expect(parse(request({
        body: {
          timestamp: 5, extend: false, share: 0.5, note: 'n', spec: { a: 1 },
        },
      })).body).to.deep.equal({
        timestamp: 5, extend: false, share: 0.5, note: 'n', spec: { a: 1 },
      });
    });

    for (const [field, value] of [['timestamp', '5'], ['extend', 'true'], ['extend', 1], ['share', '0.5'], ['note', 5], ['spec', '{"a":1}']]) {
      it(`refuses ${field} given as ${JSON.stringify(value)}`, () => {
        expect(() => parse(request({ body: { timestamp: 5, [field]: value } }))).to.throw(new RegExp(field));
      });
    }

    it('reads a path or query input as text, as any surface does', () => {
      expect(parse(request({ params: { name: '7' }, body: { timestamp: 5 } })).name).to.equal(7);
    });

    it('is read as text on a surface whose bodies are not JSON', () => {
      expect(inputParserFor(quote)(request({ body: { timestamp: '5', extend: 'true' } })).body).to.deep.include({ timestamp: 5, extend: true });
    });
  });
});
