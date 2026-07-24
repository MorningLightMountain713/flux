const config = require('config');
const dbHelper = require('../dbHelper');
const log = require('../../lib/log');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const benchmarkService = require('../benchmarkService');
const appsRepository = require('../appDatabase/appsRepository');
const appEventVerifier = require('./appEventVerifier');
const registryManager = require('../appDatabase/registryManager');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const { getSpec, validateGossipSpec } = require('../utils/specLibs');
const { getPreviousState } = require('../appDatabase/appSpecHistory');
const globalState = require('../utils/globalState');
const { wellFormed } = require('../utils/broadcastShape');
const { envelopeOf } = require('../utils/fluxBroadcastHelper');
const fluxEventBus = require('../utils/fluxEventBus');
const fluxnodeAddressRecord = require('../fluxnodeAddressRecord');
const networkStateService = require('../networkStateService');
const {
  globalAppsMessages,
  globalAppsTempMessages,
  globalAppsLocations,
  globalAppsInstallingLocations,
  globalAppsInstallingBroadcasts: appsInstallingBroadcasts,
  globalAppsInstallingErrorsLocations,
  globalAppsInstallingErrorsBroadcasts,
  globalAppStateEvents,
  appsHashesCollection,
  ADDRESS_MOVE_GRACE_BLOCKS,
  ADDRESS_MOVE_WAIT_MS,
} = require('../utils/appConstants');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('../utils/appSyncEvents');
const { addressMoveEvents, EVENTS: ADDRESS_MOVE_EVENTS } = require('../utils/addressMoveEvents');

const {
  GOSSIP_VALIDITY_MS,
  RUNNING_EXPIRY_MS,
  INSTALLING_EXPIRY_MS,
  INSTALLING_ERRORS_EXPIRY_MS,
  EVICTED_EXPIRY_MS,
  SIGTERM_EXPIRY_MS,
  INSTALL_ERROR_MAX_LENGTH,
} = require('../utils/appConstants');

/**
 * Whether an install error's text is longer than a node tells the network.
 * @param {object} data A fluxappinstallingerror message.
 * @returns {boolean}
 */
const installErrorTooLong = (data) => typeof data.error === 'string' && data.error.length > INSTALL_ERROR_MAX_LENGTH;

// Cap on how many location operations are handed to one bulk write. The driver
// encodes the whole batch before sending it, and that encoding is what a large
// sync response leaves behind in memory.
const LOCATION_OPS_PER_WRITE = 500;

const APP_STATE_EVENT_TYPES = Object.freeze({
  APPRUNNING: 'apprunning',
  SIGTERM: 'sigterm',
  APPREMOVED: 'appremoved',
  EVICTED: 'evicted',
  IPCHANGED: 'ipchanged',
});

/**
 * A value a message carries, as an update pipeline takes it.
 * @param {*} value
 * @returns {{$literal: *}}
 */
function asData(value) {
  return { $literal: value };
}

/**
 * The expression for a field of a row a report writes: the report's value when it
 * is newer than the row, otherwise the row's, or the report's when the row has none.
 * @param {object} isNewer Expression: the report is newer than the row.
 * @param {string} field
 * @param {*} value The report's value.
 * @returns {object} Aggregation expression.
 */
function newerOrHeld(isNewer, field, value) {
  return { $cond: [isNewer, asData(value), { $ifNull: [`$${field}`, asData(value)] }] };
}

function buildConditionalUpsert(broadcastedAt, conditionalFields, options = {}) {
  const alwaysSetFields = options.alwaysSetFields ?? {};
  const incomingDate = new Date(broadcastedAt);
  const isNewer = { $gt: [incomingDate, { $ifNull: ['$broadcastedAt', new Date(0)] }] };
  const set = Object.fromEntries(
    Object.entries(conditionalFields).map(([k, v]) => [k, newerOrHeld(isNewer, k, v)]),
  );
  Object.assign(set, alwaysSetFields);
  return [{ $set: set }];
}

/**
 * Store temporary app message
 * @param {object} message - Message to store
 * @param {object} [options] - Options
 * @param {boolean} [options.furtherVerification=true] - Whether further verification is needed
 * @param {object} [options.frame] - The frame the message arrived in, when it arrived alone
 * @param {boolean} [options.authenticated] - Whether it arrived over an authenticated Arcane
 *   link; on an Arcane node an unpaid message is taken only when it did
 * @param {function(): Promise<boolean>} [options.beforeWrite] - Called once every check has
 *   passed, before the write; the message is written only when it answers true
 * @param {object} [options.admitted] - The admission an unpaid message was taken with as it
 *   arrived (tempMessageHold), used in place of admitting it here
 * @param {function(string): void} [options.onRefusal] - Told why a message that is not
 *   stored was refused by admission, or is queued behind its registration
 * @returns {Promise<boolean|Error>} Whether message should be rebroadcast or Error if invalid
 */
async function storeAppTemporaryMessage(message, options = {}) {
  const furtherVerification = options.furtherVerification ?? true;

  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number' || typeof message.signature !== 'string' || typeof message.timestamp !== 'number' || typeof message.hash !== 'string') {
    return new Error('Invalid Flux App message for storing');
  }
  if (typeof message.appSpecifications !== 'object') {
    return new Error('Invalid Flux App message for storing');
  }

  let appEvent;
  try {
    appEvent = await appEventVerifier.deserializeTempMessage(message);
  } catch (err) {
    return new Error(`Invalid Flux App message: ${err.message}`);
  }

  const appMessage = await appsRepository.getPermanentMessage(appEvent.hash);
  if (appMessage) {
    return false;
  }
  const tempMessage = await appsRepository.getTempMessage(appEvent.hash);
  if (tempMessage && typeof tempMessage === 'object' && !Array.isArray(tempMessage)) {
    return false;
  }

  let isAppRequested = false;
  const db = dbHelper.databaseConnection();
  const query = { hash: appEvent.hash };
  const projection = {
    projection: {
      _id: 0,
      message: 1,
      height: 1,
      txid: 1,
      value: 1,
      blockTime: 1,
    },
  };
  const database = db.db(config.database.daemon.database);
  const result = await dbHelper.findOneInDatabase(database, appsHashesCollection, query, projection);
  const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
  const daemonHeight = syncStatus.data.height;
  let block = daemonHeight;
  if (result && !result.message) {
    isAppRequested = true;
    block = result.height;
    appSyncEvents.emit(SYNC_EVENTS.HASH_RESPONSE_RECEIVED, appEvent.hash);
  }

  if (furtherVerification) {
    // A v9 encrypted spec must carry a valid arcane attestation (an Arcane
    // node's signed receipt that a genuine secure backend validated it), verified locally
    // against the hardcoded network key so non-Arcane nodes reject too. Drop
    // (do not relay) on a missing/invalid attestation.
    //
    // v9 only. v8 encrypted apps are intentionally never gated: they predate
    // attestation and aren't born attested, so rejecting would partition legacy
    // apps off the network — v8 stays accepted as-is, being phased out.
    if (appEvent.requiresArcaneAttestation() && !appEventVerifier.verifyAttestation(appEvent)) {
      return new Error('Invalid or missing arcane attestation on encrypted Flux App message');
    }

    let validationBlob;
    if (appEvent.isEncrypted) {
      if (await benchmarkService.isSystemSecure()) {
        const provider = await appEvent.spec.createProvider();
        const decrypted = await appEvent.spec.decrypt(provider);
        validationBlob = decrypted.spec.serialize();
      }
    } else {
      validationBlob = message.appSpecifications;
    }

    if (validationBlob) {
      await validateGossipSpec(validationBlob, { height: block });
    }

    let previousState = null;
    if (!appEvent.isRegistration) {
      previousState = await getPreviousState(appEvent.spec, appEvent.timestamp);
      if (!previousState) {
        log.info(`Queueing update for ${appEvent.spec.name} - registration not yet stored`);
        globalState.queuePendingUpdate(appEvent.spec.name, message, block);
        return false;
      }
    }

    if (validationBlob) {
      if (appEvent.isRegistration) {
        await registryManager.checkApplicationRegistrationNameConflicts(appEvent.spec, appEvent.hash);
      } else if (previousState) {
        const { UpdatePolicy } = await getSpec();
        UpdatePolicy.assertCompatible(previousState.spec, appEvent.spec);
      }
    }

    await appEventVerifier.authorizeWithReplayFallback({
      appEvent,
      previousState,
      daemonHeight: block,
      isReplay: isAppRequested,
    });
  }

  const receivedAt = Date.now();
  const validTill = receivedAt + (60 * 60 * 1000);

  const serialized = appEvent.serialize();
  const value = {
    type: serialized.type,
    version: serialized.version,
    appSpecifications: serialized.appSpecifications,
    hash: serialized.hash,
    timestamp: serialized.timestamp,
    signature: serialized.signature,
    receivedAt: new Date(receivedAt),
    expireAt: new Date(validTill),
    arcaneAttestation: serialized.arcaneAttestation,
  };
  if (serialized.contentHash !== undefined) {
    value.contentHash = serialized.contentHash;
    value.extend = serialized.extend;
  }

  const appsDatabase = db.db(config.database.appsglobal.database);
  await dbHelper.insertOneToDatabase(appsDatabase, globalAppsTempMessages, value).catch((error) => {
    log.error(error);
    throw error;
  });
  if (isAppRequested) {
    const promotion = (result && result.txid && result.height)
      ? {
        hash: appEvent.hash, txid: result.txid, height: result.height, value: result.value, blockTime: result.blockTime ?? null,
      }
      : null;
    return { rebroadcast: false, promotion };
  }
  return { rebroadcast: true };
}

/**
 * Store permanent app message
 * @param {object} message - Message to store
 * @returns {Promise<boolean>} Whether message was stored successfully
 */
async function storeAppPermanentMessage(message) {
  /* message object
  * @param type string
  * @param version number
  * @param appSpecifications object
  * @param hash string
  * @param timestamp number
  * @param signature string
  * @param txid string
  * @param height number
  * @param valueSat number
  */
  if (!message || !message.appSpecifications || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number' || typeof message.appSpecifications !== 'object' || typeof message.signature !== 'string'
    || typeof message.timestamp !== 'number' || typeof message.hash !== 'string' || typeof message.txid !== 'string' || typeof message.height !== 'number' || typeof message.valueSat !== 'number') {
    throw new Error('Invalid Flux App message for storing');
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await dbHelper.insertOneToDatabase(database, globalAppsMessages, message).catch((error) => {
    log.error(error);
    throw error;
  });
  return true;
}

/**
 * The runningSince a location write sets. A report written at the address its
 * node moved to meets the row the move carried there, which is the same
 * instance: the earlier of the two is kept, as storeIPChangedMessage keeps it.
 * @param {object} isNewer Expression: the report is newer than the row.
 * @param {Date} runningSince The report's.
 * @param {boolean} moved Whether the report was made at an address its node has since left.
 * @returns {object} Aggregation expression.
 */
function runningSinceOf(isNewer, runningSince, moved) {
  if (moved) return { $min: [{ $ifNull: ['$runningSince', runningSince] }, runningSince] };
  return { $cond: [isNewer, runningSince, { $ifNull: ['$runningSince', runningSince] }] };
}

/**
 * Release the installing claims an apprunning announcement supersedes.
 *
 * A node announcing an app as running has finished installing it, so the seat it
 * reserved while installing is spent — both the claim row and its archived announce,
 * or message sync would hand the seat back. A v2 announcement carrying no apps says
 * the node holds nothing at all, and releases everything it had.
 *
 * A version 2 message is taken entry by entry: an entry without a string name and
 * hash is refused and logged, and releases nothing. A message whose every entry is
 * refused releases nothing, and is never read as the empty announcement.
 *
 * Stores nothing: the announcement itself is recorded by storeAppStateEvent, which
 * owns whether it is news and therefore whether it travels further.
 *
 * @param {object} message - the apprunning message
 * @returns {Promise<Error|{released: number}>} Error when the message is malformed
 */
async function releaseInstallingClaims(message) {
  /* message object
  * @param type string
  * @param version number
  * @param hash string
  * @param broadcastedAt number
  * @param name string
  * @param ip string
  * @param osUptime number (optional)
  * @param staticIp string (optional)
  * @param runningSince number (optional)
  * @param apps array (for version 2)
  */
  const appsMessages = [];
  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number'
    || typeof message.broadcastedAt !== 'number' || typeof message.ip !== 'string') {
    return new Error('Invalid Flux App Running message for storing');
  }

  if (message.version !== 1 && message.version !== 2) {
    return new Error(`Invalid Flux App Running message for storing version ${message.version} not supported`);
  }

  if (message.version === 1) {
    if (typeof message.hash !== 'string' || typeof message.name !== 'string') {
      return new Error('Invalid Flux App Running message for storing');
    }
    const app = {
      name: message.name,
      hash: message.hash,
    };
    appsMessages.push(app);
  }

  if (message.version === 2) {
    if (!message.apps || !Array.isArray(message.apps)) {
      return new Error('Invalid Flux App Running message for storing');
    }
    if (message.apps.length > config.fluxapps.maxAppsPerNode) {
      return new Error('Invalid Flux App Running message: apps array exceeds maxAppsPerNode');
    }
    // a message not exactly its format is refused whole (broadcastShape)
    if (!wellFormed(message)) return new Error('Invalid Flux App Running message for storing');
    appsMessages.push(...message.apps);
  }

  if (message.broadcastedAt + GOSSIP_VALIDITY_MS < Date.now()) {
    log.warn(`Rejecting old/not valid Fluxapprunning message, message:${JSON.stringify(message)}`);
    return { released: 0 };
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  // A v2 announcement with no apps says the node holds nothing: every seat it
  // reserved is released, not just the ones it named.
  if (message.version === 2 && appsMessages.length === 0) {
    await dbHelper.removeDocumentsFromCollection(database, globalAppsInstallingLocations, { ip: message.ip });
    await dbHelper.removeDocumentsFromCollection(database, appsInstallingBroadcasts, { 'data.ip': message.ip });
    return { released: 0 };
  }

  for (const app of appsMessages) {
    // A replica-tagged entry releases exactly its own claim (location row AND
    // archived announce - a sibling still mid-install must keep both, or message
    // sync would strip its seat); untagged releases every claim for the
    // (name, ip) - the v1 whole-app semantics.
    const tagged = typeof app.replica === 'string';
    const queryFind = tagged
      ? { name: app.name, ip: message.ip, replica: app.replica }
      : { name: app.name, ip: message.ip };
    const broadcastQuery = tagged
      ? { 'data.name': app.name, 'data.ip': message.ip, 'data.replica': app.replica }
      : { 'data.name': app.name, 'data.ip': message.ip };
    // eslint-disable-next-line no-await-in-loop
    await dbHelper.removeDocumentsFromCollection(database, globalAppsInstallingLocations, queryFind);
    // eslint-disable-next-line no-await-in-loop
    await dbHelper.removeDocumentsFromCollection(database, appsInstallingBroadcasts, broadcastQuery);
  }

  return { released: appsMessages.length };
}

/**
 * Store app installing message, or apply a version 2 withdrawal of one.
 *
 * A node claims an app before it knows whether it is needed - the claim is what
 * lets every contender see the contention - so losing that race is ordinary and
 * has to be retractable. Version 2 carries that retraction - `withdrawn: true`
 * in development's 8.18.0 spelling, `cleared: true` in v9's; both are accepted,
 * and either removes the sender's claim instead of recording one.
 *
 * v9 also uses version 2 for a RENEWABLE claim (announcedAt + periodic
 * re-broadcast), announced only to appInstallingClaims-capable peers, so a
 * long install keeps its seat instead of ageing out mid-pull. A node that does
 * not know the version never receives that form.
 *
 * A claim stays at version 1 for everyone else on purpose. Moving all claims to 2
 * would have nodes that do not know the version reject them, and they would stop
 * seeing contention at all - so the retraction is what carries the new version, and a
 * node that rejects it simply lets the claim expire as it does today.
 *
 * Never an installing ERROR. That message means an install was attempted and
 * failed, it is counted as such, and a node standing aside has attempted
 * nothing - counting it would turn the apps most in demand, whose races have
 * the most losers, into the apps that look most broken.
 * @param {object} message - Message to store
 * @returns {Promise<boolean|Error>} Whether message should be rebroadcast or Error if invalid
 */
async function storeAppInstallingMessage(message) {
  /* message object
  * @param type string
  * @param version number
  * @param broadcastedAt number
  * @param name string
  * @param ip string
  * v2 additions:
  * @param announcedAt number - immutable first-announce time; broadcastedAt moves on
  *   renewals, so elections must order contenders by announcedAt
  * @param replica string (optional) - the claimed identity for named placement; rows
  *   key on (name, ip, replica ?? null), one seat per replica
  * @param cleared boolean (optional) - retract the claim with no verdict on the app,
  *   unlike fluxappinstallingerror which also feeds peers' error counting; tagged
  *   clears release exactly their replica's seat, untagged release every (name, ip) row.
  *   `withdrawn: true` is the same fact under development's spelling, which shipped in
  *   8.18.0 and is on the wire today; both are accepted, and a retraction carries no
  *   announcedAt because it asserts no claim.
  */
  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number'
    || typeof message.broadcastedAt !== 'number' || typeof message.ip !== 'string' || typeof message.name !== 'string') {
    return new Error('Invalid Flux App Installing message for storing');
  }

  if (message.version !== 1 && message.version !== 2) {
    return new Error(`Invalid Flux App Installing message for storing version ${message.version} not supported`);
  }

  // A v2 message is either a CLAIM (announcedAt required - it is the election key) or a
  // RETRACTION. Development's 8.18.0 spells the retraction `withdrawn` and v9 spells it
  // `cleared`; both are accepted so a mixed fleet does not reject half its own traffic,
  // and neither carries announcedAt.
  const cleared = message.version === 2 && (message.cleared === true || message.withdrawn === true);

  if (message.version === 2 && !cleared && typeof message.announcedAt !== 'number') {
    return new Error('Invalid Flux App Installing message for storing announcedAt required for version 2');
  }

  if (message.broadcastedAt + GOSSIP_VALIDITY_MS < Date.now()) {
    log.warn(`Rejecting old/not valid fluxappinstalling message, message:${JSON.stringify(message)}`);
    return false;
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  // Peer input: normalize the identity tag tolerantly (a malformed tag degrades to
  // the untagged row) - the local writer's store (registryManager) is the strict one.
  const replica = message.version === 2 && typeof message.replica === 'string' ? message.replica : null;

  if (cleared) {
    // A replica-tagged clear releases exactly its own claim; untagged releases
    // every (name, ip) claim - the v1/loose whole-app semantics.
    const clearQuery = replica !== null
      ? { name: message.name, ip: message.ip, replica }
      : { name: message.name, ip: message.ip };
    // A strictly-newer announce supersedes a late-arriving clear from an older
    // attempt; on an equal timestamp the clear wins - the emitter sequences the
    // clear after its own announce, so same-millisecond means announce-then-clear.
    const rows = await dbHelper.findInDatabase(database, globalAppsInstallingLocations, clearQuery, { projection: { _id: 0, broadcastedAt: 1 } });
    const clearedAt = new Date(message.broadcastedAt);
    if (rows.some((row) => row.broadcastedAt && row.broadcastedAt > clearedAt)) {
      return false;
    }
    // Delete the archived broadcast(s) too so message sync cannot resurrect the claim.
    const broadcastQuery = replica !== null
      ? { 'data.name': message.name, 'data.ip': message.ip, 'data.replica': replica }
      : { 'data.name': message.name, 'data.ip': message.ip };
    // Carried on both deletes rather than rested on the read above. The read proves
    // the stored claim was not newer a moment ago; the guard proves it at the moment
    // of deletion, which is what the batch path does and what closes the window where
    // a newer claim lands in between. The broadcast row needs it in its own right too
    // - it is a separate collection written by a separate path, so a claim newer than
    // this clear can exist there while the location the read consulted is still old.
    // `$lte`, not `$lt`: the read lets an equal timestamp clear win (the emitter
    // sequences the clear after its own announce), so the equal row must go too.
    const notNewerThanClear = { broadcastedAt: { $lte: clearedAt } };
    await dbHelper.removeDocumentsFromCollection(
      database, globalAppsInstallingLocations, { ...clearQuery, ...notNewerThanClear },
    );
    await dbHelper.removeDocumentsFromCollection(
      database, appsInstallingBroadcasts, { ...broadcastQuery, ...notNewerThanClear },
    );
    return true;
  }

  const newAppInstallingMessage = {
    name: message.name,
    ip: message.ip,
    // One claim row per identity: a replica name for named placement, null
    // (loose / v1 senders) - null also matches legacy rows without the field.
    replica,
    broadcastedAt: new Date(message.broadcastedAt),
    expireAt: new Date(message.broadcastedAt + INSTALLING_EXPIRY_MS),
  };
  if (message.version === 2) {
    newAppInstallingMessage.announcedAt = new Date(message.announcedAt);
  }

  const queryFind = { name: message.name, ip: message.ip, replica };
  const projection = { _id: 0 };
  const result = await dbHelper.findOneInDatabase(database, globalAppsInstallingLocations, queryFind, projection);
  // we already have the exact same data (or newer - e.g. a renewal already landed)
  if (result && result.broadcastedAt && result.broadcastedAt >= newAppInstallingMessage.broadcastedAt) {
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
 * The apps a removal names: one (version 1, appName) or several (version 2, apps).
 * @param {object} message A fluxappremoved message's data.
 * @returns {string[]|null} The names, or null for a message naming none.
 */
function removedAppNames(message) {
  if (message.version === 2) {
    const valid = Array.isArray(message.apps) && message.apps.length > 0
      && message.apps.every((appName) => typeof appName === 'string' && appName.length > 0);
    return valid ? message.apps : null;
  }
  return typeof message.appName === 'string' && message.appName ? [message.appName] : null;
}

/**
 * Store app removed message
 * @param {object} message - Message to store
 * @returns {Promise<boolean|Error>} Whether message should be rebroadcast or Error if invalid
 */
async function storeAppRemovedMessage(message) {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number'
    || typeof message.broadcastedAt !== 'number' || typeof message.ip !== 'string') {
    return new Error('Invalid Flux App Removed message for storing');
  }

  if (message.version !== 1 && message.version !== 2) {
    return new Error(`Invalid Flux App Removed message for storing version ${message.version} not supported`);
  }

  if (!message.ip) {
    return new Error('Invalid Flux App Removed message ip cannot be empty');
  }

  const appNames = removedAppNames(message);
  if (!appNames) {
    return new Error('Invalid Flux App Removed message: no app named');
  }

  log.info('New Flux App Removed message received.');
  log.info(message);

  const validTill = message.broadcastedAt + (65 * 60 * 1000); // 3900 seconds
  if (validTill < Date.now()) {
    // reject old message
    return false;
  }

  // eslint-disable-next-line no-restricted-syntax
  for (const appName of appNames) {
    // eslint-disable-next-line no-await-in-loop
    await removeLocationForAppRemoved(message.ip, appName, message.broadcastedAt, message.replica);
  }

  // all stored, rebroadcast
  return true;
}

/**
 * Shortens the location rows a node's shutdown speaks for.
 *
 * A sigterm covers only what its node broadcast before it: a row from a later
 * apprunning broadcast is the node running again and keeps its own expiry, which
 * is the same rule the event-derived view applies. A sigterm may arrive long
 * after it was sent (a peer sync replays every unexpired event), so the new
 * expiry can already be in the past and must never be applied to a newer row.
 * It applies where its node is now, which differs from where it was signed when
 * the node has moved since.
 *
 * @param {string} signedAt - The node's socket address when it signed it
 * @param {number} broadcastedAt - The sigterm's broadcast time, ms
 * @returns {Promise<void>}
 */
async function expireLocationsForSigterm(signedAt, broadcastedAt) {
  const [ip] = await registryManager.currentAddressesOf([{ ip: signedAt, at: broadcastedAt }]);
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await dbHelper.updateInDatabase(
    database,
    globalAppsLocations,
    { ip, broadcastedAt: { $lt: new Date(broadcastedAt) } },
    { $min: { expireAt: new Date(broadcastedAt + SIGTERM_EXPIRY_MS) } },
  );
}

/**
 * Removes the location row an appremoved broadcast speaks for: the app's row on
 * that node, when it was broadcast no later than the removal. A row from a later
 * apprunning broadcast is the app installed again and stays. The same rule as
 * the event-derived view, which keeps a report only when it is newer than the
 * node's removal of that app. It applies where its node is now, which differs
 * from where it was signed when the node has moved since.
 *
 * A replica-tagged removal (one co-located identity scaled away) clears only its
 * own row; an untagged removal clears every row the node held for the app, which
 * for a co-located pair is all of its replica rows.
 *
 * @param {string} signedAt - The node's socket address when it signed it
 * @param {string} appName - The removed app
 * @param {number} broadcastedAt - The removal's broadcast time, ms
 * @param {string} [replica] - The removed identity, for a co-located node
 * @returns {Promise<void>}
 */
async function removeLocationForAppRemoved(signedAt, appName, broadcastedAt, replica) {
  const [ip] = await registryManager.currentAddressesOf([{ ip: signedAt, at: broadcastedAt }]);
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  const query = { ip, name: appName, broadcastedAt: { $lte: new Date(broadcastedAt) } };
  if (typeof replica === 'string') query.replica = replica;
  await dbHelper.removeDocumentsFromCollection(database, globalAppsLocations, query);
}

/**
 * Store app installing error message
 * @param {object} message - Error message to store
 * @returns {Promise<boolean>} Whether message should be rebroadcast
 */
async function storeAppInstallingErrorMessage(message) {
  /* message object
  * @param type string
  * @param version number
  * @param name string
  * @param hash string
  * @param ip string
  * @param error string
  * @param broadcastedAt number
  */
  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number'
    || typeof message.broadcastedAt !== 'number' || typeof message.ip !== 'string' || typeof message.name !== 'string'
    || typeof message.hash !== 'string' || typeof message.error !== 'string') {
    return new Error('Invalid Flux App Installing Error message for storing');
  }

  if (message.version !== 1) {
    return new Error(`Invalid Flux App Installing Error message for storing version ${message.version} not supported`);
  }

  if (installErrorTooLong(message)) {
    return new Error(`Invalid Flux App Installing Error message for storing: error over ${INSTALL_ERROR_MAX_LENGTH} characters`);
  }

  if (message.broadcastedAt + GOSSIP_VALIDITY_MS < Date.now()) {
    log.warn(`Rejecting old/not valid fluxappinstallingerror message, message:${JSON.stringify(message)}`);
    return false;
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const newAppInstallingErrorMessage = {
    name: message.name,
    hash: message.hash,
    ip: message.ip,
    error: message.error,
    broadcastedAt: new Date(message.broadcastedAt),
    expireAt: new Date(message.broadcastedAt + INSTALLING_ERRORS_EXPIRY_MS),
  };

  const queryFind = { name: newAppInstallingErrorMessage.name, hash: newAppInstallingErrorMessage.hash, ip: newAppInstallingErrorMessage.ip };
  const projection = { _id: 0, broadcastedAt: 1 };
  const result = await dbHelper.findOneInDatabase(database, globalAppsInstallingErrorsLocations, queryFind, projection);
  if (result && result.broadcastedAt && result.broadcastedAt >= newAppInstallingErrorMessage.broadcastedAt) {
    return false;
  }

  const update = { $set: newAppInstallingErrorMessage };
  await dbHelper.updateOneInDatabase(database, globalAppsInstallingErrorsLocations, queryFind, update, { upsert: true });

  const installingQuery = { name: newAppInstallingErrorMessage.name, ip: newAppInstallingErrorMessage.ip };
  await dbHelper.removeDocumentsFromCollection(database, globalAppsInstallingLocations, installingQuery);
  await dbHelper.removeDocumentsFromCollection(database, appsInstallingBroadcasts, { 'data.name': newAppInstallingErrorMessage.name, 'data.ip': newAppInstallingErrorMessage.ip });

  return true;
}

// How long after it was made a move is applied: as long as a row it carries can
// stand. One older is refused.
const IP_CHANGED_VALIDITY_MS = RUNNING_EXPIRY_MS;

/**
 * Applies a move to the location table: the rows reported at the old address
 * before the move are carried to where the node is now, and addressMoveEvents
 * is told. Every path a move arrives by - gossip, sync, this node's own - applies
 * it here.
 * @param {object} message - The move
 * @returns {Promise<boolean|Error>} true when applied, false when too old to
 *   apply, an Error when refused
 */
async function storeIPChangedMessage(message) {
  /* message object
  * @param type string
  * @param version number
  * @param oldIP string
  * @param newIP string
  * @param broadcastedAt number
  */
  if (!message || typeof message !== 'object' || typeof message.type !== 'string' || typeof message.version !== 'number'
    || typeof message.broadcastedAt !== 'number' || typeof message.oldIP !== 'string' || typeof message.newIP !== 'string') {
    return new Error('Invalid Flux IP Changed message for storing');
  }

  if (message.version !== 1) {
    return new Error(`Invalid Flux IP Changed message for storing version ${message.version} not supported`);
  }

  if (!message.oldIP || !message.newIP) {
    return new Error('Invalid Flux IP Changed message oldIP and newIP cannot be empty');
  }

  if (message.oldIP === message.newIP) {
    return new Error(`Invalid Flux IP Changed message oldIP and newIP are the same ${message.newIP}`);
  }

  log.info('New Flux IP Changed message received.');
  log.info(message);

  const validTill = message.broadcastedAt + IP_CHANGED_VALIDITY_MS;
  if (validTill < Date.now()) {
    // reject old message
    return false;
  }

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  // The rows the move speaks for are the ones reported before it: a later row at
  // the old address is whoever holds it now. They go where the node is now, which
  // is further on when it has moved again since, and keep their own report time.
  const reportedBefore = { ip: message.oldIP, broadcastedAt: { $lt: new Date(message.broadcastedAt) } };
  const [newIp] = await registryManager.currentAddressesOf([{ ip: message.newIP, at: message.broadcastedAt }]);
  // the node has since moved back: its rows are where they belong
  if (socketAddressesMatch(newIp, message.oldIP)) return true;
  // A row the node has already announced at its new address is the same instance
  // as its row at the old one: it keeps the earlier runningSince and the old row
  // goes, so the move leaves one row per app rather than two.
  const moving = await dbHelper.findInDatabase(database, globalAppsLocations, reportedBefore, { projection: { _id: 0, name: 1, runningSince: 1 } });
  if (moving.length) {
    const present = await dbHelper.findInDatabase(
      database,
      globalAppsLocations,
      { ip: newIp, name: { $in: moving.map((row) => row.name) } },
      { projection: { _id: 0, name: 1 } },
    );
    // eslint-disable-next-line no-restricted-syntax
    for (const { name } of present) {
      const { runningSince } = moving.find((row) => row.name === name);
      if (runningSince) {
        // eslint-disable-next-line no-await-in-loop
        await dbHelper.updateOneInDatabase(database, globalAppsLocations, { ip: newIp, name }, [
          { $set: { runningSince: { $min: ['$runningSince', runningSince] } } },
        ]);
      }
    }
    if (present.length) {
      await dbHelper.removeDocumentsFromCollection(database, globalAppsLocations, { ...reportedBefore, name: { $in: present.map((row) => row.name) } });
    }
  }
  const carried = await dbHelper.updateInDatabase(database, globalAppsLocations, reportedBefore, { $set: { ip: newIp } });
  addressMoveEvents.emit(ADDRESS_MOVE_EVENTS.APPLIED, { from: message.oldIP, to: newIp, broadcastedAt: message.broadcastedAt });
  fluxEventBus.publish('locations:moved', { from: message.oldIP, to: newIp, rows: carried.modifiedCount });

  // all stored, rebroadcast
  return true;
}

async function storeBatchAppRunningMessages(verifiedBroadcasts) {
  if (verifiedBroadcasts.length === 0) return { stored: 0, writeFailed: false };
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const { stored, writeFailed: eventsFailed } = await storeBatchAppRunningEvents(verifiedBroadcasts);

  // One operation is built per app per broadcast and each carries a merge
  // pipeline, so a sync response of a few thousand broadcasts expands into tens
  // of thousands of them. Writing in bounded batches keeps both this array and
  // the driver's encoding of it small; the operations are independent of one
  // another, which is what makes the unordered write safe to split.
  const locationOps = [];
  let writeFailed = eventsFailed;
  const flushLocationOps = async () => {
    if (!locationOps.length) return;
    const batch = locationOps.splice(0, locationOps.length);
    await database.collection(globalAppsLocations).bulkWrite(batch, { ordered: false })
      .catch((err) => {
        writeFailed = true;
        log.error(`storeBatchAppRunningMessages locations: ${err.message}`);
      });
  };

  const addresses = await registryManager.currentAddressesOf(
    verifiedBroadcasts.map(({ data }) => ({ ip: data.ip, at: data.broadcastedAt })),
  );

  for (const [index, broadcast] of verifiedBroadcasts.entries()) {
    const { data } = broadcast;
    const validTill = data.broadcastedAt + RUNNING_EXPIRY_MS;
    if (validTill < Date.now()) continue;
    const ip = addresses[index];

    const { apps } = data;
    const incomingDate = new Date(data.broadcastedAt);
    const incomingExpiry = new Date(validTill);
    const isNewer = { $gt: [incomingDate, { $ifNull: ['$broadcastedAt', new Date(0)] }] };
    for (const app of apps) {
      // Normalize the LB lifecycle state at ingest:
      // only explicit draining/stopping survive; absent/other defaults to active.
      const normalizedState = ['draining', 'stopping'].includes(app.state) ? app.state : 'active';
      const setFields = {
        name: asData(app.name),
        ip: asData(ip),
        hash: newerOrHeld(isNewer, 'hash', app.hash),
        broadcastedAt: { $cond: [isNewer, incomingDate, '$broadcastedAt'] },
        expireAt: { $cond: [isNewer, incomingExpiry, '$expireAt'] },
        osUptime: newerOrHeld(isNewer, 'osUptime', data.osUptime),
        staticIp: newerOrHeld(isNewer, 'staticIp', data.staticIp),
        runningSince: runningSinceOf(isNewer, new Date(app.runningSince), ip !== data.ip),
        state: newerOrHeld(isNewer, 'state', normalizedState),
        // One row per identity (name+ip+replica), mirroring installing-locations: null for
        // loose placement and legacy rows without the field. Part of the upsert key below,
        // so co-located replicas no longer collapse onto a single (name,ip) row.
        replica: app.replica ?? null,
      };
      locationOps.push({
        updateOne: {
          filter: { name: app.name, ip, replica: app.replica ?? null },
          update: [{ $set: setFields }],
          upsert: true,
        },
      });

      if (locationOps.length >= LOCATION_OPS_PER_WRITE) {
        // eslint-disable-next-line no-await-in-loop
        await flushLocationOps();
      }
    }
  }

  await flushLocationOps();

  // Upserts only. Removing the rows a node no longer reports belongs to
  // pruneAppRunningLocations, which is driven from the newest broadcast per node
  // rather than from whatever happened to arrive in this batch.
  return { stored, writeFailed };
}

/**
 * Drop location rows a node no longer reports: each node's rows reported no
 * later than its broadcast, for apps the broadcast does not name. A row reported
 * after it stays, so an older broadcast arriving late removes nothing newer.
 *
 * A sync response passes the newest broadcast it holds per node, across the
 * whole response: a slice holding an older broadcast would prune against a stale
 * app list, and one holding a newer broadcast would leave rows an earlier slice
 * had already written. A gossiped broadcast passes itself.
 *
 * @param {Map<string, {names: Array<string>, broadcastedAt: number}>} newestByIp A broadcast per node.
 * @returns {Promise<void>}
 */
async function pruneAppRunningLocations(newestByIp) {
  if (!newestByIp || newestByIp.size === 0) return;

  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  const ops = [];

  const flush = async () => {
    if (!ops.length) return;
    const batch = ops.splice(0, ops.length);
    await database.collection(globalAppsLocations).bulkWrite(batch, { ordered: false });
  };

  const newest = [...newestByIp];
  const addresses = await registryManager.currentAddressesOf(newest.map(([ip, { broadcastedAt }]) => ({ ip, at: broadcastedAt })));
  for (const [index, [, { names, broadcastedAt }]] of newest.entries()) {
    const ip = addresses[index];
    ops.push({
      deleteMany: {
        filter: { ip, name: { $nin: names }, broadcastedAt: { $lte: new Date(broadcastedAt) } },
      },
    });
    if (ops.length >= LOCATION_OPS_PER_WRITE) {
      // eslint-disable-next-line no-await-in-loop
      await flush();
    }
  }

  await flush();
}

// --- Event Log Functions ---

/**
 * The names a report gives, lowercased: what a read for one app matches, since app
 * names compare without case.
 * @param {Array<object>} apps A well-formed version 2 report's apps.
 * @returns {string[]}
 */
function appNamesOf(apps) {
  return apps.map((app) => app.name.toLowerCase());
}

/**
 * Deletes every stored report and removal that is not exactly the message its
 * type and version describe (broadcastShape): a node takes no other, so the
 * views built from these events read only messages it would take now.
 * @param {object} collection The app state events collection.
 * @returns {Promise<number>} How many were deleted.
 */
async function dropMalformedStoredEvents(collection) {
  const messageTypeOf = {
    [APP_STATE_EVENT_TYPES.APPRUNNING]: 'fluxapprunning',
    [APP_STATE_EVENT_TYPES.APPREMOVED]: 'fluxappremoved',
  };
  const events = await collection.find(
    { type: { $in: Object.keys(messageTypeOf) } },
    { projection: { _id: 1, type: 1, data: 1 } },
  ).toArray();
  const malformed = events
    .filter((event) => event.data?.type !== messageTypeOf[event.type] || !wellFormed(event.data))
    .map((event) => event._id);
  if (!malformed.length) return 0;
  await collection.deleteMany({ _id: { $in: malformed } });
  log.warn(`dropMalformedStoredEvents - ${malformed.length} stored reports and removals were not well formed and are deleted`);
  return malformed.length;
}

/**
 * Gives every stored report and removal its app names lowercased (appNames,
 * removedNames), as the stores write them: the field a read for one app matches.
 * Each event that lacks it takes it in one update on the server.
 * @param {object} collection The app state events collection.
 * @returns {Promise<void>}
 */
async function lowercaseStoredAppNames(collection) {
  await collection.updateMany(
    { type: APP_STATE_EVENT_TYPES.APPRUNNING, appNames: { $exists: false }, 'data.apps': { $type: 'array' } },
    [{ $set: { appNames: { $map: { input: '$data.apps', as: 'app', in: { $toLower: '$$app.name' } } } } }],
  );
  await collection.updateMany(
    { type: APP_STATE_EVENT_TYPES.APPREMOVED, removedNames: { $exists: false }, 'data.appName': { $type: 'string' } },
    [{ $set: { removedNames: [{ $toLower: '$data.appName' }] } }, { $unset: 'appNameLower' }],
  );
}

function namesOnlyRefusedApps(data) {
  return data.version === 2 && Array.isArray(data.apps) && data.apps.length > 0 && !wellFormed(data);
}

/**
 * Record a node's running-apps announcement.
 *
 * Reports `isNewer` — whether this told us something we did not already hold — which
 * is what damps the gossip: a message that advances nothing is not passed on, so it
 * dies here instead of circulating. The seen-message cache in fluxCommunication has
 * already dropped exact duplicates by hash; what reaches this is an unseen message,
 * which may still be a node's OLDER announcement arriving late behind a newer one.
 *
 * Deliberately compares the stored broadcast timestamp rather than asking whether the
 * write modified anything: `receivedAt` is written unconditionally, so a modified
 * count is true even for a stale message and would have every node relaying every
 * echo forever.
 *
 * @returns {Promise<{isNewer: boolean}>}
 */
async function handleAppRunningEvent({ signedBroadcast }) {
  try {
    const { data } = signedBroadcast;
    if (!data || !data.ip || !data.broadcastedAt) return { isNewer: false };
    if (data.broadcastedAt + GOSSIP_VALIDITY_MS < Date.now()) return { isNewer: false };
    if (namesOnlyRefusedApps(data)) return { isNewer: false };

    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);

    if (data.version !== 2 || !Array.isArray(data.apps)) return { isNewer: false };
    if (data.apps.length === 0) {
      const existing = await database.collection(globalAppStateEvents).findOne({ ip: data.ip, type: APP_STATE_EVENT_TYPES.APPRUNNING });
      if (!existing) return { isNewer: false };
    }

    const dedupKey = 'v2';
    const envelope = { version: signedBroadcast.version, timestamp: signedBroadcast.timestamp, pubKey: signedBroadcast.pubKey, signature: signedBroadcast.signature };

    const prior = await dbHelper.findOneAndUpdateInDatabase(
      database, globalAppStateEvents,
      { ip: data.ip, type: APP_STATE_EVENT_TYPES.APPRUNNING, dedupKey },
      buildConditionalUpsert(data.broadcastedAt, {
        ip: data.ip, type: APP_STATE_EVENT_TYPES.APPRUNNING, dedupKey,
        broadcastedAt: new Date(data.broadcastedAt),
        expireAt: new Date(data.broadcastedAt + RUNNING_EXPIRY_MS),
        appNames: appNamesOf(data.apps),
        data, envelope,
      }, { alwaysSetFields: { receivedAt: new Date() } }),
      { upsert: true, returnDocument: 'before', projection: { _id: 0, broadcastedAt: 1 } },
    );

    // No prior document means we had nothing for this node: everything is news.
    const priorAt = prior && prior.broadcastedAt ? new Date(prior.broadcastedAt).getTime() : 0;
    return { isNewer: data.broadcastedAt > priorAt };
  } catch (err) {
    log.error(`storeAppStateEvent(apprunning): ${err.message}`);
    return { isNewer: false };
  }
}

async function handleSigtermEvent({ message, envelope }) {
  if (!message || !message.ip || !message.broadcastedAt) return;
  const { ip } = message;
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await database.collection(globalAppStateEvents).updateOne(
    { ip, type: APP_STATE_EVENT_TYPES.SIGTERM, dedupKey: 'sigterm' },
    buildConditionalUpsert(message.broadcastedAt, {
      ip, type: APP_STATE_EVENT_TYPES.SIGTERM, dedupKey: 'sigterm',
      broadcastedAt: new Date(message.broadcastedAt),
      expireAt: new Date(message.broadcastedAt + RUNNING_EXPIRY_MS),
      envelope, data: message,
    }, { alwaysSetFields: { receivedAt: new Date() } }),
    { upsert: true },
  );
}

async function handleAppRemovedStateEvent({ message, envelope }) {
  const appNames = message && message.ip && message.broadcastedAt ? removedAppNames(message) : null;
  if (!appNames) return;
  // One event per removal of one app (version 1), or per message naming several
  // (version 2): a signature covers its whole message, which is kept whole.
  const dedupKey = message.version === 2 ? `appremoved:v2:${message.broadcastedAt}` : `appremoved:${message.appName}`;
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await database.collection(globalAppStateEvents).updateOne(
    { ip: message.ip, type: APP_STATE_EVENT_TYPES.APPREMOVED, dedupKey },
    buildConditionalUpsert(message.broadcastedAt, {
      ip: message.ip, type: APP_STATE_EVENT_TYPES.APPREMOVED, dedupKey,
      broadcastedAt: new Date(message.broadcastedAt),
      expireAt: new Date(message.broadcastedAt + RUNNING_EXPIRY_MS),
      removedNames: appNames.map((appName) => appName.toLowerCase()),
      envelope, data: message,
    }, { alwaysSetFields: { receivedAt: new Date() } }),
    { upsert: true },
  );
}

/**
 * The time an eviction speaks from: when the evicting node made it, never later
 * than now. Evictions are unsigned, so a time in the future is taken as now
 * rather than trusted to outrank broadcasts that have not happened yet, and an
 * unreadable one is taken as now.
 *
 * @param {number} evictedAt - The eviction's time, ms
 * @returns {number}
 */
function evictionTime(evictedAt) {
  const now = Date.now();
  return Number.isFinite(evictedAt) ? Math.min(evictedAt, now) : now;
}

/**
 * Records a node's eviction under the time it was made. The record keeps that
 * time wherever a peer sync carries it, so it expires one location lifetime
 * after the eviction however often it is passed on, and it is dated before any
 * broadcast the node makes on its return. Of two evictions of one node the
 * newer is kept.
 *
 * @param {object} payload
 * @param {string} payload.ip - The evicted node's socket address
 * @param {number} [payload.evictedAt] - When the eviction was made, ms; now when absent
 * @returns {Promise<void>}
 */
async function handleEvictedEvent({ ip, evictedAt }) {
  if (!ip) return;
  const at = evictionTime(evictedAt);
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await database.collection(globalAppStateEvents).updateOne(
    { ip, type: APP_STATE_EVENT_TYPES.EVICTED, dedupKey: 'evicted' },
    {
      $set: { receivedAt: new Date() },
      $max: { createdAt: new Date(at), expireAt: new Date(at + EVICTED_EXPIRY_MS) },
    },
    { upsert: true },
  );
}

/**
 * Whether a node has told of a move to `ip` that the chain has not reached: a
 * recorded move here, made within ADDRESS_MOVE_WAIT_MS, from an address the node
 * list still holds under the move's signer. The chain lists a node at a new address
 * only once it has confirmed there, and rows are carried on its word before that.
 * @param {string} ip Socket address.
 * @returns {Promise<boolean>}
 */
async function moveHereAwaitsChain(ip) {
  const moves = await registryManager.addressMovesTo(ip);
  // eslint-disable-next-line no-restricted-syntax
  for (const [from, { at, signer }] of moves) {
    // eslint-disable-next-line no-await-in-loop
    const node = await networkStateService.getFluxnodeBySocketAddress(from);
    if (Date.now() - at < ADDRESS_MOVE_WAIT_MS && node && (!signer || node.pubkey === signer)) return true;
  }
  return false;
}

/**
 * Whether the rows at an address the node list does not hold wait on a move, in
 * place of being evicted:
 * - the node there told of a move here that the chain has not reached
 *   (moveHereAwaitsChain);
 * - the node that held it has moved, not left: the chain moved it to an address
 *   the list holds, within ADDRESS_MOVE_GRACE_BLOCKS. Its rows wait for its signed
 *   move, the only thing that can say which apps it kept. Past the blocks they do
 *   not: a node that keeps its collateral and starts empty sends no move.
 * While the chain's record is behind the node list, or cannot be read, the address
 * is not judged.
 * @param {string} ip Socket address.
 * @returns {Promise<boolean>}
 */
async function rowsAwaitMove(ip) {
  if (!fluxnodeAddressRecord.holds(networkStateService.highestConfirmedHeight())) return true;
  let moved;
  try {
    if (await moveHereAwaitsChain(ip)) return true;
    moved = await fluxnodeAddressRecord.movedAwayFrom(ip);
  } catch (error) {
    log.warn(`rowsAwaitMove - the moves of ${ip} cannot be read: ${error.message}`);
    return true;
  }
  if (!moved || fluxnodeAddressRecord.highestRecorded() - moved.height >= ADDRESS_MOVE_GRACE_BLOCKS) return false;
  return networkStateService.socketAddressInNetworkState(moved.to);
}

/**
 * Applies a node's eviction: records it, and removes the node's location rows
 * broadcast before it. A row from a broadcast after the eviction is the node
 * back on the network and stays. An eviction older than a location lifetime
 * changes nothing, and neither does one of a node whose rows await its move.
 *
 * @param {string} ip - The evicted node's socket address
 * @param {number} [evictedAt] - When the eviction was made, ms; now when absent
 * @returns {Promise<void>}
 */
async function applyEviction(ip, evictedAt) {
  if (!ip) return;
  const at = evictionTime(evictedAt);
  if (at + EVICTED_EXPIRY_MS <= Date.now()) return;
  if (await rowsAwaitMove(ip)) {
    fluxEventBus.count('location:awaitingMove', ip);
    return;
  }
  log.info(`Evicting ${ip}: removing its rows from globalAppsLocations`);
  await handleEvictedEvent({ ip, evictedAt: at });
  const [evicted] = await registryManager.currentAddressesOf([{ ip, at }]);
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await dbHelper.removeDocumentsFromCollection(
    database,
    globalAppsLocations,
    { ip: evicted, broadcastedAt: { $lt: new Date(at) } },
  );
}

async function handleIPChangedEvent({ message, envelope }) {
  if (!message || !message.oldIP || !message.newIP || !message.broadcastedAt) return;
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  await database.collection(globalAppStateEvents).updateOne(
    { ip: message.oldIP, type: APP_STATE_EVENT_TYPES.IPCHANGED, dedupKey: 'ipchanged' },
    buildConditionalUpsert(message.broadcastedAt, {
      ip: message.oldIP, type: APP_STATE_EVENT_TYPES.IPCHANGED, dedupKey: 'ipchanged',
      broadcastedAt: new Date(message.broadcastedAt),
      expireAt: new Date(message.broadcastedAt + RUNNING_EXPIRY_MS),
      data: message, envelope: envelope ?? null,
    }, { alwaysSetFields: { receivedAt: new Date() } }),
    { upsert: true },
  );
}

function storeAppStateEvent(type, received) {
  const payload = received.envelope ? { ...received, envelope: envelopeOf(received.envelope) } : received;
  switch (type) {
    case APP_STATE_EVENT_TYPES.APPRUNNING: return handleAppRunningEvent(payload);
    case APP_STATE_EVENT_TYPES.SIGTERM: return handleSigtermEvent(payload);
    case APP_STATE_EVENT_TYPES.APPREMOVED: return handleAppRemovedStateEvent(payload);
    case APP_STATE_EVENT_TYPES.EVICTED: return handleEvictedEvent(payload);
    case APP_STATE_EVENT_TYPES.IPCHANGED: return handleIPChangedEvent(payload);
    default: log.error(`storeAppStateEvent: unknown type ${type}`); return undefined;
  }
}

async function storeBatchAppRunningEvents(verifiedBroadcasts) {
  if (verifiedBroadcasts.length === 0) return { stored: 0 };
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const ops = [];

  for (const broadcast of verifiedBroadcasts) {
    const { data } = broadcast;
    if (!data || !data.ip || !data.broadcastedAt) continue;
    const validTill = data.broadcastedAt + RUNNING_EXPIRY_MS;
    if (validTill < Date.now()) continue;
    if (data.version !== 2 || !Array.isArray(data.apps)) continue;

    const dedupKey = 'v2';
    const envelope = { version: broadcast.version, timestamp: broadcast.timestamp, pubKey: broadcast.pubKey, signature: broadcast.signature };

    ops.push({
      updateOne: {
        filter: { ip: data.ip, type: 'apprunning', dedupKey },
        update: buildConditionalUpsert(data.broadcastedAt, {
          ip: data.ip, type: 'apprunning', dedupKey,
          broadcastedAt: new Date(data.broadcastedAt),
          expireAt: new Date(validTill),
          appNames: appNamesOf(data.apps),
          data, envelope,
        }),
        upsert: true,
      },
    });

  }

  let writeFailed = false;
  if (ops.length > 0) {
    await database.collection(globalAppStateEvents).bulkWrite(ops, { ordered: false })
      .catch((err) => {
        writeFailed = true;
        log.error(`storeBatchAppRunningEvents: ${err.message}`);
      });
  }

  return { stored: ops.length, writeFailed };
}

function storeSignedAppInstallingBroadcast(signedBroadcast) {
  const { data } = signedBroadcast;
  if (!data || !data.ip || !data.name || !data.broadcastedAt) return;
  // A retraction, under either spelling: storeAppInstallingMessage already deleted the
  // archived announce, and archiving the clear would re-serve a dead claim over sync.
  if (data.cleared === true || data.withdrawn === true) return;
  if (data.broadcastedAt + INSTALLING_EXPIRY_MS < Date.now()) return;
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  const doc = {
    version: signedBroadcast.version,
    timestamp: signedBroadcast.timestamp,
    pubKey: signedBroadcast.pubKey,
    signature: signedBroadcast.signature,
    data,
    broadcastedAt: new Date(data.broadcastedAt),
    expireAt: new Date(data.broadcastedAt + INSTALLING_EXPIRY_MS),
    receivedAt: new Date(),
  };
  return dbHelper.updateOneInDatabase(
    database, appsInstallingBroadcasts,
    // One archived announce per claim identity; null matches legacy docs
    // archived without the field.
    { 'data.name': data.name, 'data.ip': data.ip, 'data.replica': data.replica ?? null },
    { $set: doc },
    { upsert: true },
  );
}

async function storeBatchAppInstallingMessages(verifiedBroadcasts) {
  if (verifiedBroadcasts.length === 0) return { stored: 0, writeFailed: false };
  let writeFailed = false;
  const failed = (what, err) => {
    writeFailed = true;
    log.error(`storeBatchAppInstallingMessages ${what}: ${err.message}`);
  };
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const signedOps = [];
  const locationOps = [];

  const withdrawalOps = [];

  for (const broadcast of verifiedBroadcasts) {
    const { data } = broadcast;
    const validTill = data.broadcastedAt + INSTALLING_EXPIRY_MS;
    if (validTill < Date.now()) continue;

    // The claim identity: one archived announce and one location row per replica;
    // null (loose / v1) matches legacy docs stored without the field.
    const replica = typeof data.replica === 'string' ? data.replica : null;

    // A v2 RETRACTION, under either spelling - development ships `withdrawn`, v9
    // ships `cleared`, both accepted so a mixed fleet interoperates (F15). Reaching
    // the claim path with one would archive the very claim it retracts, so it is
    // deleted here instead - and only where the stored claim is older, so a
    // retraction arriving after the sender has claimed again cannot erase the newer
    // claim. Anything else at v2 is a CLAIM and is stored below.
    if (data.version === 2 && (data.withdrawn === true || data.cleared === true)) {
      withdrawalOps.push({
        // deleteMANY: a tagged retraction releases exactly its replica's seat, an
        // untagged one releases every (name, ip) row - the v1/loose whole-app
        // semantics, which under per-replica keying is more than one document.
        deleteMany: {
          filter: {
            name: data.name,
            ip: data.ip,
            ...(replica !== null ? { replica } : {}),
            broadcastedAt: { $lt: new Date(data.broadcastedAt) },
          },
        },
      });
      continue;
    }

    signedOps.push({
      updateOne: {
        filter: { 'data.name': data.name, 'data.ip': data.ip, 'data.replica': replica },
        update: {
          $set: {
            version: broadcast.version,
            timestamp: broadcast.timestamp,
            pubKey: broadcast.pubKey,
            signature: broadcast.signature,
            data,
            broadcastedAt: new Date(data.broadcastedAt),
            expireAt: new Date(validTill),
            receivedAt: new Date(broadcast.receivedAt),
          },
        },
        upsert: true,
      },
    });

    const incomingDate = new Date(data.broadcastedAt);
    const incomingExpiry = new Date(validTill);
    const isNewer = { $gt: [incomingDate, { $ifNull: ['$broadcastedAt', new Date(0)] }] };
    const locationSet = {
      name: asData(data.name),
      ip: asData(data.ip),
      replica,
      broadcastedAt: { $cond: [isNewer, incomingDate, '$broadcastedAt'] },
      expireAt: { $cond: [isNewer, incomingExpiry, '$expireAt'] },
    };
    if (typeof data.announcedAt === 'number') {
      locationSet.announcedAt = { $cond: [isNewer, new Date(data.announcedAt), '$announcedAt'] };
    }
    locationOps.push({
      updateOne: {
        filter: { name: data.name, ip: data.ip, replica },
        update: [{ $set: locationSet }],
        upsert: true,
      },
    });
  }

  if (signedOps.length > 0) {
    await database.collection(appsInstallingBroadcasts).bulkWrite(signedOps, { ordered: false })
      .catch((err) => failed('signed', err));
  }
  if (locationOps.length > 0) {
    await database.collection(globalAppsInstallingLocations).bulkWrite(locationOps, { ordered: false })
      .catch((err) => failed('locations', err));
  }
  // after the claims, so a claim and its withdrawal arriving in one batch settle
  // in the order they were sent rather than the order they were read
  if (withdrawalOps.length > 0) {
    await database.collection(globalAppsInstallingLocations).bulkWrite(withdrawalOps, { ordered: false })
      .catch((err) => failed('withdrawals', err));
    await database.collection(appsInstallingBroadcasts).bulkWrite(
      // The location's own guard, carried over rather than restated: the
      // broadcast is what proves the location, so deleting one without the
      // other leaves a claim nothing can serve during sync. Same object, so
      // the two cannot come apart.
      withdrawalOps.map((op) => ({
        deleteMany: {
          filter: {
            'data.name': op.deleteMany.filter.name,
            'data.ip': op.deleteMany.filter.ip,
            ...('replica' in op.deleteMany.filter
              ? { 'data.replica': op.deleteMany.filter.replica } : {}),
            broadcastedAt: op.deleteMany.filter.broadcastedAt,
          },
        },
      })),
      { ordered: false },
    ).catch((err) => failed('withdrawal broadcasts', err));
  }
  return { stored: signedOps.length + withdrawalOps.length, writeFailed };
}

function storeSignedAppInstallingErrorBroadcast(signedBroadcast) {
  const { data } = signedBroadcast;
  if (!data || !data.ip || !data.name || !data.hash || !data.broadcastedAt) return;
  if (installErrorTooLong(data)) return;
  if (data.broadcastedAt + INSTALLING_ERRORS_EXPIRY_MS < Date.now()) return;
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);
  const doc = {
    version: signedBroadcast.version,
    timestamp: signedBroadcast.timestamp,
    pubKey: signedBroadcast.pubKey,
    signature: signedBroadcast.signature,
    data,
    broadcastedAt: new Date(data.broadcastedAt),
    expireAt: new Date(data.broadcastedAt + INSTALLING_ERRORS_EXPIRY_MS),
    receivedAt: new Date(),
  };
  return dbHelper.updateOneInDatabase(
    database, globalAppsInstallingErrorsBroadcasts,
    { 'data.name': data.name, 'data.hash': data.hash, 'data.ip': data.ip },
    { $set: doc },
    { upsert: true },
  );
}

async function storeBatchAppInstallingErrorMessages(verifiedBroadcasts) {
  if (verifiedBroadcasts.length === 0) return { stored: 0, writeFailed: false };
  let writeFailed = false;
  const failed = (what, err) => {
    writeFailed = true;
    log.error(`storeBatchAppInstallingErrorMessages ${what}: ${err.message}`);
  };
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.appsglobal.database);

  const signedOps = [];
  const locationOps = [];

  for (const broadcast of verifiedBroadcasts) {
    const { data } = broadcast;
    if (installErrorTooLong(data)) continue;
    const validTill = data.broadcastedAt + INSTALLING_ERRORS_EXPIRY_MS;
    if (validTill < Date.now()) continue;

    const incomingDate = new Date(data.broadcastedAt);
    const incomingExpiry = new Date(validTill);

    signedOps.push({
      updateOne: {
        filter: { 'data.name': data.name, 'data.hash': data.hash, 'data.ip': data.ip },
        update: {
          $set: {
            version: broadcast.version,
            timestamp: broadcast.timestamp,
            pubKey: broadcast.pubKey,
            signature: broadcast.signature,
            data,
            broadcastedAt: incomingDate,
            expireAt: incomingExpiry,
            receivedAt: new Date(broadcast.receivedAt),
          },
        },
        upsert: true,
      },
    });

    const isNewer = { $gt: [incomingDate, { $ifNull: ['$broadcastedAt', new Date(0)] }] };
    locationOps.push({
      updateOne: {
        filter: { name: data.name, hash: data.hash, ip: data.ip },
        update: [{ $set: {
          name: asData(data.name),
          hash: asData(data.hash),
          ip: asData(data.ip),
          error: newerOrHeld(isNewer, 'error', data.error),
          broadcastedAt: { $cond: [isNewer, incomingDate, '$broadcastedAt'] },
          expireAt: { $cond: [isNewer, incomingExpiry, '$expireAt'] },
        } }],
        upsert: true,
      },
    });
  }

  if (signedOps.length > 0) {
    await database.collection(globalAppsInstallingErrorsBroadcasts).bulkWrite(signedOps, { ordered: false })
      .catch((err) => failed('signed', err));
  }
  if (locationOps.length > 0) {
    await database.collection(globalAppsInstallingErrorsLocations).bulkWrite(locationOps, { ordered: false })
      .catch((err) => failed('locations', err));
  }
  return { stored: signedOps.length, writeFailed };
}

async function processPendingUpdates(appName) {
  const pendingUpdates = globalState.getPendingUpdates(appName);
  if (pendingUpdates.length === 0) return;
  log.info(`Processing ${pendingUpdates.length} pending updates for ${appName}`);
  for (let idx = 0; idx < pendingUpdates.length; idx += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await storeAppTemporaryMessage(pendingUpdates[idx].message);
      log.info(`Processed pending update ${idx + 1}/${pendingUpdates.length} for ${appName}`);
    } catch (error) {
      log.warn(`Pending update for ${appName} failed: ${error.message}. Clearing ${pendingUpdates.length - idx} remaining updates.`);
      globalState.clearPendingUpdates(appName);
      break;
    }
  }
}

module.exports = {
  dropMalformedStoredEvents,
  storeAppTemporaryMessage,
  storeAppPermanentMessage,
  processPendingUpdates,
  lowercaseStoredAppNames,
  releaseInstallingClaims,
  storeBatchAppRunningMessages,
  pruneAppRunningLocations,
  storeAppStateEvent,
  storeBatchAppRunningEvents,
  APP_STATE_EVENT_TYPES,
  IP_CHANGED_VALIDITY_MS,
  storeAppInstallingMessage,
  storeSignedAppInstallingBroadcast,
  storeBatchAppInstallingMessages,
  storeAppRemovedMessage,
  removedAppNames,
  expireLocationsForSigterm,
  removeLocationForAppRemoved,
  applyEviction,
  storeAppInstallingErrorMessage,
  storeSignedAppInstallingErrorBroadcast,
  storeBatchAppInstallingErrorMessages,
  storeIPChangedMessage,
};
