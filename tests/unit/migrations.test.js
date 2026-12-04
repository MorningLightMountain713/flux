'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const capabilities = require('../../ZelBack/src/services/utils/capabilities');
const { BOOT_STEP_RETRY_MS } = require('../../ZelBack/src/services/utils/untilSucceeds');

describe('migrations tests', () => {
  let stubs;
  let migrations;

  beforeEach(() => {
    stubs = {
      log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      nodeIdentityMigration: { migrateNodeIdentity: sinon.stub().resolves({ migrated: [] }) },
      containerLabelBackfill: { backfillContainerLabels: sinon.stub().resolves({ covered: true }) },
      appIdentityMove: { moveInstalledAppsOntoIdentity: sinon.stub().resolves({ moved: [], skipped: [], failed: [] }) },
      instanceResourceObserver: { adoptInstanceResources: sinon.stub().resolves({ adopted: [], skipped: [] }) },
      componentKeyMap: { keyInstalledByName: sinon.stub().resolves({ keyed: [], skipped: [] }) },
      retiredSchema: { dropRetiredSchema: sinon.stub().resolves({ collections: [], indexes: [] }) },
      appMessagesMigration: { migrateAppMessages: sinon.stub().resolves({ payments: 0, permanent: 0, pooled: 0 }) },
      manifests: { dropHashless: sinon.stub().resolves(0) },
      messages: { restartLooking: sinon.stub().resolves(0) },
      paymentPositions: { backfillPaymentPositions: sinon.stub().resolves({ positioned: 0, unresolved: 0 }) },
    };
    migrations = proxyquire('../../ZelBack/src/services/migrations', {
      '../../lib/log': stubs.log,
      '../appDatabase/nodeIdentityMigration': stubs.nodeIdentityMigration,
      '../appLifecycle/containerLabelBackfill': stubs.containerLabelBackfill,
      '../appLifecycle/appIdentityMove': stubs.appIdentityMove,
      '../appLifecycle/instanceResourceObserver': stubs.instanceResourceObserver,
      '../appLifecycle/componentKeyMap': stubs.componentKeyMap,
      './retiredSchema': stubs.retiredSchema,
      './appMessages': stubs.appMessagesMigration,
      '../appDatabase/appRecords': { manifests: () => stubs.manifests, messages: () => stubs.messages },
      './paymentPositions': stubs.paymentPositions,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('the registry', () => {
    it('gives every migration an id, the capability it finishes before, and a description', () => {
      const names = capabilities.DEFINITIONS.map((d) => d.name);
      migrations.migrations.forEach((migration) => {
        expect(migration.id, 'id').to.be.a('string').and.not.empty;
        expect(migration.description, `${migration.id} description`).to.be.a('string').and.not.empty;
        expect(names, `${migration.id} before`).to.include(migration.before);
        expect(migration.run, `${migration.id} run`).to.be.a('function');
      });
    });

    it('does not register the same id twice', () => {
      const ids = migrations.migrations.map((migration) => migration.id);
      expect(ids).to.deep.equal([...new Set(ids)]);
    });
  });

  describe('runBefore', () => {
    it('runs only the migrations that finish before the capability it was given', async () => {
      await migrations.runBefore('localDbPrepared');

      expect(stubs.nodeIdentityMigration.migrateNodeIdentity.calledOnce).to.be.true;
      expect(stubs.retiredSchema.dropRetiredSchema.calledOnce).to.be.true;
      expect(stubs.appMessagesMigration.migrateAppMessages.calledOnce).to.be.true;
      expect(stubs.containerLabelBackfill.backfillContainerLabels.called).to.be.false;
    });

    it('moves the app messages after the retired schema is dropped', async () => {
      await migrations.runBefore('localDbPrepared');

      sinon.assert.callOrder(stubs.retiredSchema.dropRetiredSchema, stubs.appMessagesMigration.migrateAppMessages);
    });

    it('runs the container work before the boot reconcile decides, while containers are still down', async () => {
      await migrations.runBefore('bootReconcileDecided');

      expect(stubs.containerLabelBackfill.backfillContainerLabels.calledOnce).to.be.true;
      expect(stubs.nodeIdentityMigration.migrateNodeIdentity.called).to.be.false;
    });

    it('adopts each instance\'s resources, moves apps onto their identity, restamps the containers, then keys the records', async () => {
      const results = await migrations.runBefore('bootReconcileDecided');

      expect(results.map((r) => r.id)).to.deep.equal(['installed-resources', 'app-identity', 'container-labels', 'component-keys']);
      sinon.assert.callOrder(
        stubs.instanceResourceObserver.adoptInstanceResources,
        stubs.appIdentityMove.moveInstalledAppsOntoIdentity,
        stubs.containerLabelBackfill.backfillContainerLabels,
        stubs.componentKeyMap.keyInstalledByName,
      );
    });

    it('backfills payment positions before the scan first reaches the tip', async () => {
      const results = await migrations.runBefore('explorerSynced');

      expect(results).to.deep.equal([{ id: 'payment-positions', ok: true }]);
    });

    it('runs a must-succeed migration again until it succeeds, and holds its capability until then', async () => {
      const clock = sinon.useFakeTimers();
      stubs.paymentPositions.backfillPaymentPositions.onFirstCall().rejects(new Error('daemon busy'));
      let settled = false;
      const run = migrations.runBefore('explorerSynced').then((results) => { settled = true; return results; });

      await clock.tickAsync(BOOT_STEP_RETRY_MS - 1);
      expect(settled, 'returned before the retry').to.be.false;
      await clock.tickAsync(1);

      expect(await run).to.deep.equal([{ id: 'payment-positions', ok: true }]);
      sinon.assert.calledTwice(stubs.paymentPositions.backfillPaymentPositions);
    });

    it('does nothing for a capability no migration finishes before', async () => {
      const results = await migrations.runBefore('apiListening');

      expect(results).to.deep.equal([]);
      expect(stubs.nodeIdentityMigration.migrateNodeIdentity.called).to.be.false;
      expect(stubs.containerLabelBackfill.backfillContainerLabels.called).to.be.false;
    });

    it('never throws when a migration that may fail does', async () => {
      stubs.instanceResourceObserver.adoptInstanceResources.rejects(new Error('mongo gone'));

      const results = await migrations.runBefore('bootReconcileDecided');

      expect(results).to.deep.equal([
        { id: 'installed-resources', ok: false }, { id: 'app-identity', ok: true }, { id: 'container-labels', ok: true }, { id: 'component-keys', ok: true },
      ]);
      sinon.assert.calledWithMatch(stubs.log.error, /installed-resources failed/);
    });

    it('runs every migration before the local database is prepared again until it succeeds', async () => {
      const clock = sinon.useFakeTimers();
      const steps = [
        stubs.nodeIdentityMigration.migrateNodeIdentity,
        stubs.retiredSchema.dropRetiredSchema,
        stubs.appMessagesMigration.migrateAppMessages,
        stubs.messages.restartLooking,
        stubs.manifests.dropHashless,
      ];
      steps.forEach((step) => step.onFirstCall().rejects(new Error('connection timed out')));
      let settled = false;
      const run = migrations.runBefore('localDbPrepared').then((results) => { settled = true; return results; });

      await clock.tickAsync(steps.length * BOOT_STEP_RETRY_MS - 1);
      expect(settled, 'returned while a migration had not succeeded').to.be.false;
      await clock.tickAsync(1);

      expect((await run).every((result) => result.ok)).to.be.true;
      steps.forEach((step) => sinon.assert.calledTwice(step));
      sinon.assert.callOrder(...steps);
    });

    it('reports a migration that succeeded', async () => {
      const results = await migrations.runBefore('bootReconcileDecided');

      expect(results).to.deep.equal([
        { id: 'installed-resources', ok: true }, { id: 'app-identity', ok: true }, { id: 'container-labels', ok: true }, { id: 'component-keys', ok: true },
      ]);
    });

    it('runs the rest after one fails', async () => {
      // Rebuilt registry, so the property under test is independent of which
      // migrations ship: a failure does not suppress a later entry.
      const order = [];
      const rebuilt = proxyquire('../../ZelBack/src/services/migrations', {
        '../../lib/log': stubs.log,
        '../appDatabase/nodeIdentityMigration': {
          migrateNodeIdentity: async () => { order.push('first'); throw new Error('boom'); },
        },
        '../appLifecycle/instanceResourceObserver': {
          adoptInstanceResources: async () => { order.push('sixth'); },
        },
        '../appLifecycle/appIdentityMove': {
          moveInstalledAppsOntoIdentity: async () => { order.push('seventh'); },
        },
        '../appLifecycle/containerLabelBackfill': {
          backfillContainerLabels: async () => { order.push('eighth'); },
        },
        '../appLifecycle/componentKeyMap': {
          keyInstalledByName: async () => { order.push('ninth'); },
        },
        './retiredSchema': {
          dropRetiredSchema: async () => { order.push('second'); },
        },
        './appMessages': {
          migrateAppMessages: async () => { order.push('third'); },
        },
        '../appDatabase/appRecords': {
          messages: () => ({ restartLooking: async () => { order.push('looking'); } }),
          manifests: () => ({ dropHashless: async () => { order.push('fourth'); } }),
        },
        './paymentPositions': {
          backfillPaymentPositions: async () => { order.push('fifth'); },
        },
      });
      rebuilt.migrations.forEach((migration) => {
        // eslint-disable-next-line no-param-reassign
        migration.before = 'localDbPrepared';
        // eslint-disable-next-line no-param-reassign
        delete migration.mustSucceed;
      });

      const results = await rebuilt.runBefore('localDbPrepared');

      expect(order).to.deep.equal(['first', 'second', 'third', 'looking', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth']);
      expect(results.map((r) => r.ok)).to.deep.equal([false, true, true, true, true, true, true, true, true, true]);
    });
  });
});
