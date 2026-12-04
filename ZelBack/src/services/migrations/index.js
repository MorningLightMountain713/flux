'use strict';

const log = require('../../lib/log');
const { untilSucceeds } = require('../utils/untilSucceeds');
const nodeIdentityMigration = require('../appDatabase/nodeIdentityMigration');
const containerLabelBackfill = require('../appLifecycle/containerLabelBackfill');
const appIdentityMove = require('../appLifecycle/appIdentityMove');
const instanceResourceObserver = require('../appLifecycle/instanceResourceObserver');
const componentKeyMap = require('../appLifecycle/componentKeyMap');
const retiredSchema = require('./retiredSchema');
const appRecords = require('../appDatabase/appRecords');
const paymentPositions = require('./paymentPositions');
const appMessagesMigration = require('./appMessages');

// One-off work that brings a node up to date with a change FluxOS has already
// made. Each migration names the capability it must finish before: that
// capability's owner runs them, then raises it.
//
// It lives here rather than being called from wherever it happens to fit because
// that is what lets it LEAVE. A migration wired into serviceManager becomes part
// of serviceManager: retiring it means editing a file that does a hundred other
// things, so nobody does, and it runs forever. Here, retiring one is deleting its
// entry below and deleting its implementation — nothing else in the tree names it.
//
// The contract every migration keeps:
//
//   Idempotent by CONSTRUCTION, not by a marker. Ask the world whether the work is
//   still needed — is the field absent, does the container lack the label — rather
//   than recording that a previous run happened. A marker can be wrong (an
//   interrupted run, state arriving later from elsewhere); the world cannot. This
//   also means "did it run?" never has to be tracked, and a failed run simply
//   happens at the next opportunity.
//
//   Safe to fail. A migration moves a node from a state that already works to a
//   better one, so not running is never worse than the status quo — but a
//   migration that can stop a boot ships to the whole fleet at once. Failures are
//   logged and the boot continues.
//
//   Except where the capability must not rise without it: a migration marked
//   `mustSucceed` is the state its capability's readers depend on, so it runs
//   again until it succeeds and the capability waits for it.

const migrations = [
  {
    id: 'node-identity',
    // Node-local state, read by everything that uses the local database.
    before: 'localDbPrepared',
    mustSucceed: true,
    description: 'adopt node runtime state that older versions kept in config/userconfig.js',
    run: () => nodeIdentityMigration.migrateNodeIdentity(),
  },
  {
    id: 'retired-schema',
    // Before the preparation asserts the current indexes, one of which shares a
    // name with a retired expiry index.
    before: 'localDbPrepared',
    mustSucceed: true,
    description: 'drop collections and indexes no version reads',
    run: () => retiredSchema.dropRetiredSchema(),
  },
  {
    id: 'app-messages',
    // After the retired expiry index is dropped and before anything reads a
    // message: every reader reads the one collection.
    before: 'localDbPrepared',
    mustSucceed: true,
    description: 'move the payment index, the permanent messages and the temporary pool into the app messages',
    run: () => appMessagesMigration.migrateAppMessages(),
  },
  {
    id: 'hash-retry-windows',
    // After the move, before the hash sync first looks: a payment's contents are
    // looked for for a year from this node's first look, and a payment whose
    // looking was counted from its payment instead looks afresh.
    before: 'localDbPrepared',
    mustSucceed: true,
    description: 'look afresh for the messages of payments whose looking was counted from the payment',
    run: () => appRecords.messages().restartLooking(),
  },
  {
    id: 'content-manifest-rows',
    // After the retired unique index is dropped, before the preparation asserts
    // the index on identity and hash, which a hashless row would collide on.
    before: 'localDbPrepared',
    mustSucceed: true,
    description: 'drop manifest rows written before a manifest row carried its hash',
    run: () => appRecords.manifests().dropHashless(),
  },
  {
    id: 'payment-positions',
    // Needs the daemon's address index, so it runs once the daemon is synced and
    // before the scan first reaches the tip. Must succeed: the hash sync waits for
    // explorerSynced, and the decider leaves a name undecided while any of its
    // payments has no position (appDecisions/decider.js).
    before: 'explorerSynced',
    mustSucceed: true,
    description: 'record the block position and chain height of app payments recorded without a position',
    run: () => paymentPositions.backfillPaymentPositions(),
  },
  {
    id: 'installed-resources',
    // Before the move onto the identity, which writes the resources of what it
    // moves, and before the boot reconcile reads the resources.
    before: 'bootReconcileDecided',
    description: 'write the resources of every app installed before the node kept one',
    run: () => instanceResourceObserver.adoptInstanceResources(),
  },
  {
    id: 'app-identity',
    // Before the containers are restamped and before the boot reconcile starts
    // anything: a moved app's containers are created under the identity, with
    // their labels, for the reconcile to start.
    before: 'bootReconcileDecided',
    description: 'move apps installed under their name onto the identity their registration mints',
    run: () => appIdentityMove.moveInstalledAppsOntoIdentity(),
  },
  {
    id: 'container-labels',
    // The boot reconcile has not started any container yet, so on a host reboot
    // every container is still stopped.
    before: 'bootReconcileDecided',
    description: 'restamp containers created before the identity label carried one',
    run: () => containerLabelBackfill.backfillContainerLabels(),
  },
  {
    id: 'component-keys',
    // After the move onto the identity, which rewrites the records it moves, and
    // before the boot reconcile builds any deployment from them.
    before: 'bootReconcileDecided',
    description: 'key the components of apps installed before records held keys by their names',
    run: () => componentKeyMap.keyInstalledByName(),
  },
];

/**
 * Run every migration that must finish before a capability rises, in
 * declaration order. Called by the capability's owner just before it raises it.
 *
 * Sequential: two migrations before the same capability may touch the same
 * state, and the order they are declared in is the order they were reasoned
 * about. One failing does not stop the next - they do not depend on each other,
 * and a migration that could suppress another would make the registry an
 * ordering puzzle instead of a list. A `mustSucceed` migration runs again every
 * BOOT_STEP_RETRY_MS until it succeeds, and the ones after it wait.
 *
 * @param {string} capability a capability name
 * @returns {Promise<Array<{id: string, ok: boolean}>>}
 */
async function runBefore(capability) {
  const due = migrations.filter((migration) => migration.before === capability);
  if (due.length === 0) return [];

  log.info(`migrations - running ${due.length} before ${capability}`);
  const results = [];
  for (const migration of due) {
    if (migration.mustSucceed) {
      // eslint-disable-next-line no-await-in-loop
      await untilSucceeds(`migrations - ${migration.id} before ${capability}`, () => migration.run());
      results.push({ id: migration.id, ok: true });
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await migration.run();
      results.push({ id: migration.id, ok: true });
    } catch (error) {
      log.error(`migrations - ${migration.id} failed before ${capability}: ${error.message}`);
      results.push({ id: migration.id, ok: false });
    }
  }
  return results;
}

module.exports = {
  runBefore,
  // exposed for tests
  migrations,
};
