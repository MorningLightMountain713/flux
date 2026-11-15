const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const temporaryMessageRecord = require('../../ZelBack/src/services/appMessaging/temporaryMessageRecord');
const { requireMongo } = require('./dbTestHelper');

describe('the temporary messages route', () => {
  before(requireMongo);

  const hash = 'c'.repeat(64);
  const message = {
    hash,
    type: 'fluxappregister',
    version: 1,
    appSpecifications: { name: 'RouteApp' },
    timestamp: Date.now(),
    signature: 'sig',
  };
  const admission = {
    clientTag: 'd'.repeat(64),
    clientTagHeight: 3_081_600,
    clientTagCap: 100,
    originKey: '04aa',
  };
  let collection;

  beforeEach(async () => {
    collection = dbHelper.databaseConnection().db(config.database.appsglobal.database)
      .collection(config.database.appsglobal.collections.appMessages);
    await collection.deleteMany({ hash });
    await temporaryMessageRecord.insertTemporaryMessage(message, admission);
  });

  afterEach(async () => {
    await collection.deleteMany({ hash });
  });

  it('serves a pending message without the client tag it was counted under', async () => {
    const response = await new Promise((resolve) => {
      messageVerifier.getAppsTemporaryMessages({ params: { hash }, query: {} }, { json: resolve });
    });

    expect(response.status).to.equal('success');
    const [served] = response.data;
    expect(served.hash).to.equal(hash);
    expect(served.originKey).to.equal('04aa');
    expect(served).to.not.have.any.keys('clientTag', 'clientTagHeight', 'clientTagCap', '_id');
  });
});
