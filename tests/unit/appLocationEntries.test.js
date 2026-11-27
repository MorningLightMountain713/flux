const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const appsRepository = require('../../ZelBack/src/services/appDatabase/appsRepository');
const { instanceKey } = require('../../ZelBack/src/services/appDatabase/appRecords');
const { requireMongo } = require('./dbTestHelper');
const { NODE_DOWN_GRACE_MS } = require('../../ZelBack/src/services/utils/appConstants');

// What a node itself announced, read from its own stored announcements: a
// certificate that it was down does not hide them, and an address it moved from
// still speaks for it.
describe('what a node itself announced', () => {
  before(requireMongo);

  const NODE = '203.0.113.190:16127';
  const MOVED_TO = '203.0.113.191:16127';
  const HASH = 'b'.repeat(64);
  let events;

  // Stored as a synced announcement is: how a node's own announcements come back
  // to it after it was away.
  const announce = (ip, broadcastedAt, apps) => messageStore.storeBatchAppRunningEvents([{
    version: 1,
    timestamp: broadcastedAt,
    pubKey: '02nodekey',
    signature: 'SIG',
    data: {
      type: 'fluxapprunning', version: 2, ip, broadcastedAt, osUptime: 1, staticIp: false, apps,
    },
  }]);
  const entry = (name, runningSince) => ({ name, hash: HASH, runningSince });
  const sinceOf = async (ip, name) => (await appsRepository.ownAnnouncedEntries(ip)).get(instanceKey({ name, replica: null }))?.runningSince ?? null;

  beforeEach(async () => {
    await dbHelper.initiateDB();
    events = dbHelper.databaseConnection().db(config.database.appsglobal.database)
      .collection(config.database.appsglobal.collections.appStateEvents);
    await events.deleteMany({ ip: { $in: [NODE, MOVED_TO] } });
  });

  afterEach(async () => {
    await events.deleteMany({ ip: { $in: [NODE, MOVED_TO] } });
  });

  it('stands past a certificate that the node was down', async () => {
    // Announced, then certified down, the grace since run out.
    const at = Date.now() - NODE_DOWN_GRACE_MS - 120_000;
    await announce(NODE, at, [entry('held', '2026-10-01T00:00:00.000Z')]);
    // The row the node-down store writes for that certificate.
    await events.insertOne({
      type: 'nodedown', ip: NODE, subject: 'cafe:0', dedupKey: 'nodedown:cafe:0:1', death: 1,
      broadcastedAt: new Date(at + 30_000), since: new Date(at + 30_000), expireAt: new Date(Date.now() + 3_600_000),
    });
    expect(await appsRepository.appLocationFromEvents({ ip: NODE }), 'fixture: the certificate overrules the announcement in the network\'s view').to.deep.equal([]);

    expect(await sinceOf(NODE, 'held')).to.equal('2026-10-01T00:00:00.000Z');
  });

  it('includes what the node announced at an address it moved from, the newest announcement answering', async () => {
    const at = Date.now() - 120_000;
    await announce(NODE, at, [entry('old', '2026-09-01T00:00:00.000Z'), entry('both', '2026-09-02T00:00:00.000Z')]);
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, {
      message: {
        type: 'fluxipchanged', version: 1, oldIP: NODE, newIP: MOVED_TO, broadcastedAt: at + 30_000,
      },
      envelope: {
        version: 1, timestamp: at + 30_000, pubKey: '02nodekey', signature: 'SIG',
      },
    });
    await announce(MOVED_TO, at + 60_000, [entry('both', '2026-09-03T00:00:00.000Z')]);

    expect(await sinceOf(MOVED_TO, 'old')).to.equal('2026-09-01T00:00:00.000Z');
    expect(await sinceOf(MOVED_TO, 'both')).to.equal('2026-09-03T00:00:00.000Z');
  });
});

// A node that removed several apps at once says so in one fluxappremoved naming
// them all (version 2); each app's location there ends with it.
describe('a removal naming several apps', () => {
  before(requireMongo);

  const NODE = '203.0.113.192:16127';
  const HASH = 'c'.repeat(64);
  let events;

  const announce = (broadcastedAt, names) => messageStore.storeBatchAppRunningEvents([{
    version: 1,
    timestamp: broadcastedAt,
    pubKey: '02nodekey',
    signature: 'SIG',
    data: {
      type: 'fluxapprunning', version: 2, ip: NODE, broadcastedAt, osUptime: 1, staticIp: false,
      apps: names.map((name) => ({ name, hash: HASH, runningSince: '2026-10-01T00:00:00.000Z' })),
    },
  }]);
  // The row the removal store writes for a version 2 message.
  const removeTogether = (broadcastedAt, apps) => events.insertOne({
    ip: NODE,
    type: 'appremoved',
    dedupKey: `appremoved:v2:${broadcastedAt}`,
    broadcastedAt: new Date(broadcastedAt),
    expireAt: new Date(broadcastedAt + 3_600_000),
    removedNames: apps.map((name) => name.toLowerCase()),
    data: {
      type: 'fluxappremoved', version: 2, apps, ip: NODE, broadcastedAt,
    },
  });
  const namesAt = async (query) => (await appsRepository.appLocationFromEvents({ ...query, ip: NODE })).map((row) => row.name).sort();

  beforeEach(async () => {
    await dbHelper.initiateDB();
    events = dbHelper.databaseConnection().db(config.database.appsglobal.database)
      .collection(config.database.appsglobal.collections.appStateEvents);
    await events.deleteMany({ ip: NODE });
  });

  afterEach(async () => {
    await events.deleteMany({ ip: NODE });
  });

  it('ends the location of every app it names, and of no other', async () => {
    const at = Date.now() - 60_000;
    await announce(at, ['kept', 'goneone', 'gonetwo']);
    expect(await namesAt({}), 'fixture: every app announced').to.deep.equal(['goneone', 'gonetwo', 'kept']);

    await removeTogether(at + 10_000, ['goneone', 'gonetwo']);

    expect(await namesAt({})).to.deep.equal(['kept']);
    expect(await namesAt({ appname: 'gonetwo' })).to.deep.equal([]);
    expect(await namesAt({ appname: 'kept' })).to.deep.equal(['kept']);
  });
});

