'use strict';

const { expect } = require('chai');
const { specHash } = require('./fixtures/specHash');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const { requireMongo } = require('./dbTestHelper');

// A report or removal is stored only when it is exactly the message its type and
// version describe (broadcastShape); any other is refused whole.
describe('the store takes only well-formed reports and removals', () => {
  before(requireMongo);

  const ip = '203.0.113.21:16127';
  const otherIp = '203.0.113.22:16127';
  const weeksAgo = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);

  let events;

  const without = (data, field) => Object.fromEntries(Object.entries(data).filter(([key]) => key !== field));
  const app = (name) => ({ name, hash: specHash(`${name}hash`), runningSince: weeksAgo.toISOString() });
  const message = (apps, broadcastedAt = Date.now(), from = ip) => ({
    type: 'fluxapprunning', version: 2, apps, ip: from, broadcastedAt, osUptime: 1000, staticIp: true,
  });
  const signed = (data) => ({
    version: 1, timestamp: data.broadcastedAt, pubKey: '04ab', signature: 'sig', data,
  });
  const storeReport = (data) => messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: signed(data) });
  const storedReports = async () => (await events.find({ ip, type: 'apprunning' }).toArray()).map((event) => event.data.apps.map((a) => a.name));

  beforeEach(async () => {
    const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    events = database.collection(config.database.appsglobal.collections.appStateEvents);
    await events.deleteMany({ ip: { $in: [ip, otherIp] } });
  });

  afterEach(async () => {
    await events.deleteMany({ ip: { $in: [ip, otherIp] } });
  });

  const malformedReports = [
    ['an app without a hash', () => message([app('web'), without(app('probe'), 'hash')])],
    ['an app with a field no app carries', () => message([app('web'), { ...app('db'), extra: 1 }])],
    ['an app that is not an object', () => message([app('web'), 'db'])],
    ['a field no report carries', () => ({ ...message([app('web')]), apps2: [] })],
    ['no uptime', () => without(message([app('web')]), 'osUptime')],
  ];

  describe('the event log', () => {
    it('stores a well-formed report', async () => {
      const result = await storeReport(message([app('web'), app('db')]));

      expect(result).to.deep.equal({ isNewer: true });
      expect(await storedReports()).to.deep.equal([['web', 'db']]);
    });

    malformedReports.forEach(([what, data]) => {
      it(`keeps the sender's last report over a later one with ${what}`, async () => {
        await storeReport(message([app('web')], Date.now() - 1000));

        const result = await storeReport(data());

        expect(result).to.deep.equal({ isNewer: false });
        expect(await storedReports()).to.deep.equal([['web']]);
      });
    });

    it('replaces the sender\'s report with one that names no apps', async () => {
      await storeReport(message([app('web')], Date.now() - 1000));

      expect(await storeReport(message([]))).to.deep.equal({ isNewer: true });
      expect(await storedReports()).to.deep.equal([[]]);
    });

    it('reports nothing newer when a report repeats the one held', async () => {
      const at = Date.now();
      await storeReport(message([app('web')], at));

      expect(await storeReport(message([app('web')], at))).to.deep.equal({ isNewer: false });
    });

    it('refuses a version 1 report', async () => {
      const result = await storeReport({
        type: 'fluxapprunning', version: 1, name: 'probe', hash: specHash('probehash'), ip, broadcastedAt: Date.now(),
      });

      expect(result).to.deep.equal({ isNewer: false });
      expect(await storedReports()).to.deep.equal([]);
    });
  });

  describe('storeBatchAppRunningEvents', () => {
    it('stores a well-formed synced report, and skips one that is not', async () => {
      const result = await messageStore.storeBatchAppRunningEvents([
        signed(message([app('web'), app('db')])),
        signed(message([app('web'), without(app('probe'), 'hash')], Date.now(), otherIp)),
      ]);

      expect(result).to.deep.equal({ stored: 1, writeFailed: false });
      expect(await storedReports()).to.deep.equal([['web', 'db']]);
      expect(await events.countDocuments({ ip: otherIp })).to.equal(0);
    });
  });

  describe('dropMalformedStoredEvents', () => {
    // The sweep is of the whole collection.
    beforeEach(async () => {
      await events.deleteMany({});
    });

    const stored = (type, data) => ({
      ip: data.ip, type, dedupKey: `${type}:${data.broadcastedAt}`, broadcastedAt: new Date(data.broadcastedAt), data, envelope: {},
    });
    const removal = (fields) => ({
      type: 'fluxappremoved', version: 1, appName: 'web', ip, broadcastedAt: Date.now(), ...fields,
    });

    it('deletes every stored report and removal that is not well formed, and only those', async () => {
      const now = Date.now();
      const good = [
        stored('apprunning', message([app('web')], now)),
        stored('appremoved', removal({ broadcastedAt: now + 1 })),
        stored('appremoved', {
          type: 'fluxappremoved', version: 2, apps: ['web', 'db'], ip, broadcastedAt: now + 2,
        }),
      ];
      const bad = [
        stored('apprunning', message([app('web'), without(app('probe'), 'hash')], now + 3)),
        stored('appremoved', removal({ apps: 'x', broadcastedAt: now + 4 })),
        stored('appremoved', removal({ appName: { $ne: '' }, broadcastedAt: now + 5 })),
        stored('apprunning', without(message([app('web')], now + 6), 'type')),
        stored('appremoved', message([app('web')], now + 7)),
      ];
      await events.insertMany([...good, ...bad]);

      const dropped = await messageStore.dropMalformedStoredEvents(events);

      expect(dropped).to.equal(5);
      const left = await events.find({ ip }).sort({ broadcastedAt: 1 }).toArray();
      expect(left.map((event) => event.dedupKey)).to.deep.equal(good.map((event) => event.dedupKey));
    });

    it('leaves the events of other types alone', async () => {
      await events.insertOne({
        ip, type: 'sigterm', dedupKey: 'sigterm', broadcastedAt: new Date(), data: { anything: true },
      });

      expect(await messageStore.dropMalformedStoredEvents(events)).to.equal(0);
      expect(await events.countDocuments({ ip })).to.equal(1);
    });
  });
});
