import { MongoClient } from 'mongodb';
import {
  AppMessages, AppRegistry, HostedInstances, InstanceResourceStore, PAYMENT_WINDOW_MS, POOL_FIELDS, RegisteredSpec, REGISTRY_DERIVED_FIELDS, StorageProvider, toMongoFilter, toMongoUpdate,
} from '@runonflux/flux-spec-backend';
import { Chain } from '@runonflux/flux-spec';
import { getSubnetConfig } from './subnet-config.js';

// The app registry's stored form of a record: the form FluxOS's registry writes,
// and the only one its indexed reads find. The harness fleet runs the harness chain.
function storedRecord(spec) {
  return AppRegistry.toStored(RegisteredSpec.deserialize(spec, { chain: Chain.HARNESS }));
}

const MONGO_URL = process.env.MONGO_URL || `mongodb://${getSubnetConfig().mongo}:27017`;

let sharedClient = null;

// The checkpoints FluxOS passes just before renaming a staging collection over a
// live one, and the staging collections themselves.
const SWAP_CHECKPOINTS = ['ipLocation:beforeSwap', 'addressRecord:beforeSwap'];
const STAGING_COLLECTIONS = new Set(['ipranges_next', 'fluxnodeaddresses_rebuild']);

async function getClient() {
  if (!sharedClient) {
    sharedClient = new MongoClient(MONGO_URL);
    await sharedClient.connect();
  }
  return sharedClient;
}

export async function closeDb() {
  if (sharedClient) {
    await sharedClient.close();
    sharedClient = null;
  }
}

// One flux-spec store over the node's collection for it, read and written as the
// node's own store does, so what a suite seeds or reads has the node's shape.
class StoreCollection extends StorageProvider {
  #store;

  #collection;

  constructor(store, collection) {
    super();
    this.#store = store;
    this.#collection = collection;
  }

  #of(store) {
    if (store !== this.#store) throw new Error(`StoreCollection(${this.#store}): no store ${store}`);
    return this.#collection;
  }

  async find(store, query, { fields, sort, limit } = {}) {
    let cursor = this.#of(store).find(toMongoFilter(query), { projection: projectionOf(fields) });
    if (sort) cursor = cursor.sort(sort);
    if (limit !== undefined) cursor = cursor.limit(limit);
    return cursor.toArray();
  }

  async findOne(store, query, { fields, sort } = {}) {
    return this.#of(store).findOne(toMongoFilter(query), { projection: projectionOf(fields), ...(sort && { sort }) });
  }

  async count(store, query) {
    return this.#of(store).countDocuments(toMongoFilter(query));
  }

  async insert(store, records) {
    if (records.length) await this.#of(store).insertMany(records.map((record) => ({ ...record })));
  }

  async replace(store, query, record, { upsert = false } = {}) {
    await this.#of(store).replaceOne(toMongoFilter(query), { ...record }, { upsert });
  }

  async update(store, query, change) {
    const update = toMongoUpdate(change);
    if (!update) return this.#of(store).countDocuments(toMongoFilter(query));
    return (await this.#of(store).updateMany(toMongoFilter(query), update)).matchedCount;
  }

  // Each change as update applies it, in one write; a change that sets and unsets
  // nothing writes nothing, and its records are counted.
  async updateEach(store, changes) {
    const writes = [];
    let counted = 0;
    for (const { query, change } of changes) {
      const update = toMongoUpdate(change);
      if (update) {
        writes.push({ updateMany: { filter: toMongoFilter(query), update } });
      } else {
        // eslint-disable-next-line no-await-in-loop
        counted += await this.#of(store).countDocuments(toMongoFilter(query));
      }
    }
    if (writes.length === 0) return counted;
    return counted + (await this.#of(store).bulkWrite(writes, { ordered: true })).matchedCount;
  }

  async remove(store, query) {
    return (await this.#of(store).deleteMany(toMongoFilter(query))).deletedCount;
  }
}

function projectionOf(fields) {
  return fields ? Object.fromEntries([['_id', 0], ...fields.map((field) => [field, 1])]) : { _id: 0 };
}

// What a node holds of a message as it arrived: the contents, and the pool facts
// a row carries. A row naming no payment window takes the one its timestamp gives.
function pooledParts(row) {
  const pool = Object.fromEntries(POOL_FIELDS.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]));
  const contents = Object.fromEntries(Object.entries(row).filter(([field]) => !POOL_FIELDS.includes(field) && field !== 'expireAt'));
  return {
    contents,
    pool: {
      receivedAt: new Date(),
      payableUntil: new Date(row.timestamp + PAYMENT_WINDOW_MS),
      ...pool,
    },
  };
}

// An address field naming the node at bareIp, with or without its port.
const atAddress = (bareIp) => ({ $regex: `^${bareIp.replace(/\./g, '\\.')}(:|$)` });
// A node's location record is its one running announcement, which lists every app
// at its address. Takes the address with or without the port.
const runningAnnouncement = (appName, ip) => ({
  type: 'apprunning', ip: atAddress(String(ip).replace(/:\d+$/, '')), 'data.apps.name': appName,
});
// The location rows one stored running announcement gives: one per app it names.
const locationRows = (event) => (event.data?.apps ?? []).map((app) => ({
  name: app.name, hash: app.hash, runningSince: app.runningSince, ip: event.ip, broadcastedAt: event.broadcastedAt,
}));
// Payments as the scan records them: an entry naming no txIndex is placed after the
// earlier entries at its height.
function placedPayments(entries) {
  const nextAtHeight = new Map();
  return entries.map((entry) => {
    let { txIndex } = entry;
    if (!Number.isInteger(txIndex)) {
      txIndex = nextAtHeight.get(entry.height) ?? 0;
      nextAtHeight.set(entry.height, txIndex + 1);
    }
    return {
      hash: entry.hash, txid: entry.txid, height: entry.height, txIndex, value: entry.value,
      ...(Number.isFinite(entry.blockTime) ? { blockTime: entry.blockTime } : {}),
    };
  });
}
// A permanent message's contents: the message without its payment's fields.
const contentsOf = ({
  txid, height, valueSat, ...contents
}) => contents;

// An app role's published grant records: its founding or ordinal row, and a held
// term's row per world, whose key ends `@<generation>:<height>`.
const masterleaseRows = (identity, role) => ({
  type: 'masterlease',
  dedupKey: { $regex: `^masterlease:${identity}/${role}(@|$)` },
});

export function dbClient(nodeNum) {
  const prefix = `node${String(nodeNum).padStart(2, '0')}_`;

  const dbNames = {
    local: `${prefix}zelfluxlocal`,
    explorer: `${prefix}zelcashdata`,
    appsLocal: `${prefix}localzelapps`,
    appsGlobal: `${prefix}globalzelapps`,
    chainparams: `${prefix}chainparams`,
  };

  async function db(name) {
    const client = await getClient();
    return client.db(dbNames[name]);
  }

  return {
    prefix,
    dbNames,
    // Makes this node's databases a copy of another node's, as a machine started
    // from a clone of that node's disk holds them. For a node not yet started.
    //
    // FluxOS replaces three collections whole, by renaming a staging collection
    // over the live one: the app registry, the IP location table and the address
    // record. A rename over a collection being read ends the read. The source's
    // three swaps are held at their checkpoints for the copy, so none starts its
    // rename while the copy runs; a swap already past its checkpoint when the hold
    // took effect renames once more at most. The copy compares every collection's
    // uuid before and after, and copies again while one changed: three writers
    // allow at most three such passes. Staging collections are scratch each
    // writer drops and refills before use, and are not copied.
    //
    // @param {number} sourceNum The source node's number.
    // @param {object} sourceClient The source node's client, which holds the checkpoints.
    async cloneFrom(sourceNum, sourceClient) {
      const client = await getClient();
      const source = dbClient(sourceNum);
      const uuids = async () => {
        const seen = new Map();
        // eslint-disable-next-line no-restricted-syntax
        for (const name of Object.keys(dbNames)) {
          // eslint-disable-next-line no-await-in-loop
          const collections = await client.db(source.dbNames[name]).listCollections({ type: 'collection' }).toArray();
          collections
            .filter(({ name: collection }) => !STAGING_COLLECTIONS.has(collection))
            .forEach(({ name: collection, info }) => seen.set(`${name}.${collection}`, info.uuid.toString('hex')));
        }
        return seen;
      };
      const copy = async () => {
        // eslint-disable-next-line no-restricted-syntax
        for (const name of Object.keys(dbNames)) {
          const from = client.db(source.dbNames[name]);
          // eslint-disable-next-line no-await-in-loop
          await client.db(dbNames[name]).dropDatabase();
          // eslint-disable-next-line no-await-in-loop
          const collections = await from.listCollections({ type: 'collection' }, { nameOnly: true }).toArray();
          // eslint-disable-next-line no-restricted-syntax
          for (const { name: collection } of collections.filter((c) => !STAGING_COLLECTIONS.has(c.name))) {
            // eslint-disable-next-line no-await-in-loop
            await from.collection(collection).aggregate([{ $out: { db: dbNames[name], coll: collection } }]).toArray();
          }
        }
      };
      const unchanged = (before, after) => before.size === after.size
        && [...before].every(([key, uuid]) => after.get(key) === uuid);

      await Promise.all(SWAP_CHECKPOINTS.map((name) => sourceClient.holdCheckpoint(name)));
      try {
        for (let pass = 1; pass <= SWAP_CHECKPOINTS.length + 1; pass += 1) {
          // eslint-disable-next-line no-await-in-loop
          const before = await uuids();
          // eslint-disable-next-line no-await-in-loop
          const copied = await copy().then(() => true, (err) => {
            if (!/renamed|dropped|NamespaceNotFound|QueryPlanKilled/i.test(err.message)) throw err;
            return false;
          });
          // eslint-disable-next-line no-await-in-loop
          if (copied && unchanged(before, await uuids())) return;
        }
        throw new Error(`cloneFrom: node ${sourceNum} replaced a collection on every pass with its swaps held`);
      } finally {
        await Promise.all(SWAP_CHECKPOINTS.map((name) => sourceClient.releaseCheckpoint(name).catch(() => {})));
      }
    },

    // The app messages this node holds: one record per hash, the chain's
    // payment and the contents as separate halves (`paid`, `held`).
    async messages() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appmessages');
    },

    // An app's founding record on this node: its anchors (photos by height),
    // its component pins and the heights it last recorded and mapped.
    async foundingRecord(identity) {
      return (await db('local')).collection('foundingcommittees').findOne({ _id: identity });
    },

    // The payments the scan recorded: all of them, those whose contents the
    // node holds, those still to fetch, and those marked not found.
    async hashCounts() {
      const col = await this.messages();
      const [total, resolved, missing, notFound] = await Promise.all([
        col.countDocuments({ paid: true }),
        col.countDocuments({ paid: true, held: true }),
        col.countDocuments({ paid: true, held: false, messageNotFound: { $ne: true } }),
        col.countDocuments({ paid: true, messageNotFound: true }),
      ]);
      return { total, resolved, missing, notFound };
    },

    // The node's record of the UPnP mappings it asked its router for: one document
    // per `port/protocol`, written as upnpMappingRecord writes it, the record marked
    // as covering the router so that the start's cleanup reads it alone.
    async recordUpnpMappings(records) {
      const col = (await db('local')).collection('upnpmappings');
      // eslint-disable-next-line no-restricted-syntax
      for (const record of records) {
        const protocol = String(record.protocol || 'TCP').toUpperCase();
        // eslint-disable-next-line no-await-in-loop
        await col.updateOne({ _id: `${record.port}/${protocol}` }, { $set: { ...record, protocol } }, { upsert: true });
      }
      await col.updateOne({ _id: 'complete' }, { $set: { at: new Date() } }, { upsert: true });
    },

    // One mapping's record, or null once it has ended.
    async upnpMappingRecord(port, protocol = 'TCP') {
      const col = (await db('local')).collection('upnpmappings');
      return col.findOne({ _id: `${port}/${String(protocol).toUpperCase()}` });
    },

    // The address the node last adopted as its own, and the one it moved from.
    async ownAddressRecord() {
      const localDb = await db('local');
      return localDb.collection('ownaddress').findOne({ _id: 'own' });
    },

    // The external IP this node last recorded as its own, or null.
    async lastKnownIp() {
      const localDb = await db('local');
      const record = await localDb.collection('nodeidentity').findOne({ _id: 'lastKnownIp' });
      return record?.ip ?? null;
    },

    // Forget that record, as a node that has never kept one.
    async forgetOwnAddress() {
      const localDb = await db('local');
      await localDb.collection('ownaddress').deleteMany({});
    },

    // The node keeps no record of when it was last alive, as on a node whose FluxOS
    // never wrote one: its next boot reads as a first boot.
    async forgetHeartbeat() {
      const localDb = await db('local');
      await localDb.collection('nodestartuptracker').deleteOne({ _id: 'heartbeat' });
    },

    // The node's own geolocation record: what it decided about its address.
    async nodeGeolocation() {
      const localDb = await db('local');
      return localDb.collection('geolocation').findOne({ _id: 'nodeGeolocation' });
    },

    async explorerHeight() {
      const explorerDb = await db('explorer');
      const doc = await explorerDb.collection('scannedheight').findOne({});
      return doc?.generalScannedHeight ?? 0;
    },

    // Wipe one register cell's journal row — the wiped-journal referee: it
    // still ANSWERS asks (no_grant) but holds no accepted grant, which is
    // exactly the answering-empty shape the repair chore re-seats.
    async wipeQuorumGrantRegister(key) {
      const localDb = await db('local');
      const res = await localDb.collection('quorumgrants').deleteOne({ _id: key });
      return res.deletedCount;
    },

    // The identity of the app the registry lists under a name: what grant
    // keys, lease records and generation records are keyed by. Every
    // registration's is its uuid's, whatever version registered it.
    async identityOf(appName) {
      return (await this.getGlobalApp(appName))?.identity ?? null;
    },

    // The published masterlease record's roster, as THIS node has synced it.
    // The self-verifying heal proof (quorum-signed acceptances) rides here —
    // a register's own journaled chain is trusted and deliberately bare.
    async getMasterleaseRoster(identity, role) {
      const globalDb = await db('appsGlobal');
      const row = await globalDb.collection('appstateevents').findOne(
        masterleaseRows(identity, role),
        { sort: { broadcastedAt: -1 } },
      );
      return row?.data?.roster ?? null;
    },

    // The whole published record as THIS node has synced it — how a suite
    // asserts a node CONVERGED on the change-driven record (published once;
    // a node that missed it must be backfilled by the app-state sync).
    async getMasterleaseRecord(identity, role) {
      const globalDb = await db('appsGlobal');
      const row = await globalDb.collection('appstateevents').findOne(
        masterleaseRows(identity, role),
        { sort: { broadcastedAt: -1 } },
      );
      // the row holds the record as signed, with this node's verdict beside it
      return row?.data ? { ...row.data, proofRank: row.proofRank, verified: row.verified } : null;
    },

    // Delete this node's synced copy of the record — stages "the node missed
    // the one-time gossip" without any partition timing.
    async wipeMasterleaseRecord(identity, role) {
      const globalDb = await db('appsGlobal');
      const res = await globalDb.collection('appstateevents').deleteMany(masterleaseRows(identity, role));
      return res.deletedCount;
    },

    // This node's synced nodedown certificate rows for a subject (all incidents,
    // newest and lapsed alike — standing-ness is derived, never materialized).
    // RELEASED-FLEET COMPATIBILITY: delete with appMessaging/releasedFleetSigterm
    // (suite 3407 reads these two).
    // The app state events this node stored of a type for a node, by its bare IP
    // with or without the port: a released node stores a fluxnodesigterm it acted
    // on as type 'sigterm'.
    async appStateEventsAt(type, bareIp) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').find({ type, ip: atAddress(bareIp) }).toArray();
    },
    // The running-location rows a released node holds for a node, by its bare IP
    // with or without the port, with the expireAt a fluxnodesigterm shortens.
    async releasedLocationRows(bareIp) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappslocation').find({ ip: atAddress(bareIp) }).toArray();
    },
    async getNodeDownRecords(subject) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents')
        .find({ type: 'nodedown', subject }, { projection: { _id: 0 } }).toArray();
    },

    // Where the subject's latest record stands, derived as the store derives it
    // (nodeDownStore.recordStateFor): 'none' with no unexpired row, 'refuted'
    // when an app-running announcement from the subject was stored at or after
    // the newest row's broadcast, 'standing' otherwise. A standing record makes
    // the store refuse the next certificate as already_standing, so a suite
    // that stages a second death waits for the first's refutation everywhere.
    async getNodeDownRecordState(subject) {
      const globalDb = await db('appsGlobal');
      const events = globalDb.collection('appstateevents');
      const now = Date.now();
      const rows = (await events.find({ type: 'nodedown', subject }).toArray())
        .filter((row) => new Date(row.expireAt).getTime() > now);
      if (!rows.length) return 'none';
      const newest = rows.reduce((a, b) => (new Date(b.broadcastedAt) > new Date(a.broadcastedAt) ? b : a));
      // The node's own reading: an app announcement or the subject's alive record,
      // stamped at or after the certificate, refutes it.
      const refutation = await events.findOne({
        type: { $in: ['apprunning', 'nodealive'] }, outpoint: subject, broadcastedAt: { $gte: new Date(newest.broadcastedAt) },
      });
      return refutation ? 'refuted' : 'standing';
    },

    // Delete this node's synced copy of a subject's certificates — stages "the
    // node missed the one-flood gossip" so a boot must recover them over sync.
    async wipeNodeDownRecords(subject) {
      const globalDb = await db('appsGlobal');
      const res = await globalDb.collection('appstateevents')
        .deleteMany({ type: 'nodedown', subject });
      return res.deletedCount;
    },

    async permanentMessageCount() {
      return (await this.messages()).countDocuments({ paid: true, held: true });
    },

    // This node's permanent record of one app message. Promotion stores it
    // BEFORE deciding whether the message was paid for, so its arrival is the
    // signal that the pricing verdict has been reached — which is what lets a
    // test assert a message was refused without waiting out a timeout.
    async getPermanentMessage(hash) {
      return (await this.messages()).findOne({ hash, paid: true, held: true }, { projection: { _id: 0 } });
    },

    // This node's registry row for an app — the materialized global state, with
    // the fields the API projection drops. `registeredAt` is the app's current
    // term start, so it is what says whether an update renewed the app.
    async getGlobalApp(appName) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation')
        .findOne({ name: appName }, { projection: { _id: 0 } });
    },

    // A component's key, as this node names it. The hosted instance keys each
    // component it holds; one stored before keys is keyed by its names. Before the
    // node installs the app, a component of an app whose spec is still v1-v8 is
    // keyed by its name, since only a v9 update continues a component under a new
    // one. Null otherwise, and while the node holds no row.
    async componentKey(appName, componentName) {
      const installed = await this.getLocalApp(appName);
      if (installed) return installed.componentKeys ? (installed.componentKeys[componentName] ?? null) : componentName;
      const app = await this.getGlobalApp(appName);
      if (!app) return null;
      if (!Number.isInteger(app.version)) {
        throw new Error(`componentKey(${appName}): the row states no spec version`);
      }
      return app.version < 9 ? componentName : null;
    },

    // flux-spec's InstanceResourceStore over what this node recorded it created for
    // each instance it hosts, under the names it created it with.
    async instanceResourceStore() {
      const collection = (await db('appsLocal')).collection('zelappsinstanceresources');
      return new InstanceResourceStore(new StoreCollection(InstanceResourceStore.STORE, collection));
    },

    // The syncthing folder id this node recorded for the component a container
    // identifier names. Null while it has recorded none for it.
    async componentFolderId(identifier) {
      const resources = await (await this.instanceResourceStore()).byIdentifier(identifier);
      return resources?.blockOf(identifier)?.syncFolder?.id ?? null;
    },

    // The container identifier of one component, `<component key>_<identity>[_<replica>]`,
    // from this node's registration row and the component's key: the docker name, the
    // appdata directory under the apps folder and the backing image are all named by
    // it. Null while the node holds no row or the component has no key.
    async appContainerName(appName, componentName, replica = null) {
      if (typeof componentName !== 'string' || componentName === '') {
        throw new Error(`appContainerName(${appName}): name the component whose container it is`);
      }
      const app = await this.getGlobalApp(appName);
      if (!app) return null;
      if (typeof app.identity !== 'string') {
        throw new Error(`appContainerName(${appName}): the row states no identity`);
      }
      const key = await this.componentKey(appName, componentName);
      if (key === null) return null;
      const base = `${key}_${app.identity}`;
      return replica != null ? `${base}_${replica}` : base;
    },

    // Writes the app history a release before v9 keeps, in its collections,
    // shapes and indexes: the payment index, the permanent messages and the app
    // list (see app-corpus.js). For a node that has not booted yet.
    async seedLegacyAppStore({
      payments, messages, listed, indexes,
    }) {
      const explorerDb = await db('explorer');
      const globalDb = await db('appsGlobal');
      const batches = async (collection, rows) => {
        for (let i = 0; i < rows.length; i += 5000) {
          // eslint-disable-next-line no-await-in-loop
          await collection.insertMany(rows.slice(i, i + 5000).map((row) => ({ ...row })), { ordered: false });
        }
      };
      const collections = {
        payments: explorerDb.collection('zelappshashes'),
        messages: globalDb.collection('zelappsmessages'),
        listed: globalDb.collection('zelappsinformation'),
      };
      await batches(collections.payments, payments);
      await batches(collections.messages, messages);
      await batches(collections.listed, listed);
      for (const [store, specs] of Object.entries(indexes ?? {})) {
        // eslint-disable-next-line no-await-in-loop
        if (specs.length) await collections[store].createIndexes(specs);
      }
    },

    // This node's stored decision on a paid app message, or null when it holds
    // none: what the decider wrote, read where no route serves it.
    async decision(hash) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appdecisions').findOne({ hash }, { projection: { _id: 0 } });
    },

    // Remove this node's decision on a paid app message, as a record carried
    // from a release before v9 holds none. For a node whose FluxOS is about to
    // start: a running decider decides the message again on its next pass.
    async removeDecision(hash) {
      const globalDb = await db('appsGlobal');
      const { deletedCount } = await globalDb.collection('appdecisions').deleteOne({ hash });
      if (deletedCount !== 1) throw new Error(`no decision on ${hash}`);
    },

    // The version the app on this node's registration row was registered with:
    // the spec version of the first message the decider applied for the row's
    // uuid, as the node reads it when it names the app's components.
    async registrationVersion(appName) {
      const app = await this.getGlobalApp(appName);
      if (!app) return null;
      const globalDb = await db('appsGlobal');
      const registration = await globalDb.collection('appdecisions')
        .find({ name: appName.toLowerCase(), decision: 'applied', uuid: app.uuid })
        .sort({ height: 1, txIndex: 1 }).limit(1).toArray();
      if (!registration.length) {
        throw new Error(`registrationVersion(${appName}): no applied decision registers the row's app`);
      }
      const message = await this.getPermanentMessage(registration[0].hash);
      const version = message?.appSpecifications?.version;
      if (!Number.isInteger(version)) {
        throw new Error(`registrationVersion(${appName}): the registration message states no spec version`);
      }
      return version;
    },

    // The syncthing folder id of one component, fixed by the version the app was
    // registered with and built from the component's key: an app registered before
    // v9 keeps its 8.x container name, `flux<key>_<name>[_<replica>]`, so that every
    // node running it names the folder alike; a v9 registration's is its container
    // identifier.
    async appFolderId(appName, componentName, replica = null) {
      if (typeof componentName !== 'string' || componentName === '') {
        throw new Error(`appFolderId(${appName}): name the component whose folder it is`);
      }
      const registrationVersion = await this.registrationVersion(appName);
      if (registrationVersion === null) return null;
      if (registrationVersion < 9) {
        const key = await this.componentKey(appName, componentName);
        if (key === null) return null;
        const base = `flux${key}_${appName}`;
        return replica != null ? `${base}_${replica}` : base;
      }
      return this.appContainerName(appName, componentName, replica);
    },

    async appSpecCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').countDocuments({});
    },

    // flux-spec's AppMessages over this node's message records.
    async appMessageStore() {
      return new AppMessages(new StoreCollection(AppMessages.STORE, await this.messages()));
    },

    // A release before v9 keeps the unpaid messages it holds in a collection of
    // their own; a v9 node holds each as a record nothing has paid for. The
    // pending helpers below read whichever this node's release keeps.
    async releaseTemporaryMessages() {
      return (await db('appsGlobal')).collection('zelappstemporarymessages');
    },

    // A pending app message as the node stores it, client tag included, or null.
    async pendingMessage(hash) {
      const record = await (await this.appMessageStore()).byHash(hash);
      if (record) return record.isHeld && !record.isPaid ? record.temporaryForm() : null;
      return (await this.releaseTemporaryMessages()).findOne({ hash }, { projection: { _id: 0 } });
    },

    async tempMessageCount() {
      return (await this.messages()).countDocuments({ held: true, paid: false });
    },

    // How many pending app messages the node stores that match a query on their stored fields.
    async pendingMessageCount(query) {
      const [held, released] = await Promise.all([
        (await this.messages()).countDocuments({ ...query, held: true, paid: false }),
        (await this.releaseTemporaryMessages()).countDocuments(query),
      ]);
      return held + released;
    },

    // Pending app messages as a v9 node stores those it took: rows of contents
    // with any pool facts (receivedAt, payableUntil, clientTag, origin, ...).
    async seedTempMessages(rows) {
      const store = await this.appMessageStore();
      for (const row of rows) {
        const { contents, pool } = pooledParts(row);
        // eslint-disable-next-line no-await-in-loop
        const { stored } = await store.storeContents(contents, pool);
        if (!stored) throw new Error(`seedTempMessages: node ${nodeNum} already holds ${row.hash}`);
      }
    },

    async tempMessageHashes() {
      const [held, released] = await Promise.all([
        (await this.messages()).find({ held: true, paid: false }, { projection: { _id: 0, hash: 1 } }).toArray(),
        (await this.releaseTemporaryMessages()).find({}, { projection: { _id: 0, hash: 1 } }).toArray(),
      ]);
      return [...held, ...released].map((row) => row.hash).sort();
    },

    async heldMessageHashes() {
      const globalDb = await db('appsGlobal');
      const rows = await globalDb.collection('zelappsheldmessages').find({}, { projection: { _id: 0, 'message.hash': 1 } }).toArray();
      return rows.map((row) => row.message.hash).sort();
    },
    async installingCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsinstallinglocations').countDocuments({});
    },

    // This node's view of who claims to be installing an app (the rows
    // fluxappinstalling messages upsert). Cleared claims and the winner's
    // running broadcast both delete rows here, so an empty result after
    // convergence means every seat was released, not TTL'd.
    async getAppInstallingLocations(appName) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsinstallinglocations').find({ name: appName }).toArray();
    },

    async installingErrorCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsInstallingErrorsLocations').countDocuments({});
    },

    async localAppCount() {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation').countDocuments({});
    },

    // The names of the apps this node holds, from its own table: the route that
    // lists them is cached, and this is not.
    async localAppNames() {
      const localDb = await db('appsLocal');
      const rows = await localDb.collection('zelappsinformation').find({}, { projection: { _id: 0, name: 1 } }).toArray();
      return rows.map((row) => row.name);
    },

    // This node's record of the address's running announcement, which names the
    // app, stays unexpired for `ms` from now, as a production record does across a
    // restart the harness's compressed record would not outlive. An announcement
    // lists every app at its address, so all of them stay. Resolves to how many
    // rows were found.
    async extendAppLocation(appName, ip, ms) {
      const globalDb = await db('appsGlobal');
      const { matchedCount } = await globalDb.collection('appstateevents')
        .updateMany(runningAnnouncement(appName, ip), { $set: { expireAt: new Date(Date.now() + ms) } });
      return matchedCount;
    },

    // A location's expiry on this node: the address's running announcement, which
    // names the app, is gone, as the TTL index removes it. An announcement lists
    // every app at its address, so all of them go. Resolves to how many rows went.
    async expireAppLocation(appName, ip) {
      const globalDb = await db('appsGlobal');
      const { deletedCount } = await globalDb.collection('appstateevents')
        .deleteMany(runningAnnouncement(appName, ip));
      return deletedCount;
    },

    // The restart attempts this node's reconciler has recorded for a component:
    // the burst window and the backoff ladder, as many entries as each holds.
    async restartAttempts(identifier) {
      const localDb = await db('appsLocal');
      const state = await localDb.collection('zelappsruntimestate').findOne({ identifier });
      return {
        burst: (state?.autoRestartWindow ?? []).length,
        rungs: (state?.restartHistory ?? []).length,
      };
    },

    // Whether an unfinished restore holds the component: true, false, or null
    // where the node has no runtime record of it.
    async restoreUnfinished(identifier) {
      const localDb = await db('appsLocal');
      const state = await localDb.collection('zelappsruntimestate').findOne({ identifier });
      return state ? state.restoreUnfinished === true : null;
    },

    // This node's app state event log, filtered.
    async appStateEvents(query = {}) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').find(query).toArray();
    },

    // This node's stored state events for one node, optionally of one type.
    async getAppStateEvents({ ip, type } = {}) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').find({ ip, ...(type ? { type } : {}) }).toArray();
    },

    // This node's installed-app row. Its `hash` is the spec message the node
    // actually runs — after an update confirms, the reconcile sweep rewrites the
    // row to the new spec, so hash catching up to the update hash IS adoption.
    async getLocalApp(appName) {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation').findOne({ name: appName }, { projection: { _id: 0 } });
    },

    // Every installed row for the app on this node, one per deployed identity.
    // The single-row read above cannot say WHICH sibling it returned on a
    // co-located node, so per-identity assertions read these instead.
    // Every local app row, not one app's. The count says a row vanished; this says
    // WHICH — the difference between "an app is gone" and a name to grep the logs for.
    async listLocalApps() {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation')
        .find({}, { projection: { _id: 0, name: 1, hash: 1 } }).toArray();
    },

    async getLocalApps(appName) {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation')
        .find({ name: appName }, { projection: { _id: 0 } }).toArray();
    },

    async eventCounts() {
      const globalDb = await db('appsGlobal');
      const col = globalDb.collection('appstateevents');
      const hasCollection = await globalDb.listCollections({ name: 'appstateevents' }).hasNext();
      if (!hasCollection) return { total: 0 };
      const total = await col.countDocuments({});
      return { total };
    },

    async chainMessageCount() {
      const cpDb = await db('chainparams');
      const hasCollection = await cpDb.listCollections({ name: 'chainmessages' }).hasNext();
      if (!hasCollection) return 0;
      return cpDb.collection('chainmessages').countDocuments({});
    },

    async chainMessages() {
      const cpDb = await db('chainparams');
      const hasCollection = await cpDb.listCollections({ name: 'chainmessages' }).hasNext();
      if (!hasCollection) return [];
      return cpDb.collection('chainmessages').find({}).toArray();
    },

    // residentialNodeDosService's settling window. Persisted so that restarting
    // FluxOS cannot restart the clock; a suite reads it to tell "held" from
    // "evacuating", and writes it to put the window in the past.
    async residentialMarker() {
      const localDb = await db('local');
      return localDb.collection('nodestartuptracker').findOne({ _id: 'residentialDos' });
    },

    // Serve the settling window without waiting it out.
    //
    // The gate counts time the node OBSERVED the verdict, not time that passed,
    // so backdating residentialSince alone no longer serves it - that field is
    // kept for the operator reading the record. observedMs is what the node
    // compares against residentialSettleMs, and lastConfirmedAt is set to now so
    // the node's next tick credits nothing on top and the total stays put.
    async serveSettleWindow(observedMs = 48 * 60 * 60 * 1000) {
      const localDb = await db('local');
      const now = Date.now();
      await localDb.collection('nodestartuptracker').updateOne(
        { _id: 'residentialDos' },
        { $set: { residentialSince: now - observedMs, lastConfirmedAt: now, observedMs } },
        { upsert: true },
      );
    },

    async geolocation() {
      const localDb = await db('local');
      return localDb.collection('geolocation').findOne({ _id: 'nodeGeolocation' });
    },

    async clearExplorer() {
      const explorerDb = await db('explorer');
      const collections = await explorerDb.listCollections().toArray();
      for (const col of collections) {
        if (col.name !== 'scannedheight') {
          await explorerDb.collection(col.name).deleteMany({});
        }
      }
    },

    async clearAppsGlobal() {
      const globalDb = await db('appsGlobal');
      const collections = await globalDb.listCollections().toArray();
      for (const col of collections) {
        await globalDb.collection(col.name).deleteMany({});
      }
    },

    async clearAll() {
      await this.clearExplorer();
      await this.clearAppsGlobal();
      const localDb = await db('appsLocal');
      const localCols = await localDb.listCollections().toArray();
      for (const col of localCols) {
        await localDb.collection(col.name).deleteMany({});
      }
    },

    async seedScannedHeight(height) {
      const explorerDb = await db('explorer');
      await explorerDb.collection('scannedheight').updateOne(
        {},
        { $set: { generalScannedHeight: height } },
        { upsert: true },
      );
    },

    // This node's payment record for an app message hash, as the scan wrote it
    // and the voids and the sync have marked it, with `message` saying whether
    // the node holds the contents. Null while the node holds no payment.
    async appHashRecord(hash) {
      const record = await (await this.messages()).findOne({ hash, paid: true }, { projection: { _id: 0 } });
      return record ? { ...record, message: record.held === true } : null;
    },

    // Remove a payment record's position, leaving it as a record made before
    // positions were recorded.
    async unsetTxIndex(hash) {
      const result = await (await this.messages()).updateOne({ hash, paid: true }, { $unset: { txIndex: '' } });
      if (result.matchedCount !== 1) throw new Error(`no payment record for ${hash}`);
    },

    // Record a payment at another height, as a record written from a block that later left the
    // chain carries it. The contents are on the same record, so they move with it.
    async setAppHashHeight(hash, height) {
      const result = await (await this.messages()).updateOne({ hash, paid: true }, { $set: { height } });
      if (result.matchedCount !== 1) throw new Error(`no payment record for ${hash}`);
    },

    // Mark a payment record as one whose transaction the chain does not hold.
    async markNotOnChain(hash) {
      const result = await (await this.messages()).updateOne({ hash, paid: true }, { $set: { notOnChain: true } });
      if (result.matchedCount !== 1) throw new Error(`no payment record for ${hash}`);
    },

    // Every registry row this node holds for an app, straight from its store.
    async appSpecRows(name) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').find({ name }, { projection: { _id: 0 } }).toArray();
    },

    // Takes the contents off a paid record, so the node must fetch them again.
    async deletePermanentMessage(hash) {
      await (await this.messages()).updateOne(
        { hash, paid: true },
        {
          $set: { held: false, messageNotFound: false },
          $unset: {
            type: '', version: '', appSpecifications: '', contentHash: '', timestamp: '', extend: '', signature: '', arcaneAttestation: '', contentManifest: '', nameKey: '',
          },
        },
      );
    },

    // Every unpromoted copy of a message this node holds; answers how many there were.
    async deleteTemporaryMessages(hash) {
      const [held, released] = await Promise.all([
        (await this.messages()).deleteMany({ hash, held: true, paid: false }),
        (await this.releaseTemporaryMessages()).deleteMany({ hash }),
      ]);
      return held.deletedCount + released.deletedCount;
    },

    async deleteAppHash(hash) {
      await (await this.messages()).deleteOne({ hash });
    },

    async writeHeartbeat({ lastAlive, shutdownReason, machineBootId }) {
      const localDb = await db('local');
      const update = { lastAlive };
      if (shutdownReason !== undefined) update.shutdownReason = shutdownReason;
      if (machineBootId !== undefined) update.machineBootId = machineBootId;
      await localDb.collection('nodestartuptracker').updateOne(
        { _id: 'heartbeat' },
        { $set: update },
        { upsert: true },
      );
    },

    // The specification row this node holds for one app, as the record was
    // written. What a replayed message has to produce on a node that was never
    // given the message.
    async globalAppSpec(name) {
      const globalDb = await db('appsGlobal');
      const stored = await globalDb.collection('zelappsinformation').findOne({ nameKey: name.toLowerCase() }, { projection: { _id: 0 } });
      if (!stored) return null;
      for (const field of REGISTRY_DERIVED_FIELDS) delete stored[field];
      return stored;
    },

    // The specification row a node on a release before v9 holds for one app, which
    // it keys by name alone.
    async releasedGlobalAppSpec(name) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').findOne({ name }, { projection: { _id: 0 } });
    },

    async globalAppSpecs() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').find({}, {
        projection: {
          _id: 0, name: 1, hash: 1, height: 1,
        },
      }).toArray();
    },

    // Puts a registry row back to an older specification behind the node's back: a
    // registry out of step with its message log, which only a rebuild repairs. For a
    // suite whose subject is that repair; a specification reaches a node through
    // app-delivery.js.
    async writeStaleGlobalAppSpec(spec) {
      const globalDb = await db('appsGlobal');
      const { _id: _ignored, ...replacement } = spec;
      await globalDb.collection('zelappsinformation').replaceOne({ nameKey: spec.name.toLowerCase() }, storedRecord(replacement), { upsert: true });
    },

    // A message as a release before v9 holds one it received and has not yet seen paid for.
    // A node that has the message from a peer already holds it so, and is left as it is.
    async seedReleaseTemporaryMessage(msg) {
      await (await this.releaseTemporaryMessages()).updateOne({ hash: msg.hash }, { $setOnInsert: { ...msg } }, { upsert: true });
    },

    // One deduplicated tampering incident, as appTamperingRepository.upsertIncident writes it.
    // The enforcer sums `severity` over rows with schemaVersion >= 1, so this is how a suite
    // puts a node over TAMPER_SCORE_THRESHOLD without having to actually tamper with it.
    // detectedAt/lastSeen are real Dates because both carry a 30-day TTL index.
    async seedTamperingIncident({ severity, appName = 'e2etamper', incidentKey } = {}) {
      const localDb = await db('local');
      const now = new Date();
      await localDb.collection('apptamperingevents').insertOne({
        schemaVersion: 1,
        severity,
        appName,
        incidentKey: incidentKey || `e2e-${appName}-${now.getTime()}`,
        detectedAt: now,
        lastSeen: now,
      });
    },

    // What policyStore cached: the payload for a document, or for an artifact the GridFS file
    // id its bytes live under. Lets a suite prove last-known-good is real storage rather than
    // a process-lifetime variable.
    async policyDocument(name) {
      const localDb = await db('local');
      return localDb.collection('policydocuments').findOne({ _id: name });
    },

    // Make a node look like it has never successfully fetched a document, so the next boot
    // falls through to the seed the release shipped.
    async deletePolicyDocument(name) {
      const localDb = await db('local');
      await localDb.collection('policydocuments').deleteOne({ _id: name });
    },

    // v9 content manifests: one row per manifest a node holds, keyed by the app
    // identity and the manifest's hash. The row shape is appsRepository.putContentManifest's:
    // { identity, hash, version, ownedFrom, signer, applied, data, envelope? }; a row held
    // for an app not yet listed has signer null and an expireAt.
    async contentManifestCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appcontentmanifests').countDocuments({});
    },

    // Every manifest row held for the app the registry lists under a name.
    async getContentManifests(appName) {
      const identity = await this.identityOf(appName);
      if (!identity) return [];
      return this.getContentManifestsByIdentity(identity);
    },

    async getContentManifestsByIdentity(identity) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appcontentmanifests').find({ identity }, { projection: { _id: 0 } }).toArray();
    },

    // The highest-ranked row held for the app listed under a name — resolved rows
    // first, by the ownership height then the version — or the one held row. What a
    // suite reads as "the manifest this node holds".
    async getContentManifest(appName) {
      const rows = await this.getContentManifests(appName);
      if (!rows.length) return null;
      const rank = (r) => [r.signer ? 1 : 0, Number(r.ownedFrom ?? 0), Number(r.version ?? 0)];
      return rows.reduce((best, r) => {
        const [bs, bo, bv] = rank(best);
        const [s, o, v] = rank(r);
        return s > bs || (s === bs && (o > bo || (o === bo && v > bv))) ? r : best;
      });
    },

    async getContentManifestByIdentity(identity) {
      const rows = await this.getContentManifestsByIdentity(identity);
      return rows.find((r) => r.signer) ?? rows[0] ?? null;
    },

    // The row marked as delivered to the running app, or null.
    async getAppliedContentManifest(appName) {
      const rows = await this.getContentManifests(appName);
      return rows.find((r) => r.applied === true) ?? null;
    },

    // Seed an appcontentmanifests row directly, in the stored shape, to stage a
    // stale, divergent or held manifest without the live path. For an encrypted app
    // the manifest slots must already be SEALED; an optional envelope enables
    // boot-sync re-serve. `hash` is the plaintext manifest's hash (flux-spec's
    // ContentManifest); a suite that only needs a distinct row may pass any string.
    async seedContentManifest({
      appName, version, manifest, hash, signer, envelope,
    }) {
      const globalDb = await db('appsGlobal');
      const identity = manifest.identity ?? await this.identityOf(appName);
      const row = {
        identity,
        hash: hash ?? `seed-${version}-${Date.now()}`,
        version,
        ownedFrom: manifest.ownedFrom ?? 0,
        signer: signer ?? null,
        applied: false,
        receivedAt: new Date(),
        data: { type: 'fluxappcontentmanifest', appName, manifest },
      };
      if (envelope) row.envelope = envelope;
      if (!row.signer) row.expireAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
      await globalDb.collection('appcontentmanifests').insertOne(row);
    },

    // Remove a global app spec behind the registry's back (appremove/expiry don't
    // clear the global row in a test).
    async deleteGlobalAppSpec(name) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappsinformation').deleteOne({ name });
    },

    // The app message records this node holds, matching a query: each the payment
    // half (txid, height, txIndex, value) and the contents half (type, timestamp,
    // signature, appSpecifications) it has.
    async appMessages(query = {}) {
      const col = await this.messages();
      return col.find(query, { projection: { _id: 0 } }).toArray();
    },

    // How mongod answers the query an AppMessages read sends, on this node's
    // messages: `read(messages)` calls one AppMessages method, whose find is
    // translated as the node's provider translates it and explained.
    async explainAppMessagesRead(read) {
      let asked = null;
      class RecordingProvider extends StorageProvider {
        // eslint-disable-next-line class-methods-use-this
        async find(store, query) {
          asked = { store, query };
          return [];
        }
      }
      await read(new AppMessages(new RecordingProvider()));
      if (asked?.store !== AppMessages.STORE) throw new Error(`explainAppMessagesRead: the read sent no find to ${AppMessages.STORE}`);
      const col = await this.messages();
      const { executionStats } = await col.find(toMongoFilter(asked.query)).explain('executionStats');
      return executionStats;
    },

    // The messages this node holds whose payment it recorded, matching a query.
    async permanentMessages(query = {}) {
      return (await this.messages()).find({ ...query, paid: true, held: true }, { projection: { _id: 0 } }).toArray();
    },

    // The collections of one of the node's databases, by the key `db` takes ('appsGlobal', ...).
    async collectionNames(which) {
      const database = await db(which);
      return (await database.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    },

    // This node's payment records matching a query, each as appHashRecord gives it;
    // `message` in the query asks whether the node holds the contents.
    async appHashRecords(query = {}) {
      const { message, ...rest } = query;
      const filter = { ...rest, paid: true, ...(message === undefined ? {} : { held: message }) };
      const records = await (await this.messages()).find(filter, { projection: { _id: 0 } }).toArray();
      return records.map((record) => ({ ...record, message: record.held === true }));
    },

    // The chain's payments for app message hashes, recorded as the scan records them;
    // an entry naming no txIndex is placed after the earlier entries at its height, and
    // a payment the node already records stands. An entry's messageNotFound is marked.
    // Whether the node holds a message's contents is seedPermanentMessages'.
    async seedAppHashes(entries) {
      const store = await this.appMessageStore();
      await store.recordPayments(placedPayments(entries));
      // eslint-disable-next-line no-restricted-syntax
      for (const entry of entries.filter((e) => e.messageNotFound === true)) {
        // eslint-disable-next-line no-await-in-loop
        await store.markNotFound(entry.hash);
      }
    },

    // Permanent messages as the node holds those it verified: each message's payment
    // recorded and its contents held, a confirmed record.
    async seedPermanentMessages(messages) {
      const store = await this.appMessageStore();
      await store.recordPayments(placedPayments(messages.map((m) => ({
        hash: m.hash, txid: m.txid, height: m.height, value: m.valueSat,
      }))));
      const { alreadyStored } = await store.storeContentsMany(messages.map(contentsOf));
      if (alreadyStored.length) throw new Error(`seedPermanentMessages: node ${nodeNum} already holds ${alreadyStored.join(', ')}`);
    },

    // This node's location rows for an app: one per address whose stored running
    // announcement names it, { name, hash, runningSince, ip, broadcastedAt }.
    async getAppLocations(appName) {
      const events = await (await db('appsGlobal')).collection('appstateevents')
        .find({ type: 'apprunning', 'data.apps.name': appName }, { projection: { _id: 0 } }).toArray();
      return events.flatMap(locationRows).filter((row) => row.name === appName);
    },

    // Every app the stored running announcement at an address names, as getAppLocations' rows.
    async getAppLocationsByIp(ip) {
      const events = await (await db('appsGlobal')).collection('appstateevents')
        .find({ type: 'apprunning', ip: atAddress(String(ip).replace(/:\d+$/, '')) }, { projection: { _id: 0 } }).toArray();
      return events.flatMap(locationRows);
    },
    // Where an app runs is a derivation over the app state event log, so seeding a
    // location means asserting the apprunning event the derivation reads. There is no
    // materialized row to write; writing one would seed a shape nothing consults.
    // One v2 apprunning event per holder, as the wire carries it: a second app
    // seeded on the same holder joins that event's apps rather than becoming a
    // second event the unique index refuses. An entry is a location only with a
    // string name and hash, so a call without the app's hash is refused.
    async seedAppLocation({ name, ip, hash, broadcastedAt, runningSince }) {
      if (typeof hash !== 'string' || !hash) throw new Error(`seedAppLocation: ${name} at ${ip} needs the app's hash, or the node reads no location from it`);
      const globalDb = await db('appsGlobal');
      const ts = broadcastedAt ?? Date.now();
      const entry = { name, hash, runningSince: runningSince ?? ts };
      const key = { type: 'apprunning', ip, dedupKey: 'v2' };
      const held = await globalDb.collection('appstateevents').findOne(key);
      if (held) {
        await globalDb.collection('appstateevents').updateOne(key, {
          $push: { 'data.apps': entry },
          $set: {
            broadcastedAt: new Date(ts),
            expireAt: new Date(ts + 125 * 60 * 1000),
            receivedAt: new Date(ts),
            'data.broadcastedAt': ts,
          },
        });
        return;
      }
      await globalDb.collection('appstateevents').insertOne({
        ...key,
        broadcastedAt: new Date(ts),
        expireAt: new Date(ts + 125 * 60 * 1000),
        receivedAt: new Date(ts),
        data: { apps: [entry], ip, broadcastedAt: ts },
      });
    },

    async seedAppStateEvent(event) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('appstateevents').insertOne(event);
    },

    /**
     * The same, for a whole set, in ONE round trip.
     *
     * These events carry `broadcastedAt`, and the window that accepts them is
     * real - messageStore refuses a broadcast older than locationTtlS, which the
     * harness compresses to 63s. Seeding a few hundred of them an insertOne at a
     * time costs more wall-clock than the window itself, so the events expire
     * during their own seeding and the suite reads an empty location list rather
     * than a rejected message. Ordered, because a suite that seeds two broadcasts
     * from one node is usually proving which of them wins.
     */
    async updateAppStateEvents(query, set) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').updateMany(query, { $set: set });
    },

    async seedAppStateEvents(events) {
      if (!events.length) return;
      const globalDb = await db('appsGlobal');
      await globalDb.collection('appstateevents').insertMany(events, { ordered: true });
    },

    // flux-spec's HostedInstances over this node's installed apps.
    async hostedInstanceStore() {
      const collection = (await db('appsLocal')).collection('zelappsinformation');
      return new HostedInstances(new StoreCollection(HostedInstances.STORE, collection), { chain: Chain.HARNESS });
    },

    // Installs an app as this node's store writes one: `row` is read as a stored
    // record and put, so every field the store derives follows from the record.
    async seedLocalApp(row) {
      await (await this.hostedInstanceStore()).put(HostedInstances.fromStored(row, Chain.HARNESS));
    },

    // The app as this node has it installed.
    async localApp(name) {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation').findOne({ name }, { projection: { _id: 0 } });
    },

    // When this node took each instance of an app it holds, from the instance's
    // resources: [{ replica, placedAt }], placedAt null where none is held.
    async placementsOf(name) {
      const localDb = await db('appsLocal');
      const rows = await localDb.collection('zelappsinstanceresources')
        .find({ nameKey: String(name).toLowerCase() }, { projection: { _id: 0, replica: 1, placedAt: 1 } }).toArray();
      return rows.map(({ replica, placedAt }) => ({ replica: replica ?? null, placedAt: placedAt ?? null }));
    },

    // This node's location row for one app at one address, or null.
    async appLocationAt(name, ip) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappslocation').findOne({ name, ip }, { projection: { _id: 0 } });
    },

    async deleteAppLocation(name, ip) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappslocation').deleteMany({ name, ip });
    },

    async setAppLocationRunningSince(name, ip, runningSince) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappslocation').updateOne({ name, ip }, { $set: { runningSince: new Date(runningSince) } });
    },

    async seedInstallingLocation({ name, ip, broadcastedAt }) {
      const globalDb = await db('appsGlobal');
      const ts = broadcastedAt ?? Date.now();
      await globalDb.collection('appsinstallinglocations').insertOne({
        name,
        ip,
        broadcastedAt: new Date(ts),
        expireAt: new Date(ts + 15 * 60 * 1000),
      });
    },

    async seedInstallingError({ name, hash, ip, error, broadcastedAt }) {
      const globalDb = await db('appsGlobal');
      const ts = broadcastedAt ?? Date.now();
      await globalDb.collection('appsInstallingErrorsLocations').insertOne({
        name,
        hash,
        ip,
        error,
        broadcastedAt: new Date(ts),
        expireAt: new Date(ts + 24 * 60 * 60 * 1000),
      });
    },

    // The signed policy bundle this node last verified, as policyArtifactRepository wrote
    // it. Read from mongo rather than from an endpoint because it is the only surface that
    // is neither cached nor derived: /flux/enterpriseappowners answers through apicache and
    // remembers its first SUCCESSFUL answer for an hour, so a suite that changes policy and
    // reads it twice is reading the first answer both times.
    //
    // THE PERSISTED COPY, AND IT LAGS ADOPTION. policyStore.adopt() writes memory, announces
    // to peers and publishes policy:bundleChanged, then persists WITHOUT awaiting the write -
    // deliberately, since a node already running on a bundle only loses it at the next boot.
    // So this answers null for a node that has adopted and not yet stored. Poll it; a single
    // sample compared across nodes reports a level fleet as out of step.
    async policyBundle() {
      const localDb = await db('local');
      return localDb.collection('policydocuments').findOne({ _id: 'networkPolicy' });
    },

    // Forget the stored bundle, for the boot that has to resolve one from somewhere else.
    async deletePolicyBundle() {
      const localDb = await db('local');
      await localDb.collection('policydocuments').deleteOne({ _id: 'networkPolicy' });
    },

    async countInstallingErrors(hash = null) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsInstallingErrorsLocations').countDocuments(hash ? { hash } : {});
    },

    async dropAndReseed(ip, height) {
      const client = await getClient();
      for (const name of Object.values(dbNames)) {
        await client.db(name).dropDatabase();
      }
      await this.seedScannedHeight(height);
      await this.seedGeolocation(ip);
    },

    // failCommand is a single GLOBAL failpoint on the mongod, and all harness
    // nodes share one mongod: arming it for several nodes/namespaces just
    // overwrites the previous configuration. One namespace at a time only.
    async failpointFind(collection, { times = 1, always = false, errorCode = 50, db: dbKey = 'explorer' } = {}) {
      const client = await getClient();
      const namespace = `${dbNames[dbKey]}.${collection}`;
      await client.db('admin').command({
        configureFailPoint: 'failCommand',
        mode: always ? 'alwaysOn' : { times },
        data: { failCommands: ['find'], errorCode, namespace },
      });
    },

    async failpointClear() {
      const client = await getClient();
      await client.db('admin').command({
        configureFailPoint: 'failCommand',
        mode: 'off',
      });
    },
  };
}
