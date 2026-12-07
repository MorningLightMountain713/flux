'use strict';

const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const { getSpec, getSpecBackend } = require('../utils/specLibs');
const setReconciler = require('../appMessaging/setReconciler');
const appRecords = require('./appRecords');
const {
  globalAppsInstallingErrorsLocations,
  globalAppsInstallingErrorsBroadcasts,
  globalAppsInstallingLocations,
  globalAppsIngressAttestations,
  globalAppsIngressAttestationDigests,
  globalAppStateEvents,
  RUNNING_EXPIRY_MS,
  NODE_DOWN_GRACE_MS,
} = require('../utils/appConstants');
const { departures, rowForms } = require('./offListDepartures');
const fluxnodeAddressRecord = require('../fluxnodeAddressRecord');
const ownAddressRepository = require('./ownAddressRepository');
const { normalizeSocketAddress } = require('../utils/socketAddressUtils');
const fluxEventBus = require('../utils/fluxEventBus');
const { nodeChain } = require('../utils/nodeChain');

// The content manifests a node holds, one row per manifest. Not in appConstants
// because only the content-manifest plane touches it.

async function hydrate(doc) {
  if (!doc) return null;

  await getSpec();
  const { RegisteredSpec } = await getSpecBackend();

  try {
    return RegisteredSpec.deserialize(doc, { chain: nodeChain() });
  } catch (err) {
    log.warn(`appsRepository.hydrate: ${err.message} (name=${doc.name}, version=${doc.version})`);
    return null;
  }
}

function globalDb() {
  return dbHelper.databaseConnection().db(config.get('database.appsglobal.database'));
}

/**
 * The owner of an app by name: the registry record's, else that of an app this
 * node has installed under the name (case-insensitive). Null when neither holds it.
 * @param {string} name
 * @returns {Promise<string|null>}
 */
async function getApplicationOwner(name) {
  const listed = await appRecords.registry().byName(name);
  if (listed) return listed.owner;
  const installed = await appRecords.hostedInstances().byName(name);
  return installed ? installed.owner : null;
}

/**
 * The owner of the app an identity names: the registry record's, else that of
 * the app this node has installed with the identity. Null when neither holds
 * it. The identity is the one a container carries as a label, so it is fixed
 * for the app's life, and the owner read here is the app's owner now.
 *
 * An app with no identity minted carries its name where an identity goes, and
 * a name is never in an identity's form: such a value is read as the name.
 * @param {string} identity
 * @returns {Promise<string|null>}
 */
async function getApplicationOwnerByIdentity(identity) {
  const listed = await appRecords.registry().byIdentity(identity);
  if (listed) return listed.owner;
  const installed = await appRecords.hostedInstances().byIdentity(identity);
  if (installed) return installed.owner;
  const { isAppIdentity } = await getSpecBackend();
  return isAppIdentity(identity) ? null : getApplicationOwner(identity);
}

/**
 * Deletes the install-error records nodes reported for a name: every one, or
 * with `keepHash` only those about the name's other specs, which leaves the
 * reports about the spec that hash names. Both the location rows and the
 * archived broadcasts: leaving the broadcasts would let message sync
 * redistribute error records for an app that no longer exists in the registry.
 * @param {string} name
 * @param {{keepHash?: ?string}} [options]
 */
async function removeAppInstallingErrorRecords(name, { keepHash = null } = {}) {
  await dbHelper.removeDocumentsFromCollection(
    globalDb(), globalAppsInstallingErrorsLocations, { name, ...(keepHash && { hash: { $ne: keepHash } }) },
  );
  await dbHelper.removeDocumentsFromCollection(
    globalDb(), globalAppsInstallingErrorsBroadcasts, { 'data.name': name, ...(keepHash && { 'data.hash': { $ne: keepHash } }) },
  );
}

// ── Permanent / Temporary Messages ─────────────────────────────────

/**
 * A confirmed message by hash, with the spec it carries hydrated, or null.
 * @param {string} hash
 * @returns {Promise<?{message: object, spec: object|null}>} the message in its permanent form
 */
async function getAppMessage(hash) {
  const doc = await getPermanentMessage(hash);
  if (!doc) return null;
  const specBlob = doc.appSpecifications;
  if (!specBlob) return { message: doc, spec: null };
  const docForHydrate = { ...specBlob, hash: doc.hash, height: doc.height };
  const spec = await hydrate(docForHydrate);
  return { message: doc, spec };
}

/**
 * A confirmed message by hash in its permanent form, or null.
 * @param {string} hash
 * @returns {Promise<object|null>}
 */
async function getPermanentMessage(hash) {
  const record = await appRecords.messages().byHash(hash);
  return record && record.isConfirmed ? record.permanentForm() : null;
}

/**
 * The contents the pool holds for a hash, in their temporary form, or null.
 * @param {string} hash
 * @returns {Promise<object|null>}
 */
async function getTempMessage(hash) {
  const record = await appRecords.messages().byHash(hash);
  return record && record.isHeld && !record.isPaid ? record.temporaryForm() : null;
}

/**
 * The latest contents the pool holds under a name, in any letter case, or null.
 * @param {string} name
 * @returns {Promise<object|null>}
 */
async function getTempMessageByName(name) {
  const record = await appRecords.messages().signedByName(name);
  return record ? record.temporaryForm() : null;
}

/**
 * The ranks of the manifests held in the pool with an app's waiting updates: a
 * manifest a submission carries takes the number after the highest of these
 * within its ownership and the stored ones.
 * @param {string} identity
 * @returns {Promise<Array<{version: number, ownedFrom: number}>>}
 */
async function carriedManifestRanks(identity) {
  return appRecords.messages().carriedManifestRanks(identity);
}

// ── Ingress attestations ───────────────────────────────────────────
// One node-signed record per (hash, node): where a register/update entered the
// network. Keyed uniquely so records from different ingress nodes never collide.
// Unconfirmed records carry expireAt and self-reap; confirmation clears it.

// Reconcile keys on EVERY row this node holds, quarantined included — the same split the
// content-manifest plane uses: what you count is what you hold, what you serve is only what
// you have verified. Counting only confirmed rows would drop a quarantined record off this
// node's index while the peer that served it still lists it, so the two would never agree
// and the record would be re-fetched every round. Confirmation does not change a row's
// identity, so promoting one leaves the digest untouched.
// Identity = `${hash}|${node}`; each row carries its precomputed bucket so a bucket's
// members are an indexed lookup, not a scan.
const ingressIdentityOf = (row) => `${row.hash}|${row.node}`;
const INGRESS_DIGEST_DOC = 'ingress';

// The K bucket digests of the held set are MATERIALIZED in a single doc and kept in step
// incrementally: a store touches only its own bucket, and a reconcile reads the doc — both
// O(K), never a full scan. The only O(N) work is a one-time rebuild if the doc is missing
// (fresh node / first deploy). Digest writes are serialized so two stores in the same
// bucket can't race to a stale value; each recompute derives from the current DB state, so
// it is idempotent and self-correcting.
let ingressDigestChain = Promise.resolve();
function serializeIngressDigest(fn) {
  ingressDigestChain = ingressDigestChain.then(fn, fn);
  return ingressDigestChain;
}

/** Recompute one bucket's digest from its current members and store it. */
async function recomputeIngressBucket(bucket) {
  const members = await dbHelper.findInDatabase(
    globalDb(), globalAppsIngressAttestations,
    { bucket },
    { projection: { _id: 0, hash: 1, node: 1 } },
  );
  const digest = setReconciler.combineDigest(members, { identityOf: ingressIdentityOf });
  await dbHelper.updateOneInDatabase(
    globalDb(), globalAppsIngressAttestationDigests,
    { _id: INGRESS_DIGEST_DOC },
    digest === setReconciler.ZERO_DIGEST
      ? { $unset: { [`buckets.${bucket}`]: '' } }
      : { $set: { [`buckets.${bucket}`]: digest } },
    { upsert: true },
  );
}

/** Rebuild every bucket digest from scratch — the one-time O(N) path when the doc is absent. */
async function rebuildIngressDigests() {
  const rows = await dbHelper.findInDatabase(
    globalDb(), globalAppsIngressAttestations, {}, { projection: { _id: 0, hash: 1, node: 1 } },
  );
  const buckets = {};
  const byBucket = new Map();
  for (const row of rows) {
    const b = setReconciler.bucketOf(ingressIdentityOf(row));
    if (!byBucket.has(b)) byBucket.set(b, []);
    byBucket.get(b).push(row);
  }
  for (const [b, members] of byBucket) {
    buckets[b] = setReconciler.combineDigest(members, { identityOf: ingressIdentityOf });
  }
  await dbHelper.updateOneInDatabase(
    globalDb(), globalAppsIngressAttestationDigests,
    { _id: INGRESS_DIGEST_DOC }, { $set: { buckets } }, { upsert: true },
  );
}

/**
 * Insert an attestation, deduplicated by (hash, node). `inserted` distinguishes the first
 * store (flood onward) from a re-seen record (stop). Confirmed inserts update the
 * materialized digest for their bucket.
 *
 * The gossip flood re-delivers the same record to every node several times, so a
 * check-then-insert fast-paths the common re-seen case — otherwise every echo would hit
 * the unique index and log an E11000 at error level, spamming error.log with expected
 * behaviour. The unique index stays the backstop for the rare concurrent first-store race.
 * @returns {Promise<{ inserted: boolean }>}
 */
async function storeIngressAttestation(doc, expireAt = null) {
  const existing = await dbHelper.findOneInDatabase(
    globalDb(), globalAppsIngressAttestations, { hash: doc.hash, node: doc.node }, { projection: { _id: 1 } },
  );
  if (existing) return { inserted: false };

  const bucket = setReconciler.bucketOf(ingressIdentityOf(doc));
  const value = { ...doc, bucket };
  // A confirmed message's attestation carries no TTL and persists; an unconfirmed
  // one gets the orphan expireAt and self-reaps if the message never confirms.
  if (expireAt != null) value.expireAt = new Date(expireAt);
  const result = await dbHelper.insertOneToDatabase(globalDb(), globalAppsIngressAttestations, value);
  const inserted = Boolean(result && result.insertedId);
  // Every newly-stored attestation enters the reconcile digest, quarantined or not: the
  // digest states what this node holds, so a peer that served us a record sees us holding it.
  if (inserted) await serializeIngressDigest(() => recomputeIngressBucket(bucket));
  return { inserted };
}

/**
 * Clear the quarantine TTL on every attestation for a hash, so a confirmed
 * registration/update's attribution persists as long as its permanent message.
 *
 * No digest work: a row was already counted when it was stored, and promoting it changes
 * neither its `(hash, node)` identity nor its bucket.
 */
async function confirmIngressAttestations(hash) {
  await dbHelper.updateInDatabase(
    globalDb(), globalAppsIngressAttestations, { hash }, { $unset: { expireAt: '' } },
  );
}

/** All attestations recorded for a hash (fluxteam-only; storage bookkeeping stripped). */
async function listIngressAttestations(hash) {
  return dbHelper.findInDatabase(
    globalDb(), globalAppsIngressAttestations, { hash }, { projection: { _id: 0, expireAt: 0, bucket: 0 } },
  );
}

/**
 * The sync INDEX: the K materialized bucket digests of every attestation this node holds,
 * quarantined included. A fixed small read (one doc) — never a scan — except the one-time
 * rebuild when the doc is absent.
 * @returns {Promise<string[]>}
 */
async function listIngressAttestationDigests() {
  let doc = await dbHelper.findOneInDatabase(
    globalDb(), globalAppsIngressAttestationDigests, { _id: INGRESS_DIGEST_DOC }, {},
  );
  if (!doc) {
    await serializeIngressDigest(() => rebuildIngressDigests());
    doc = await dbHelper.findOneInDatabase(
      globalDb(), globalAppsIngressAttestationDigests, { _id: INGRESS_DIGEST_DOC }, {},
    );
  }
  const buckets = (doc && doc.buckets) || {};
  const digests = new Array(setReconciler.DEFAULT_BUCKETS);
  for (let b = 0; b < digests.length; b += 1) digests[b] = buckets[b] || setReconciler.ZERO_DIGEST;
  return digests;
}

/**
 * The sync FETCH: full attestation records in the requested buckets (indexed), CONFIRMED
 * only. We count what we hold but serve only what we have verified, so a quarantined record
 * is never relayed onward as though it were established.
 */
async function listIngressAttestationsForBuckets(bucketIds) {
  return dbHelper.findInDatabase(
    globalDb(), globalAppsIngressAttestations,
    { bucket: { $in: bucketIds }, expireAt: { $exists: false } },
    { projection: { _id: 0, expireAt: 0, bucket: 0 } },
  );
}

/**
 * Every confirmed message under a name, in its permanent form.
 * @param {string} name
 * @returns {Promise<object[]>}
 */
async function listAppMessagesByName(name) {
  const records = await appRecords.messages().confirmedNamed([name]);
  return records.map((record) => record.permanentForm());
}

/**
 * All ingress attestations for an app, grouped by the register/update message
 * they attest to. Composes the app's message history (name -> hashes) with the
 * per-hash attestation lookup. Records stay sealed — decryption is fluxteam's,
 * offline. Messages with no attestation are omitted.
 */
async function listIngressAttestationsByApp(name) {
  const messages = await listAppMessagesByName(name);
  const groups = await Promise.all(messages.map(async (message) => ({
    hash: message.hash,
    type: message.type,
    timestamp: message.timestamp,
    attestations: await listIngressAttestations(message.hash),
  })));
  return groups.filter((group) => group.attestations.length > 0);
}

// ── Installing Errors ──────────────────────────────────────────────

/**
 * Adopt a peer's installing-error location records wholesale, keyed by the
 * record's identity. This is boot catch-up from a peer with more uptime than
 * us, so its copy is taken as given — the newer-wins merge lives on the live
 * broadcast path, which is the only one carrying a broadcast timestamp to
 * compare.
 * @param {Array<object>} records
 */
async function upsertAppInstallingErrorLocations(records) {
  const operations = records.map((record) => ({
    updateOne: {
      filter: { name: record.name, hash: record.hash, ip: record.ip },
      update: { $set: record },
      upsert: true,
    },
  }));
  await dbHelper.bulkWriteInDatabase(
    globalDb(), globalAppsInstallingErrorsLocations, operations,
  );
}

// ── The Running Set, derived from the app state event log ──────────

/**
 * The running set derived from the event log, one row per running replica.
 *
 * A node's announcement is a COMPLETE list of what it runs, so the latest one is the
 * whole truth about that node and nothing older survives it. Scoping to one app is
 * therefore pushed into the initial $match — an announcement that does not name the
 * app has nothing to say about it, and skipping those is what makes a per-app read
 * cheap. Address moves are the one case that breaks the "one announcement per node"
 * rule: which announcements a move retires is decided before this runs
 * (resolveAddressMoves), and the rows a move carries stand at the address it leads
 * to from here on, so a node-down certificate is judged where each row stands. A
 * certificate at the address a node left does not reach the rows its signed move
 * carried away; one at the address they were carried to does.
 *
 * @param {object} opts
 * @param {Date} opts.now
 * @param {string|null} opts.appname
 * @param {Array<string>} opts.excludeHashes specs that belong to another app than the
 *   one asked about (an earlier app registered under the same name); a node running
 *   one does not run this app.
 * @param {string|null} opts.ip
 * @param {Array<string>} opts.supersededIps addresses whose announcement the node has
 *   already replaced from a new address; excluded outright so they cannot yield a row.
 * @param {Array<string>} opts.offListIps addresses no longer on the deterministic node
 *   list past the off-list grace (offListDepartures): every row of theirs is negated
 *   here, locally, the same on every node that holds the same list.
 * @param {Array<{keys: string[], before: number}>} opts.offListReturned addresses back
 *   on the list after a departure past the grace: the rows they announced before the
 *   return are negated — a node that left the list removed its apps, so only what it
 *   announces after it is back counts.
 * @param {Map<string, string>} opts.translate the address each carried announcement's
 *   rows stand at, by the address it was announced at (resolveAddressMoves).
 */
function buildAppLocationPipeline({
  now, appname = null, excludeHashes = [], ip = null, host = null, supersededIps = [], offListIps = [], offListReturned = [], translate = new Map(),
}) {
  const escapedName = appname ? appname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
  const nameMatch = escapedName ? new RegExp(`^${escapedName}$`, 'i') : null;
  // A removal names its apps: version 1 one (data.appName), version 2 a list (data.apps).
  const removalNameFilter = nameMatch ? [{ $match: { $or: [{ 'data.appName': nameMatch }, { 'data.apps': nameMatch }] } }] : [];

  const base = {
    $or: [
      { type: { $in: ['apprunning', 'appremoved'] }, expireAt: { $gt: now } },
      { type: 'nodedown' },
    ],
  };
  if (ip) base.ip = Array.isArray(ip) ? { $in: ip } : ip;
  // Every app on one machine, whatever apiport each node there runs on. Anchored on
  // the port separator and with the address escaped, so 1.2.3.4 cannot also select
  // 1.2.3.45 - the ports being checked belong to the host, not to a prefix of it.
  if (host) base.ip = new RegExp(`^${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(:|$)`);

  const clauses = [base];
  // Shutdown and removal events are always kept: they are the reason an announcement
  // gets overruled, and they never name the app in the announcement's own shape.
  if (nameMatch) {
    clauses.push({ $or: [{ 'data.apps.name': nameMatch }, { type: { $ne: 'apprunning' } }] });
  }
  if (supersededIps.length) {
    clauses.push({ $nor: [{ type: 'apprunning', ip: { $in: supersededIps } }] });
  }
  if (offListIps.length) {
    clauses.push({ ip: { $nin: offListIps } });
  }
  if (offListReturned.length) {
    clauses.push({
      $nor: offListReturned.map(({ keys, before }) => ({ ip: { $in: keys }, broadcastedAt: { $lt: before } })),
    });
  }

  return [
    { $match: clauses.length === 1 ? base : { $and: clauses } },
    // Deliberately no global $sort: {ip, type, dedupKey} is unique and every running
    // announcement shares dedupKey 'v2', so a node has exactly one, and each facet
    // below either groups by node or sorts for itself.
    {
      $facet: {
        v2: [
          { $match: { type: 'apprunning', 'data.apps': { $exists: true } } },
          { $group: { _id: '$ip', doc: { $first: '$$ROOT' } } },
          { $replaceRoot: { newRoot: '$doc' } },
          // outpoint is row-level, not from data: data holds the exact bytes the
          // originator signed and is re-served verbatim on the sync path, so it is
          // never written to. The outpoint is resolved locally at ingest.
          { $project: { _id: 0, ip: '$data.ip', outpoint: 1, broadcastedAt: 1, apps: '$data.apps', osUptime: '$data.osUptime', staticIp: '$data.staticIp', runningSince: '$data.runningSince', meshAnchor: '$data.meshAnchor' } },
          // Where each announcement's rows stand, and where it was announced: a
          // removal at either applies.
          {
            $addFields: {
              announcedAt: '$ip',
              ...(translate.size ? {
                ip: {
                  $switch: {
                    branches: [...translate].map(([from, to]) => ({ case: { $eq: ['$ip', from] }, then: to })),
                    default: '$ip',
                  },
                },
              } : {}),
            },
          },
        ],
        // $max, not $first: these must not depend on an upstream sort that no longer exists.
        removals: [
          { $match: { type: 'appremoved' } },
          ...removalNameFilter,
          { $project: { ip: 1, broadcastedAt: 1, names: { $ifNull: ['$data.apps', ['$data.appName']] } } },
          { $unwind: '$names' },
          { $group: { _id: { ip: '$ip', name: '$names' }, removedAt: { $max: '$broadcastedAt' } } },
        ],
        shutdowns: [
          // nodedown rides the same override as the others: an announcement
          // at or after the event wins. Its rows fall only once the grace has
          // run from the drop the jury saw: `since` on the record, the same
          // constant every node applies, so the fleet negates one node's rows
          // at one instant.
          { $match: { type: 'nodedown' } },
          { $addFields: { _eventAt: '$broadcastedAt' } },
          { $sort: { _eventAt: -1 } },
          {
            $group: {
              _id: '$ip',
              eventAt: { $first: '$_eventAt' },
              since: { $first: { $ifNull: ['$since', '$_eventAt'] } },
              expireAt: { $first: '$expireAt' },
              type: { $first: '$type' },
            },
          },
        ],
      },
    },
    {
      $addFields: {
        _v2Filtered: {
          $filter: {
            input: '$v2',
            as: 'entry',
            cond: {
              $let: {
                vars: { sd: { $first: { $filter: { input: '$shutdowns', as: 's', cond: { $eq: ['$$s._id', '$$entry.ip'] } } } } },
                in: {
                  $or: [
                    { $eq: ['$$sd', null] },
                    { $gte: ['$$entry.broadcastedAt', '$$sd.eventAt'] },
                    { $and: [{ $eq: ['$$sd.type', 'nodedown'] }, { $gt: [{ $add: ['$$sd.since', NODE_DOWN_GRACE_MS] }, now] }] },
                  ],
                },
              },
            },
          },
        },
      },
    },
    { $unwind: '$_v2Filtered' },
    { $unwind: '$_v2Filtered.apps' },
    ...(nameMatch ? [{ $match: { '_v2Filtered.apps.name': nameMatch } }] : []),
    ...(excludeHashes.length ? [{ $match: { '_v2Filtered.apps.hash': { $nin: excludeHashes } } }] : []),
    // An app the node has since reported removed is gone even though its announcement
    // still names it. Compared against the unwound fields so this stays a shared rule
    // rather than something each tail has to re-apply after projecting.
    {
      $addFields: {
        _removedAt: {
          $ifNull: [{
            $let: {
              vars: {
                r: {
                  $first: {
                    $filter: {
                      input: '$removals',
                      as: 'r',
                      cond: { $and: [{ $in: ['$$r._id.ip', ['$_v2Filtered.ip', '$_v2Filtered.announcedAt']] }, { $eq: ['$$r._id.name', '$_v2Filtered.apps.name'] }] },
                    },
                  },
                },
              },
              in: '$$r.removedAt',
            },
          }, new Date(0)],
        },
      },
    },
    { $match: { $expr: { $gt: ['$_v2Filtered.broadcastedAt', '$_removedAt'] } } },
  ];
}

// One row per running replica: the full location payload every reader of the running
// set expects. Appended to the shared stages by appLocationFromEvents.
const RUNNING_ROW_TAIL = [
  {
    $project: {
      _id: 0,
      name: '$_v2Filtered.apps.name',
      hash: '$_v2Filtered.apps.hash',
      ip: '$_v2Filtered.ip',
      // Null rather than absent on announcements that predate the field, so readers
      // get one shape and can tell "not claimed" from "not projected".
      outpoint: { $ifNull: ['$_v2Filtered.outpoint', null] },
      broadcastedAt: '$_v2Filtered.broadcastedAt',
      runningSince: { $ifNull: ['$_v2Filtered.apps.runningSince', '$_v2Filtered.runningSince'] },
      osUptime: '$_v2Filtered.osUptime',
      staticIp: '$_v2Filtered.staticIp',
      // LB lifecycle state + replica identity, per-replica off the v2 apps entry.
      // Normalized at ingest, so no reader has to branch on absence:
      // only explicit draining/stopping survive, everything else is active.
      state: { $cond: [{ $in: ['$_v2Filtered.apps.state', ['draining', 'stopping']] }, '$_v2Filtered.apps.state', 'active'] },
      replica: { $ifNull: ['$_v2Filtered.apps.replica', null] },
      // Mesh membership fields, null-defaulted to one shape: the entry's
      // authority bundle, its voucher, its transport port, its node's measured
      // link MTU, and the broadcast's anchor block. Absent on non-mesh entries
      // and on announcements that predate mesh.
      meshCa: { $ifNull: ['$_v2Filtered.apps.meshCa', null] },
      meshVoucher: { $ifNull: ['$_v2Filtered.apps.meshVoucher', null] },
      meshPort: { $ifNull: ['$_v2Filtered.apps.meshPort', null] },
      meshMtu: { $ifNull: ['$_v2Filtered.apps.meshMtu', null] },
      meshAnchor: { $ifNull: ['$_v2Filtered.meshAnchor', null] },
      shutdowns: 1,
    },
  },
  // When this row stops being believable. Derived rather than stored, to the rule
  // the materialized collection wrote it by: an announcement is good for the
  // running TTL, and a node certified down after it keeps its rows only until
  // the grace runs from the drop. Callers read this field off /apps/locations,
  // so it has to mean what it has always meant.
  {
    $addFields: {
      expireAt: {
        $let: {
          vars: { sd: { $first: { $filter: { input: '$shutdowns', as: 's', cond: { $eq: ['$$s._id', '$ip'] } } } } },
          in: {
            $cond: [
              { $and: [{ $ne: ['$$sd', null] }, { $eq: ['$$sd.type', 'nodedown'] }, { $gt: ['$$sd.eventAt', '$broadcastedAt'] }] },
              { $add: ['$$sd.since', NODE_DOWN_GRACE_MS] },
              { $add: ['$broadcastedAt', RUNNING_EXPIRY_MS] },
            ],
          },
        },
      },
    },
  },
  // No trailing $group: a node announces each replica once, so nothing remains to
  // deduplicate, and grouping on {name, ip} would merge co-located replicas and
  // discard the per-replica state and identity above.
  { $project: { shutdowns: 0 } },
];

// How many replicas of each app are running network-wide. Same rules, none of the row
// payload — the wide projection and the expireAt lookup are what make the row tail
// cost roughly half again as much, and a count needs neither.
const RUNNING_COUNT_TAIL = [
  { $group: { _id: '$_v2Filtered.apps.name', count: { $sum: 1 } } },
];

/**
 * Which pre-move announcements are dead, and which addresses still need translating.
 *
 * An address change is the only thing that can give one node two live announcements —
 * one at each address — and a per-app read cannot see that on its own, because the
 * announcement that retires an app is precisely the one that stops naming it. So the
 * decision is made here, over the handful of moved nodes, rather than in the query:
 * a pre-move announcement the node has already replaced is dropped before the query
 * runs, and one it has not replaced yet is kept and re-addressed inside it.
 *
 * Deliberately not done inside the pipeline. Matching an address against the move set
 * there means a linear scan of that set for every event ‒ O(events x moves), which
 * measured 1.4s at 3455 moves against 62ms at none. A keyed lookup would need
 * $getField with a computed field name, which requires MongoDB 7.2+ (SERVER-74371);
 * this codebase targets 7.0. Revisit once the floor moves: the whole
 * supersede/translate step could then collapse into the v2 facet's existing $group.
 */
async function resolveAddressMoves(collection, now) {
  const moves = await collection.find(
    { type: 'ipchanged', expireAt: { $gt: now } },
    {
      projection: {
        _id: 0, ip: 1, broadcastedAt: 1, firstMovedAt: 1, 'data.newIP': 1,
      },
    },
  ).toArray();
  if (moves.length === 0) return { supersededIps: [], translate: new Map() };

  const involved = [...new Set(moves.flatMap((m) => [m.ip, m.data.newIP]))];
  const stamps = await collection.aggregate([
    { $match: { type: 'apprunning', ip: { $in: involved }, expireAt: { $gt: now } } },
    { $group: { _id: '$ip', latest: { $max: '$broadcastedAt' } } },
  ]).toArray();
  const latestAt = new Map(stamps.map((s) => [s._id, s.latest.getTime()]));

  // Taken in the order they were made, so a move from an address the node reached
  // by an earlier move carries what that move brought there: the announcements of
  // every address it was carried from (`origins`), at the time of the newest.
  const vouched = new Set(await movesTheChainVouchesFor(moves, now));
  const ordered = [...moves].sort((a, b) => a.broadcastedAt.getTime() - b.broadcastedAt.getTime());
  const held = new Map([...latestAt].map(([address, at]) => [address, { at, origins: [address] }]));
  const superseded = new Set();
  const destination = new Map();
  for (const move of ordered) {
    const from = move.ip;
    const to = move.data.newIP;
    const there = held.get(from);
    // a move only speaks for announcements older than itself
    if (there === undefined || there.at >= move.broadcastedAt.getTime()) continue;
    const announcedTo = latestAt.get(to);
    if (announcedTo !== undefined && announcedTo > there.at) {
      held.delete(from);
      there.origins.forEach((origin) => {
        superseded.add(origin);
        destination.delete(origin);
      });
    } else if (vouched.has(move)) {
      held.delete(from);
      there.origins.forEach((origin) => destination.set(origin, to));
      const arriving = held.get(to);
      held.set(to, arriving
        ? { at: Math.max(arriving.at, there.at), origins: [...arriving.origins, ...there.origins] }
        : { at: there.at, origins: there.origins });
    }
  }
  const translate = new Map([...destination].filter(([origin, to]) => origin !== to));
  return { supersededIps: [...superseded], translate };
}

/**
 * The moves whose rows are carried to the address they name: those the chain has
 * made, and, on the node's word alone, those within addressMoveWaitMs of the first
 * move from their address the row has held. A node can sign a move to any address,
 * so one the chain has not reached in that time leaves its rows where the chain
 * lists the node. A move to the address this node holds is carried whatever its
 * age: the node knows where it is, whatever the chain has reached. While the
 * chain's record is behind the node list, or cannot be read, every move is
 * carried.
 * @param {object[]} moves stored moves: ip, broadcastedAt, firstMovedAt, data.newIP
 * @param {Date} now
 * @returns {Promise<object[]>}
 */
async function movesTheChainVouchesFor(moves, now) {
  const onWord = (move) => now.getTime() - (move.firstMovedAt ?? move.broadcastedAt).getTime() < config.get('fluxapps.addressMoveWaitMs');
  const unvouched = moves.filter((move) => !onWord(move));
  if (unvouched.length === 0) return moves;
  let made;
  let ownAddress;
  try {
    if (!fluxnodeAddressRecord.holds(departures.listHeight())) return moves;
    [made, ownAddress] = await Promise.all([
      fluxnodeAddressRecord.movedAwayFromEach(unvouched.map((move) => move.ip)),
      ownAddressRepository.read().then((record) => (record?.socketAddress ? normalizeSocketAddress(record.socketAddress) : null)),
    ]);
  } catch (error) {
    log.warn(`appLocationFromEvents - the chain's moves cannot be read, every move carried: ${error.message}`);
    return moves;
  }
  return moves.filter((move) => {
    const to = normalizeSocketAddress(move.data.newIP);
    return onWord(move) || to === ownAddress || made.get(normalizeSocketAddress(move.ip))?.to === to;
  });
}

/**
 * The off-list addresses whose rows stand while their node's move is settled.
 *
 * The chain moving a node's collateral off an address says only where the
 * collateral is now: the same machine at a new address keeps its apps and signs
 * a move, and a machine started afresh on the collateral holds none and signs
 * nothing. So an address the chain moved its node away from keeps its rows,
 * where they were announced, until one of:
 * - the node's signed move is recorded: the rows follow it (resolveAddressMoves);
 * - the node announces at the address the chain moved it to, after its last
 *   announcement here: that announcement says what it runs;
 * - the node at the address the chain moved it to releases this one, after its
 *   last announcement here: a machine that never held this address holds
 *   none of what was announced at it;
 * - a node-down certificate at that address, after its last announcement here,
 *   once its grace has run: until then it may be the node restarting there;
 * - the node has left the list at that address too.
 * A signed move from an off-list address carries its rows only on the same
 * terms: a node that told a move and left the list without the chain moving it
 * has nothing left to vouch for them. While the chain's record is behind the
 * node list, or cannot be read, no off-list address is negated.
 *
 * @param {object} collection the app state events
 * @param {string[]} absent the off-list row addresses (departures.denySet)
 * @param {Date} now
 * @returns {Promise<Set<string>>} the normalized addresses that stand
 */
async function addressesAwaitingMove(collection, absent, now) {
  const standing = new Set();
  const judged = [...new Set(absent.map(normalizeSocketAddress))];
  if (judged.length === 0) return standing;
  // Each judgement of an off-list address, by its outcome: what a reader of the
  // running set decided, per address.
  const judgement = (address, outcome) => fluxEventBus.count('location:offListJudged', address, outcome);
  let moves;
  try {
    if (!fluxnodeAddressRecord.holds(departures.listHeight())) {
      judged.forEach((address) => judgement(address, 'recordBehind'));
      return new Set(judged);
    }
    moves = await fluxnodeAddressRecord.movedAwayFromEach(judged);
  } catch (error) {
    log.warn(`appLocationFromEvents - the chain's moves cannot be read, no off-list address judged: ${error.message}`);
    judged.forEach((address) => judgement(address, 'recordUnreadable'));
    return new Set(judged);
  }
  moves.forEach((move, address) => { if (move === null) judgement(address, 'notMoved'); });
  const moved = [...moves].filter(([, move]) => move !== null);
  if (moved.length === 0) return standing;

  const formsOf = (address) => rowForms(normalizeSocketAddress(address));
  const involved = moved.flatMap(([from, { to }]) => [...formsOf(from), ...formsOf(to)]);
  const latest = await collection.aggregate([
    { $match: { type: 'apprunning', ip: { $in: involved } } },
    { $group: { _id: { ip: '$ip', type: '$type' }, at: { $max: '$broadcastedAt' } } },
  ]).toArray();
  const latestAt = (address, type) => Math.max(0, ...latest
    .filter(({ _id }) => _id.type === type && formsOf(address).includes(_id.ip))
    .map(({ at }) => at.getTime()));
  const certificates = await collection.find(
    { type: 'nodedown', ip: { $in: moved.flatMap(([, { to }]) => formsOf(to)) } },
    { projection: { _id: 0, ip: 1, broadcastedAt: 1, since: 1 } },
  ).toArray();
  // A certificate at `to` stored after `after` whose grace has run.
  const certifiedDownSince = (to, after) => certificates.some((row) => formsOf(to).includes(row.ip)
    && row.broadcastedAt.getTime() > after
    && (row.since ?? row.broadcastedAt).getTime() + NODE_DOWN_GRACE_MS <= now.getTime());
  const releases = await collection.find(
    { type: 'addressreleased', ip: { $in: moved.map(([from]) => normalizeSocketAddress(from)) } },
    { projection: { _id: 0, ip: 1, 'data.ip': 1, broadcastedAt: 1 } },
  ).toArray();
  const releasedAt = (from, to) => Math.max(0, ...releases
    .filter((release) => release.ip === normalizeSocketAddress(from) && normalizeSocketAddress(release.data?.ip) === to)
    .map((release) => release.broadcastedAt.getTime()));

  moved.forEach(([from, { to }]) => {
    if (!departures.isListed(to)) {
      judgement(from, 'movedOffList');
      return;
    }
    const announcedHere = latestAt(from, 'apprunning');
    if (latestAt(to, 'apprunning') > announcedHere) {
      judgement(from, 'announcedThere');
      return;
    }
    if (releasedAt(from, to) > announcedHere) {
      judgement(from, 'released');
      return;
    }
    if (certifiedDownSince(to, announcedHere)) {
      judgement(from, 'certifiedDown');
      return;
    }
    standing.add(from);
    judgement(from, 'held');
    fluxEventBus.count('location:awaitingMove', from);
  });
  return standing;
}

/**
 * The address rules every read of the running set applies: the moves to
 * supersede and to carry (resolveAddressMoves), and the off-list addresses whose
 * rows are denied, less those awaiting their node's move.
 * @param {object} collection the app state events
 * @param {Date} now
 * @returns {Promise<{supersededIps: string[], translate: Map<string, string>,
 *   offListIps: string[], offListReturned: Array<{keys: string[], before: number}>}>}
 */
async function addressRules(collection, now) {
  const { supersededIps, translate } = await resolveAddressMoves(collection, now);
  const { absent, returned: offListReturned } = departures.denySet(now.getTime());
  const awaitingMove = await addressesAwaitingMove(collection, absent, now);
  const offListIps = absent.filter((address) => !awaitingMove.has(normalizeSocketAddress(address)));
  return {
    supersededIps, translate, offListIps, offListReturned,
  };
}

/**
 * The boot sweep of the off-list register: a rebooted node's register is
 * empty, so the row addresses the current list does not carry start their
 * grace from this observation — that is what stops the node believing a
 * node that left while it was down. Once, at boot, after the database is
 * ready; the reads then consult the register alone.
 *
 * @returns {Promise<number>} how many row addresses were swept
 */
async function sweepOffListRows() {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  const collection = database.collection(globalAppStateEvents);
  const now = new Date();
  const addresses = await collection.distinct('ip', { type: 'apprunning', expireAt: { $gt: now } });
  departures.seedFromRows(addresses, now.getTime());
  return addresses.length;
}

/**
 * Where apps run: the running rows the location events derive.
 *
 * Asked where an app runs (by name, or for every app), a node running a spec of
 * an earlier app registered under the same name is not counted: that is another
 * app. Asked what one node or host announces (`ip`, `host`), every row it
 * announces is answered, since a node reads its own claims to clean them up.
 *
 * @param {{appname?: string, ip?: string, host?: string, excludeHashes?: string[]}} [options]
 *   `excludeHashes` names the other apps' specs outright (appLocationOf)
 * @returns {Promise<Array>} location rows
 */
async function appLocationFromEvents(options = {}) {
  const {
    appname = null, ip = null, host = null,
  } = options;
  let { excludeHashes } = options;
  if (!excludeHashes) {
    excludeHashes = ip || host ? [] : await appRecords.decisions().earlierAppsHashes(appname ? [appname.toLowerCase()] : undefined);
  }
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  const collection = database.collection(globalAppStateEvents);
  const now = new Date();

  const {
    supersededIps, translate, offListIps, offListReturned,
  } = await addressRules(collection, now);
  // An address's rows include those a move carries to it from the address it left.
  const movedHere = ip ? [...translate].filter(([, to]) => to === ip).map(([from]) => from) : [];
  const rows = await collection.aggregate([
    ...buildAppLocationPipeline({
      now, appname, excludeHashes, ip: movedHere.length ? [ip, ...movedHere] : ip, host, supersededIps, offListIps, offListReturned, translate,
    }),
    ...RUNNING_ROW_TAIL,
  ]).toArray();

  // An announcement a move carried away from the address asked about is no longer there.
  return ip && translate.size ? rows.filter((row) => row.ip === ip) : rows;
}

/**
 * What a node itself last announced for each instance, from its own stored
 * announcements: the one at `ip`, and the one at each address a recorded move
 * led from to `ip`. The newest announcement naming an instance answers for it.
 * Unlike appLocationFromEvents this is the node's own record, so no certificate,
 * removal or departure overrules it: they say whether the node holds an app now,
 * not when it took it.
 *
 * @param {string} ip - the node's address as its announcements carry it
 * @returns {Promise<Map<string, {runningSince: string, broadcastedAt: Date}>>}
 *   keyed by appRecords.instanceKey
 */
async function ownAnnouncedEntries(ip) {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  const collection = database.collection(globalAppStateEvents);
  const movedFrom = (await collection.find(
    { type: 'ipchanged', 'data.newIP': ip },
    { projection: { _id: 0, ip: 1 } },
  ).toArray()).map((move) => move.ip);
  const announcements = await collection.find(
    { type: 'apprunning', dedupKey: 'v2', ip: { $in: [ip, ...movedFrom] } },
    { projection: { _id: 0, broadcastedAt: 1, 'data.apps': 1 } },
  ).toArray();
  const entries = new Map();
  announcements.forEach(({ broadcastedAt, data }) => {
    (Array.isArray(data?.apps) ? data.apps : []).forEach((app) => {
      if (typeof app?.name !== 'string' || !app.runningSince) return;
      const key = appRecords.instanceKey({ name: app.name, replica: app.replica ?? null });
      const held = entries.get(key);
      if (held && held.broadcastedAt >= broadcastedAt) return;
      entries.set(key, { runningSince: app.runningSince, broadcastedAt });
    });
  });
  return entries;
}

/**
 * What this node holds about one address's rows: every stored location event
 * for it, unfiltered, and whether the derivation's address rules deny it. The
 * inputs appLocationFromEvents({ ip }) decides on, for a caller that must say
 * why it found no row.
 *
 * @param {string} ip - the address as rows carry it
 * @returns {Promise<{now: Date, events: object[], offList: boolean, returnedBefore: ?number, superseded: boolean}>}
 *   `returnedBefore`: the address came back on the list then, and its rows from
 *   before it are denied; null when it has no return
 */
async function placementEvidence(ip) {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  const collection = database.collection(globalAppStateEvents);
  const now = new Date();
  const events = await collection.find({ ip }, {
    projection: {
      _id: 0, type: 1, dedupKey: 1, broadcastedAt: 1, expireAt: 1, receivedAt: 1, since: 1, 'data.apps.name': 1, 'data.appName': 1,
    },
  }).toArray();
  const { supersededIps, offListIps, offListReturned } = await addressRules(collection, now);
  return {
    now,
    events,
    offList: offListIps.includes(ip),
    returnedBefore: offListReturned.find(({ keys }) => keys.includes(ip))?.before ?? null,
    superseded: supersededIps.includes(ip),
  };
}

/**
 * How many replicas of each app are running network-wide, keyed by lowercased name.
 *
 * The same derivation as appLocationFromEvents — one shared set of rules, so the two
 * can never disagree about what counts as running — stopping before the row payload
 * it does not need. A replica announced as draining or stopping still counts: it IS
 * running, and the spawner should not replace a node that has merely said it is going
 * away. A node running an earlier app registered under the same name is not a replica
 * of this one. Moves carry rows as they do there: where a row stands decides which
 * node-down certificate reaches it.
 *
 * @returns {Promise<Map<string, number>>}
 */
async function countRunningByApp() {
  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.get('database.appsglobal.database'));
  const collection = database.collection(globalAppStateEvents);
  const now = new Date();

  const [{
    supersededIps, translate, offListIps, offListReturned,
  }, excludeHashes] = await Promise.all([
    addressRules(collection, now), appRecords.decisions().earlierAppsHashes(),
  ]);
  const counts = await collection.aggregate([
    ...buildAppLocationPipeline({
      now, excludeHashes, supersededIps, offListIps, offListReturned, translate,
    }),
    ...RUNNING_COUNT_TAIL,
  ]).toArray();
  return new Map(counts.map((row) => [String(row._id).toLowerCase(), row.count]));
}

// ── Installing Locations ───────────────────────────────────────────

async function removeInstallingLocation(appName, ip) {
  return dbHelper.removeDocumentsFromCollection(
    globalDb(), globalAppsInstallingLocations, { name: appName, ip },
  );
}

// ── V7 Sealed Fields ───────────────────────────────────────────────
// A v7 component's secrets and repository credentials, each a PGP message the
// owner sealed for the nodes: the spec's reader of each field.
const SEALED_READERS = Object.freeze({ secrets: 'getComponentSecrets', repoauth: 'getComponentRepoauth' });

/** What every listed v7 app carries in a sealed field now. */
async function listLiveV7Sealed(field) {
  const apps = (await appRecords.registry().pinned()).filter((inst) => inst.version === 7);
  const results = [];
  for (const inst of apps) {
    for (const component of inst.spec[SEALED_READERS[field]]()) {
      results.push({
        appName: inst.name,
        owner: inst.owner,
        componentName: component.componentName,
        [field]: component[field],
      });
    }
  }
  return results;
}

/**
 * Every value of a sealed field a confirmed v7 message carries, with the chain
 * position of the message that carries it.
 * @param {'secrets'|'repoauth'} field
 * @returns {Promise<Array<{height: number, txIndex: ?number, owner: string, componentName: string}>>}
 *   each carrying `field`
 */
async function listV7SealedUses(field) {
  await getSpec();
  const { deserializeSpec } = await getSpecBackend();
  const records = await appRecords.messages().confirmedOfSpecVersion(7);
  const results = [];
  for (const record of records) {
    const specBlob = record.contents.appSpecifications;
    if (!Array.isArray(specBlob.nodes) || specBlob.nodes.length === 0) continue;
    let spec;
    try {
      spec = deserializeSpec(specBlob, { chain: nodeChain(), height: record.payment?.height });
    } catch (err) {
      log.warn(`listV7SealedUses: ${err.message} (name=${specBlob.name})`);
      continue;
    }
    for (const component of spec[SEALED_READERS[field]]()) {
      results.push({
        height: record.payment.height, txIndex: record.payment.txIndex ?? null, owner: spec.owner, componentName: component.componentName, [field]: component[field],
      });
    }
  }
  return results;
}

/** A use without its chain position. */
function withoutPosition(use) {
  const rest = { ...use };
  delete rest.height;
  delete rest.txIndex;
  return rest;
}

/**
 * The uses mined before a chain position: below its height, or at it and
 * earlier in its block when the position has a transaction index. What the
 * decider reads, so that a message decided late on one node and early on
 * another meets the same uses.
 * @param {Array<{height: number, txIndex: ?number}>} uses
 * @param {{height: number, txIndex?: number}} before
 * @returns {object[]} each use without its chain position
 */
function sealedUsesBefore(uses, before) {
  return uses
    .filter((use) => use.height < before.height
      || (use.height === before.height && Number.isInteger(use.txIndex) && use.txIndex < before.txIndex))
    .map(withoutPosition);
}

/** Every use of a sealed field in the stored messages, without its chain position. */
async function listHistoricalV7Sealed(field) {
  return (await listV7SealedUses(field)).map(withoutPosition);
}

module.exports = {
  sweepOffListRows,
  hydrate,
  getApplicationOwner,
  getApplicationOwnerByIdentity,
  removeAppInstallingErrorRecords,
  // installed apps
  // messages
  getAppMessage,
  getPermanentMessage,
  getTempMessage,
  getTempMessageByName,
  carriedManifestRanks,
  listAppMessagesByName,
  // ingress attestations
  storeIngressAttestation,
  confirmIngressAttestations,
  listIngressAttestations,
  listIngressAttestationsByApp,
  listIngressAttestationDigests,
  listIngressAttestationsForBuckets,
  // upsert + errors
  upsertAppInstallingErrorLocations,
  // the running set, derived from the app state event log
  appLocationFromEvents,
  ownAnnouncedEntries,
  placementEvidence,
  countRunningByApp,
  removeInstallingLocation,
  // conflict checks
  // secrets
  listLiveV7Sealed,
  listHistoricalV7Sealed,
  listV7SealedUses,
  sealedUsesBefore,
};
