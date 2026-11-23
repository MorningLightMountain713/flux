'use strict';

const fs = require('fs');
const path = require('path');

// Real network I/O from a unit test makes its outcome depend on what else is
// listening on the machine. Loud failure instead of a lucky ECONNREFUSED.
const noRealNetwork = require('./noRealNetwork');
const specLibrary = require('../ZelBack/src/services/utils/specLibrary');
const verifyPool = require('../ZelBack/src/services/utils/verifyPool');
const { testUserconfig } = require('./fixtures/userconfig');
const dbHelper = require('../ZelBack/src/services/dbHelper');
const { connectionOpenedBy } = require('./unit/dbTestHelper');

// adjustExternalIP rewrites config/userconfig.js — the node's real identity and
// IP. A unit test that reaches it without stubbing writeFile replaces the
// developer's own node configuration with fixture values, and the file is
// gitignored, so nothing ever shows the damage.
//
// Blocked here and reported in afterAll rather than thrown, because
// adjustExternalIP wraps the write in a try/catch that would swallow it — the
// same reason noRealNetwork reports after the fact.
//
// sinon.stub replaces this wrapper, so a test that stubs writeFile is
// unaffected; only an unstubbed write trips it.
const fsPromises = require('node:fs/promises');

const USERCONFIG_SUFFIX = path.join('config', 'userconfig.js');
const userconfigWrites = [];
const realWriteFile = fsPromises.writeFile;
let currentTest = '(unknown)';
let currentFile = null;
const connectionLeaks = new Set();

fsPromises.writeFile = async function guardedWriteFile(file, ...rest) {
  if (String(file).endsWith(USERCONFIG_SUFFIX)) {
    userconfigWrites.push(currentTest);
    return undefined;
  }
  return realWriteFile.call(this, file, ...rest);
};

// Every suite gets a globalState in its default state. It is a singleton shared
// by the whole process, and a suite that sets a flag or fills a cache used to
// leave it for whichever suite ran next - which is how a reconciler test came to
// depend on a redeploy test's leftovers, and why one added test could turn four
// unrelated ones red.
// eslint-disable-next-line global-require
const { resetGlobalState } = require('./unit/fixtures/globalState');
// eslint-disable-next-line global-require
const ufw = require('../ZelBack/src/services/utils/ufw');

// A stall of the process, rather than of a test's own work, is reported with the
// test running and what held it (stallWatch.js).
const stallWatch = require('./stallWatch');

// Root hooks: name the test that opened each connection, and fail the run at
// the end if any did. Reported after the fact because these call paths all
// swallow connection errors — see noRealNetwork.js.
//
// ONE hooks object: mocha reads `exports.mochaHooks` once, so a second assignment
// does not add hooks, it replaces them. Development's globalState reset and v9's
// network/userconfig guards arrived as two separate assignments and the second
// silently won, which left the guards below dead.
exports.mochaHooks = {
  // flux-spec is loaded before anything runs, as the process loads it at start.
  // The verify pool's workers are started here too, so a test's first node
  // signature does not wait on a worker loading flux-spec; a file that stops
  // the pool starts it again when it ends.
  async beforeAll() {
    await specLibrary.loadSpecLibrary();
    verifyPool.start();
  },
  async beforeEach() {
    const file = this.currentTest ? this.currentTest.file : null;
    if (file !== currentFile) {
      // A connection another file's suite opened and did not close: closed
      // here, so this file runs without its timers, and reported at the end.
      const owner = connectionOpenedBy();
      if (dbHelper.databaseConnection() && owner !== null && owner !== file) {
        connectionLeaks.add(`${owner}: a suite that opened it did not close it`);
        await dbHelper.closeDbConnection();
      }
      currentFile = file;
    }
    currentTest = this.currentTest ? this.currentTest.fullTitle() : '(unknown)';
    noRealNetwork.setCurrentTest(currentTest);
    stallWatch.testStarted(currentTest);
    resetGlobalState();
    // The firewall's status is kept process-wide (utils/ufw): a status one file
    // stubbed is not another file's answer.
    ufw.resetFirewallActiveCache();
    // Every test starts from the fixture config, whatever a file set before it;
    // a test that needs another sets it in its own beforeEach or body.
    globalThis.userconfig = testUserconfig();
  },
  // A connection open with no owner after a test was opened by that test's
  // file outside requireMongo, so nothing closes it when the file ends.
  async afterEach() {
    if (dbHelper.databaseConnection() && connectionOpenedBy() === null) {
      connectionLeaks.add(`${this.currentTest.file}: opened outside requireMongo`);
      await dbHelper.closeDbConnection();
    }
  },
  afterAll() {
    verifyPool.stop();
    if (userconfigWrites.length) {
      for (const name of [...new Set(userconfigWrites)]) {
        console.error(`  wrote the real config/userconfig.js: ${name}`);
      }
      throw new Error(
        `${userconfigWrites.length} unit test write(s) to the real config/userconfig.js were blocked — `
        + 'stub writeFile on node:fs/promises in the tests listed above',
      );
    }
    if (connectionLeaks.size) {
      for (const leak of connectionLeaks) console.error(`  database connection left open: ${leak}`);
      throw new Error(
        `${connectionLeaks.size} database connection(s) outlived the file that opened them — `
        + 'open them with requireMongo in a before hook, which closes them when the suite ends',
      );
    }
    const count = noRealNetwork.report();
    if (count) throw new Error(`${count} real network connection(s) attempted from unit tests — see the report above`);
  },
};

// Ensure log files exist so the log module doesn't throw ENOENT during tests
for (const name of ['error.log', 'debug.log', 'warn.log']) {
  const p = path.join(process.cwd(), name);
  if (!fs.existsSync(p)) fs.writeFileSync(p, '');
}

globalThis.userconfig = testUserconfig();
