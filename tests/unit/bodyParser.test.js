'use strict';

const { expect } = require('chai');
const express = require('express');
const request = require('supertest');
const { bodyParser, DEFAULT_BODY_LIMIT } = require('../../ZelBack/src/lib/bodyParser');

// Real routes of the v1 table: one declaring a body at the default limit, one at
// the specification limit. Each handler echoes what the gate left in req.body.
const DECLARED = '/flux/broadcastmessage';
const SPEC = '/apps/appregister';
const UNDECLARED = '/undeclared/route';

function buildApp() {
  const app = express();
  app.set('env', 'test');
  app.use(bodyParser);
  [DECLARED, SPEC, UNDECLARED, '/v2/apps'].forEach((path) => app.post(path, (req, res) => res.json({ body: req.body ?? null })));
  return app;
}

describe('bodyParser', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
  });

  describe('a route that declares a body', () => {
    it('captures it as raw text for the route to parse, whatever its content type', async () => {
      const json = await request(app).post(DECLARED).set('Content-Type', 'application/json').send('{"hello":"world"}');
      const mislabelled = await request(app).post(DECLARED).set('Content-Type', 'application/x-www-form-urlencoded').send('{"hello":"world"}');
      const form = await request(app).post(DECLARED).set('Content-Type', 'application/x-www-form-urlencoded').send('hello=world');

      expect([json.body.body, mislabelled.body.body, form.body.body]).to.deep.equal(['{"hello":"world"}', '{"hello":"world"}', 'hello=world']);
    });

    it('leaves a multipart body unread for the handler\'s file parser', async () => {
      const res = await request(app).post(SPEC).field('spec', '{"name":"a"}');

      expect(res.body.body).to.not.be.a('string');
    });

    it('refuses a body over the route\'s limit with 413 before the route runs', async () => {
      expect(DEFAULT_BODY_LIMIT).to.equal('100kb');
      const res = await request(app).post(DECLARED).set('Content-Type', 'text/plain').send('x'.repeat(200 * 1024));

      expect(res.status).to.equal(413);
    });

    it('takes a specification route\'s larger body', async () => {
      const res = await request(app).post(SPEC).set('Content-Type', 'text/plain').send('x'.repeat(200 * 1024));

      expect(res.status).to.equal(200);
      expect(res.body.body).to.have.lengthOf(200 * 1024);
    });
  });

  describe('a route that declares no body', () => {
    it('parses a JSON body', async () => {
      const res = await request(app).post(UNDECLARED).send({ hello: 'world' });

      expect(res.body.body).to.deep.equal({ hello: 'world' });
    });

    it('parses no other content type', async () => {
      const res = await request(app).post(UNDECLARED).set('Content-Type', 'text/plain').send('hello');

      expect(res.body.body).to.not.equal('hello');
    });
  });

  it('passes /v2 through untouched', async () => {
    const res = await request(app).post('/v2/apps').send({ hello: 'world' });

    expect(res.body.body).to.not.deep.equal({ hello: 'world' });
  });
});
