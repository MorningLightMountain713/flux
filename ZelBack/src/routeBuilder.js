'use strict';

const path = require('node:path');

const { load } = require('./lib/moduleLoader');
const capabilities = require('./services/utils/capabilities');
const globalState = require('./services/utils/globalState');
const {
  asyncRoute, cache, limitConcurrent, rejectQueryParameters, requireDatabase,
} = require('./services/utils/routeGuards');
const { alwaysRespond, isLocal, requireHttps } = require('./middlewares');
const { refuseBannedCaller } = require('./services/appSecurity/clientBans');
const { inputStage } = require('./lib/routeInputs');

/**
 * Registers a route table on an express app or router.
 *
 * A route is data: its method and path, the capabilities it reads, its guards,
 * its cache, its limit and its handler, named as `<module under services/>#<function>`.
 * Each route is registered as guards, then the capability gate, then the cache,
 * then the limit, then the handler, and a handler's module is loaded the first
 * time the route is called, so registering the table loads no service.
 *
 * A route declares `needs` (the capabilities it reads) or `none` (why it reads
 * none). The gate refuses while any capability in `needs` is down: 503 with
 * `Retry-After` and `Cache-Control: no-store`, naming the capability, in the
 * surface's own envelope. It runs ahead of the cache, so a refusal is never
 * stored and a stored answer is never served while the route is down.
 */

const SERVICES_DIR = path.join(__dirname, 'services');

const GUARDS = Object.freeze({
  alwaysRespond, isLocal, requireHttps, rejectQueryParameters, refuseBannedCaller, requireDatabase,
});

// What a caller refused for a capability is told, and how long it is told to
// wait. The wait paces a client's polling; the capability's owner decides when
// it rises.
const REFUSALS = Object.freeze({
  localDbPrepared: { message: 'Node is still preparing its database', retryAfterSeconds: 15 },
  bootReconcileDecided: { message: 'Node is still reconciling its applications after boot', retryAfterSeconds: 15 },
  policyVerified: { message: 'Node has not yet obtained the network policy', retryAfterSeconds: 30 },
  policyCurrent: { message: 'Node has not yet obtained the network policy', retryAfterSeconds: 30 },
  daemonReachable: { message: 'The Flux daemon is not reachable', retryAfterSeconds: 15 },
  explorerSynced: { message: 'Node is still scanning the chain', retryAfterSeconds: 30 },
  chainStateConsistent: { message: 'Node is rebuilding its chain state', retryAfterSeconds: 15 },
  appRegistryConsistent: { message: 'Node is still building the app registry', retryAfterSeconds: 30 },
  appStateSynced: { message: 'Node is still syncing app locations', retryAfterSeconds: 30 },
  nodeListPopulated: { message: 'Node has not yet read the node list', retryAfterSeconds: 15 },
});

const DEFAULT_RETRY_AFTER_SECONDS = 15;

// The requests a route's limit counts, by the name its `limit.only` gives; the
// rest pass straight through.
const LIMITED = Object.freeze({
  // A permanent message lookup without a hash builds its whole answer in memory.
  withoutMessageHash: (req) => !(req.params.hash || req.query.hash),
});

/**
 * The limit a route declares: at most `max` of the requests it counts at once,
 * `perCaller` of them from one caller, a request over either answered 503 with
 * `busy`. Placed after the cache, so an answer the cache gives is never counted.
 * @param {object} route a route table entry with `limit: {max, perCaller?, only?, busy}`
 * @returns {Function} express middleware
 */
function limitFor(route) {
  const {
    max, perCaller, only, busy,
  } = route.limit;
  const limited = only === undefined ? undefined : LIMITED[only];
  if (only !== undefined && !limited) throw new Error(`route ${route.method.toUpperCase()} ${route.path} limits unknown requests ${only}`);
  return limitConcurrent(max, busy, { limited, perCaller });
}

// A capability a route counts as up on other evidence. appStateSynced: once
// the state-sync block timer has run out (appSyncFallbackMinutes), the node has
// taken live announcements for longer than every node's re-announcement cycle,
// so the locations it holds are complete even if no state sync finished.
const SATISFIED_WHILE_DOWN = Object.freeze({
  appStateSynced: () => globalState.appStateSyncDeadlinePassed,
});

/**
 * What to tell a caller refused because `capability` is down.
 * @param {string} capability
 * @returns {{message: string, retryAfterSeconds: number}}
 */
function refusalFor(capability) {
  const known = REFUSALS[capability];
  return {
    message: `${known ? known.message : 'Node is not ready'} (${capability} is not up)`,
    retryAfterSeconds: known ? known.retryAfterSeconds : DEFAULT_RETRY_AFTER_SECONDS,
  };
}

/**
 * The gate for a set of capabilities.
 * @param {string[]} needs
 * @param {function(import('express').Response, {capability: string, message: string}): *} refuse
 *   answers the refusal in the surface's envelope
 * @returns {Function} express middleware
 */
function capabilityGate(needs, refuse) {
  return function capabilityGateMiddleware(req, res, next) {
    const down = capabilities.firstNotUp(needs.filter((name) => !SATISFIED_WHILE_DOWN[name]?.()));
    if (!down) return next();
    const { message, retryAfterSeconds } = refusalFor(down);
    res.setHeader('Retry-After', String(retryAfterSeconds));
    res.setHeader('Cache-Control', 'no-store');
    return refuse(res, { capability: down, message });
  };
}

/**
 * The handler a route names, loaded on its first call. The module is kept and
 * the function read from it on every call, so a module's own exports are what
 * answers.
 * @param {string} ref `<module under baseDir>#<function>`
 * @param {string} [baseDir] the directory handler modules are named from
 * @returns {function(import('express').Request, import('express').Response): *}
 */
function handlerFor(ref, baseDir = SERVICES_DIR) {
  const [modulePath, fn] = ref.split('#');
  return function routeHandler(req, res) {
    return load(modulePath, baseDir)[fn](req, res);
  };
}

/**
 * The middleware chain a route registers, in order: its guards, the capability
 * gate, its inputs (lib/routeInputs), its cache, its limit, its handler.
 * @param {object} route a route table entry
 * @param {{refuse: Function, reject?: Function, jsonBody?: boolean, baseDir?: string, guards?: object}} surface
 *   the surface's refusal of a route that is down, its refusal of a request whose
 *   input is not its type, whether its bodies are JSON (lib/routeInputs), where its
 *   handler modules live, and the guards it adds to the shared ones
 * @returns {Function[]}
 */
function chainFor(route, {
  refuse, reject, jsonBody = false, baseDir, guards = {},
}) {
  const chain = (route.guards || []).map((name) => {
    const guard = guards[name] || GUARDS[name];
    if (!guard) throw new Error(`route ${route.method.toUpperCase()} ${route.path} names unknown guard ${name}`);
    return guard;
  });
  if (route.needs) chain.push(capabilityGate(route.needs, refuse));
  const inputs = inputStage(route, reject, { jsonBody });
  if (inputs && !reject) throw new Error(`route ${route.method.toUpperCase()} ${route.path} declares inputs on a surface that cannot refuse one`);
  if (inputs) chain.push(inputs);
  if (route.cache) chain.push(cache(route.cache));
  if (route.limit) chain.push(limitFor(route));
  chain.push(asyncRoute(handlerFor(route.handler, baseDir)));
  return chain;
}

/**
 * Registers every route of a table.
 * @param {object} app express app or router
 * @param {object[]} table
 * @param {{refuse: Function, baseDir?: string}} surface
 */
function registerRoutes(app, table, surface) {
  table.forEach((route) => {
    app[route.method](route.path, ...chainFor(route, surface));
  });
}

module.exports = {
  capabilityGate,
  chainFor,
  handlerFor,
  refusalFor,
  registerRoutes,
  SERVICES_DIR,
};
