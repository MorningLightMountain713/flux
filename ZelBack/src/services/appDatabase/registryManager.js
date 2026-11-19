'use strict';

const config = require('config');
const dbHelper = require('../dbHelper');
const appsRepository = require('./appsRepository');
const appRecords = require('./appRecords');
const foundingCommittee = require('../appMesh/foundingCommittee');
const componentKeyMap = require('../appLifecycle/componentKeyMap');
const log = require('../../lib/log');
const messageHelper = require('../messageHelper');
const serviceHelper = require('../serviceHelper');
const verificationHelper = require('../verificationHelper');
const daemonStatus = require('../daemonService/daemonStatus');
const { getSpec } = require('../utils/specLibs');
const specCutover = require('../utils/specCutover');
const globalState = require('../utils/globalState');
const legacyTransportProvider = require('../providers/FluxOSLegacyTransportProvider');
const transportCryptoProvider = require('../providers/FluxOSTransportProvider');
const { obtainPayloadFromStorage } = require('../utils/fluxStorageRefs');
const {
  globalAppStateEvents,
  globalAppsInstallingLocations,
  globalAppsInstallingBroadcasts,
  globalAppsInstallingErrorsLocations,
  scannedHeightCollection,
  INSTALLING_EXPIRY_MS,
} = require('../utils/appConstants');
const { Privilege, authOf } = require('../utils/privileges');
const { normalizeSocketAddress, extractIp, ipsMatch } = require('../utils/socketAddressUtils');

// Control-plane hook fired after a global app spec is committed. Wired by
// serviceManager to the spawner so a spec this node must install can wake the
// spawn loop immediately instead of waiting for the next poll. Distinct from the
// fluxEventBus 'app:specStored' event (test-observability only, a no-op in prod).
let onSpecStored = null;

/**
 * Register the spec-stored control hook. Single-slot (last wins), matching the
 * setOn* idiom used by appInstaller/appReconciler/appUninstaller.
 * @param {(record: object) => void} callback - handed the RegisteredSpec stored
 */
function setOnSpecStored(callback) {
  onSpecStored = callback;
}

/**
 * Fire the spec-stored hook with the record stored. Best-effort: a throwing
 * hook is logged and swallowed so it can never break the spec-store path.
 * @param {object} record - the RegisteredSpec just stored
 */
function emitSpecStored(record) {
  if (!onSpecStored) return;
  try {
    onSpecStored(record);
  } catch (error) {
    log.error(`emitSpecStored callback error: ${error.message}`);
  }
}

/**
 * Writes a registry record whose spec changed, then runs the effects every such
 * write carries: the founding anchor and component view, and the spawner wake.
 * Called by the registry owner (appRegistry) alone.
 * @param {object} record - the RegisteredSpec
 * @returns {Promise<void>}
 */
async function storeGlobalSpec(record) {
  await appRecords.registry().put(record);
  // Referee-side founding state derives from public metadata alone (name,
  // height, version), so every node records the anchor, encrypted specs
  // included; the component mapping is host-side and follows below.
  const mesh = record.spec.version >= 9 && record.featureSummary().flags.includes('mesh');
  await foundingCommittee.recordAnchor(record.serialize(), { mesh });
  await materializeFoundingView(record);
  emitSpecStored(record);
}

/**
 * Maintain the host-side component mapping of a mesh app from the CLEARTEXT
 * view of the spec just stored, each component named by its key, which its
 * applied versions give it on every node that opens them. Decryption is
 * local, with this node's own provider — the same resolution every mesh
 * consumer already performs — and a node that cannot decrypt maintains no
 * mapping, which is the component-blind design and not a gap: only hosts
 * answer founder asks, and only hosts can. No-throw — a failed resolution
 * never fails a spec store.
 */
async function materializeFoundingView(record) {
  try {
    const view = await specCutover.resolveRegisteredSpec(record);
    if (view?.network?.mesh !== true) return;
    const { componentKeys, meshIntroHeights } = await componentKeyMap.namingForVersion(record);
    await foundingCommittee.applyComponentView({
      identity: record.identity,
      height: record.height,
      componentKeys: [...componentKeys.values()],
      introHeights: meshIntroHeights,
    });
  } catch (error) {
    log.warn(`materializeFoundingView - ${record?.name}: ${error.message}`);
  }
}

/**
 * The state of this node's app registry: the app sync state, the height its
 * explorer has scanned to (null before the first scan), how many apps it holds,
 * how many app transactions the explorer has recorded, how many of those this
 * node still has no message for, and how many of the missing ones it has
 * stopped looking for. A node answers in every sync state, READY or not.
 * @param {object} _req - Request object (unused)
 * @param {object} res - Response object
 * @returns {Promise<object>} {syncState, scannedHeight, apps, transactions, missingMessages, messagesNotFound}
 */
async function getRegistryStatus(_req, res) {
  try {
    const daemonDatabase = dbHelper.databaseConnection().db(config.get('database.daemon.database'));
    const [scanned, apps, payments] = await Promise.all([
      dbHelper.findOneInDatabase(
        daemonDatabase,
        scannedHeightCollection,
        { generalScannedHeight: { $gte: 0 } },
        { projection: { _id: 0, generalScannedHeight: 1 } },
      ),
      appRecords.registry().count(),
      appRecords.messages().paymentCounts(),
    ]);
    const status = {
      syncState: globalState.appSyncState,
      scannedHeight: scanned ? serviceHelper.ensureNumber(scanned.generalScannedHeight) : null,
      apps,
      transactions: payments.paid,
      missingMessages: payments.missing,
      messagesNotFound: payments.notFound,
    };
    const statusResponse = messageHelper.createDataMessage(status);
    return res ? res.json(statusResponse) : statusResponse;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(error.message || error, error.name, error.code);
    return res ? res.json(errorResponse) : errorResponse;
  }
}

/**
 * Every app payment the chain scan has recorded: the payment's facts and whether
 * this node holds the message.
 * @returns {Promise<object[]>}
 */
async function getAppHashes() {
  return (await appRecords.messages().paid()).map((record) => {
    const { payment } = record;
    return {
      txid: payment.txid,
      hash: record.hash,
      height: payment.height,
      value: payment.value,
      message: record.isHeld,
      ...(payment.messageNotFound === undefined ? {} : { messageNotFound: payment.messageNotFound }),
    };
  });
}

/**
 * GET /apps/hashes
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getAppHashesAPI(req, res) {
  try {
    res.json(messageHelper.createDataMessage(await getAppHashes()));
  } catch (error) {
    log.error(error);
    res.json(messageHelper.createErrorMessage(error.message || error, error.name, error.code));
  }
}

/**
 * Where an app is running, network-wide — or everything running, with no name.
 *
 * Derived from the app state event log rather than read from the materialized
 * appsLocations collection. That collection only ever gains and updates rows, so an
 * app a node quietly stopped between announcements kept a row until its TTL swept it,
 * and the network went on believing the app was there for up to the running TTL. The
 * derivation has no such gap: it reads each node's latest announcement, and an app
 * absent from that announcement is absent, immediately. A node running a spec of an
 * earlier app registered under the same name is not a location of the app.
 *
 * @param {string} [appname] - optional app name filter
 * @returns {Promise<Array>} location rows
 */
async function appLocation(appname) {
  return appsRepository.appLocationFromEvents(appname ? { appname } : {});
}

/**
 * The names of the apps the network lists at `socketAddress`.
 * @param {string} socketAddress
 * @returns {Promise<string[]>}
 */
async function appsListedAt(socketAddress) {
  const ip = normalizeSocketAddress(socketAddress);
  if (!ip) return [];
  const rows = await appsRepository.appLocationFromEvents({ ip });
  return [...new Set(rows.map((row) => row.name))];
}

/**
 * The holders of an app by their own signed word: each signing key whose newest
 * standing version 2 announcement names the app, and which has signed no removal
 * of the app since. A record stands while its expireAt is after `atMs`, so nodes
 * judging one instant count the same records whether or not their own expiry
 * sweep has run.
 *
 * Certificates, departures and the location table are not read: each node holds
 * them on its own evidence, so they can count an app's holders differently on
 * two nodes. Nothing here is removed except by the holder that signed it, or by
 * time.
 * @param {string} appName Global app name, in any letter case.
 * @param {number} atMs The instant judged at, epoch ms.
 * @returns {Promise<Array<{key: string, ip: string, expireAt: Date}>>} One per
 *   signing key, its newest announcement's address and expiry.
 */
async function signedHoldersOf(appName, atMs) {
  const nameKey = String(appName).toLowerCase();
  const standing = { $gt: new Date(atMs) };
  const projection = {
    _id: 0, ip: 1, type: 1, broadcastedAt: 1, expireAt: 1, appNames: 1, 'envelope.pubKey': 1,
  };
  const events = stateEvents();
  const naming = await events.find({
    type: 'apprunning', dedupKey: 'v2', appNames: nameKey, expireAt: standing,
  }, { projection }).toArray();
  const keys = [...new Set(naming.map((event) => event.envelope?.pubKey).filter(Boolean))];
  if (!keys.length) return [];

  // A key's newest announcement decides: one made since, from any address, that
  // no longer names the app means it no longer holds it.
  const [announcements, removals] = await Promise.all([
    events.find({
      type: 'apprunning', dedupKey: 'v2', 'envelope.pubKey': { $in: keys }, expireAt: standing,
    }, { projection }).toArray(),
    events.find({
      type: 'appremoved', appNameLower: nameKey, 'envelope.pubKey': { $in: keys }, expireAt: standing,
    }, { projection }).toArray(),
  ]);
  const newest = new Map();
  announcements.forEach((event) => {
    const key = event.envelope.pubKey;
    const held = newest.get(key);
    if (!held || event.broadcastedAt > held.broadcastedAt) newest.set(key, event);
  });
  const removedAt = new Map();
  removals.forEach((event) => {
    const key = event.envelope.pubKey;
    if (!removedAt.has(key) || event.broadcastedAt > removedAt.get(key)) removedAt.set(key, event.broadcastedAt);
  });

  const holders = [];
  newest.forEach((event, key) => {
    if (!(event.appNames ?? []).includes(nameKey)) return;
    if (removedAt.has(key) && removedAt.get(key) > event.broadcastedAt) return;
    holders.push({ key, ip: event.ip, expireAt: event.expireAt });
  });
  return holders;
}

// How many recorded moves are followed from one address.
const MAX_ADDRESS_MOVES_FOLLOWED = 8;

// A recorded address move is a node announcing, signed, that it no longer answers
// at its old socket address and now answers at the new one: one per old address,
// the latest it announced. Events are stored as they arrive, before anything checks
// them, so only a version 1 move between two different addresses counts.
const MOVE_PROJECTION = Object.freeze({
  _id: 0, ip: 1, broadcastedAt: 1, 'data.newIP': 1, 'data.version': 1, 'envelope.pubKey': 1,
});

function stateEvents() {
  return dbHelper.databaseConnection().db(config.get('database.appsglobal.database')).collection(globalAppStateEvents);
}

/**
 * Add a stored ipchanged event to `moves` when it is a move: version 1, between two
 * different addresses. `signer` is the key that signed it, or null.
 * @param {Map<string, {to: string, at: number, signer: string|null}>} moves
 * @param {object} event
 * @returns {string|null} The address it moves to, or null when it is not a move.
 */
function addMove(moves, event) {
  const from = normalizeSocketAddress(event.ip);
  const to = typeof event.data?.newIP === 'string' ? normalizeSocketAddress(event.data.newIP) : null;
  const at = new Date(event.broadcastedAt).getTime();
  if (event.data?.version !== 1 || !from || !to || to === from || !Number.isFinite(at)) return null;
  moves.set(from, { to, at, signer: event.envelope?.pubKey ?? null });
  return to;
}

/**
 * The recorded moves away from `addresses`, and away from every address those lead
 * to, read by address rather than by scanning every move.
 * @param {string[]} addresses Socket addresses.
 * @returns {Promise<Map<string, {to: string, at: number, signer: string|null}>>}
 *   old socket address -> the move
 */
async function addressMovesFrom(addresses) {
  const collection = stateEvents();
  const moves = new Map();
  const asked = new Set();
  let frontier = addresses;
  for (let hop = 0; hop < MAX_ADDRESS_MOVES_FOLLOWED && frontier.length; hop += 1) {
    // an address may be stored with its port or, when it is the default, without
    const pending = [...new Set(frontier.flatMap((address) => [address, normalizeSocketAddress(address)]).filter(Boolean))]
      .filter((address) => !asked.has(address));
    if (!pending.length) break;
    pending.forEach((address) => asked.add(address));
    // eslint-disable-next-line no-await-in-loop
    const events = await collection.find(
      { ip: { $in: pending }, type: 'ipchanged', expireAt: { $gt: new Date() } },
      { projection: MOVE_PROJECTION },
    ).toArray();
    frontier = events.map((event) => addMove(moves, event)).filter(Boolean);
  }
  return moves;
}

/**
 * The recorded moves to `address`.
 * @param {string} address A socket address.
 * @returns {Promise<Map<string, {to: string, at: number, signer: string|null}>>}
 *   old socket address -> the move
 */
async function addressMovesTo(address) {
  const events = await stateEvents().find(
    { type: 'ipchanged', 'data.newIP': normalizeSocketAddress(address), expireAt: { $gt: new Date() } },
    { projection: MOVE_PROJECTION },
  ).toArray();
  const moves = new Map();
  events.forEach((event) => addMove(moves, event));
  return moves;
}

/**
 * The addresses whose recorded moves lead to `address`, and `address` itself.
 * @param {string} address A socket address.
 * @returns {Promise<string[]>}
 */
async function addressesLeadingTo(address) {
  const collection = stateEvents();
  const found = new Set([address]);
  let frontier = [address];
  for (let hop = 0; hop < MAX_ADDRESS_MOVES_FOLLOWED && frontier.length; hop += 1) {
    // eslint-disable-next-line no-await-in-loop
    const events = await collection.find(
      { type: 'ipchanged', 'data.newIP': { $in: [...new Set(frontier.flatMap((to) => [to, normalizeSocketAddress(to)]))] }, expireAt: { $gt: new Date() } },
      { projection: { _id: 0, ip: 1 } },
    ).toArray();
    frontier = events.map((event) => event.ip).filter((ip) => !found.has(ip));
    frontier.forEach((ip) => found.add(ip));
  }
  return [...found];
}

/**
 * The socket addresses at `ip` that a recorded move leaves.
 * @param {string} ip An IP, or a socket address whose IP is meant.
 * @returns {Promise<string[]>}
 */
async function addressesMovedFromIp(ip) {
  const bare = extractIp(ip);
  if (!bare) return [];
  // Every location and every move is stored under its node's address in ip:port
  // form, so the IP and the colon after it match exactly the addresses at that IP.
  const atIp = new RegExp(`^${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);
  const events = await stateEvents().find(
    { ip: atIp, type: 'ipchanged', expireAt: { $gt: new Date() } },
    { projection: { _id: 0, ip: 1 } },
  ).toArray();
  return [...new Set(events.map((event) => event.ip))];
}

/**
 * Where a node known at `socketAddr` as of `knownAt` answers now. Each move
 * followed must be newer than the address it moves from was known to be good, so
 * a node that moved away and back again ends at the address it holds now.
 * @param {string} socketAddr
 * @param {Map<string, {to: string, at: number}>} moves From addressMovesFrom.
 * @param {number} [knownAt] When `socketAddr` was last known to be the node's (ms).
 * @returns {string} The address, normalised; `socketAddr` when it has not moved.
 */
function followAddressMoves(socketAddr, moves, knownAt = 0) {
  let address = normalizeSocketAddress(socketAddr);
  let since = knownAt;
  for (let hop = 0; hop < MAX_ADDRESS_MOVES_FOLLOWED; hop += 1) {
    const move = moves.get(address);
    if (!move || move.at <= since) break;
    address = move.to;
    since = move.at;
  }
  return address;
}

/**
 * Where a node known at `address` as of `knownAt` answers now.
 * @param {string} address A socket address.
 * @param {number} knownAt When `address` was last known to be the node's (ms).
 * @returns {Promise<string>} Where it moved to, or `address` as given when it has not moved.
 */
async function currentAddressOf(address, knownAt) {
  const to = followAddressMoves(address, await addressMovesFrom([address]), knownAt);
  return to === normalizeSocketAddress(address) ? address : to;
}

/**
 * The full socket address of the node FDM names an app's primary.
 *
 * FDM names it by IP alone. A node runs at most one instance of an app per IP, so
 * the app's location at that IP is the node, and its port is the one to ask it on.
 * A move carries a node's rows to where it is now, so the locations are where their
 * nodes are. With no location at that IP, the IP may be one a node has since moved
 * from, which FDM names until it catches up: the one move away from it that ends at
 * a holder of the app is that node.
 *
 * When neither settles it - locations at the IP at different addresses, or no move
 * or several leading to a holder - the IP comes back as given.
 * @param {string} appName
 * @param {string} fdmIp The primary FDM names.
 * @returns {Promise<string>} A full socket address, or `fdmIp` unresolved.
 */
async function primaryAddressOf(appName, fdmIp) {
  const locations = await appLocation(appName);
  const atIp = new Set(locations
    .filter((location) => ipsMatch(location.ip, fdmIp))
    .map((location) => normalizeSocketAddress(location.ip)));
  if (atIp.size === 1) return [...atIp][0];
  if (atIp.size > 1) return fdmIp;
  const holders = new Set(locations.map((location) => normalizeSocketAddress(location.ip)));
  const moves = await addressMovesFrom(await addressesMovedFromIp(fdmIp));
  const reached = new Set(
    [...moves.keys()]
      .filter((from) => ipsMatch(from, fdmIp))
      .map((from) => followAddressMoves(from, moves))
      .filter((to) => holders.has(to)),
  );
  return reached.size === 1 ? [...reached][0] : fdmIp;
}

/**
 * The listed node whose recorded moves end at `address`, or null: an address it
 * moved on from is no longer the node's. A node moves only itself, so every move
 * followed is one signed by the key the list holds for the node, and each is newer
 * than the one before it.
 * @param {string} address A socket address.
 * @param {Array<{ip: string, pubkey: string}>} nodeList The deterministic list.
 * @returns {Promise<object|null>}
 */
async function listedNodeMovedTo(address, nodeList) {
  const target = normalizeSocketAddress(address);
  const sources = new Set((await addressesLeadingTo(address)).map(normalizeSocketAddress));
  sources.delete(target);
  const candidates = nodeList.filter((node) => sources.has(normalizeSocketAddress(node.ip)));
  // eslint-disable-next-line no-restricted-syntax
  for (const node of candidates) {
    // eslint-disable-next-line no-await-in-loop
    const moves = await addressMovesFrom([node.ip]);
    let current = normalizeSocketAddress(node.ip);
    let since = 0;
    for (let hop = 0; hop < MAX_ADDRESS_MOVES_FOLLOWED; hop += 1) {
      const move = moves.get(current);
      if (!move || move.at <= since || move.signer !== node.pubkey) break;
      current = move.to;
      since = move.at;
    }
    if (current === target) return node;
  }
  return null;
}

/**
 * Where the app with an identity runs: every node announcing its name, except a
 * node running a spec of another app registered under the name. A spec this
 * node has not decided yet still counts, so a node that has just applied an
 * update is counted everywhere at once.
 * @param {string} identity
 * @returns {Promise<Array>} location rows
 */
async function appLocationOf(identity) {
  const app = await appRecords.decisions().appOf(identity);
  if (!app) return [];
  const excludeHashes = await appRecords.decisions().otherAppsHashes(app.name, app.uuid);
  return appsRepository.appLocationFromEvents({ appname: app.name, excludeHashes });
}

/**
 * The explorer's scanned height — the height app expiry is evaluated against.
 * @returns {Promise<number>}
 * @throws {Error} when scanning has not initiated
 */
async function getScannedHeight() {
  const daemonDb = dbHelper.databaseConnection().db(config.get('database.daemon.database'));
  const result = await dbHelper.findOneInDatabase(
    daemonDb,
    scannedHeightCollection,
    { generalScannedHeight: { $gte: 0 } },
    { projection: { _id: 0, generalScannedHeight: 1 } },
  );
  if (!result) throw new Error('Scanning not initiated');
  return serviceHelper.ensureNumber(result.generalScannedHeight);
}

/**
 * Get app installing locations
 * @param {string} appname - Optional app name filter
 * @returns {Promise<Array>} Array of installing locations
 */
async function appInstallingLocation(appname) {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  let query = {};
  if (appname) {
    query = { name: new RegExp(`^${appname}$`, 'i') }; // case insensitive
  }
  const projection = {
    projection: {
      _id: 0,
      name: 1,
      ip: 1,
      replica: 1,
      // The election key: contenders rank on announcedAt ?? broadcastedAt, and
      // broadcastedAt moves on every claim renewal - without announcedAt in this
      // read, a renewing node's election position would silently shift.
      announcedAt: 1,
      broadcastedAt: 1,
      expireAt: 1,
    },
  };
  const results = await dbHelper.findInDatabase(database, globalAppsInstallingLocations, query, projection);
  return results;
}

/**
 * How many nodes are claiming each app, counted in one grouped pass.
 *
 * The spawner needs this for every candidate at once, to decide which apps
 * still need a node before it picks one. Asking per app would be a read per
 * candidate; this is a single scan of a collection that holds only live claims,
 * since they expire on a TTL index.
 *
 * Names are lowercased because an app is addressed case-insensitively
 * everywhere else here, so a caller must not have to know which case the
 * claiming node happened to send.
 *
 * The per-app appInstallingLocation read at claim time stays the authority; this
 * only spares the draw candidates it would have turned away.
 * @returns {Promise<Map<string, number>>} Lowercased app name to claim count.
 */
async function installingCountsByApp() {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  const rows = await dbHelper.aggregateInDatabase(database, globalAppsInstallingLocations, [
    { $group: { _id: { $toLower: '$name' }, count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [row._id, row.count]));
}

/**
 * Get app installing errors locations for a specific app or all apps
 * @param {string} appname - Application name (optional)
 * @returns {Promise<Array>} Array of app installing error locations
 */
async function appInstallingErrorsLocation(appname) {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  let query = {};
  if (appname) {
    query = { name: new RegExp(`^${appname}$`, 'i') }; // case insensitive
  }
  const projection = {
    projection: {
      _id: 0,
      name: 1,
      hash: 1,
      ip: 1,
      error: 1,
      broadcastedAt: 1,
      cachedAt: 1,
      expireAt: 1,
    },
  };
  const results = await dbHelper.findInDatabase(database, globalAppsInstallingErrorsLocations, query, projection);
  return results;
}

/**
 * Get app installing errors locations API endpoint
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getAppsInstallingErrorsLocations(req, res) {
  try {
    const results = await appInstallingErrorsLocation();
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Get a specific app's installing error locations API endpoint
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getAppInstallingErrorsLocation(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    if (!appname) {
      throw new Error('No Flux App name specified');
    }
    const results = await appInstallingErrorsLocation(appname);
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Store an app installing message in the database
 * @param {object} message - App installing message
 * @returns {Promise<boolean>} True if stored successfully, false if message is old/duplicate
 */
async function storeAppInstallingMessage(message) {
  /* message object
  * @param type string
  * @param version number
  * @param broadcastedAt number
  * @param name string
  * @param ip string
  */
  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number'
    || typeof message.broadcastedAt !== 'number' || typeof message.ip !== 'string' || typeof message.name !== 'string') {
    throw new Error('Invalid Flux App Installing message for storing');
  }

  if (message.version !== 1 && message.version !== 2) {
    throw new Error(`Invalid Flux App Installing message for storing version ${message.version} not supported`);
  }

  if (message.version === 2 && typeof message.announcedAt !== 'number') {
    throw new Error('Invalid Flux App Installing message for storing announcedAt required for version 2');
  }

  // Local-writer strictness (this is the node's OWN claim): a malformed replica tag
  // is an emission bug, not something to tolerantly normalize away like peer input.
  if (message.replica !== undefined && typeof message.replica !== 'string') {
    throw new Error('Invalid Flux App Installing message for storing replica must be a string when present');
  }

  // Same row lifetime peers grant the broadcast copy: the node must not forget its
  // own claim before the fleet does.
  const validTill = message.broadcastedAt + INSTALLING_EXPIRY_MS;
  if (validTill < Date.now()) {
    log.warn(`Rejecting old/not valid fluxappinstalling message, message:${JSON.stringify(message)}`);
    // reject old message
    return false;
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.get('database.appsglobal.database'));

  const newAppInstallingMessage = {
    name: message.name,
    ip: message.ip,
    // One claim row per identity: a replica name for named placement, null for
    // loose - null also matches legacy rows stored without the field.
    replica: message.replica ?? null,
    broadcastedAt: new Date(message.broadcastedAt),
    expireAt: new Date(validTill),
  };
  if (message.version === 2) {
    newAppInstallingMessage.announcedAt = new Date(message.announcedAt);
  }

  // indexes over name, hash, ip. Then name + ip and name + ip + broadcastedAt.
  const queryFind = { name: newAppInstallingMessage.name, ip: newAppInstallingMessage.ip, replica: newAppInstallingMessage.replica };
  const projection = { _id: 0 };
  // we already have the exact same data
  const result = await dbHelper.findOneInDatabase(database, globalAppsInstallingLocations, queryFind, projection);
  if (result && result.broadcastedAt && result.broadcastedAt >= newAppInstallingMessage.broadcastedAt) {
    // found a message that was already stored/probably from duplicated message processsed
    return false;
  }

  const queryUpdate = queryFind;
  const update = { $set: newAppInstallingMessage };
  const options = {
    upsert: true,
  };
  await dbHelper.updateOneInDatabase(database, globalAppsInstallingLocations, queryUpdate, update, options);

  // all stored, rebroadcast
  return true;
}

/**
 * Retract this node's own fluxappinstalling record for one identity of an app
 * (delete by the same name+ip+replica key storeAppInstallingMessage upserts on).
 * Used when a spawn attempt that stored the record does not go on to install
 * (deferred, failed, or an early bail): a lingering record would make the next
 * spawn cycle read its own stale "installing" state and self-lock the app.
 * Idempotent - a no-op when absent.
 *
 * @param {string} name - app name
 * @param {string} ip - this node's socket address
 * @param {string|null} [replica] - the identity to retract; null (loose) also
 *   matches legacy rows stored without the field
 * @returns {Promise<void>}
 */
async function removeAppInstallingMessage(name, ip, replica = null) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.get('database.appsglobal.database'));
  await dbHelper.findOneAndDeleteInDatabase(database, globalAppsInstallingLocations, { name, ip, replica }, {});
}

/**
 * Ensure the installing-claims collections (location rows + archived signed
 * broadcasts) carry their indexes: TTL on expireAt, the query indexes, and the
 * per-identity uniqueness of archived announces. Owned here with the rest of
 * the claims row logic; serviceManager calls this during db preparation.
 * @returns {Promise<void>}
 */
async function prepareInstallingClaimsCollections() {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.get('database.appsglobal.database'));

  const broadcasts = database.collection(globalAppsInstallingBroadcasts);
  // TTL migrated from broadcastedAt to the per-document expireAt.
  await broadcasts.dropIndex('broadcastedAt_1').catch(() => {});
  await dbHelper.ensureIndex(broadcasts, { expireAt: 1 }, { expireAfterSeconds: 0 });
  await dbHelper.ensureIndex(broadcasts, { broadcastedAt: 1 });
  // One archived announce per claim identity: a co-located node holds one doc
  // per replica under the same (name, ip); the two-field unique index would
  // reject the sibling's announce.
  await broadcasts.dropIndex('data.name_1_data.ip_1').catch(() => {});
  // With a recovery, because this runs in the awaited stretch of boot: a node
  // upgrading with rows that already violate the key fails the build, and the
  // throw re-runs the whole boot 15 seconds later, forever. dedupeByKey makes
  // the data conform to what the index declares, and the key IS the row's
  // identity here - one announce per (app, node, replica).
  await dbHelper.ensureIndex(
    broadcasts,
    { 'data.name': 1, 'data.ip': 1, 'data.replica': 1 },
    { unique: true },
    dbHelper.dedupeByKey,
  );

  const locations = database.collection(globalAppsInstallingLocations);
  await locations.dropIndex('broadcastedAt_1').catch(() => {});
  await dbHelper.ensureIndex(locations, { expireAt: 1 }, { expireAfterSeconds: 0 });
  await dbHelper.ensureIndex(locations, { name: 1 }, { name: 'query for getting flux app install location based on specs name' });
  await dbHelper.ensureIndex(locations, { name: 1, ip: 1 }, { name: 'query for getting flux app install location based on specs name and node ip' });
  log.info('Installing-claims collections prepared');
}

/**
 * `/apps/registrationinformation` served the whole fluxapps config block.
 * `/apps/deploymentinformation` is the maintained answer to the same question -
 * it reports the prices, port range, instance bounds and banned ports a caller
 * needs, computed at the current height rather than read raw out of config.
 *
 * @param {import('express').Request} _req
 * @param {import('express').Response} res
 */
function registrationInformation(_req, res) {
  const message = 'Registration information has moved. Use /apps/deploymentinformation, '
    + 'which reports the same limits and prices resolved at the current block height.';
  return res.json(messageHelper.createErrorMessage(message, 'Gone', 410));
}

/**
 * `/apps/updatetolatestspecs` upgraded a stored spec through a hand-written
 * v1-to-v8 converter and handed it back for the owner to sign.
 * `/apps/appconvert` does that job through the spec library, and reports the
 * regions it could not spell rather than silently widening a pin the owner is
 * still paying for.
 *
 * @param {import('express').Request} _req
 * @param {import('express').Response} res
 */
function updateApplicationSpecificationAPI(_req, res) {
  const message = 'Updating to the latest specification has moved. Use '
    + '/apps/appconvert/{appname}, which converts a v1-v8 specification to v9 for '
    + 'the owner to sign.';
  return res.json(messageHelper.createErrorMessage(message, 'Gone', 410));
}

/**
 * Get all app locations via API
 * @param {object} _req - Request object (unused)
 * @param {import('express').Response} res
 */
async function getAppsLocations(_req, res) {
  try {
    const results = await appLocation();
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Get specific app location via API
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getAppsLocation(req, res) {
  try {
    let { appname } = req?.params || {};
    appname = appname || req?.query?.appname;
    if (!appname) {
      throw new Error('No Flux App name specified');
    }
    const results = await appLocation(appname);
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Get specific app installing location via API
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getAppInstallingLocation(req, res) {
  try {
    let { appname } = req?.params || {};
    appname = appname || req?.query?.appname;
    if (!appname) {
      throw new Error('No Flux App name specified');
    }
    const results = await appInstallingLocation(appname);
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * The viewer credential a request carries: the viewer's ephemeral X25519 key and
 * the app owner's signature over it, with the signed timestamp.
 *
 * @param {object} req
 * @returns {{ recipientPubkeyBase64?: string, viewerSignature?: string, viewerTimestamp?: string }}
 */
function viewerCredential(req) {
  return {
    recipientPubkeyBase64: req.headers['flux-transport-pubkey'],
    viewerSignature: req.headers['flux-transport-pubkey-signature'],
    viewerTimestamp: req.headers['flux-transport-pubkey-timestamp'],
  };
}

/**
 * The key a node may seal an app's cleartext to: the viewer's ephemeral key, as
 * the app's owner signed it. The owner's session says who is asking; only the
 * owner's signature over the key says where the answer may go, so a key on the
 * request that the owner did not sign is refused.
 *
 * @param {string} appName
 * @param {string} owner - the app's registered owner
 * @param {{ recipientPubkeyBase64: string, viewerSignature?: string, viewerTimestamp?: string }} credential
 * @returns {Promise<object>} an OwnerAuthorizedViewerKey
 * @throws {Error} when the owner's signature over the key does not verify inside the window
 */
async function authorizedViewer(appName, owner, { recipientPubkeyBase64, viewerSignature, viewerTimestamp }) {
  const { authorizeViewerKey, verifySignature, VIEWER_KEY_MAX_AGE_MS } = await getSpec();
  const recipient = await authorizeViewerKey({
    appName,
    owner,
    publicKey: new Uint8Array(Buffer.from(String(recipientPubkeyBase64), 'base64')),
    timestamp: Number(viewerTimestamp),
    signature: viewerSignature,
    maxAgeMs: VIEWER_KEY_MAX_AGE_MS,
  }, verifySignature);
  if (!recipient) {
    throw new Error('The viewer key is not signed by the application owner: send flux-transport-pubkey-signature and flux-transport-pubkey-timestamp');
  }
  return recipient;
}

/**
 * Resolve an application's stored spec for a caller.
 *
 * A cleartext app, or a request with no view credential, returns the registered
 * record: the stored spec and the chain facts of the message that registered it. An encrypted app is decrypted node-side through its
 * own storage provider (polymorphic across versions) and re-protected toward
 * the caller over the channel the client asked for — not by spec version:
 *   - flux-transport-pubkey -> v9 transport layer: HPKE-seal the canonical
 *     cleartext toward the caller's ephemeral pubkey, directly through the
 *     transport provider. Never seal() here — that is the storage layer.
 *   - enterprise-key        -> v8's single shared encryption (RSA-wrapped AES)
 *     reapplied toward the caller. Isolated; removed when v8 is retired.
 *
 * @param {string} appname
 * @param {{ recipientPubkeyBase64?: string, viewerSignature?: string, viewerTimestamp?: string,
 *   enterpriseKey?: string }} [opts] - the viewer key, with the owner's signature over it
 *   (see authorizedViewer), or the legacy v8 credential
 * @returns {Promise<object>} the registered record, a v9 sealed view
 *   ({ encrypted, appName, timestamp, transportEncrypted }), or the registered
 *   record with its v8 spec resealed toward the caller
 */
async function getApplicationSpecification(appname, opts = {}) {
  const { recipientPubkeyBase64, enterpriseKey } = opts;

  const registered = await appRecords.registry().byName(appname);
  if (!registered) {
    throw new Error(`Application: ${appname} not found`);
  }

  // The registered record: the spec with the chain facts of the message that
  // registered it (hash, height, and a v9 term's registeredAt).
  if ((!recipientPubkeyBase64 && !enterpriseKey) || !registered.isEncrypted) {
    return registered.serialize();
  }

  // A v9 owner always presents flux-transport-pubkey; reject a v9 app on the
  // legacy enterprise-key channel before doing any crypto work.
  if (!recipientPubkeyBase64 && registered.version >= 9) {
    throw new Error('A version 9 application must be viewed via the flux-transport-pubkey channel.');
  }
  const recipient = recipientPubkeyBase64
    ? await authorizedViewer(registered.name, registered.owner, opts)
    : null;

  // Storage decrypt is polymorphic — the spec's own provider matches its version.
  const backendProvider = await registered.spec.createProvider();
  const decrypted = await registered.spec.decrypt(backendProvider);

  if (recipient) {
    // v9 transport layer: the canonical cleartext sealed toward the viewer key
    // the owner signed, so the owner's frontend gets the full form to re-sign.
    const timestamp = Date.now();
    const provider = await transportCryptoProvider.create(decrypted.name, decrypted.owner);
    const envelope = await decrypted.sealForView({ provider, recipient, timestamp });
    return {
      encrypted: true, appName: decrypted.name, timestamp, transportEncrypted: envelope.toJSON(),
    };
  }

  // Legacy v8 channel: v8's single shared encryption form, reapplied toward the
  // caller. Removed when v8 is retired.
  const transportProvider = await legacyTransportProvider.create(
    registered.name, registered.owner, enterpriseKey,
  );
  const resealed = await decrypted.seal(transportProvider);
  return { ...registered.serialize(), ...resealed.serialize() };
}

async function getApplicationSpecificationAPI(req, res) {
  try {
    const syncStatus = daemonStatus.daemonSyncState();
    if (!syncStatus.synced) {
      throw new Error('Daemon not yet synced.');
    }

    let { appname, decrypt } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Application Name specified');
    }

    decrypt = req.query.decrypt || decrypt;

    let viewOpts = {};
    if (decrypt) {
      // Channel negotiated by which credential the client presents:
      // flux-transport-pubkey -> v9 HPKE view; enterprise-key -> legacy v8.
      const viewer = viewerCredential(req);
      const enterpriseKey = req.headers['enterprise-key'];
      if (!viewer.recipientPubkeyBase64 && !enterpriseKey) {
        throw new Error('Header flux-transport-pubkey or enterprise-key is mandatory to view an encrypted application.');
      }

      const mainAppName = appname.split('_')[1] || appname;
      // Decrypting a spec is the owner's alone. A partly-redacted one would be
      // neither usable nor safe, and everything left in it is still theirs; the
      // flux team decrypts out of band, as a deliberate act by a named person.
      const authorized = await verificationHelper.verifyPrivilege(
        Privilege.APP_OWNER,
        authOf(req),
        { appName: mainAppName },
      );

      if (authorized !== true) {
        res.json(messageHelper.errUnauthorizedMessage());
        return null;
      }

      viewOpts = { ...viewer, enterpriseKey };
    }

    const spec = await getApplicationSpecification(appname, viewOpts);
    res.json(messageHelper.createDataMessage(spec));
  } catch (error) {
    log.error(error);

    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );

    res.json(errorResponse);
  }

  return null;
}

/**
 * Upgrade an existing on-chain v1-v8 app spec to a v9 draft for its owner.
 *
 * An encrypted app is decrypted node-side first, and its draft stays private.
 * So does a draft whose Flux Storage references were inlined: those values were
 * kept off chain because they are secret. A private draft leaves sealed toward
 * the viewer key the owner signed, its warnings and errors inside the seal. The
 * owner completes the draft, signs it, and submits it as a v9 update (priced as
 * a free version-only upgrade).
 *
 * @param {string} appname
 * @param {{ recipientPubkeyBase64?: string, viewerSignature?: string, viewerTimestamp?: string }} opts
 *   - the viewer key, with the owner's signature over it (see authorizedViewer);
 *   required when the draft is private
 * @returns {Promise<object>} cleartext { encrypted: false, spec, complete, errors, warnings },
 *   or sealed { encrypted: true, appName, timestamp, transportEncrypted, complete }, whose
 *   envelope opens to { spec, warnings, errors }. complete:false means errors lists what
 *   the owner must fill before the draft can be signed.
 */
async function convertApplicationSpecification(appname, opts = {}) {
  const { recipientPubkeyBase64 } = opts;

  const registered = await appRecords.registry().byName(appname);
  if (!registered) {
    throw new Error(`Application: ${appname} not found`);
  }
  if (registered.version >= 9) {
    throw new Error(`Application ${appname} is already on spec version 9`);
  }

  // The node can decrypt a stored enterprise spec via its own provider.
  const spec = registered.isEncrypted
    ? await registered.spec.decrypt(await registered.spec.createProvider())
    : registered.spec;

  const draft = await spec.upgradeDraft({
    confirmationHeight: registered.height,
    resolveStorageRef: (link) => obtainPayloadFromStorage(link, registered.name),
  });

  if (!draft.isEncrypted) {
    return {
      encrypted: false, spec: draft.document, complete: draft.complete, errors: draft.errors, warnings: draft.warnings,
    };
  }

  if (!recipientPubkeyBase64) {
    throw new Error('Header flux-transport-pubkey is mandatory to convert an encrypted application.');
  }
  const recipient = await authorizedViewer(draft.name, draft.owner, opts);
  const timestamp = Date.now();
  const provider = await transportCryptoProvider.create(draft.name, draft.owner);
  const envelope = await draft.sealForView({ provider, recipient, timestamp });
  return {
    encrypted: true, appName: draft.name, timestamp, transportEncrypted: envelope.toJSON(), complete: draft.complete,
  };
}

/**
 * API endpoint: convert an existing app's spec to v9 for owner review.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function appConvertApi(req, res) {
  try {
    const syncStatus = daemonStatus.daemonSyncState();
    if (!syncStatus.synced) {
      throw new Error('Daemon not yet synced.');
    }

    let { appname } = req.params;
    appname = appname || req.query.appname;
    if (!appname) {
      throw new Error('No Application Name specified');
    }

    // The owner alone, as for the decrypt path in getApplicationSpecificationAPI.
    // This upgrades the stored spec and hands it back whole - a decrypted
    // enterprise spec, environmentParameters and repoauth included, or inlined
    // storage-ref values - which is the spec its owner is about to re-sign, and
    // nobody else's business. The flux team decrypts out of band instead, which
    // keeps a decryption a deliberate act by a named person rather than a side
    // effect of opening a page.
    const mainAppName = appname.split('_')[1] || appname;
    const authorized = await verificationHelper.verifyPrivilege(
      Privilege.APP_OWNER,
      authOf(req),
      { appName: mainAppName },
    );
    if (authorized !== true) {
      res.json(messageHelper.errUnauthorizedMessage());
      return null;
    }

    const result = await convertApplicationSpecification(appname, viewerCredential(req));
    res.json(messageHelper.createDataMessage(result));
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }

  return null;
}

/**
 * The component names of an app, and their election mode, for the flux team.
 *
 * Two different claims, which is why they are two fields:
 *
 * `resources` is public information that happens to be sealed on a v8 app. v9
 * keeps the totals OUTSIDE the encrypted envelope on purpose — a node has to
 * judge whether it can host an app without being able to read it — and binds
 * them into the AAD so a relayer cannot understate them. Returning them here is
 * that same decision, extended to the versions that have not shipped it.
 *
 * `components` is not. v9 seals the component list and publishes only a count,
 * so handing over the names is a deliberate exception rather than a claim they
 * are harmless: the container tools address a component as `<component>_<app>`,
 * so logs, terminal, monitoring and file changes cannot function without them.
 * The exception is granted to an authenticated flux team caller, on a node that
 * can read the plaintext, and to nobody else.
 *
 * Both answers are asked of the spec CLASS rather than read off the stored
 * document. A v9 document carries no `compose`, no `containerData` and no
 * `ram`/`hdd`, so a reader written to the v8 spelling does not fail on one — it
 * answers `masterSlave: false` for every component of every v9 app and sums
 * nothing, which is the shape of defect `28023e1fc` fixed in placement.
 *
 * `resources` is `resourceTotals()`, which is the spec library's one shape for
 * "how big is this app" and is what a sealed v9 container publishes in the
 * clear. It is deliberately NOT development's `{cpu, ram, hdd}`: those names do
 * not say their units, which the spec library refuses for this exact sum, and
 * the triple omits the container root filesystem and swap — so it understates
 * what the node must actually reserve.
 *
 * Withheld either way: environment parameters, repository credentials, secrets,
 * commands, image tags, ports and domains. Nothing is stripped to achieve that
 * — the response is BUILT from the two fields above, so a field added to a spec
 * in future is withheld by default rather than by being remembered here.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getApplicationComponentNamesAPI(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Application Name specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    // fluxteam, not appownerorfluxteam: an owner reads the specification itself
    // and has no use for this, and the node operator is not a party to a
    // customer's app at all.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    if (!authorized) {
      return res.json(messageHelper.errUnauthorizedMessage());
    }

    const registered = await appRecords.registry().byName(mainAppName);
    if (!registered) {
      throw new Error(`Application: ${mainAppName} not found`);
    }

    let { spec } = registered;
    if (registered.isEncrypted) {
      // Node-side, with the node's own key. A node that cannot read the spec
      // cannot name its components, and says so rather than answering an empty
      // list that reads as "this app has none".
      const provider = await spec.createProvider();
      spec = await spec.decrypt(provider);
    }

    const response = messageHelper.createDataMessage({
      components: Object.values(spec.components || {}).map((component) => ({
        name: component.name,
        // The classifier the election itself uses, asked of the component. A
        // sync flag counts only on the primary mount, so this agrees with what
        // decides the component's fate rather than with anywhere the letters
        // happen to appear.
        masterSlave: component.hasActiveStandbySyncthing(),
      })),
      resources: spec.resourceTotals(),
    });

    return res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Get application owner via API
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getApplicationOwnerAPI(req, res) {
  try {
    let { appname } = req?.params || {};
    appname = appname || req?.query?.appname;
    if (!appname) {
      throw new Error('No Application Name specified');
    }
    const owner = await appsRepository.getApplicationOwner(appname);
    if (!owner) {
      throw new Error('Application not found');
    }
    const ownerResponse = messageHelper.createDataMessage(owner);
    res.json(ownerResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}


/**
 * Get global apps specifications via API
 * @param {import('express').Request} req - Request object with optional params/query for hash, owner, appname
 * @param {import('express').Response} res
 */
async function getGlobalAppsSpecifications(req, res) {
  try {
    const hash = req.params.hash || req.query.hash || undefined;
    const owner = req.params.owner || req.query.owner || undefined;
    const name = req.params.appname || req.query.appname || undefined;
    const apps = await appRecords.registry().find({ hash, owner, name });
    const results = apps.map((app) => app.serialize());
    const resultsResponse = messageHelper.createDataMessage(results);
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

/**
 * Every registered app and every app this node hosts, each as its registered
 * record: a hosted instance's own fields stay on the node.
 * @returns {Promise<object[]>}
 */
async function availableApps() {
  const globalApps = await appRecords.registry().all();
  const localApps = await appRecords.hostedInstances().apps();
  return [...globalApps, ...localApps.map((app) => app.record)].map((app) => app.serialize());
}

/**
 * GET /apps/availableapps
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function availableAppsAPI(req, res) {
  try {
    res.json(messageHelper.createDataMessage(await availableApps()));
  } catch (error) {
    log.error(error);
    res.json(messageHelper.createErrorMessage(error.message || error, error.name, error.code));
  }
}

/**
 * Check for registration name conflicts
 * @param {object} appSpecFormatted - Application specifications
 * @param {string} hash - Application hash
 * @returns {Promise<boolean>} True if no conflicts found
 */
async function checkApplicationRegistrationNameConflicts(appSpecFormatted, hash) {
  const existingApp = await appRecords.registry().byName(appSpecFormatted.name);

  if (existingApp) {
    if (hash) {
      const result = await appRecords.messages().payment(hash);
      if (!result) {
        throw new Error(`Flux App ${appSpecFormatted.name} already registered. Flux App has to be registered under different name. Hash not found in collection.`);
      }
      if (existingApp.height <= result.height) {
        log.debug(existingApp.serialize());
        log.debug(result);

        if (existingApp.expiresAtHeight >= result.height) {
          throw new Error(`Flux App ${appSpecFormatted.name} already registered. Flux App has to be registered under different name. Hash is not older than our current app.`);
        } else {
          log.warn(`Flux App ${appSpecFormatted.name} active specifications are outdated. Will be cleaned on next expiration`);
        }
      } else {
        throw new Error(`Flux App ${appSpecFormatted.name} already registered. Flux App has to be registered under different name. Hash is older than our current app.`);
      }
    } else {
      throw new Error(`Flux App ${appSpecFormatted.name} already registered. Flux App has to be registered under different name.`);
    }
  }

  if (existingApp || await appRecords.hostedInstances().byName(appSpecFormatted.name)) {
    throw new Error(`Flux App ${appSpecFormatted.name} already assigned to local application. Flux App has to be registered under different name.`);
  }
  return true;
}

/**
 * Get all apps information (both global and local)
 * @returns {Promise<Array>} Array of all app information
 */
async function getAllAppsInformation() {
  try {
    const allApps = await availableApps();
    return allApps;
  } catch (error) {
    log.error(`Error getting all apps information: ${error.message}`);
    return [];
  }
}

/**
 * Get running apps information
 * @returns {Promise<Array>} Array of running apps
 */
async function getRunningApps() {
  try {
    return await appsRepository.appLocationFromEvents();
  } catch (error) {
    log.error(`Error getting running apps: ${error.message}`);
    return [];
  }
}

/**
 * Every app running on one machine, whatever apiport its nodes use — the port
 * conflict question, which is per-host rather than per-node.
 * @param {string} ip bare IP address, no port
 * @returns {Promise<Array>} apps running on that host
 */
async function getRunningAppIpList(ip) {
  return appsRepository.appLocationFromEvents({ host: ip });
}


/**
 * DEPRECATED — no-op. Only accessible by admins and Flux team members.
 *
 * This rebuilt the materialized appsLocations collection, which no longer exists:
 * the running set is derived from the app state event log on read, so it is always
 * current and there is nothing to reindex. The route and its response envelope are
 * kept so existing operator tooling neither breaks nor has to special-case a
 * version, and the privilege check still applies.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function reindexGlobalAppsLocationAPI(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    if (authorized === true) {
      res.json(messageHelper.createSuccessMessage('Deprecated: app locations are derived from the app state event log, there is nothing to reindex'));
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    res.json(errorResponse);
  }
}

async function countAppInstallingErrors(hash) {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  return dbHelper.countInDatabase(database, globalAppsInstallingErrorsLocations, { hash });
}

module.exports = {
  getScannedHeight,
  storeGlobalSpec,
  setOnSpecStored,
  signedHoldersOf,
  getAppHashes,
  getAppHashesAPI,
  appLocation,
  appsListedAt,
  getRegistryStatus,
  addressMovesFrom,
  addressMovesTo,
  currentAddressOf,
  listedNodeMovedTo,
  primaryAddressOf,
  appLocationOf,
  appInstallingLocation,
  installingCountsByApp,
  appInstallingErrorsLocation,
  storeAppInstallingMessage,
  removeAppInstallingMessage,
  prepareInstallingClaimsCollections,
  registrationInformation,
  updateApplicationSpecificationAPI,
  getAppsLocations,
  getAppsLocation,
  getAppInstallingLocation,
  getAppInstallingErrorsLocation,
  getAppsInstallingErrorsLocations,
  getApplicationSpecificationAPI,
  convertApplicationSpecification,
  appConvertApi,
  getApplicationComponentNamesAPI,
  getApplicationOwnerAPI,
  getGlobalAppsSpecifications,
  availableApps,
  availableAppsAPI,
  checkApplicationRegistrationNameConflicts,
  getAllAppsInformation,
  getRunningApps,
  getRunningAppIpList,
  reindexGlobalAppsLocationAPI,
  countAppInstallingErrors,
};
