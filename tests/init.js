const fs = require('fs');
const path = require('path');

// Real network I/O from a unit test makes its outcome depend on what else is
// listening on the machine. Loud failure instead of a lucky ECONNREFUSED.
const noRealNetwork = require('./noRealNetwork');

// Root hooks: name the test that opened each connection, and fail the run at
// the end if any did. Reported after the fact because these call paths all
// swallow connection errors — see noRealNetwork.js.
exports.mochaHooks = {
  beforeEach() {
    noRealNetwork.setCurrentTest(this.currentTest ? this.currentTest.fullTitle() : '(unknown)');
  },
  afterAll() {
    const count = noRealNetwork.report();
    if (count) throw new Error(`${count} real network connection(s) attempted from unit tests — see the report above`);
  },
};

// Ensure log files exist so the log module doesn't throw ENOENT during tests
for (const name of ['error.log', 'debug.log', 'warn.log']) {
  const p = path.join(process.cwd(), name);
  if (!fs.existsSync(p)) fs.writeFileSync(p, '');
}

globalThis.userconfig = {
  initial: {
    ipaddress: '127.0.0.1',
    zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC',
    kadena: 'kadena:3a2e6166907d0c2fb28a16cd6966a705de129e8358b9872d9cefe694e910d5b2?chainid=0',
    testnet: false,
    development: false,
    apiport: 16127,
    routerIP: '',
    pgpPrivateKey: '',
    pgpPublicKey: '',
  },
};

// Every suite gets a globalState in its default state. It is a singleton shared
// by the whole process, and a suite that sets a flag or fills a cache used to
// leave it for whichever suite ran next - which is how a reconciler test came to
// depend on a redeploy test's leftovers, and why one added test could turn four
// unrelated ones red.
// eslint-disable-next-line global-require
const { resetGlobalState } = require('./unit/fixtures/globalState');

// A stall of the process, rather than of a test's own work, is reported with the
// test running and what held it (stallWatch.js).
const stallWatch = require('./stallWatch');

exports.mochaHooks = {
  beforeEach() {
    stallWatch.testStarted(this.currentTest.fullTitle());
    resetGlobalState();
  },
};
