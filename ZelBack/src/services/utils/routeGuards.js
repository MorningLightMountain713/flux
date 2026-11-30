'use strict';

// Guards that answer a request before it reaches a handler.

const apicache = require('apicache');

const messageHelper = require('../messageHelper');
const dbHelper = require('../dbHelper');
const { AsyncLock } = require('./asyncLock');
const { resolveClientIp } = require('./ingressCapture');
const { callerAddress } = require('./apiSocket');

// What a caller turned away during boot is told to wait. The boot chain is
// bounded by its own daemon and sync timeouts rather than by this number, so it
// is a pacing hint and not a deadline: short enough that a dashboard retry feels
// responsive, long enough that a client polling through a slow boot is not
// making a request a second.
const BOOT_RETRY_AFTER_SECONDS = 15;

// What a caller turned away because the daemon cannot answer is told to wait.
// fluxd loads its block index in about a minute on a node and answers nothing
// useful until it has, so this paces a poll through that minute.
const DAEMON_RETRY_AFTER_SECONDS = 5;

// What a caller turned away because the node is already serving as many of a
// costly read as it allows is told to wait: about one full transfer of the
// permanent message log.
const BUSY_RETRY_AFTER_SECONDS = 10;

// The daemon's own RPC error while it is still loading (RPC_IN_WARMUP).
const RPC_IN_WARMUP = -28;

// What the RPC client reports when no daemon is listening on the loopback port,
// the connection to it died, or it stopped answering: the daemon is down or
// restarting, not answering wrongly.
const DAEMON_UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT']);

/**
 * Answer 503 with a Retry-After: this node cannot answer yet, and the caller is
 * better served by being told when to come back than by a request held open.
 * @param {object} res Response
 * @param {string} message Why the node cannot answer
 * @param {number} retryAfterSeconds When to come back
 * @returns {*} the sent response
 */
function serviceUnavailable(res, message, retryAfterSeconds) {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  return res.status(503).json(messageHelper.createErrorMessage(message, 'ServiceUnavailable', 503));
}

/**
 * Refuse a call whose answer is read from the database before FluxOS has
 * connected to it. The API starts answering as FluxOS starts, and the connection
 * follows moments later; a request in between would read through a client that
 * does not exist yet.
 *
 * Put before a route's cache, as the other readiness guards are: a refusal that
 * reached the cache would be served for the cache's whole life. Not dbReady,
 * which is about the global app registry being current, a later fact.
 * @param {object} req Request
 * @param {object} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 503 carrying a Retry-After
 */
function requireDatabase(req, res, next) {
  if (dbHelper.databaseConnection()) return next();
  return serviceUnavailable(res, 'Node has not yet connected to its database', BOOT_RETRY_AFTER_SECONDS);
}

/**
 * Whether `error` says the daemon cannot answer yet: it is still loading
 * (RPC_IN_WARMUP) or nothing is listening. That is a state the node passes
 * through at every daemon start, not a fault.
 * @param {Error|object} error What the daemon RPC client raised; `code` is the
 *   daemon's RPC error code, or the connection error's
 * @returns {boolean}
 */
function isDaemonUnavailable(error) {
  const code = error && error.code;
  return code === RPC_IN_WARMUP || DAEMON_UNREACHABLE_CODES.has(code);
}

/**
 * Answer 503 when `error` says the daemon cannot answer yet. A handler that asks
 * the daemon for a verdict - the node's tier - has none to give in that state,
 * so the caller is told to come back rather than handed the daemon's error as
 * the answer. Any other error is the handler's to report.
 * @param {object} res Response
 * @param {Error|object} error What the daemon RPC client raised
 * @returns {boolean} whether the response was sent
 */
function answerDaemonUnavailable(res, error) {
  if (!isDaemonUnavailable(error)) return false;
  serviceUnavailable(res, error.message, DAEMON_RETRY_AFTER_SECONDS);
  return true;
}

/**
 * Refuse a query string on an endpoint that reads none.
 *
 * The cache keys on the full request URL, so anything a caller puts in the query
 * string becomes part of the key whether or not the handler reads it. On an
 * endpoint that reads none, that turns the cache from a bound on the work into a
 * way of multiplying it: every novel parameter is a guaranteed miss that
 * recomputes the answer and retains another copy of it for the cache window.
 *
 * This runs BEFORE the cache middleware, so a refused request never reaches the
 * store.
 *
 * Decided on the RAW url, not on req.query, because the raw url is what the
 * cache keys on and parsing does not preserve it: express resolves '?=1' to an
 * empty query object, so a guard reading req.query waves it through while the
 * cache still files it under a key of its own. Anything that can vary the key
 * has to be answered here, whether or not it survives parsing.
 *
 * A trailing '?' with nothing after it carries no parameter and is allowed.
 *
 * Rejecting rather than ignoring is the point. A caller sending parameters an
 * endpoint does not accept has made a mistake, and quietly serving them an
 * answer hides it - while still costing a cache entry apiece.
 * @param {import('express').Request} req Request
 * @param {import('express').Response} res Response
 * @param {Function} next Next handler
 * @returns {*} next(), or a 400
 */
function rejectQueryParameters(req, res, next) {
  const url = req.originalUrl ?? req.url ?? '';
  const queryStart = url.indexOf('?');
  if (queryStart === -1 || queryStart === url.length - 1) return next();
  const errMessage = messageHelper.createErrorMessage(
    'This endpoint takes no query parameters',
    'BadRequest',
    400,
  );
  return res.status(400).json(errMessage);
}

/**
 * Every request.
 * @returns {boolean} true
 */
function everyRequest() {
  return true;
}

/**
 * Admit at most `maxConcurrent` of the requests `limited` selects at once, and
 * at most `perCaller` of them from one caller address, and answer any more 503
 * with a Retry-After rather than holding them open: a request kept waiting
 * would hold its connection behind someone else's long read. A request holds
 * its place until its response closes, whether it finished or the client went.
 *
 * Behind a cache, an answer the cache gives never reaches this, so only the
 * requests that do the work count against the limit.
 * @param {number} maxConcurrent
 * @param {string} busyMessage what a caller turned away is told
 * @param {object} [options]
 * @param {(req: object) => boolean} [options.limited] which requests count
 *   against the limit; the rest pass straight through
 * @param {number} [options.perCaller] the places one caller address may hold
 *   at once, the address read as resolveClientIp reads it
 * @returns {Function} express middleware
 */
function limitConcurrent(maxConcurrent, busyMessage, { limited = everyRequest, perCaller = maxConcurrent } = {}) {
  // A place is held as long as its response takes, so it has no hold limit.
  const places = new AsyncLock(maxConcurrent, { maxHoldMs: 0 });
  const placesByCaller = new Map();

  // Named for what the route table shows: routeWiring.test.js finds the limit in
  // a chain by this name.
  return function limitConcurrent(req, res, next) {
    if (!limited(req)) return next();
    if (places.activeCount >= maxConcurrent) {
      return serviceUnavailable(res, busyMessage, BUSY_RETRY_AFTER_SECONDS);
    }
    const { ip: caller } = resolveClientIp(callerAddress(req), req.headers);
    const callerHolds = placesByCaller.get(caller) || 0;
    if (callerHolds >= perCaller) {
      return serviceUnavailable(res, `${busyMessage} for one caller`, BUSY_RETRY_AFTER_SECONDS);
    }
    const release = places.tryAcquire({ label: 'request' });
    placesByCaller.set(caller, callerHolds + 1);
    res.once('close', function releasePlace() {
      release();
      const left = placesByCaller.get(caller) - 1;
      if (left > 0) placesByCaller.set(caller, left);
      else placesByCaller.delete(caller);
    });
    return next();
  };
}

/**
 * Hand a route handler's promise to express.
 *
 * Registering `(req, res) => handler(req, res)` drops it, so a rejection is
 * unhandled: node raises it to the uncaughtException handler in apiServer,
 * which exits the process. The caller gets no response at all, and the node
 * restarts - once per request. Routed through here a rejection reaches
 * express's error handler and answers 500, which is what a caller can act on
 * and what leaves the node serving everyone else.
 * @param {Function} handler Route handler taking (req, res)
 * @returns {Function} express handler
 */
function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
}

// A cached response is served to everyone who asks next, so the store must hold
// only answers this node would give again. Express's own failures are kept out
// by status: an allowlist rather than a blocklist, so a status nobody predicted
// is excluded rather than stored until someone notices, and a route that ever
// wants a 201 or a redirect cached names it here deliberately.
apicache.options({ statusCodes: { include: [200], exclude: [] } });

/**
 * Whether the answer just given is one worth remembering.
 *
 * apicache evaluates this when the response ends - and on a hit, before the
 * handler runs, where nothing has been recorded and the stored answer is served.
 * @param {object} _req Request, unused
 * @param {import('express').Response} res Response
 * @returns {boolean} false if the handler reported a failure
 */
function answeredWithoutFailure(_req, res) {
  return res.locals.payloadStatus !== 'error';
}

/**
 * apicache's middleware, refusing to remember an answer that reported a failure.
 *
 * The status rule above cannot see these. A handler in this tree reports an
 * error by answering 200 and putting `status: 'error'` in the body, so as far as
 * express and apicache are concerned it succeeded. /benchmark/getstoredbenchmark
 * is what that costs: it answers "No stored benchmark data available" for as
 * long as a booting node has not benchmarked yet, and it caches for an hour, so
 * the node goes on saying it for an hour after the benchmark has landed.
 *
 * The payload is recorded as the handler answers it, because that is the only
 * point at which it exists - by the time apicache asks, the body is a buffer it
 * is accumulating.
 *
 * Refusing failures rather than admitting successes, which is the opposite of
 * the status rule and deliberate: a cached route may answer a payload this node
 * did not build - the syncthing routes proxy syncthing's own - and those carry
 * no status field at all, so an allowlist would stop caching them.
 * @param {string} duration apicache duration, e.g. '30 seconds'
 * @returns {Function} express middleware
 */
function cache(duration) {
  const remember = apicache.middleware(duration, answeredWithoutFailure);

  // Named for what the route table shows: routeWiring.test.js finds the store in
  // a chain by this name when it checks that a guard runs ahead of it.
  return function cache(req, res, next) {
    const { json } = res;
    res.json = function recordThenAnswer(payload) {
      res.locals.payloadStatus = (payload && typeof payload === 'object') ? payload.status : undefined;
      return json.call(this, payload);
    };
    return remember(req, res, next);
  };
}

module.exports = {
  answerDaemonUnavailable,
  asyncRoute,
  cache,
  isDaemonUnavailable,
  limitConcurrent,
  rejectQueryParameters,
  requireDatabase,
};
