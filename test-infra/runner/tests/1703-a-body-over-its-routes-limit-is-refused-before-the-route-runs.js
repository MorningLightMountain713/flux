// fleet: 3
/*
 * Every v1 route that declares a request body refuses a body over its route's limit with a 413 in
 * the v1 envelope, before the route runs, through the route's real wiring, and the node goes on
 * serving. No handler reads its own body: the body gate (lib/bodyParser) reads each declared body
 * up to the route's `bodyLimit`, or the gate's default. Each request carries the Flux team's
 * session, so a route's privilege check is not what answers.
 *
 * A body at a route's limit is the canary: it reaches the route, not the refusal.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { fluxosPid } from '../framework/container.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import routeTable from '../../../ZelBack/src/routeTableV1.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// lib/bodyParser's DEFAULT_BODY_LIMIT, for a route that names no bodyLimit of its own.
const DEFAULT_BODY_LIMIT = '100kb';
const UNITS = { kb: 1024, mb: 1024 * 1024 };
const bytes = (limit) => {
  const [, amount, unit] = /^(\d+)(kb|mb)$/.exec(limit);
  return Number(amount) * UNITS[unit];
};

// Each route declaring a body, with the most text it takes.
const ROUTES = routeTable
  .filter((route) => route.method === 'post' && route.body !== undefined)
  .map((route) => ({ path: route.path, limit: bytes(route.bodyLimit ?? DEFAULT_BODY_LIMIT) }));
const CANARY = ROUTES.find((route) => route.path === '/daemon/verifymessage');

// Three nodes, peered, so routes gated on a settled boot and on policy reach their handlers.
const SUBJECT = 1;

describe('a body over its route\'s limit is refused before the route runs', function () {
  let env;
  dumpLogsOnFailure(() => env);

  let node;
  let pidBefore;

  // request() sends the body as JSON text, so a string of n characters is n + 2 on the wire.
  const post = (route, characters) => node.request('POST', route, {
    body: 'x'.repeat(characters - 2),
    headers: { 'Content-Type': 'text/plain', zelidauth: node.zelidauth },
  });

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, tickerAutostart: false });
    await bootAndPeer(env);
    node = env.clients[SUBJECT];
    pidBefore = await fluxosPid(node.container);
    expect(pidBefore, 'FluxOS running').to.be.a('number');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('takes a body at its route\'s limit', async function () {
    this.timeout(60000);
    const res = await post(CANARY.path, CANARY.limit);
    expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.not.equal(413);
  });

  for (const { path, limit } of ROUTES) {
    it(`answers a body over its limit with 413 on ${path}`, async function () {
      this.timeout(120000);
      const res = await post(path, limit + 1024);
      expect(res.status, JSON.stringify(res.data).slice(0, 200)).to.equal(413);
      expect(res.data?.data?.message).to.equal('Request body too large');
    });
  }

  it('goes on serving, on the FluxOS process it started with', async function () {
    this.timeout(60000);
    const version = await node.request('GET', '/flux/version');
    expect(version.status).to.equal(200);
    expect(await fluxosPid(node.container)).to.equal(pidBefore);
  });
});
