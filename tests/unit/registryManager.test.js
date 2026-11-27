'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const proxyquire = require('proxyquire');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const routeTable = require('../../ZelBack/src/routeTableV1');
// eslint-disable-next-line no-unused-vars
const messageHelper = require('../../ZelBack/src/services/messageHelper');
const daemonStatus = require('../../ZelBack/src/services/daemonService/daemonStatus');
const appsRepository = require('../../ZelBack/src/services/appDatabase/appsRepository');
const appRecords = require('../../ZelBack/src/services/appDatabase/appRecords');
const appDomain = require('./fixtures/appDomain');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const fluxCommunicationMessagesSender = require('../../ZelBack/src/services/fluxCommunicationMessagesSender');
const transportCryptoProvider = require('../../ZelBack/src/services/providers/FluxOSTransportProvider');
const legacyTransportProvider = require('../../ZelBack/src/services/providers/FluxOSLegacyTransportProvider');
const specCutover = require('../../ZelBack/src/services/utils/specCutover');
const foundingCommittee = require('../../ZelBack/src/services/appMesh/foundingCommittee');
const componentKeyMap = require('../../ZelBack/src/services/appLifecycle/componentKeyMap');
const { RUNNING_EXPIRY_MS } = require('../../ZelBack/src/services/utils/appConstants');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const { requireMongo } = require('./dbTestHelper');
const {
  loadSpecLibrary, V8_SUBMISSION,
  v8Spec, v9Spec, sealedV8Spec, sealedV9Spec, registeredSpec, assertAnswers, testOwner, ownerSignedViewer,
} = require('./fixtures/fluxSpec');
const { stubRegistry, stubHostedInstances, installedRecord } = require('./fixtures/appRecords');
const { NODE_DOWN_GRACE_MS } = require('../../ZelBack/src/services/utils/appConstants');
const { departures, OFF_LIST_GRACE_MS } = require('../../ZelBack/src/services/appDatabase/offListDepartures');
const ownAddressRepository = require('../../ZelBack/src/services/appDatabase/ownAddressRepository');

// The spec library is real here, not stubbed — see tests/unit/fixtures/fluxSpec.js
// for why. This module owns the registry and the app-spec view API, so what it is
// handed are real STORED forms (an RegisteredSpec's serialization, cleartext or
// node-sealed) and what it hands back is produced by the real classes. What stays
// stubbed is I/O and FluxOS policy: the daemon sync RPC, the privilege check, and
// the two transport providers that talk to the benchmark channel.
let flux;

describe('registryManager tests', () => {
  before(requireMongo);

  before(async function loadLibrary() {
    // The first fromSubmission compiles the ajv schemas.
    this.timeout(30_000);
    flux = await loadSpecLibrary();
  });

  let db;
  let database;

  beforeEach(async () => {
    await dbHelper.initiateDB();
    db = dbHelper.databaseConnection();
    database = db.db(config.database.appsglobal.database);
  });

  afterEach(() => {
    sinon.restore();
  });

  /**
   * What the registry's `byName` hands the module: a real RegisteredSpec.
   * Only the registry read is stubbed.
   *
   * It is built through the STORED doc, so the object under test is what a node
   * would rebuild from its own row rather than one this file kept a reference to.
   * `registeredAt` is dropped for a legacy app because a v1-v8 row carries none.
   *
   * One form cannot make that trip: a v8 ENTERPRISE spec. v8's wire slot for the
   * ciphertext is a single opaque `enterprise` string, so `SealedSpecV8.
   * deserialize` rebuilds `{ algorithm, ciphertext }` and nothing else.
   * Production is fine — FluxOSLegacyCryptoProvider packs the wrapped key, nonce
   * and tag *inside* that string and unpacks them on the way back — but the spec
   * library's own test provider carries nonce and tag as separate fields, which
   * v8 has nowhere to put, so a fixture-sealed v8 would come back undecryptable.
   * It is therefore handed over unstored. v9 keeps its whole `encrypted` object
   * on the wire and round-trips intact.
   */
  async function registryHolds(spec, { hash = 'storedhash', height = 1_700_000, identity = null } = {}) {
    const registered = await registeredSpec(spec, { hash, height, identity });
    let stored = registered;
    if (!(spec instanceof flux.SealedSpecV8)) {
      const doc = registered.serialize();
      if (spec.version < 9) delete doc.registeredAt;
      stored = flux.RegisteredSpec.deserialize(doc, { chain: flux.Chain.MAIN });
    }
    stubRegistry().byName.resolves(stored);
    return stored;
  }

  describe('appsRepository.getApplicationOwner tests', () => {
    beforeEach(async () => {
      const collection = config.database.appsglobal.collections.appsInformation;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await appRecords.registry().put(await registeredSpec(
        await v8Spec({ name: 'TestApp', owner: '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH' }), { hash: 'h-testapp', height: 1 },
      ));
    });

    it('should return application owner if app exists in database', async () => {
      const appOwner = '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH';
      const getOwnerResult = await appsRepository.getApplicationOwner('TestApp');

      expect(getOwnerResult).to.equal(appOwner);
    });

    it('should return null if the app does not exist', async () => {
      const getOwnerResult = await appsRepository.getApplicationOwner('NonExistentApp');

      expect(getOwnerResult).to.be.null;
    });

    it('should be case insensitive', async () => {
      const appOwner = '196GJWyLxzAw3MirTT7Bqs2iGpUQio29GH';
      const getOwnerResult = await appsRepository.getApplicationOwner('testapp');

      expect(getOwnerResult).to.equal(appOwner);
    });
  });

  describe('getAppHashes tests', () => {
    it('should return app hashes without requiring parameters', async () => {
      const res = {
        json: sinon.fake((param) => param),
      };

      await registryManager.getAppHashesAPI({}, res);
      const [result] = res.json.firstCall.args;

      sinon.assert.calledOnce(res.json);
      expect(result.status).to.equal('success');
      expect(result.data).to.be.an('array');
    });

    it('should handle errors gracefully', async () => {
      const res = {
        json: sinon.fake((param) => param),
      };

      sinon.stub(dbHelper, 'databaseConnection').throws(new Error('Database error'));

      await registryManager.getAppHashesAPI({}, res);
      const [result] = res.json.firstCall.args;

      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('Database error');
    });
  });

  describe('getRegistryStatus tests', () => {
    const scannedHeightCollection = config.get('database.daemon.collections.scannedHeight');
    const paid = (i) => ({
      hash: `${i}`.padStart(64, 'a'), txid: `tx${i}`, height: 1000 + i, txIndex: 1, value: 100_000_000, blockTime: 1_700_000_000,
    });
    let syncStateBefore;
    const clear = async () => {
      await dbHelper.databaseConnection().db(config.get('database.appsglobal.database')).collection('appmessages').deleteMany({});
      await dbHelper.databaseConnection().db(config.get('database.daemon.database')).collection(scannedHeightCollection).deleteMany({});
    };

    beforeEach(async () => {
      await clear();
      syncStateBefore = globalState.appSyncState;
      sinon.stub(appRecords, 'registry').returns({ count: sinon.stub().resolves(3) });
    });

    afterEach(async () => {
      globalState.appSyncState = syncStateBefore;
      await clear();
    });

    it('reports the sync state and counts the registry, the recorded payments and those without a message', async () => {
      await appRecords.messages().recordPayments([paid(1), paid(2), paid(3)]);
      await appRecords.messages().markNotFound(paid(3).hash);
      await dbHelper.databaseConnection().db(config.get('database.daemon.database')).collection(scannedHeightCollection)
        .insertOne({ generalScannedHeight: 2_983_500 });
      globalState.appSyncState = 'READY';
      const res = { json: sinon.fake((param) => param) };

      const result = await registryManager.getRegistryStatus(undefined, res);

      sinon.assert.calledOnce(res.json);
      expect(result).to.deep.equal({
        status: 'success',
        data: {
          syncState: 'READY', scannedHeight: 2_983_500, apps: 3, transactions: 3, missingMessages: 3, messagesNotFound: 1,
        },
      });
    });

    it('answers in every sync state, saying which', async () => {
      // eslint-disable-next-line no-restricted-syntax
      for (const syncState of ['INITIALIZING', 'SYNCING', 'DEGRADED', 'RESYNCING']) {
        globalState.appSyncState = syncState;

        // eslint-disable-next-line no-await-in-loop
        const result = await registryManager.getRegistryStatus(undefined, undefined);

        expect(result.status).to.equal('success');
        expect(result.data.syncState).to.equal(syncState);
        expect(result.data.scannedHeight).to.equal(null);
      }
    });

    it('reads no payment record to answer', async () => {
      const read = sinon.spy(appRecords.messages(), 'paid');

      await registryManager.getRegistryStatus(undefined, undefined);

      sinon.assert.notCalled(read);
    });

    it('reports a scanned height that is not a whole number as an error', async () => {
      await dbHelper.databaseConnection().db(config.get('database.daemon.database')).collection(scannedHeightCollection)
        .insertOne({ generalScannedHeight: 1.5 });
      const res = { json: sinon.fake((param) => param) };

      const result = await registryManager.getRegistryStatus(undefined, res);

      expect(result.status).to.equal('error');
      expect(result.data.message).to.equal('Scanned height 1.5 is not a whole number');
    });

    it('reports a database failure as an error, not as counts', async () => {
      sinon.stub(dbHelper, 'databaseConnection').throws(new Error('Database error'));
      const res = { json: sinon.fake((param) => param) };

      const result = await registryManager.getRegistryStatus(undefined, res);

      sinon.restore();
      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('Database error');
    });
  });

  // appLocation reads the app state event log, not the materialized locations
  // collection - so these seed a node's running-announcement.
  // The audit that repairs a hash row must also cause someone to go and fetch
  // what it now says is missing. Marking the row and leaving its retry schedule
  // alone means nothing re-seeks it until the height it last failed at.
  describe('appLocation tests', () => {
    beforeEach(async () => {
      const collection = config.database.appsglobal.collections.appStateEvents;
      const broadcastedAt = Date.now();
      const announcement = {
        ip: '192.168.1.1:16127',
        type: 'apprunning',
        dedupKey: 'v2',
        broadcastedAt: new Date(broadcastedAt),
        expireAt: new Date(broadcastedAt + 125 * 60 * 1000),
        data: {
          ip: '192.168.1.1:16127',
          version: 2,
          apps: [{ name: 'TestApp', hash: 'testhash123' }],
          broadcastedAt,
          osUptime: 1000,
          staticIp: true,
        },
      };

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertOneToDatabase(database, collection, announcement);
    });

    it('should return app location for specific app', async () => {
      const result = await registryManager.appLocation('TestApp');

      expect(result).to.be.an('array');
      expect(result.length).to.be.greaterThan(0);
      expect(result[0].name).to.equal('TestApp');
      expect(result[0].ip).to.equal('192.168.1.1:16127');
    });

    it('should return all locations when no appname provided', async () => {
      const result = await registryManager.appLocation();

      expect(result).to.be.an('array');
    });

    it('should be case insensitive', async () => {
      const result = await registryManager.appLocation('testapp');

      expect(result).to.be.an('array');
      expect(result.length).to.be.greaterThan(0);
    });
  });

  describe('appInstallingLocation tests', () => {
    beforeEach(async () => {
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      const testLocation = {
        name: 'InstallingApp',
        ip: '192.168.1.2:16127',
        broadcastedAt: new Date(),
        expireAt: new Date(Date.now() + 300_000),
      };

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertOneToDatabase(database, collection, testLocation);
    });

    // The name comes from a request: a pattern character in it is a character.
    it('reads the name it is given as a name, not a pattern', async () => {
      expect(await registryManager.appInstallingLocation('Installing.pp')).to.deep.equal([]);
      expect(await registryManager.appInstallingLocation('.*')).to.deep.equal([]);
      expect((await registryManager.appInstallingLocation('installingapp')).map((row) => row.name)).to.deep.equal(['InstallingApp']);
    });

    it('should return installing location for specific app', async () => {
      const result = await registryManager.appInstallingLocation('InstallingApp');

      expect(result).to.be.an('array');
      expect(result.length).to.be.greaterThan(0);
      expect(result[0].name).to.equal('InstallingApp');
    });

    it('should return all installing locations when no appname provided', async () => {
      const result = await registryManager.appInstallingLocation();

      expect(result).to.be.an('array');
    });

    it('carries announcedAt and replica through the read (the election key and seat identity)', async () => {
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      const announcedAt = new Date(Date.now() - 60 * 1000);
      await dbHelper.insertOneToDatabase(database, collection, {
        name: 'ClaimedApp',
        ip: '192.168.1.3:16127',
        replica: 's1',
        announcedAt,
        broadcastedAt: new Date(),
        expireAt: new Date(Date.now() + 300_000),
      });

      const result = await registryManager.appInstallingLocation('ClaimedApp');

      // Elections rank on announcedAt ?? broadcastedAt; broadcastedAt moves on
      // renewals, so stripping announcedAt here would shift a renewing node's
      // election position.
      expect(result[0].announcedAt).to.deep.equal(announcedAt);
      expect(result[0].replica).to.equal('s1');
    });
  });

  describe('installingCountsByApp tests', () => {
    beforeEach(async () => {
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
    });

    it('groups live claims by lowercased app name', async () => {
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      const row = (name, ip) => ({
        name, ip, broadcastedAt: new Date(), expireAt: new Date(Date.now() + 300_000),
      });
      await dbHelper.insertOneToDatabase(database, collection, row('ClaimedApp', '192.168.1.2:16127'));
      await dbHelper.insertOneToDatabase(database, collection, row('claimedapp', '192.168.1.3:16127'));
      await dbHelper.insertOneToDatabase(database, collection, row('OtherApp', '192.168.1.4:16127'));

      const counts = await registryManager.installingCountsByApp();

      expect(counts.get('claimedapp')).to.equal(2);
      expect(counts.get('otherapp')).to.equal(1);
    });

    it('returns an empty map when nothing is installing', async () => {
      const counts = await registryManager.installingCountsByApp();

      expect(counts.size).to.equal(0);
    });
  });

  describe('storeAppInstallingMessage tests', () => {
    const validMessage = {
      type: 'fluxappinstalling',
      version: 1,
      broadcastedAt: Date.now(),
      name: 'TestApp',
      ip: '192.168.1.1:16127',
    };

    it('should store a valid app installing message', async () => {
      const result = await registryManager.storeAppInstallingMessage(validMessage);

      expect(result).to.be.true;
    });

    it('should reject invalid message without required fields', async () => {
      const invalidMessage = {
        type: 'fluxappinstalling',
        version: 1,
      };

      try {
        await registryManager.storeAppInstallingMessage(invalidMessage);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('Invalid Flux App Installing message');
      }
    });

    it('should reject message with wrong type', async () => {
      const wrongTypeMessage = {
        ...validMessage,
        type: 123,
      };

      try {
        await registryManager.storeAppInstallingMessage(wrongTypeMessage);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('Invalid Flux App Installing message');
      }
    });

    it('should reject message with unsupported version', async () => {
      const wrongVersionMessage = {
        ...validMessage,
        version: 3,
      };

      try {
        await registryManager.storeAppInstallingMessage(wrongVersionMessage);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('version 3 not supported');
      }
    });

    it('should reject version 2 message without announcedAt', async () => {
      const missingAnnouncedAt = {
        ...validMessage,
        version: 2,
      };

      try {
        await registryManager.storeAppInstallingMessage(missingAnnouncedAt);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('announcedAt required for version 2');
      }
    });

    it('should store a version 2 message with announcedAt on the row', async () => {
      const announcedAt = Date.now() - 60 * 1000;
      const v2Message = {
        ...validMessage,
        version: 2,
        name: 'TestAppV2',
        announcedAt,
        broadcastedAt: Date.now(),
      };

      const result = await registryManager.storeAppInstallingMessage(v2Message);

      expect(result).to.be.true;
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      const row = await database.collection(collection).findOne({ name: 'TestAppV2' });
      expect(row.announcedAt).to.deep.equal(new Date(announcedAt));
      expect(row.expireAt).to.deep.equal(new Date(v2Message.broadcastedAt + 15 * 60 * 1000));
    });

    it('should reject old messages past valid time', async () => {
      const oldMessage = {
        ...validMessage,
        broadcastedAt: Date.now() - (20 * 60 * 1000), // past the 15-minute row lifetime
      };

      const result = await registryManager.storeAppInstallingMessage(oldMessage);

      expect(result).to.be.false;
    });

    it('should not store duplicate message', async () => {
      await registryManager.storeAppInstallingMessage(validMessage);
      const result = await registryManager.storeAppInstallingMessage(validMessage);

      expect(result).to.be.false;
    });

    it('keys one claim row per replica: co-located claims coexist under one (name, ip)', async () => {
      const broadcastedAt = Date.now();
      const base = {
        type: 'fluxappinstalling',
        version: 2,
        name: 'ColocatedApp',
        ip: '192.168.1.1:16127',
        announcedAt: broadcastedAt,
        broadcastedAt,
      };

      await registryManager.storeAppInstallingMessage({ ...base, replica: 's1' });
      const result = await registryManager.storeAppInstallingMessage({ ...base, replica: 's2' });

      expect(result).to.be.true;
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      const rows = await database.collection(collection).find({ name: 'ColocatedApp' }).toArray();
      expect(rows).to.have.length(2);
      expect(rows.map((r) => r.replica).sort()).to.deep.equal(['s1', 's2']);
    });

    it('rejects a non-string replica (local-writer strictness catches emission bugs)', async () => {
      const badReplica = {
        ...validMessage,
        version: 2,
        name: 'BadReplicaApp',
        announcedAt: Date.now(),
        broadcastedAt: Date.now(),
        replica: 123,
      };

      try {
        await registryManager.storeAppInstallingMessage(badReplica);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('replica must be a string');
      }
    });
  });

  describe('removeAppInstallingMessage tests', () => {
    it('retracts exactly the named identity; siblings and the loose row survive', async () => {
      const broadcastedAt = Date.now();
      const base = {
        type: 'fluxappinstalling',
        version: 2,
        name: 'RetractApp',
        ip: '192.168.1.1:16127',
        announcedAt: broadcastedAt,
        broadcastedAt,
      };
      await registryManager.storeAppInstallingMessage({ ...base, replica: 's1' });
      await registryManager.storeAppInstallingMessage({ ...base, replica: 's2' });

      await registryManager.removeAppInstallingMessage('RetractApp', '192.168.1.1:16127', 's1');

      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      const rows = await database.collection(collection).find({ name: 'RetractApp' }).toArray();
      expect(rows.map((r) => r.replica)).to.deep.equal(['s2']);
    });

    it('prepareInstallingClaimsCollections: archived announces are unique per identity, not per (name, ip)', async () => {
      const collection = config.database.appsglobal.collections.appsInstallingBroadcasts;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // collection doesn't exist
      }
      await registryManager.prepareInstallingClaimsCollections();

      const doc = (replica) => ({
        data: {
          name: 'ColoApp', ip: '192.168.1.1:16127', replica, broadcastedAt: Date.now(),
        },
        broadcastedAt: new Date(),
        expireAt: new Date(Date.now() + 300_000),
      });
      await database.collection(collection).insertOne(doc('s1'));
      // The co-located sibling's announce must coexist under the same (name, ip).
      await database.collection(collection).insertOne(doc('s2'));

      let duplicateError = null;
      await database.collection(collection).insertOne(doc('s1')).catch((err) => { duplicateError = err; });
      expect(duplicateError, 'same identity must still be unique').to.exist;
      expect(duplicateError.code).to.equal(11_000);
    });

    // The prep runs in the awaited stretch of boot, so a throw here is not a
    // missing index - startFluxFunctions re-runs the whole boot 15s later,
    // forever. An upgrading node holding rows from before the index existed is
    // exactly the state that would wedge it.
    it('prepareInstallingClaimsCollections: repairs duplicates a node upgraded into, rather than looping its boot', async () => {
      const collection = config.database.appsglobal.collections.appsInstallingBroadcasts;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // collection doesn't exist
      }

      const doc = () => ({
        data: {
          name: 'DupApp', ip: '192.168.1.1:16127', replica: 's1', broadcastedAt: Date.now(),
        },
        broadcastedAt: new Date(),
        expireAt: new Date(Date.now() + 300_000),
      });
      await database.collection(collection).insertMany([doc(), doc()]);

      await registryManager.prepareInstallingClaimsCollections();

      const rows = await database.collection(collection).find({ 'data.name': 'DupApp' }).toArray();
      expect(rows).to.have.lengthOf(1);
    });

    it('a null retract matches a legacy row stored without the replica field', async () => {
      const collection = config.database.appsglobal.collections.appsInstallingLocations;
      await dbHelper.insertOneToDatabase(database, collection, {
        name: 'LegacyRowApp',
        ip: '192.168.1.1:16127',
        broadcastedAt: new Date(),
        expireAt: new Date(Date.now() + 300_000),
      });

      await registryManager.removeAppInstallingMessage('LegacyRowApp', '192.168.1.1:16127');

      const rows = await database.collection(collection).find({ name: 'LegacyRowApp' }).toArray();
      expect(rows).to.have.length(0);
    });
  });

  describe('getApplicationSpecificationAPI tests', () => {
    beforeEach(() => {
      sinon.stub(daemonStatus, 'daemonSyncState').returns({
        synced: true,
        height: 1000,
      });
    });

    it('is routed with appname required and decrypt an optional boolean', () => {
      const route = routeTable.find((entry) => entry.handler === 'appDatabase/registryManager#getApplicationSpecificationAPI');
      expect(route.inputs).to.deep.equal({ appname: 'string', decrypt: 'boolean?' });
    });

    it('should return error if daemon not synced', async () => {
      daemonStatus.daemonSyncState.returns({
        synced: false,
        height: 0,
      });

      const req = { inputs: { appname: 'TestApp' } };
      const res = {
        json: sinon.fake((param) => param),
      };

      await registryManager.getApplicationSpecificationAPI(req, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.message).to.include('Daemon not yet synced');
    });

    // Decryption is the owner's alone, so this asks for the one privilege that
    // admits nobody else - not the node operator, and not the flux team either.
    // calledOnceWithExactly pins the count as well as the string: a second check
    // beside this one is how a wider path gets re-admitted, and it would fail
    // here.
    it('gates a decrypted enterprise spec on the owner, and nobody else', async () => {
      const collection = config.database.appsglobal.collections.appsInformation;
      await dbHelper.insertOneToDatabase(database, collection, {
        name: 'EntSpecApp',
        version: 8,
        enterprise: 'encrypted-blob',
        owner: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
        compose: [],
        hash: 'entspechash',
        height: 100,
      });

      const req = {
        inputs: { appname: 'EntSpecApp', decrypt: true },
        headers: { 'enterprise-key': 'session-key' },
      };
      const res = { json: sinon.fake((param) => param) };

      // Reaching the gate needs the spec to decrypt, and checkAndDecryptAppSpecs
      // refuses outright off Arcane. It and the formatter it feeds are the only
      // two substitutions; everything else is the real module.
      const verifyPrivilege = sinon.stub().resolves(false);
      const subject = proxyquire('../../ZelBack/src/services/appDatabase/registryManager', {
        '../utils/enterpriseHelper': { checkAndDecryptAppSpecs: async (spec) => spec },
        '../utils/appUtilities': { specificationFormatter: (spec) => spec },
        '../verificationHelper': { verifyPrivilege },
      });

      await subject.getApplicationSpecificationAPI(req, res);

      sinon.assert.calledOnceWithExactly(verifyPrivilege, Privilege.APP_OWNER, authOf(req), { appName: 'EntSpecApp' });
    });
  });

  // The route answers the registered record — the spec with the chain facts of the
  // message that registered it — which is what a caller reads a term and a change by.
  describe('the registered record a plain read answers', () => {
    beforeEach(() => {
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 1000 });
    });

    const read = async () => {
      const res = { json: sinon.fake((param) => param) };
      await registryManager.getApplicationSpecificationAPI({ inputs: { appname: 'myapp' }, headers: {} }, res);
      return res.json.firstCall.args[0];
    };

    it('carries a v8 app\'s hash and height beside its spec', async () => {
      await registryHolds(await v8Spec(), { hash: 'h8', height: 1_650_000 });
      const result = await read();
      expect(result.status).to.equal('success');
      expect(result.data).to.include({ name: 'myapp', version: 8, hash: 'h8', height: 1_650_000 });
    });

    it('carries a v9 app\'s hash, height and term start beside its spec', async () => {
      const registered = await registryHolds(await v9Spec(), { hash: 'h9', height: 3_300_000 });
      const result = await read();
      expect(result.data).to.include({ version: 9, hash: 'h9', height: 3_300_000 });
      expect(result.data.registeredAt).to.equal(registered.serialize().registeredAt).and.be.a('number');
    });

    it('carries a sealed app\'s chain facts and never its cleartext', async () => {
      await registryHolds(await sealedV9Spec(), { hash: 'hs', height: 3_300_001 });
      const result = await read();
      expect(result.data).to.include({ hash: 'hs', height: 3_300_001 });
      expect(result.data.components, 'no cleartext components').to.equal(undefined);
    });
  });

  describe('getApplicationComponentNamesAPI tests', () => {
    // A composed legacy app carrying the three cases the classifier has to
    // separate: an activeStandby component, a component that IS synced
    // but in a different mode (syncFirst, and only activeStandby holds
    // an election), and a plain path whose directory name merely contains the
    // flag letter - the false positive a substring search gives.
    //
    // Development's fixture had a fourth, with the flag on a NON-primary mount.
    // It is not reproduced because it cannot be built: the real class refuses
    // the whole spec at construction (`Unknown mount syntax at index 1`), so an
    // app in that state cannot be stored for this endpoint to be asked about.
    // Its raw-document fixture could hold it only by never meeting the class.
    const composed = {
      name: 'NamesApp',
      compose: [
        {
          name: 'palworld', description: 'game', repotag: 'private/palworld:1',
          ports: [31_001], domains: ['pal.example.invalid'],
          environmentParameters: ['ADMIN_PASSWORD=hunter2'], commands: ['--token', 'abc'],
          containerPorts: [8211], containerData: 'g:/palworld/Pal/Saved',
          cpu: 4, ram: 16_000, hdd: 50, repoauth: '',
        },
        {
          name: 'sidecar', description: 'sidecar', repotag: 'private/sidecar:1',
          ports: [31_002], domains: [''], environmentParameters: [], commands: [],
          containerPorts: [9000], containerData: 'r:/data',
          cpu: 1, ram: 2000, hdd: 5, repoauth: '',
        },
        {
          name: 'plain', description: 'plain', repotag: 'private/plain:1',
          ports: [31_003], domains: [''], environmentParameters: [], commands: [],
          containerPorts: [9001], containerData: '/dogs/data',
          cpu: 2, ram: 1000, hdd: 5, repoauth: '',
        },
      ],
    };

    function answered(res) {
      return res.json.firstCall.args[0];
    }

    // fluxteam, not appownerorfluxteam: the owner reads the specification itself,
    // and the node operator is not a party to a customer's app at all.
    it('is refused to anyone the flux-team privilege refuses', async () => {
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      await registryHolds(await v8Spec(composed));
      const req = { inputs: { appname: 'NamesApp' } };
      const res = { json: sinon.fake((param) => param) };

      await registryManager.getApplicationComponentNamesAPI(req, res);

      sinon.assert.calledOnceWithExactly(verify, Privilege.FLUX_TEAM, authOf(req));
      expect(answered(res).status).to.equal('error');
    });

    it('answers with component names and their election mode', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      await registryHolds(await v8Spec(composed));
      const req = { inputs: { appname: 'NamesApp' } };
      const res = { json: sinon.fake((param) => param) };

      await registryManager.getApplicationComponentNamesAPI(req, res);

      const { status, data } = answered(res);
      expect(status).to.equal('success');
      expect(data.components).to.deep.equal([
        { name: 'palworld', masterSlave: true },
        { name: 'sidecar', masterSlave: false },
        { name: 'plain', masterSlave: false },
      ]);
    });

    // The reason both answers are asked of the CLASS. A v9 document carries no
    // `compose` and no `containerData`, so a reader written to the v8 spelling
    // does not fail here - it reports every v9 component as not election
    // managed, and sums nothing. Remove the class call and this is the test
    // that goes red while the v8 one above stays green.
    it('answers the same way for a v9 app, which spells none of it the same', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      await registryHolds(await v9Spec({
        name: 'namesapp9',
        components: {
          web: {
            name: 'web', description: 'nginx', image: 'nginx:latest',
            cpu: 0.5, memory: 300, rootFsGb: 2,
            persistentStorage: {
              sizeGb: 5,
              mounts: { '/data': { source: 'data', destination: '/data' } },
              sync: { mode: 'activeStandby' },
            },
            ports: { http: { containerPort: 80, hostPort: 31_000 } },
          },
          worker: {
            name: 'worker', description: 'worker', image: 'busybox:latest',
            cpu: 0.5, memory: 200, rootFsGb: 1,
          },
        },
      }));
      const req = { inputs: { appname: 'namesapp9' } };
      const res = { json: sinon.fake((param) => param) };

      await registryManager.getApplicationComponentNamesAPI(req, res);

      const { status, data } = answered(res);
      expect(status).to.equal('success');
      expect(data.components).to.deep.equal([
        { name: 'web', masterSlave: true },
        { name: 'worker', masterSlave: false },
      ]);
    });

    // Totals, which v9 keeps outside the sealed envelope precisely so a node can
    // read them without decrypting. The spec library's one shape for the sum, in
    // field names that state their units - NOT development's {cpu, ram, hdd},
    // which names no units and omits the container root filesystem and swap, so
    // it understates what the node must reserve.
    it('answers with the app total, in the units-bearing shape', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const stored = await registryHolds(await v8Spec(composed));
      const req = { inputs: { appname: 'NamesApp' } };
      const res = { json: sinon.fake((param) => param) };

      await registryManager.getApplicationComponentNamesAPI(req, res);

      const { resources } = answered(res).data;
      expect(resources.cpu).to.equal(7);
      expect(resources.memoryMb).to.equal(19_000);
      expect(resources.storageGb).to.equal(60);
      expect(resources.componentCount).to.equal(3);
      // The node's real constraint, and the reason the triple is not enough.
      expect(resources.hostDiskGb)
        .to.equal(resources.storageGb + resources.rootFsGb + resources.swapGb);
      // The same question the spec itself answers, not a second sum beside it.
      expect(resources).to.deep.equal(stored.spec.resourceTotals());
    });

    // The whole reason this endpoint exists rather than a redacted spec. Asserted
    // over the serialised response so a field nested anywhere in it still fails.
    it('carries nothing that could configure or impersonate the app', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      await registryHolds(await v8Spec(composed));
      const req = { inputs: { appname: 'NamesApp' } };
      const res = { json: sinon.fake((param) => param) };

      await registryManager.getApplicationComponentNamesAPI(req, res);

      // Asserted before the absences: an ERROR response contains none of these
      // either, so without this the whole case passes by failing.
      expect(answered(res).status, JSON.stringify(answered(res))).to.equal('success');
      const serialised = JSON.stringify(answered(res));

      ['ADMIN_PASSWORD', 'hunter2', 'private/palworld', 'pal.example.invalid', '31001', '--token']
        .forEach((withheld) => expect(serialised, withheld).to.not.contain(withheld));
      // and no key by which one could be reintroduced
      ['repoauth', 'environmentParameters', 'secrets', 'commands', 'repotag', 'domains', 'ports', 'containerData', 'compose']
        .forEach((key) => expect(serialised, key).to.not.contain(key));
    });
  });

  // The spec upgrade this used to name is appConvertApi here: development's
  // /apps/updatetolatestspecs is /apps/appconvert on v9, same daemon-sync gate
  // and the same owner-alone privilege, with a transport pubkey where v8 took an
  // enterprise-key header. Its privilege test lives with the other appConvert
  // ones below, which assert the same call and also what the refusal returns.
  describe('the encrypted spec view, and the channel it is sealed over', () => {

    // The doubles these replaced carried `version` and `isEncrypted` as writable
    // literals, so a "v8 test" and a "v9 test" differed by an assignment rather
    // than by the class that actually arrives. A real RegisteredSpec derives
    // both from the spec it wraps, so the branch under test is now chosen by the
    // object — an SealedSpecV9 or an SealedSpecV8 — and cannot be faked
    // into the wrong one. The old double also could not answer `serialize()`
    // with anything but `{ sparse: true }`, which is not a shape any stored spec
    // has ever had.
    describe('encrypted spec view channel negotiation', () => {
      let decryptV9;
      let decryptV8;
      let storageSeal;

      const buildReq = (headers) => ({
        inputs: { appname: 'myapp', decrypt: true },
        headers,
      });

      beforeEach(() => {
        // The endpoint refuses before it reads anything while the daemon is
        // unsynced, so without this every test here asserts that refusal instead
        // of the channel negotiation it describes. It was standing on a stub
        // another test left behind, which is why it depended on what else ran.
        sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 1000 });
        sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
        // The instances are Object.freeze'd, so the call counters go on the
        // prototypes; sinon.restore() in the outer afterEach puts them back.
        decryptV9 = sinon.spy(flux.SealedSpecV9.prototype, 'decrypt');
        decryptV8 = sinon.spy(flux.SealedSpecV8.prototype, 'decrypt');
        storageSeal = sinon.spy(flux.OpenedSpec.prototype, 'seal');
      });

      it('should require a view credential when decrypt is requested', async () => {
        await registryHolds(await sealedV9Spec());
        const res = { json: sinon.fake((param) => param) };

        await registryManager.getApplicationSpecificationAPI(buildReq({}), res);

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('error');
        expect(result.data.message).to.include('flux-transport-pubkey or enterprise-key');
        sinon.assert.notCalled(decryptV9);
      });

      it('should seal a v9 encrypted spec toward the caller over the transport layer', async () => {
        const owner = await testOwner();
        await registryHolds(await sealedV9Spec({ owner: owner.address }));
        storageSeal.resetHistory();
        const fakeEnvelope = { toJSON: () => ({ algorithm: 'HPKE', encapsulatedKey: 'enc', ciphertext: 'ct' }) };
        const seal = sinon.fake.resolves(fakeEnvelope);
        const create = sinon.stub(transportCryptoProvider, 'create').resolves({ seal });
        const viewerKey = new Uint8Array(32).fill(7);
        const viewer = await ownerSignedViewer(owner, 'myapp', viewerKey);
        const res = { json: sinon.fake((param) => param) };

        await registryManager.getApplicationSpecificationAPI(buildReq({
          'flux-transport-pubkey': viewer.recipientPubkeyBase64,
          'flux-transport-pubkey-signature': viewer.viewerSignature,
          'flux-transport-pubkey-timestamp': viewer.viewerTimestamp,
        }), res);

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('success');
        expect(result.data.encrypted).to.equal(true);
        expect(result.data.appName).to.equal('myapp');
        expect(result.data).to.have.property('timestamp');
        expect(result.data.transportEncrypted).to.deep.equal({ algorithm: 'HPKE', encapsulatedKey: 'enc', ciphertext: 'ct' });
        // the storage decrypt ran, and the transport seal — not the storage
        // the storage seal — produced the view payload
        sinon.assert.calledOnce(decryptV9);
        sinon.assert.notCalled(storageSeal);

        // The transport provider is stubbed and never sees the spec object: it is
        // asked to seal FOR an app, and both arguments are read off the INNER
        // spec, read off the WRAPPER by delegation rather than by reaching for an
        // inner spec. Assert they are the real app's, so a lost delegation seals
        // toward `undefined` here instead of on a node.
        sinon.assert.calledOnceWithExactly(create, 'myapp', owner.address);

        const sealArg = seal.firstCall.args[0];
        expect(sealArg.recipient).to.be.instanceOf(flux.OwnerAuthorizedViewerKey);
        expect(sealArg.recipient.publicKey).to.deep.equal(viewerKey);
        expect(sealArg.recipient.owner).to.equal(owner.address);
        expect(sealArg.info).to.be.a('string').that.is.not.empty;
        expect(sealArg.aad).to.exist;
        // And what it was handed is the real canonical cleartext the owner needs
        // in order to re-sign — the decrypt actually opened the blob, rather than
        // a literal standing in for it.
        const canonical = JSON.parse(Buffer.from(sealArg.plaintext).toString('utf8'));
        expect(canonical.version).to.equal(9);
        expect(canonical.components.web.image).to.equal('nginx:latest');
        expect(canonical.owner).to.equal(owner.address);
      });

      it('refuses to seal a view toward a key the owner did not sign', async () => {
        const owner = await testOwner();
        await registryHolds(await sealedV9Spec({ owner: owner.address }));
        const create = sinon.stub(transportCryptoProvider, 'create');
        const viewerKey = new Uint8Array(32).fill(7);
        const stranger = await ownerSignedViewer(await testOwner(), 'myapp', viewerKey);
        for (const headers of [
          { 'flux-transport-pubkey': stranger.recipientPubkeyBase64 },
          {
            'flux-transport-pubkey': stranger.recipientPubkeyBase64,
            'flux-transport-pubkey-signature': stranger.viewerSignature,
            'flux-transport-pubkey-timestamp': stranger.viewerTimestamp,
          },
        ]) {
          const res = { json: sinon.fake((param) => param) };
          await registryManager.getApplicationSpecificationAPI(buildReq(headers), res);
          const result = res.json.firstCall.args[0];
          expect(result.status).to.equal('error');
          expect(result.data.message).to.match(/not signed by the application owner/);
        }
        sinon.assert.notCalled(create);
        sinon.assert.notCalled(decryptV9);
      });

      it('should reseal a v8 encrypted spec over the legacy enterprise channel', async () => {
        const sealed = await sealedV8Spec();
        await registryHolds(sealed);
        storageSeal.resetHistory();
        // The legacy transport provider wraps an AES key under the caller's RSA
        // key off the benchmark channel, so it stays stubbed — but it must hand
        // back a real CryptoProvider, because SealedSpecV8.reencryptFrom
        // refuses anything else. The library's own registered test factory is it.
        const provider = await flux.SealedSpecV8.createProviderFor(sealed.name, sealed.owner);
        const legacyCreate = sinon.stub(legacyTransportProvider, 'create').resolves(provider);
        const res = { json: sinon.fake((param) => param) };

        await registryManager.getApplicationSpecificationAPI(buildReq({ 'enterprise-key': 'wrappedKeyBase64' }), res);

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('success');
        // Same property guard as the v9 channel: the stubbed provider is told
        // which app and owner to wrap for, off the RegisteredSpec's accessors.
        sinon.assert.calledOnceWithExactly(legacyCreate, 'myapp', V8_SUBMISSION.owner, 'wrappedKeyBase64');
        sinon.assert.calledOnce(decryptV8);
        sinon.assert.calledOnce(storageSeal);
        // v8's own enterprise wire form came back, not a passthrough of the
        // stored row and not a literal: ciphertext present, cleartext absent.
        expect(result.data.version).to.equal(8);
        expect(flux.SealedSpecV8.matchesWire(result.data)).to.be.true;
        expect(result.data.enterprise).to.be.a('string').and.not.equal('');
        expect(result.data.compose, 'cleartext components never reach the caller').to.deep.equal([]);
        expect(result.data.contacts).to.deep.equal([]);
        expect(await storageSeal.firstCall.returnValue).to.be.instanceOf(flux.SealedSpecV8);
        // With the chain facts of the message that registered it.
        expect(result.data).to.include({ hash: 'storedhash', height: 1_700_000 });
      });

      it('should reject a v9 app that arrives on the legacy enterprise channel', async () => {
        await registryHolds(await sealedV9Spec());
        const res = { json: sinon.fake((param) => param) };

        await registryManager.getApplicationSpecificationAPI(buildReq({ 'enterprise-key': 'wrappedKeyBase64' }), res);

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('error');
        expect(result.data.message).to.include('flux-transport-pubkey channel');
        // rejected before any crypto work
        sinon.assert.notCalled(decryptV9);
      });

      it('should return the registered record, sealed, when no decrypt is requested', async () => {
        const sealed = await sealedV9Spec();
        const registered = await registryHolds(sealed);
        const req = { inputs: { appname: 'myapp' }, headers: {} };
        const res = { json: sinon.fake((param) => param) };

        await registryManager.getApplicationSpecificationAPI(req, res);

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('success');
        expect(result.data).to.deep.equal(registered.serialize());
        // "sparse" is a real shape, not a marker: cleartext metadata plus the
        // resource summary a node screens on, and the ciphertext — never the
        // components.
        expect(result.data.encrypted.ciphertext).to.be.a('string').and.not.equal('');
        expect(result.data.resources).to.include({ cpu: 0.5, memoryMb: 300 });
        expect(result.data).to.not.have.property('components');
        sinon.assert.notCalled(decryptV9);
      });

      // The double hardcoded isEncrypted:true, so the branch that returns a
      // cleartext app's stored spec untouched — credential or no credential —
      // was unreachable and untested.
      it('returns a cleartext app\'s registered record even when a view credential is presented', async () => {
        const cleartext = await v9Spec();
        const registered = await registryHolds(cleartext);
        const create = sinon.stub(transportCryptoProvider, 'create');
        const res = { json: sinon.fake((param) => param) };

        await registryManager.getApplicationSpecificationAPI(
          buildReq({ 'flux-transport-pubkey': Buffer.alloc(32, 7).toString('base64') }), res,
        );

        const result = res.json.firstCall.args[0];
        expect(result.status).to.equal('success');
        expect(result.data).to.deep.equal(registered.serialize());
        expect(result.data.components.web.image).to.equal('nginx:latest');
        sinon.assert.notCalled(create); // nothing to protect, so nothing sealed
      });
    });
  });

  // The v8->v9 conversion endpoint had no tests at all. It is the other half of
  // this module's spec-view surface: it decrypts an enterprise spec node-side,
  // runs the real upgradeDraft, and seals the draft back toward the owner — so the
  // sealed shape and the decrypted shape both matter, and neither is expressible
  // with a literal.
  describe('convertApplicationSpecification (appconvert)', () => {
    let decryptV8;

    beforeEach(() => {
      decryptV8 = sinon.spy(flux.SealedSpecV8.prototype, 'decrypt');
    });

    it('converts a cleartext legacy app into a signable v9 draft', async () => {
      await registryHolds(await v8Spec({ name: 'convertme', contacts: ['ops@example.com'] }));

      const result = await registryManager.convertApplicationSpecification('convertme');

      expect(result.encrypted).to.be.false;
      expect(result.complete, 'a v8 app with contacts converts cleanly').to.be.true;
      expect(result.errors).to.deep.equal([]);
      // The draft is the real class's canonical form, so it carries the v9-only
      // sections a legacy row has never had.
      expect(result.spec.version).to.equal(9);
      expect(result.spec.name).to.equal('convertme');
      expect(result.spec.owner).to.equal(V8_SUBMISSION.owner);
      expect(result.spec.components.web.image).to.equal('nginx:latest');
      expect(result.spec).to.have.all.keys(
        'version', 'name', 'description', 'owner', 'instances', 'ttl', 'network',
        'placement', 'assignment', 'components', 'contacts', 'marketplace',
        'telemetry', 'content', 'grants', 'referral', 'activation', 'dependencies',
      );
      // Warnings are the owner's review list, not errors.
      expect(result.warnings.join(' ')).to.include('TCP only');
    });

    it('returns a fillable draft when the legacy app is missing a v9-required field', async () => {
      // The shared v8 fixture carries no contacts, which v9 requires — the exact
      // "fixable gap" the endpoint is documented to return rather than reject.
      await registryHolds(await v8Spec({ name: 'convertme' }));

      const result = await registryManager.convertApplicationSpecification('convertme');

      expect(result.complete).to.be.false;
      expect(result.errors.map((e) => e.field)).to.deep.equal(['contacts']);
      // Incomplete means the raw converted blob, not a validated canonical form.
      expect(result.spec.components.web.image).to.equal('nginx:latest');
      expect(result.spec).to.not.have.property('contacts');
    });

    it('names a geolocation entry it could not read, and leaves the draft placeable nowhere', async () => {
      // `acXX_FR` names no continent. The draft's allow list comes back empty,
      // which the v9 schema refuses, and the error names the entry the owner
      // has to restate; null would have read as "run anywhere".
      await registryHolds(await v8Spec({ name: 'convertme', contacts: ['ops@example.com'], geolocation: ['acXX_FR'] }));

      const result = await registryManager.convertApplicationSpecification('convertme');

      expect(result.complete).to.be.false;
      expect(result.spec.placement.geoAllow).to.deep.equal([]);
      const named = result.errors.find((e) => e.code === flux.CODES.REGION_UNRESOLVED);
      expect(named, JSON.stringify(result.errors)).to.not.equal(undefined);
      expect(named.message).to.include("'acXX_FR'");
    });

    it('names a ban it could not carry, on the deny list, so the owner is not sent to the allow list', async () => {
      await registryHolds(await v8Spec({ name: 'banme', contacts: ['ops@example.com'], geolocation: ['a!cNA_US_SomeUnknownRegion'] }));

      const result = await registryManager.convertApplicationSpecification('banme');

      expect(result.complete).to.be.false;
      const named = result.errors.find((e) => e.code === flux.CODES.REGION_UNRESOLVED);
      expect(named, JSON.stringify(result.errors)).to.not.equal(undefined);
      expect(named.path).to.deep.equal(['placement', 'geoDeny']);
      expect(named.message).to.include('ban');
      expect(named.message).to.include('SomeUnknownRegion');
    });

    it('refuses an app already on spec version 9', async () => {
      await registryHolds(await v9Spec());

      let err;
      try { await registryManager.convertApplicationSpecification('myapp'); } catch (e) { err = e; }

      expect(err, 'should have thrown').to.exist;
      expect(err.message).to.include('already on spec version 9');
    });

    it('decrypts an enterprise app node-side and seals the draft toward the caller', async () => {
      const owner = await testOwner();
      const sealed = await sealedV8Spec({ name: 'convertme', contacts: ['ops@example.com'], owner: owner.address });
      await registryHolds(sealed);
      const fakeEnvelope = { toJSON: () => ({ algorithm: 'HPKE', encapsulatedKey: 'enc', ciphertext: 'ct' }) };
      const seal = sinon.fake.resolves(fakeEnvelope);
      const create = sinon.stub(transportCryptoProvider, 'create').resolves({ seal });
      const viewerKey = new Uint8Array(32).fill(3);

      const result = await registryManager.convertApplicationSpecification(
        'convertme', await ownerSignedViewer(owner, 'convertme', viewerKey),
      );

      expect(result.encrypted).to.be.true;
      expect(result.complete).to.be.true;
      expect(result.appName).to.equal('convertme');
      expect(result.transportEncrypted).to.deep.equal({ algorithm: 'HPKE', encapsulatedKey: 'enc', ciphertext: 'ct' });
      expect(result).to.not.have.property('spec'); // cleartext never crosses the wire
      sinon.assert.calledOnce(decryptV8);
      // The stubbed transport provider is told which app and owner to seal for,
      // and both come out of the draft — which upgradeDraft built from the
      // DECRYPTED spec. Sealing toward `undefined` would pass without this.
      sinon.assert.calledOnceWithExactly(create, 'convertme', owner.address);
      const sealArg = seal.firstCall.args[0];
      expect(sealArg.recipient.publicKey).to.deep.equal(viewerKey);
      expect(sealArg.aad).to.exist;
      const { spec: draft, errors } = JSON.parse(Buffer.from(sealArg.plaintext).toString('utf8'));
      expect(draft.version).to.equal(9);
      expect(draft.components.web.image, 'the sealed blob really was opened').to.equal('nginx:latest');
      expect(errors).to.deep.equal([]);
    });

    it('refuses to convert an encrypted app with no transport pubkey to seal toward', async () => {
      await registryHolds(await sealedV8Spec({ name: 'convertme', contacts: ['ops@example.com'] }));

      let err;
      try { await registryManager.convertApplicationSpecification('convertme'); } catch (e) { err = e; }

      expect(err, 'should have thrown').to.exist;
      expect(err.message).to.include('flux-transport-pubkey is mandatory');
      // it got far enough to decrypt: the refusal is about the return channel,
      // not about reading the app
      sinon.assert.calledOnce(decryptV8);
    });

    // A CLEARTEXT source can still produce a secret draft: v9 has no storage-ref
    // convention, so an F_S_ENV reference is fetched and inlined, and the values
    // were externalised precisely because they are sensitive.
    it('seals the draft when a storage reference is inlined, even from a cleartext app', async () => {
      const owner = await testOwner();
      await registryHolds(await v8Spec({
        name: 'convertme',
        contacts: ['ops@example.com'],
        owner: owner.address,
        compose: [{
          ...V8_SUBMISSION.compose[0],
          environmentParameters: ['F_S_ENV=https://storage.runonflux.io/v1/env/abc'],
        }],
      }));
      // Flux Storage is a signed HTTP fetch — I/O, so stubbed at the http seam.
      sinon.stub(serviceHelper, 'axiosGet').resolves({ data: ['SECRET=hunter2'] });
      sinon.stub(fluxCommunicationMessagesSender, 'getFluxMessageSignature').resolves('sig');
      const seal = sinon.fake.resolves({ toJSON: () => ({ algorithm: 'HPKE' }) });
      sinon.stub(transportCryptoProvider, 'create').resolves({ seal });

      const result = await registryManager.convertApplicationSpecification(
        'convertme', await ownerSignedViewer(owner, 'convertme', new Uint8Array(32).fill(5)),
      );

      expect(result.encrypted, 'an inlined secret forces the sealed channel').to.be.true;
      const { spec: draft } = JSON.parse(Buffer.from(seal.firstCall.args[0].plaintext).toString('utf8'));
      expect(draft.components.web.env).to.deep.equal({ SECRET: 'hunter2' });
      expect(draft.components.web.env).to.not.have.property('F_S_ENV');
    });

    // A component-qualified name names its app: the app authorised is the app read.
    it('appConvertApi reads the app it authorised the caller for', async () => {
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 1000 });
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const byName = stubRegistry().byName.resolves(null);
      const res = { json: sinon.fake((param) => param) };

      await registryManager.appConvertApi({ inputs: { appname: 'component_convertme' }, headers: {} }, res);

      expect(verify.firstCall.args[2]).to.deep.equal({ appName: 'convertme' });
      sinon.assert.calledWith(byName, 'convertme');
      sinon.assert.neverCalledWith(byName, 'component_convertme');
    });

    it('appConvertApi refuses an unprivileged caller before reading the app', async () => {
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 1000 });
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const getInfo = stubRegistry().byName.resolves(null);
      const res = { json: sinon.fake((param) => param) };

      await registryManager.appConvertApi({ inputs: { appname: 'convertme' }, headers: {} }, res);

      const result = res.json.firstCall.args[0];
      expect(result.status).to.equal('error');
      expect(result.data.code).to.equal(401);
      sinon.assert.notCalled(getInfo);
    });

    // THE OWNER ALONE. This hands back the stored spec whole - a decrypted
    // enterprise spec, environmentParameters and repoauth included - so the
    // question it asks has to be APP_OWNER and not the wider privilege that
    // admits the flux team. It was written as two checks, the second of them
    // `appownerabove`, and was closed only because both threw on the old
    // calling convention; converting those strings without reading what the
    // endpoint returns would have opened a customer's secrets to the team.
    it('asks for the owner alone, not a privilege that admits the flux team', async () => {
      sinon.stub(daemonStatus, 'daemonSyncState').returns({ synced: true, height: 1000 });
      const verify = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const res = { json: sinon.fake((param) => param) };

      await registryManager.appConvertApi(
        { inputs: { appname: 'component_convertme' }, headers: { zelidauth: 'auth' } },
        res,
      );

      sinon.assert.calledOnce(verify);
      const [privilege, auth, options] = verify.firstCall.args;
      expect(privilege, 'a wider privilege would admit the flux team to a decrypted spec')
        .to.equal(Privilege.APP_OWNER);
      expect(auth, 'the header value, not the request it arrived in').to.equal('auth');
      expect(options, 'app-scoped, and scoped to the main app rather than the component')
        .to.deep.equal({ appName: 'convertme' });
    });
  });

  // The record seeded here is a real one, written through the registry: this
  // check reads it back through the registry, and the hash branch below then
  // asks it two questions (`expiresAtHeight` and `serialize`) that only the real
  // RegisteredSpec can answer.
  describe('checkApplicationRegistrationNameConflicts tests', () => {
    const EXISTING_HEIGHT = 1_700_000;
    // v8's `expire` of 88000 blocks from EXISTING_HEIGHT, as the real class
    // computes it across the PON fork — read off the object, never assumed.
    let existingExpiresAt;

    beforeEach(async () => {
      const collection = config.database.appsglobal.collections.appsInformation;
      const stored = await registeredSpec(
        await v8Spec({ name: 'existingapp' }),
        { hash: 'testhash123', height: EXISTING_HEIGHT },
      );
      existingExpiresAt = stored.expiresAtHeight;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await appRecords.registry().put(stored);
    });

    it('should throw error if app name already exists', async () => {
      const appSpec = await v8Spec({ name: 'existingapp' });

      try {
        await registryManager.checkApplicationRegistrationNameConflicts(appSpec);
        expect.fail('Should have thrown an error');
      } catch (error) {
        expect(error.message).to.include('already registered');
      }
    });

    it('should allow registration if app name is unique', async () => {
      const appSpec = await v9Spec({ name: 'uniqueappname' });

      const result = await registryManager.checkApplicationRegistrationNameConflicts(appSpec);

      expect(result).to.be.true;
    });

    it('never reads every app for one name', async () => {
      const everyRegistered = sinon.spy(appRecords.registry(), 'all');
      const everyHosted = sinon.spy(appRecords.hostedInstances(), 'apps');

      await registryManager.checkApplicationRegistrationNameConflicts(await v9Spec({ name: 'freshapp' }));

      expect(everyRegistered.called, 'a name check read every registered app').to.equal(false);
      expect(everyHosted.called, 'a name check read every hosted app').to.equal(false);
      sinon.restore();
    });

    it('refuses a name an app this node hosts holds, in any letter case', async () => {
      const hosted = installedRecord(await registeredSpec(await v8Spec({ name: 'LocalOne' }), { hash: 'h-local', height: 10 }));
      await appRecords.hostedInstances().put(hosted);
      try {
        const refusal = await registryManager.checkApplicationRegistrationNameConflicts(await v9Spec({ name: 'localone' }))
          .then(() => null, (error) => error);
        expect(refusal?.message).to.include('already assigned to local application');
      } finally {
        await appRecords.hostedInstances().removeAll('LocalOne');
      }
    });

    it('refuses a name whose registered app has outlived its term', async () => {
      const outlivedAt = existingExpiresAt + 1;
      await appRecords.messages().recordPayment({ hash: 'latehash', height: outlivedAt, txid: 'tx2', value: 1 });

      const refusal = await registryManager.checkApplicationRegistrationNameConflicts(await v8Spec({ name: 'existingapp' }), 'latehash')
        .then(() => null, (error) => error);

      expect(refusal?.message).to.include('already assigned to local application');
    });

    it('lets an app be named "share": nothing reserves the name', async () => {
      const appSpec = await v9Spec({ name: 'share' });

      const result = await registryManager.checkApplicationRegistrationNameConflicts(appSpec);

      expect(result).to.be.true;
    });

    // The hash branch decides whether an incoming registration is allowed to
    // take a name the registry already holds, and it decides it by asking the
    // STORED entry when its lease runs out. Nothing exercised it before.
    describe('re-registration by hash', () => {
      const messagesCollection = config.database.appsglobal.collections.appMessages;

      beforeEach(async () => {
        try {
          await db.db(config.database.appsglobal.database).collection(messagesCollection).drop();
        } catch (err) {
          // Collection doesn't exist
        }
      });

      it('refuses a hash the chain never carried', async () => {
        const appSpec = await v8Spec({ name: 'existingapp' });

        try {
          await registryManager.checkApplicationRegistrationNameConflicts(appSpec, 'unknownhash');
          expect.fail('Should have thrown an error');
        } catch (error) {
          expect(error.message).to.include('Hash not found in collection');
        }
      });

      it('refuses a hash confirmed before the held name was registered', async () => {
        await appRecords.messages().recordPayment({ hash: 'olderhash', height: EXISTING_HEIGHT - 1000, txid: 'tx0', value: 1 });
        const appSpec = await v8Spec({ name: 'existingapp' });

        try {
          await registryManager.checkApplicationRegistrationNameConflicts(appSpec, 'olderhash');
          expect.fail('Should have thrown an error');
        } catch (error) {
          expect(error.message).to.include('already registered').and.include('Hash is older than our current app');
          expect(error.message).to.not.include('local application');
        }
      });

      it('refuses a hash confirmed while the held name is still leased', async () => {
        // Confirmed after the stored spec but before its lease runs out, so the
        // name is not free. `expiresAtHeight` is the question being asked, and a
        // hand-written double cannot answer it — the previous literal here had
        // no such accessor at all.
        const confirmedAt = EXISTING_HEIGHT + 1000;
        expect(confirmedAt, 'the incoming hash must land inside the lease').to.be.below(existingExpiresAt);
        await appRecords.messages().recordPayment({ hash: 'incominghash', height: confirmedAt, txid: 'tx1', value: 1 });
        const appSpec = await v8Spec({ name: 'existingapp' });

        try {
          await registryManager.checkApplicationRegistrationNameConflicts(appSpec, 'incominghash');
          expect.fail('Should have thrown an error');
        } catch (error) {
          expect(error.message).to.include('Hash is not older than our current app');
        }
      });
    });
  });

  describe('signedHoldersOf', () => {
    const eventsCollection = config.database.appsglobal.collections.appStateEvents;
    const AT = 1_800_000_000_000;
    const standing = new Date(AT + 3_600_000);

    const report = (ip, key, names, broadcastedAt, expireAt = standing) => ({
      ip,
      type: 'apprunning',
      dedupKey: 'v2',
      broadcastedAt: new Date(broadcastedAt),
      expireAt,
      appNames: names.map((name) => name.toLowerCase()),
      data: { version: 2, apps: names.map((name) => ({ name })) },
      envelope: { pubKey: key },
    });
    const removal = (ip, key, appName, broadcastedAt) => ({
      ip,
      type: 'appremoved',
      dedupKey: `appremoved:${appName}`,
      broadcastedAt: new Date(broadcastedAt),
      expireAt: standing,
      removedNames: [appName.toLowerCase()],
      data: { appName },
      envelope: { pubKey: key },
    });
    const removalOfSeveral = (ip, key, apps, broadcastedAt) => ({
      ip,
      type: 'appremoved',
      dedupKey: `appremoved:${ip}:${broadcastedAt}`,
      broadcastedAt: new Date(broadcastedAt),
      expireAt: standing,
      removedNames: apps.map((appName) => appName.toLowerCase()),
      data: { version: 2, apps },
      envelope: { pubKey: key },
    });

    beforeEach(async () => {
      await database.collection(eventsCollection).deleteMany({});
    });

    it('names each key whose newest standing report names the app, in any letter case', async () => {
      await database.collection(eventsCollection).insertMany([
        report('1.1.1.1:16127', 'k1', ['MyApp', 'other'], AT - 1000),
        report('2.2.2.2:16127', 'k2', ['other'], AT - 1000),
      ]);

      const holders = await registryManager.signedHoldersOf('myapp', AT);

      expect(holders).to.deep.equal([{ key: 'k1', ip: '1.1.1.1:16127', expireAt: standing }]);
    });

    it('counts a key once, by its newest report: one at a new address that no longer names the app ends it', async () => {
      await database.collection(eventsCollection).insertMany([
        report('1.1.1.1:16127', 'k1', ['myapp'], AT - 5000),
        report('9.9.9.9:16127', 'k1', ['other'], AT - 1000),
        report('2.2.2.2:16127', 'k2', ['myapp'], AT - 5000),
        report('8.8.8.8:16127', 'k2', ['myapp'], AT - 1000),
      ]);

      const holders = await registryManager.signedHoldersOf('myapp', AT);

      expect(holders).to.deep.equal([{ key: 'k2', ip: '8.8.8.8:16127', expireAt: standing }]);
    });

    it('drops a key that signed a removal of the app after its report, and keeps one that reported it again since', async () => {
      await database.collection(eventsCollection).insertMany([
        report('1.1.1.1:16127', 'k1', ['myapp'], AT - 5000),
        removal('1.1.1.1:16127', 'k1', 'MyApp', AT - 1000),
        report('2.2.2.2:16127', 'k2', ['myapp'], AT - 1000),
        removal('2.2.2.2:16127', 'k2', 'myapp', AT - 5000),
      ]);

      const holders = await registryManager.signedHoldersOf('myapp', AT);

      expect(holders.map((holder) => holder.key)).to.deep.equal(['k2']);
    });

    it('drops a key that signed a removal naming the app among several', async () => {
      await database.collection(eventsCollection).insertMany([
        report('1.1.1.1:16127', 'k1', ['myapp', 'other'], AT - 5000),
        removalOfSeveral('1.1.1.1:16127', 'k1', ['other', 'MyApp'], AT - 1000),
      ]);

      expect(await registryManager.signedHoldersOf('myapp', AT)).to.deep.equal([]);
    });

    it('counts only records still standing at the instant judged, whether or not they are swept', async () => {
      await database.collection(eventsCollection).insertMany([
        report('1.1.1.1:16127', 'k1', ['myapp'], AT - 5000, new Date(AT)),
        report('2.2.2.2:16127', 'k2', ['myapp'], AT - 5000),
      ]);

      const holders = await registryManager.signedHoldersOf('myapp', AT);

      expect(holders.map((holder) => holder.key)).to.deep.equal(['k2']);
    });
  });

  describe('the v1 list routes', () => {
    it('getGlobalAppsSpecifications asks the registry for the records matching the hash, owner and name given, and serves each as registered', async () => {
      const app = await registeredSpec(await v8Spec({ name: 'listed' }), { hash: 'h-listed', height: 10 });
      const registry = stubRegistry();
      registry.find.resolves([app]);
      const res = { json: sinon.fake((param) => param) };

      await registryManager.getGlobalAppsSpecifications({ inputs: { appname: 'Listed', owner: app.owner } }, res);

      sinon.assert.calledOnceWithExactly(registry.find, { hash: undefined, owner: app.owner, name: 'Listed' });
      expect(res.json.firstCall.args[0].data).to.deep.equal([app.serialize()]);
    });

    it('getGlobalAppsSpecifications asks for every record when nothing is given', async () => {
      const registry = stubRegistry();
      await registryManager.getGlobalAppsSpecifications({ inputs: {} }, { json: sinon.fake((param) => param) });
      sinon.assert.calledOnceWithExactly(registry.find, { hash: undefined, owner: undefined, name: undefined });
    });

    it('availableApps serves every registry record and every app installed here, each as registered', async () => {
      const listed = await registeredSpec(await v8Spec({ name: 'listed' }), { hash: 'h-listed', height: 10 });
      const installed = await registeredSpec(await v9Spec({ name: 'installed' }), { hash: 'h-installed', height: 11 });
      stubRegistry().all.resolves([listed]);
      stubHostedInstances().apps.resolves([installedRecord(installed)]);

      expect(await registryManager.availableApps()).to.deep.equal([listed.serialize(), installed.serialize()]);
    });
  });

  // These write and read the real registry collection, through the registry
  // over this node's Mongo adapter.
  describe('the registry record of an app, by its identity', () => {
    const collection = () => database.collection(config.database.appsglobal.collections.appsInformation);

    beforeEach(async () => {
      await collection().deleteMany({});
    });

    it('answers the app with that identity, never another app whose name matches the string', async () => {
      const app = await registeredSpec(await v8Spec({ name: 'myapp' }), { hash: 'h', identity: 'ab12cd34ef56' });
      const namedLikeIt = await registeredSpec(await v8Spec({ name: 'ab12cd34ef56', owner: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' }), { hash: 'h2', identity: 'ab12cd34ef56x' });
      await appRecords.registry().put(app);
      await appRecords.registry().put(namedLikeIt);

      expect((await appRecords.registry().byIdentity('ab12cd34ef56')).name).to.equal('myapp');
      expect(app.owner, 'the decoy has another owner').to.not.equal(namedLikeIt.owner);
      expect((await appRecords.registry().byIdentity('ab12cd34ef56')).owner).to.equal(app.owner);
      expect(await appRecords.registry().byIdentity('AB12CD34EF56')).to.equal(null);
      expect(await appRecords.registry().byIdentity(null)).to.equal(null);
    });
  });

  // Port conflicts are a property of the machine, so this selects every node at an
  // address regardless of apiport - and must not spill onto a neighbouring address.
  describe('reindexGlobalAppsLocationAPI (deprecated no-op)', () => {
    afterEach(() => sinon.restore());

    it('reports success without touching any collection', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const dropSpy = sinon.spy(dbHelper, 'dropCollection');
      const res = { json: sinon.stub() };

      await registryManager.reindexGlobalAppsLocationAPI({}, res);

      expect(res.json.firstCall.args[0].status).to.equal('success');
      expect(dropSpy.called).to.equal(false);
    });

    it('still refuses an unprivileged caller', async () => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      const res = { json: sinon.stub() };

      await registryManager.reindexGlobalAppsLocationAPI({}, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
    });
  });

  describe('getRunningAppIpList tests', () => {
    const announcement = (ip, apps) => {
      const broadcastedAt = Date.now();
      return {
        ip,
        type: 'apprunning',
        dedupKey: 'v2',
        broadcastedAt: new Date(broadcastedAt),
        expireAt: new Date(broadcastedAt + 125 * 60 * 1000),
        data: {
          ip, version: 2, apps, broadcastedAt, osUptime: 1000, staticIp: true,
        },
      };
    };

    beforeEach(async () => {
      const collection = config.database.appsglobal.collections.appStateEvents;
      try {
        await database.collection(collection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await dbHelper.insertManyToDatabase(database, collection, [
        announcement('192.168.1.1:16127', [{ name: 'App1', hash: 'hash1' }, { name: 'App2', hash: 'hash2' }]),
        announcement('192.168.1.2:16127', [{ name: 'App3', hash: 'hash3' }]),
        // a second node on the SAME machine, different apiport - must be included
        announcement('192.168.1.1:16137', [{ name: 'App4', hash: 'hash4' }]),
        // a neighbouring address that shares a textual prefix - must NOT be included
        announcement('192.168.1.10:16127', [{ name: 'App5', hash: 'hash5' }]),
      ]);
    });

    it('returns every app on the machine, across apiports', async () => {
      const result = await registryManager.getRunningAppIpList('192.168.1.1');

      expect(result.map((app) => app.name).sort()).to.deep.equal(['App1', 'App2', 'App4']);
    });

    it('does not spill onto an address that merely shares a prefix', async () => {
      const result = await registryManager.getRunningAppIpList('192.168.1.1');

      expect(result.map((app) => app.name)).to.not.include('App5');
    });

    it('should return empty array for IP with no apps', async () => {
      const result = await registryManager.getRunningAppIpList('10.0.0.1');

      expect(result).to.be.an('array');
      expect(result).to.be.empty;
    });
  });

  describe('appLocationFromEvents tests', () => {
    const eventsCollection = config.database.appsglobal.collections.appStateEvents;
    const decisionsCollection = config.database.appsglobal.collections.appDecisions;
    // Each test's own start: the events it writes are dated from it.
    let now;

    beforeEach(async () => {
      now = Date.now();
      try {
        await database.collection(eventsCollection).drop();
      } catch (err) {
        // Collection doesn't exist
      }
      await database.collection(decisionsCollection).deleteMany({});
    });

    function makeV2Event(ip, apps, broadcastedAt, opts = {}) {
      return {
        ip,
        type: 'apprunning',
        dedupKey: 'v2',
        broadcastedAt: new Date(broadcastedAt),
        expireAt: new Date(broadcastedAt + 125 * 60 * 1000),
        data: {
          ip, version: 2, apps, broadcastedAt, osUptime: 1000, staticIp: true,
        },
        envelope: { version: 1, timestamp: broadcastedAt, pubKey: '04abc', signature: 'sig' },
        ...opts,
      };
    }

    function makeAppRemovedEvent(ip, appName, broadcastedAt) {
      return {
        ip,
        type: 'appremoved',
        dedupKey: `appremoved:${appName}`,
        broadcastedAt: new Date(broadcastedAt),
        expireAt: new Date(broadcastedAt + 125 * 60 * 1000),
        data: { ip, appName, broadcastedAt },
        envelope: { version: 1, timestamp: broadcastedAt, pubKey: '04abc', signature: 'sig' },
      };
    }

    function makeSigtermEvent(ip, broadcastedAt) {
      return {
        ip,
        type: 'sigterm',
        dedupKey: 'sigterm',
        broadcastedAt: new Date(broadcastedAt),
        expireAt: new Date(broadcastedAt + 7 * 60 * 1000),
        envelope: { version: 1, timestamp: broadcastedAt, pubKey: '04abc', signature: 'sig' },
      };
    }

    function makeNodeDownEvent(ip, broadcastedAt, since = broadcastedAt, reason = 'unannounced') {
      return {
        ip,
        type: 'nodedown',
        subject: 'subj:0',
        dedupKey: `nodedown:subj:0:${broadcastedAt}`,
        broadcastedAt: new Date(broadcastedAt),
        since: new Date(since),
        reason,
        expireAt: new Date(broadcastedAt + 6 * 60 * 60 * 1000),
        data: { certificate: { subject: 'subj:0', since, reason } },
      };
    }

    function makeIPChangedEvent(oldIP, newIP, broadcastedAt) {
      return {
        ip: oldIP,
        type: 'ipchanged',
        dedupKey: 'ipchanged',
        broadcastedAt: new Date(broadcastedAt),
        expireAt: new Date(broadcastedAt + 125 * 60 * 1000),
        data: { oldIP, newIP, broadcastedAt },
      };
    }

    it('should derive locations from v2 events', async () => {
      await database.collection(eventsCollection).insertOne(
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now),
      );

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(2);
      const names = result.map((r) => r.name).sort();
      expect(names).to.deep.equal(['AppA', 'AppB']);
      expect(result[0].ip).to.equal('1.2.3.4');
    });

    it('carries an entry\'s mesh fields, its link MTU among them', async () => {
      const event = makeV2Event('1.2.3.4', [{
        name: 'AppA', hash: 'h1', meshCa: 'ca', meshVoucher: 'v', meshPort: 16_230, meshMtu: 1420,
      }, { name: 'AppB', hash: 'h2' }], now);
      event.data.meshAnchor = { height: 10, hash: 'ab' };
      await database.collection(eventsCollection).insertOne(event);

      const rows = await appsRepository.appLocationFromEvents();
      const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
      expect(byName.AppA).to.deep.include({
        meshCa: 'ca', meshVoucher: 'v', meshPort: 16_230, meshMtu: 1420, meshAnchor: { height: 10, hash: 'ab' },
      });
      expect(byName.AppB.meshMtu, 'an entry that announces none').to.equal(null);
    });

    it('should exclude apps with newer appremoved event', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now - 60_000),
        makeAppRemovedEvent('1.2.3.4', 'AppA', now),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].name).to.equal('AppB');
    });

    it('should keep apps when appremoved is older than broadcast', async () => {
      await database.collection(eventsCollection).insertMany([
        makeAppRemovedEvent('1.2.3.4', 'AppA', now - 120_000),
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].name).to.equal('AppA');
    });

    it('a sigterm row left by an older release is inert: it neither keeps nor negates an announcement', async () => {
      // The sigterm broadcast is gone; the certificate's since + grace does its
      // job. A row of the old type in a log that survived the upgrade must not
      // negate (it was never a jury's word) and must not extend anything.
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now - 10 * 60 * 1000),
        makeSigtermEvent('1.2.3.4', now - 8 * 60 * 1000),
        makeV2Event('1.2.3.5', [{ name: 'AppB', hash: 'h2' }], now - 60 * 60 * 1000),
        makeSigtermEvent('1.2.3.5', now - 30 * 60 * 1000),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result.map((row) => row.name).sort()).to.deep.equal(['AppA', 'AppB']);
    });

    it('should remap IP when ipchanged event is newer than broadcast', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now - 60_000),
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(2);
      result.forEach((r) => expect(r.ip).to.equal('2.2.2.2'));
    });

    it('should not remap IP when ipchanged is older than broadcast', async () => {
      await database.collection(eventsCollection).insertMany([
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now - 120_000),
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], now),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].ip).to.equal('1.1.1.1');
    });

    it('should dedup remapped apps with fresh broadcast at new IP', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now - 120_000),
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now - 60_000),
        makeV2Event('2.2.2.2', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }, { name: 'AppC', hash: 'h3' }], now),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(3);
      const names = result.map((r) => r.name).sort();
      expect(names).to.deep.equal(['AppA', 'AppB', 'AppC']);
      result.forEach((r) => expect(r.ip).to.equal('2.2.2.2'));
    });

    // A node's announcement is the COMPLETE list of what it runs, so an app missing
    // from the post-move announcement has stopped. Asking by name is the sharp case:
    // the announcement that retires the app is the one that no longer names it, so a
    // name-scoped read cannot see it and the superseded announcement has to be
    // excluded before the query runs.
    it('drops an app the post-move announcement no longer lists', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now - 120_000),
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now - 60_000),
        makeV2Event('2.2.2.2', [{ name: 'AppB', hash: 'h2' }], now),
      ]);

      const all = await appsRepository.appLocationFromEvents();
      expect(all.map((r) => `${r.name}@${r.ip}`)).to.deep.equal(['AppB@2.2.2.2']);

      const byName = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(byName).to.be.an('array').with.lengthOf(0);
    });

    it('re-addresses a node that moved but has not re-announced', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], now - 120_000),
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now - 60_000),
      ]);

      for (const result of [
        await appsRepository.appLocationFromEvents(),
        await appsRepository.appLocationFromEvents({ appname: 'AppA' }),
      ]) {
        expect(result).to.be.an('array').with.lengthOf(1);
        expect(result[0].ip).to.equal('2.2.2.2');
      }
    });

    it('ignores a move that predates the announcement', async () => {
      await database.collection(eventsCollection).insertMany([
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now - 120_000),
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], now - 60_000),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].ip).to.equal('1.1.1.1');
    });

    // Co-located replicas of one app share a name and an address, so they are only
    // distinguishable by replica - the reason the derivation carries replica and
    // state per row rather than collapsing on {name, ip}.
    it('reports co-located replicas separately, with their own LB state', async () => {
      await database.collection(eventsCollection).insertOne(
        makeV2Event('1.1.1.1', [
          { name: 'AppA', hash: 'h1', replica: 'r0', state: 'active' },
          { name: 'AppA', hash: 'h1', replica: 'r1', state: 'draining' },
        ], now),
      );

      const result = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(result).to.have.lengthOf(2);
      const byReplica = Object.fromEntries(result.map((r) => [r.replica, r.state]));
      expect(byReplica).to.deep.equal({ r0: 'active', r1: 'draining' });
    });

    it('keeps co-located replicas distinct across a move', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [
          { name: 'AppA', hash: 'h1', replica: 'r0', state: 'active' },
          { name: 'AppA', hash: 'h1', replica: 'r1', state: 'draining' },
        ], now - 120_000),
        makeIPChangedEvent('1.1.1.1', '2.2.2.2', now - 60_000),
      ]);

      const result = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(result).to.have.lengthOf(2);
      result.forEach((r) => expect(r.ip).to.equal('2.2.2.2'));
      expect(result.map((r) => r.replica).sort()).to.deep.equal(['r0', 'r1']);
    });

    // AppA was registered at 100 (app "first") and again at 900 after it expired
    // (app "second"); 1.1.1.1 runs the second app, 2.2.2.2 still announces the
    // first, 3.3.3.3 runs a spec this node has not decided yet.
    async function seedReusedName() {
      await appRecords.decisions().write([
        await appDomain.appDecision({
          hash: 'earlier', name: 'appa', uuid: 'first', identity: 'bfirst', height: 100,
        }),
        await appDomain.appDecision({
          hash: 'current', name: 'appa', uuid: 'second', identity: 'bsecond', height: 900,
        }),
        await appDomain.appDecision({
          hash: 'refused', name: 'appa', decision: 'refused', height: 950,
        }),
      ]);
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'current' }], now),
        makeV2Event('2.2.2.2', [{ name: 'AppA', hash: 'earlier' }], now),
        makeV2Event('3.3.3.3', [{ name: 'AppA', hash: 'undecided' }], now),
      ]);
    }

    it('a node running an earlier app of the name is no location of the app; a spec not yet decided is', async () => {
      await seedReusedName();

      const byName = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      const everyApp = await appsRepository.appLocationFromEvents();
      const counts = await appsRepository.countRunningByApp();

      expect(byName.map((r) => r.ip).sort()).to.deep.equal(['1.1.1.1', '3.3.3.3']);
      expect(everyApp.map((r) => r.ip).sort()).to.deep.equal(['1.1.1.1', '3.3.3.3']);
      expect(counts.get('appa')).to.equal(2);
      expect((await registryManager.appLocation('appa')).map((r) => r.ip).sort()).to.deep.equal(['1.1.1.1', '3.3.3.3']);
    });

    it('what one node announces is answered whole, an earlier app of a name included', async () => {
      await seedReusedName();

      const own = await appsRepository.appLocationFromEvents({ appname: 'AppA', ip: '2.2.2.2' });

      expect(own.map((r) => r.hash)).to.deep.equal(['earlier']);
    });

    it('where an app runs, by its identity: every node on its name but those on another app of the name', async () => {
      await seedReusedName();

      expect((await registryManager.appLocationOf('bsecond')).map((r) => r.ip).sort()).to.deep.equal(['1.1.1.1', '3.3.3.3']);
      expect((await registryManager.appLocationOf('bfirst')).map((r) => r.ip).sort()).to.deep.equal(['2.2.2.2', '3.3.3.3']);
      expect(await registryManager.appLocationOf('bnone')).to.deep.equal([]);
    });

    it('a name with one app excludes nothing', async () => {
      await appRecords.decisions().write([
        await appDomain.appDecision({
          hash: 'r', name: 'appa', uuid: 'only', identity: 'AppA', height: 100,
        }),
        await appDomain.appDecision({
          hash: 'u', name: 'appa', uuid: 'only', identity: 'AppA', height: 200, type: 'update',
        }),
      ]);
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'r' }], now),
        makeV2Event('2.2.2.2', [{ name: 'AppA', hash: 'u' }], now),
      ]);

      expect((await registryManager.appLocationOf('AppA')).map((r) => r.ip).sort()).to.deep.equal(['1.1.1.1', '2.2.2.2']);
      expect((await appsRepository.countRunningByApp()).get('appa')).to.equal(2);
    });

    it('an untagged install reports a null replica and active state', async () => {
      await database.collection(eventsCollection).insertOne(
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], now),
      );

      const result = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(result).to.have.lengthOf(1);
      expect(result[0].replica).to.equal(null);
      expect(result[0].state).to.equal('active');
    });

    // expireAt is read off /apps/locations by callers outside this codebase, so it is
    // derived to the same rule the materialized collection wrote it by.
    it('derives expireAt from the announcement and the running TTL', async () => {
      const at = now - 60_000;
      await database.collection(eventsCollection).insertOne(
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], at),
      );

      const result = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(result).to.have.lengthOf(1);
      expect(new Date(result[0].expireAt).getTime()).to.equal(at + RUNNING_EXPIRY_MS);
    });

    it('a certified node keeps its rows until since + the grace, then loses them; an announcement at or after the certificate restores them', async () => {
      await database.collection(eventsCollection).insertMany([
        // inside the grace: the drop was 60 s ago, certified 50 s ago
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now - 10 * 60 * 1000),
        makeNodeDownEvent('1.2.3.4', now - 50 * 1000, now - 60 * 1000),
        // past the grace: the drop was 8 minutes ago, certified at once
        makeV2Event('1.2.3.5', [{ name: 'AppB', hash: 'h2' }], now - 10 * 60 * 1000),
        makeNodeDownEvent('1.2.3.5', now - 8 * 60 * 1000 + 5000, now - 8 * 60 * 1000),
        // an announced shutdown that overran: certified at the grace end, since = the drop 7 min ago -> gone on arrival
        makeV2Event('1.2.3.6', [{ name: 'AppC', hash: 'h3' }], now - 10 * 60 * 1000),
        makeNodeDownEvent('1.2.3.6', now - 1000, now - NODE_DOWN_GRACE_MS - 1000, 'shutdown'),
        // past the grace but the node announced after the certificate: back
        makeV2Event('1.2.3.7', [{ name: 'AppD', hash: 'h4' }], now - 1000),
        makeNodeDownEvent('1.2.3.7', now - 8 * 60 * 1000, now - 8 * 60 * 1000),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result.map((row) => row.name).sort()).to.deep.equal(['AppA', 'AppD']);
    });

    describe('a certificate is judged where a moved row stands', () => {
      const PAST_GRACE = NODE_DOWN_GRACE_MS + 60_000;

      it('one at the address a node left does not reach the rows its signed move carried away', async () => {
        await database.collection(eventsCollection).insertMany([
          makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now - PAST_GRACE - 60_000),
          makeNodeDownEvent('1.2.3.4', now - PAST_GRACE + 5000, now - PAST_GRACE),
          makeIPChangedEvent('1.2.3.4', '5.6.7.8', now - PAST_GRACE + 10_000),
        ]);

        const rows = await appsRepository.appLocationFromEvents();
        expect(rows.map((row) => `${row.name}@${row.ip}`)).to.deep.equal(['AppA@5.6.7.8']);
        expect(rows[0].expireAt.getTime(), 'expires as a running row, not at the certificate').to.equal(now - PAST_GRACE - 60_000 + 125 * 60 * 1000);
        expect((await appsRepository.countRunningByApp()).get('appa')).to.equal(1);
        expect(await appsRepository.appLocationFromEvents({ ip: '5.6.7.8' })).to.have.lengthOf(1);
        expect(await appsRepository.appLocationFromEvents({ ip: '1.2.3.4' })).to.have.lengthOf(0);
      });

      it('one at the address the rows were carried to removes them past its grace', async () => {
        await database.collection(eventsCollection).insertMany([
          makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now - PAST_GRACE - 60_000),
          makeIPChangedEvent('1.2.3.4', '5.6.7.8', now - PAST_GRACE - 30_000),
          makeNodeDownEvent('5.6.7.8', now - PAST_GRACE + 5000, now - PAST_GRACE),
        ]);

        expect(await appsRepository.appLocationFromEvents()).to.deep.equal([]);
        expect((await appsRepository.countRunningByApp()).get('appa')).to.equal(undefined);
      });

      it('one at the address a node left removes the rows of a move never heard', async () => {
        await database.collection(eventsCollection).insertMany([
          makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now - PAST_GRACE - 60_000),
          makeNodeDownEvent('1.2.3.4', now - PAST_GRACE + 5000, now - PAST_GRACE),
        ]);

        expect(await appsRepository.appLocationFromEvents()).to.deep.equal([]);
      });

      it('a removal at the address a node left still removes the app its move carried', async () => {
        await database.collection(eventsCollection).insertMany([
          makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now - 60_000),
          makeAppRemovedEvent('1.2.3.4', 'AppB', now - 40_000),
          makeIPChangedEvent('1.2.3.4', '5.6.7.8', now - 30_000),
        ]);

        expect((await appsRepository.appLocationFromEvents()).map((row) => `${row.name}@${row.ip}`)).to.deep.equal(['AppA@5.6.7.8']);
      });
    });

    it('a certified node\'s rows expire at since + the grace while the certificate stands newer than the announcement', async () => {
      const announcedAt = now - 60_000;
      const since = now - 30_000;
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], announcedAt),
        makeNodeDownEvent('1.1.1.1', now - 20_000, since),
      ]);

      const result = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(result).to.have.lengthOf(1);
      expect(new Date(result[0].expireAt).getTime()).to.equal(since + NODE_DOWN_GRACE_MS);
    });

    it('rows of an address gone from the node list past the off-list grace are negated on every read; inside the grace they stand; back on the list they return', async () => {
      departures.resetForTests();
      const listed = Array.from({ length: 20 }, (_, i) => `10.7.0.${i + 1}:16127`);
      await database.collection(eventsCollection).insertMany([
        makeV2Event('10.7.0.20:16127', [{ name: 'AppA', hash: 'h1' }], now - 60_000),
        makeV2Event('10.7.0.19:16127', [{ name: 'AppB', hash: 'h2' }], now - 60_000),
      ]);
      // the register is read against the wall clock at read time, so its
      // times come from the clock now, not the file's load-time `now`
      const clock = Date.now();
      departures.noteList(listed, clock - 10 * 60_000);
      // 10.7.0.20 left the list inside the grace: its row stands
      departures.noteList(listed.slice(0, 19), clock - OFF_LIST_GRACE_MS + 60_000);
      let result = await appsRepository.appLocationFromEvents();
      expect(result.map((row) => row.name).sort()).to.deep.equal(['AppA', 'AppB']);
      // past the grace: negated, on the row read and on the count alike
      departures.resetForTests();
      departures.noteList(listed, clock - 10 * 60_000);
      departures.noteList(listed.slice(0, 19), clock - OFF_LIST_GRACE_MS - 1000);
      result = await appsRepository.appLocationFromEvents();
      expect(result.map((row) => row.name)).to.deep.equal(['AppB']);
      const counts = await appsRepository.countRunningByApp();
      expect(counts.has('appa')).to.equal(false);
      // back on the list: forgiven at once
      departures.noteList(listed, Date.now());
      result = await appsRepository.appLocationFromEvents();
      expect(result.map((row) => row.name).sort()).to.deep.equal(['AppA', 'AppB']);
      departures.resetForTests();
    });

    describe('an off-list address whose node the chain moved', () => {
      const listed = Array.from({ length: 20 }, (_, i) => `10.7.0.${i + 1}:16127`);
      const A = '10.7.0.20:16127';
      const B = '10.7.0.21:16127';
      const daemonDb = () => db.db(config.database.daemon.database);
      const record = () => daemonDb().collection(config.database.daemon.collections.fluxnodeAddresses);
      const names = async () => (await appsRepository.appLocationFromEvents()).map((row) => `${row.name}@${row.ip}`).sort();

      // A leaves the list past the grace; B, where the chain moved A's node, is listed.
      function leaveAForB() {
        const clock = Date.now();
        departures.noteList(listed, clock - 10 * 60_000);
        departures.noteList([...listed.slice(0, 19), B], clock - OFF_LIST_GRACE_MS - 1000);
      }
      const chainMovedAToB = () => record().insertOne({
        ip: B, height: 100, firstHeight: 50, changes: [{ from: A, to: B, height: 100 }],
      });

      beforeEach(async () => {
        departures.resetForTests();
        await record().deleteMany({});
        await database.collection(eventsCollection).insertMany([
          makeV2Event(A, [{ name: 'AppA', hash: 'h1' }], now - 60_000),
          makeV2Event('10.7.0.1:16127', [{ name: 'AppB', hash: 'h2' }], now - 60_000),
        ]);
      });

      afterEach(async () => {
        departures.resetForTests();
        await record().deleteMany({});
      });

      it('keeps its rows where they were announced, on the row read and on the count', async () => {
        await chainMovedAToB();
        leaveAForB();

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127', 'AppB@10.7.0.1:16127']);
        expect((await appsRepository.countRunningByApp()).get('appa')).to.equal(1);
        expect((await appsRepository.placementEvidence(A)).offList).to.equal(false);
      });

      const toldMoveAToB = () => database.collection(eventsCollection).insertOne({
        ip: A, type: 'ipchanged', dedupKey: 'ipchanged', broadcastedAt: new Date(now - 30_000), expireAt: new Date(now + 60 * 60_000),
        data: { oldIP: A, newIP: B, broadcastedAt: now - 30_000 },
      });

      it('carries its rows on a signed move the chain has made', async () => {
        await toldMoveAToB();
        await chainMovedAToB();
        leaveAForB();

        expect(await names()).to.deep.equal(['AppA@10.7.0.21:16127', 'AppB@10.7.0.1:16127']);
      });

      it('lets them go when the node told a move and left the list without the chain moving it', async () => {
        await toldMoveAToB();
        leaveAForB();

        expect(await names()).to.deep.equal(['AppB@10.7.0.1:16127']);
      });

      it('lets them go once the node announces where it moved to', async () => {
        await chainMovedAToB();
        await database.collection(eventsCollection).insertOne(makeV2Event(B, [], now - 10_000));
        leaveAForB();

        expect(await names()).to.deep.equal(['AppB@10.7.0.1:16127']);
      });

      it('keeps them while the certificate where it moved to is inside its grace: it may be the node restarting there', async () => {
        await chainMovedAToB();
        await database.collection(eventsCollection).insertOne(makeNodeDownEvent(B, now - 10_000, now - 20_000));
        leaveAForB();

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127', 'AppB@10.7.0.1:16127']);
      });

      it('lets them go once the node where it moved to is certified down', async () => {
        await chainMovedAToB();
        await database.collection(eventsCollection).insertOne(makeNodeDownEvent(B, now - 10_000, now - 20 * 60_000));
        leaveAForB();

        expect(await names()).to.deep.equal(['AppB@10.7.0.1:16127']);
      });

      const releaseOfA = (by, at) => database.collection(eventsCollection).insertOne({
        ip: A, type: 'addressreleased', dedupKey: `addressreleased:${A}`, broadcastedAt: new Date(at), expireAt: new Date(now + 60 * 60_000),
        data: {
          type: 'fluxaddressreleased', version: 1, ip: by, released: A, broadcastedAt: at,
        },
      });

      it('lets them go once the node where it moved to releases the address it left', async () => {
        await chainMovedAToB();
        await releaseOfA(B, now - 10_000);
        leaveAForB();

        expect(await names()).to.deep.equal(['AppB@10.7.0.1:16127']);
      });

      it('keeps them for a release older than the last announcement at the address', async () => {
        await chainMovedAToB();
        await releaseOfA(B, now - 90_000);
        leaveAForB();

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127', 'AppB@10.7.0.1:16127']);
      });

      it('keeps them for a release from a node the chain did not move there', async () => {
        await chainMovedAToB();
        await releaseOfA('10.7.0.2:16127', now - 10_000);
        leaveAForB();

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127', 'AppB@10.7.0.1:16127']);
      });

      it('lets them go when the address it moved to is not listed either', async () => {
        await chainMovedAToB();
        const clock = Date.now();
        departures.noteList(listed, clock - 10 * 60_000);
        departures.noteList(listed.slice(0, 19), clock - OFF_LIST_GRACE_MS - 1000);

        expect(await names()).to.deep.equal(['AppB@10.7.0.1:16127']);
      });

      it('negates nothing while the chain\'s record is behind the node list', async () => {
        const clock = Date.now();
        departures.noteList(listed, clock - 10 * 60_000, 10_000_000);
        departures.noteList(listed.slice(0, 19), clock - OFF_LIST_GRACE_MS - 1000, 10_000_000);

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127', 'AppB@10.7.0.1:16127']);
      });

      it('negates an address the node left without the chain moving it', async () => {
        leaveAForB();

        expect(await names()).to.deep.equal(['AppB@10.7.0.1:16127']);
      });
    });

    describe('a signed move the chain has not made', () => {
      const A = '10.7.0.20:16127';
      const B = '10.7.0.21:16127';
      const record = () => db.db(config.database.daemon.database).collection(config.database.daemon.collections.fluxnodeAddresses);
      const names = async () => (await appsRepository.appLocationFromEvents()).map((row) => `${row.name}@${row.ip}`).sort();
      const told = (broadcastedAt, firstMovedAt) => database.collection(eventsCollection).insertOne({
        ip: A, type: 'ipchanged', dedupKey: 'ipchanged', broadcastedAt: new Date(broadcastedAt), firstMovedAt: new Date(firstMovedAt),
        expireAt: new Date(broadcastedAt + 125 * 60_000), data: { oldIP: A, newIP: B, broadcastedAt },
      });

      beforeEach(async () => {
        departures.resetForTests();
        await record().deleteMany({});
        await database.collection(eventsCollection).insertOne(makeV2Event(A, [{ name: 'AppA', hash: 'h1' }], now - 60 * 60_000));
      });

      afterEach(async () => {
        await record().deleteMany({});
      });

      it('carries the node\'s rows on its word within the wait', async () => {
        await told(now - 10 * 60_000, now - 10 * 60_000);

        expect(await names()).to.deep.equal(['AppA@10.7.0.21:16127']);
      });

      it('leaves them where the chain lists the node once the wait from its first move has run', async () => {
        await told(now - 16 * 60_000, now - 16 * 60_000);

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127']);
      });

      it('measures the wait from the first move, so signing again does not extend it', async () => {
        await told(now - 60_000, now - 16 * 60_000);

        expect(await names()).to.deep.equal(['AppA@10.7.0.20:16127']);
      });

      it('carries them past the wait when this node holds the address the move names', async () => {
        await told(now - 16 * 60_000, now - 16 * 60_000);
        const ownRecord = () => db.db(config.database.local.database).collection(config.database.local.collections.ownAddress);
        await ownAddressRepository.adopt(B);
        try {
          expect(await names()).to.deep.equal(['AppA@10.7.0.21:16127']);
        } finally {
          await ownRecord().deleteMany({});
        }
      });

      it('carries them past the wait once the chain has made the move', async () => {
        await told(now - 16 * 60_000, now - 16 * 60_000);
        await record().insertOne({
          ip: B, height: 100, firstHeight: 50, changes: [{ from: A, to: B, height: 100 }],
        });

        expect(await names()).to.deep.equal(['AppA@10.7.0.21:16127']);
      });
    });

    it('answers what it holds for one address: every stored event, expired too, and the address rules that deny its rows', async () => {
      departures.resetForTests();
      const listed = Array.from({ length: 20 }, (_, i) => `10.7.0.${i + 1}:16127`);
      const expired = { ...makeV2Event('10.7.0.20:16127', [{ name: 'AppA', hash: 'h1' }], now - 60_000), expireAt: new Date(now - 1000) };
      await database.collection(eventsCollection).insertMany([
        expired,
        makeV2Event('10.7.0.19:16127', [{ name: 'AppB', hash: 'h2' }], now - 60_000),
      ]);

      let evidence = await appsRepository.placementEvidence('10.7.0.20:16127');
      expect(evidence.events).to.have.lengthOf(1);
      expect(evidence.events[0]).to.include({ type: 'apprunning', dedupKey: 'v2' });
      expect(evidence.events[0].expireAt.getTime()).to.equal(now - 1000);
      expect(evidence.events[0].data.apps.map((app) => app.name)).to.deep.equal(['AppA']);
      expect(evidence).to.include({ offList: false, returnedBefore: null, superseded: false });
      expect(await appsRepository.appLocationFromEvents({ ip: '10.7.0.20:16127' }), 'the expired row places nothing').to.deep.equal([]);

      const clock = Date.now();
      departures.noteList(listed, clock - 10 * 60_000);
      departures.noteList(listed.slice(0, 19), clock - OFF_LIST_GRACE_MS - 1000);
      evidence = await appsRepository.placementEvidence('10.7.0.20:16127');
      expect(evidence.offList, 'gone from the list past the grace').to.equal(true);
      departures.noteList(listed, Date.now());
      evidence = await appsRepository.placementEvidence('10.7.0.20:16127');
      expect(evidence.offList).to.equal(false);
      expect(evidence.returnedBefore, 'back on the list: its earlier rows are denied').to.be.a('number');
      departures.resetForTests();
    });

    it('the boot sweep: a row address the current list does not carry starts its grace from the sweep, and nothing is negated before it', async () => {
      departures.resetForTests();
      const listed = Array.from({ length: 20 }, (_, i) => `10.7.0.${i + 1}:16127`);
      await database.collection(eventsCollection).insertMany([
        makeV2Event('10.7.0.99:16127', [{ name: 'AppGone', hash: 'h1' }], now - 60_000),
        makeV2Event('10.7.0.1:16127', [{ name: 'AppHere', hash: 'h2' }], now - 60_000),
      ]);
      departures.noteList(listed, now);
      const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
      try {
        // no sweep yet: the register knows nothing of the rows
        clock.tick(OFF_LIST_GRACE_MS + 1);
        let result = await appsRepository.appLocationFromEvents();
        expect(result.map((row) => row.name).sort()).to.deep.equal(['AppGone', 'AppHere']);
        // the sweep, then the grace
        expect(await appsRepository.sweepOffListRows()).to.equal(2);
        result = await appsRepository.appLocationFromEvents();
        expect(result.map((row) => row.name).sort()).to.deep.equal(['AppGone', 'AppHere']);
        clock.tick(OFF_LIST_GRACE_MS + 1);
        result = await appsRepository.appLocationFromEvents();
        expect(result.map((row) => row.name)).to.deep.equal(['AppHere']);
      } finally {
        clock.restore();
        departures.resetForTests();
      }
    });

    it('a legacy sigterm row does not shorten expireAt', async () => {
      const announcedAt = now - 60_000;
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.1.1.1', [{ name: 'AppA', hash: 'h1' }], announcedAt),
        makeSigtermEvent('1.1.1.1', now - 30_000),
      ]);

      const result = await appsRepository.appLocationFromEvents({ appname: 'AppA' });
      expect(result).to.have.lengthOf(1);
      expect(new Date(result[0].expireAt).getTime()).to.equal(announcedAt + RUNNING_EXPIRY_MS);
    });

    it('should exclude expired events', async () => {
      const expired = now - 130 * 60 * 1000;
      await database.collection(eventsCollection).insertOne(
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], expired),
      );

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(0);
    });

    it('should filter by appname (case insensitive)', async () => {
      await database.collection(eventsCollection).insertOne(
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }, { name: 'AppB', hash: 'h2' }], now),
      );

      const result = await appsRepository.appLocationFromEvents({ appname: 'appa' });
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].name).to.equal('AppA');
    });

    it('should handle multiple IPs independently', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now),
        makeV2Event('5.6.7.8', [{ name: 'AppB', hash: 'h2' }], now),
        makeAppRemovedEvent('5.6.7.8', 'AppB', now + 1000),
      ]);

      const result = await appsRepository.appLocationFromEvents();
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].name).to.equal('AppA');
      expect(result[0].ip).to.equal('1.2.3.4');
    });

    it('should filter by ip option', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now),
        makeV2Event('5.6.7.8', [{ name: 'AppB', hash: 'h2' }], now),
      ]);

      const result = await appsRepository.appLocationFromEvents({ ip: '5.6.7.8' });
      expect(result).to.be.an('array').with.lengthOf(1);
      expect(result[0].name).to.equal('AppB');
      expect(result[0].ip).to.equal('5.6.7.8');
    });

    it('should return empty when filtering by ip with no apps', async () => {
      await database.collection(eventsCollection).insertMany([
        makeV2Event('1.2.3.4', [{ name: 'AppA', hash: 'h1' }], now),
      ]);

      const result = await appsRepository.appLocationFromEvents({ ip: '9.9.9.9' });
      expect(result).to.be.an('array').with.lengthOf(0);
    });
  });

  describe('spec-stored wake hook (setOnSpecStored)', () => {
    afterEach(() => {
      registryManager.setOnSpecStored(null);
    });

    /** The record of an app at a given chain position. */
    async function storedRecord(name, { hash, height }) {
      return registeredSpec(await v9Spec({ name }), { hash, height });
    }

    /**
     * The registry's `put` is stubbed here, so nothing in this suite reads the
     * record back. The registry keys a record on its name and stores its
     * serialized form, which RegisteredSpec.deserialize reads back on the next
     * boot: assert that pair, which the stub would otherwise hide.
     */
    function assertStorable(record, name) {
      expect(record.name, 'the registry keys the record on its name').to.equal(name);
      const rehydrated = flux.RegisteredSpec.deserialize(record.serialize(), { chain: flux.Chain.MAIN });
      expect(rehydrated.spec).to.be.instanceOf(flux.FluxAppSpecV9);
      expect(rehydrated.name).to.equal(name);
      return rehydrated;
    }

    it('fires the hook with the stored record after it is written', async () => {
      const upsert = stubRegistry().put;
      const hook = sinon.stub();
      registryManager.setOnSpecStored(hook);

      const spec = await storedRecord('hookapp', { hash: 'h1', height: 100 });
      await registryManager.storeGlobalSpec(spec);

      sinon.assert.calledOnce(upsert);
      sinon.assert.calledWith(upsert, spec);
      sinon.assert.calledOnce(hook);
      sinon.assert.calledWith(hook, spec);

      assertStorable(upsert.firstCall.args[0], 'hookapp');
      // The hook is the spawner wake, and the spawner is not in this suite. It
      // keys its work off the app's name and the message hash, so assert the
      // object it was handed still carries both.
      const [woken] = hook.firstCall.args;
      expect(woken.name).to.equal('hookapp');
      expect(woken.hash).to.equal('h1');
      expect(woken.height).to.equal(100);
    });

    it('a throwing hook does not break the store', async () => {
      const upsert = stubRegistry().put;
      registryManager.setOnSpecStored(() => { throw new Error('hook boom'); });

      await registryManager.storeGlobalSpec(await storedRecord('safeapp', { hash: 'h', height: 1 }));
      sinon.assert.calledOnce(upsert); // stored despite the throwing hook
    });

    it('does not fire when no hook is registered', async () => {
      registryManager.setOnSpecStored(null);
      const upsert = stubRegistry().put;

      await registryManager.storeGlobalSpec(await storedRecord('nohook', { hash: 'h', height: 1 }));

      sinon.assert.calledOnce(upsert); // store still happened, just no hook
    });
  });

  // Every spec write also maintains the host-side component mapping, from the
  // CLEARTEXT view of what was just stored. Nothing covered it.
  describe('founding view materialization', () => {
    it('resolves the entry it just stored and maps its components by their keys', async () => {
      const sealed = await sealedV9Spec({ name: 'meshapp', network: { mesh: true } });
      const stored = await registryHolds(sealed, { hash: 'hm', height: 2_500_000, identity: 'ab12cd34ef56' });
      // The resolver decrypts through the benchmark channel, so it stays
      // stubbed — and it hands back what the real one hands back for a sealed
      // app: a OpenedSpec, never a raw serializable spec.
      const view = await sealed.decrypt(await sealed.createProvider());
      const resolve = sinon.stub(specCutover, 'resolveRegisteredSpec').resolves(view);
      const applyComponentView = sinon.stub(foundingCommittee, 'applyComponentView').resolves();
      const recordAnchor = sinon.stub(foundingCommittee, 'recordAnchor').resolves();
      const webKey = `c${'w'.repeat(52)}`;
      const meshIntroHeights = new Map([[webKey, 2_400_000]]);
      const namingForVersion = sinon.stub(componentKeyMap, 'namingForVersion').resolves({ componentKeys: new Map([['web', webKey]]), formerNames: new Map(), meshIntroHeights });

      await registryManager.storeGlobalSpec(stored);

      // Stubbing the resolver hides whether the entry we hand it is usable. The
      // real one branches on `isEncrypted`, then calls `createProvider()` on the
      // inner spec before decrypting it — so assert the entry can answer that,
      // or the delegation could vanish from flux-spec with this suite green.
      sinon.assert.calledOnce(resolve);
      const [handed] = resolve.firstCall.args;
      expect(handed.isEncrypted, 'the real resolver branches on it').to.be.true;
      expect(handed.name, 'and logs a failed decrypt against it').to.equal('meshapp');
      assertAnswers(handed.spec, ['createProvider']);

      // The mapping names each component by the key its history gives it, so a
      // renamed component keeps its founding, and where its history introduced it.
      sinon.assert.calledOnceWithExactly(namingForVersion, stored);
      sinon.assert.calledOnce(applyComponentView);
      const [mapped] = applyComponentView.firstCall.args;
      expect(mapped).to.deep.equal({
        identity: 'ab12cd34ef56', height: 2_500_000, componentKeys: [webKey], introHeights: meshIntroHeights,
      });
      expect(stored.serialize(), 'the stored record itself carries none').to.not.have.property('components');
      sinon.assert.calledOnceWithExactly(recordAnchor, stored.serialize(), { mesh: true });
    });

    it('maps nothing, and walks no history, for an app off the mesh', async () => {
      const spec = await v9Spec({ name: 'plainapp' });
      const stored = await registryHolds(spec, { hash: 'hp', height: 2_500_000, identity: 'ab12cd34ef57' });
      sinon.stub(specCutover, 'resolveRegisteredSpec').resolves(spec);
      const applyComponentView = sinon.stub(foundingCommittee, 'applyComponentView').resolves();
      const namingForVersion = sinon.stub(componentKeyMap, 'namingForVersion').resolves({ componentKeys: new Map(), formerNames: new Map() });
      const recordAnchor = sinon.stub(foundingCommittee, 'recordAnchor').resolves();

      await registryManager.storeGlobalSpec(stored);

      sinon.assert.notCalled(namingForVersion);
      sinon.assert.notCalled(applyComponentView);
      sinon.assert.calledOnceWithExactly(recordAnchor, stored.serialize(), { mesh: false });
    });
  });
});
