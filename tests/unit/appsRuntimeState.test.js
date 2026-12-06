'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { asConfig } = require('./fixtures/config');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

describe('appsRuntimeState tests', () => {
  let appsRuntimeState;
  let store; // fake collection: identifier -> doc
  let logStub;
  let readFails;

  beforeEach(() => {
    store = new Map();
    readFails = false;
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };

    const dbHelperStub = {
      databaseConnection: () => ({ db: () => ({}) }),
      findOneInDatabase: async (_db, _coll, query) => {
        if (readFails) throw new Error('connection reset');
        return store.get(query.identifier) || null;
      },
      // The fake honors projections the way mongo does: a query that stops
      // selecting a field loses that field here too. operatorHeldIdentifiers
      // reads doc.identifier off an unauthenticated peer route, and a stub that
      // ignores the projection serves the field regardless - the seam where a
      // wrong projection answers [] to an election in production while every
      // test stays green.
      findInDatabase: async (_db, _coll, query = {}, options = {}) => {
        const fieldMatches = (doc, field, value) => (value && typeof value === 'object'
          ? ('$exists' in value && (field in doc) === value.$exists) || ('$ne' in value && doc[field] !== value.$ne)
          : doc[field] === value);
        const matches = (doc, clauses) => Object.entries(clauses).every(([field, value]) => (field === '$or'
          ? value.some((clause) => matches(doc, clause))
          : fieldMatches(doc, field, value)));
        const docs = [...store.values()].filter((doc) => matches(doc, query));
        const projection = options.projection || {};
        const included = Object.entries(projection)
          .filter(([field, mode]) => mode === 1 && field !== '_id')
          .map(([field]) => field);
        if (included.length) {
          return docs.map((doc) => Object.fromEntries(
            included.filter((field) => field in doc).map((field) => [field, doc[field]]),
          ));
        }
        const excluded = Object.keys(projection).filter((field) => projection[field] === 0);
        if (excluded.length) {
          return docs.map((doc) => Object.fromEntries(
            Object.entries(doc).filter(([field]) => !excluded.includes(field)),
          ));
        }
        return docs;
      },
      // upsert and $max as mongo does them: without upsert a missing document is
      // left missing, and $max keeps the larger of what is there and what is given.
      // A filter on more than the identifier matches as mongo's does, and the answer
      // says whether a document matched.
      updateOneInDatabase: async (_db, _coll, query, update, options = {}) => {
        const held = store.get(query.identifier);
        const filtered = Object.entries(query).filter(([field]) => field !== 'identifier');
        if (held && !filtered.every(([field, value]) => held[field] === value)) return { matchedCount: 0 };
        if (!held && filtered.length) return { matchedCount: 0 };
        if (!held && options.upsert !== true) return { matchedCount: 0 };
        const existing = held || {};
        const next = { ...existing, ...update.$set };
        Object.entries(update.$max || {}).forEach(([field, value]) => {
          next[field] = existing[field] === undefined ? value : Math.max(existing[field], value);
        });
        // $inc as mongo does it: add to what is there, and CREATE the field at the
        // increment when there is nothing - which is the whole reason a counter can
        // be raised without reading it first. A fake that ignored $inc would let a
        // read-then-write implementation pass these tests unchanged.
        Object.entries(update.$inc || {}).forEach(([field, by]) => {
          next[field] = (existing[field] || 0) + by;
        });
        store.set(query.identifier, next);
        return { matchedCount: 1 };
      },
      removeDocumentsFromCollection: async (_db, _coll, query) => { store.delete(query.identifier); },
    };

    appsRuntimeState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
      '../../lib/log': logStub,
      '../dbHelper': dbHelperStub,
    });
  });

  afterEach(() => sinon.restore());

  // The generation is raised BY the database. Read-then-write asked getState for the
  // current number and got null for two different answers - "no record yet" and "the
  // read failed" - so a failed read wrote 1 over a generation already past it, which
  // the reconciler reads as nothing pending: reported, never done.
  describe('requestRestart', () => {
    it('creates the generation at 1 when the component has no record', async () => {
      await appsRuntimeState.requestRestart('www_App');
      expect((await appsRuntimeState.getState('www_App')).restartGeneration).to.equal(1);
    });

    it('raises an existing generation rather than restarting the count', async () => {
      store.set('www_App', { identifier: 'www_App', restartGeneration: 7, actuatedRestartGeneration: 7 });
      await appsRuntimeState.requestRestart('www_App');
      expect((await appsRuntimeState.getState('www_App')).restartGeneration).to.equal(8);
    });

    it('raises it correctly even when the state cannot be read', async () => {
      store.set('www_App', { identifier: 'www_App', restartGeneration: 7, actuatedRestartGeneration: 7 });
      readFails = true;
      await appsRuntimeState.requestRestart('www_App');
      readFails = false;
      expect((await appsRuntimeState.getState('www_App')).restartGeneration,
        'a generation below the actuated one is never actuated').to.equal(8);
    });

    it('counts two concurrent requests as two', async () => {
      await Promise.all([
        appsRuntimeState.requestRestart('www_App'),
        appsRuntimeState.requestRestart('www_App'),
      ]);
      expect((await appsRuntimeState.getState('www_App')).restartGeneration).to.equal(2);
    });
  });

  describe('operatorStopped', () => {
    it('persists the stop lock and reads it back', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      expect(await appsRuntimeState.isOperatorStopped('www_App')).to.be.true;
    });

    it('defaults to not-stopped for an unknown component', async () => {
      expect(await appsRuntimeState.isOperatorStopped('nope_App')).to.be.false;
    });

    it('clearing the lock (start) also clears the restart backoff history', async () => {
      await appsRuntimeState.recordRestart('www_App');
      await appsRuntimeState.recordRestart('www_App');
      expect(store.get('www_App').restartHistory).to.have.lengthOf(2);

      await appsRuntimeState.setOperatorStopped('www_App', false);
      expect(await appsRuntimeState.isOperatorStopped('www_App')).to.be.false;
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });
 
    // The set, not one component at a time. This is what a peer is told this node
    // owns, so it is read on an unauthenticated route at election cadence.
    describe('operatorHeldIdentifiers', () => {
      it('lists only the components carrying the lock', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true, { asPrimary: true });
        await appsRuntimeState.setOperatorStopped('db_App', true, { asPrimary: true });
        await appsRuntimeState.recordRestart('api_App'); // a row, but no lock

        const stopped = await appsRuntimeState.operatorHeldIdentifiers();

        expect(stopped.sort()).to.deep.equal(['db_App', 'www_App']);
      });

      it('is empty when nothing is stopped, and distinguishes that from unreadable', async () => {
        expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal([]);
      });

      it('drops a component whose lock was lifted', async () => {
        await appsRuntimeState.setOperatorStopped('www_App', true);
        await appsRuntimeState.setOperatorStopped('www_App', false);

        expect(await appsRuntimeState.operatorHeldIdentifiers()).to.deep.equal([]);
      });

      it('THROWS when the store cannot be read, rather than reporting nothing stopped', async () => {
        // getState swallows and answers "no lock" because its callers act on this
        // node and get another pass. This answer leaves the node: an empty list
        // tells a peer the component is free, and the peer starts a second writer
        // on the shared volume. A read it could not perform must not look like a
        // read that found nothing.
        const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
          '../../lib/log': logStub,
          '../dbHelper': {
            databaseConnection: () => ({ db: () => ({}) }),
            findInDatabase: async () => { throw new Error('no primary available'); },
          },
          '../dockerService': { getBaseAppName: (id) => id },
        });

        let threw = null;
        await failing.operatorHeldIdentifiers().catch((err) => { threw = err; });

        expect(threw, 'an unreadable lock store answered as an empty one').to.be.an('error');
        expect(threw.message).to.include('no primary available');
      });
    });
  });

  describe('condemned', () => {
    it('persists the condemned stamp and reads it back', async () => {
      await appsRuntimeState.setCondemned('www_App', true);
      expect(await appsRuntimeState.isCondemned('www_App')).to.be.true;
    });

    it('defaults to not-condemned for an unknown component', async () => {
      expect(await appsRuntimeState.isCondemned('nope_App')).to.be.false;
    });

    it('records a durable force mode for an operator hard-cancel', async () => {
      await appsRuntimeState.setCondemned('www_App', true, { force: true });
      expect(store.get('www_App').condemnedForce).to.be.true;
    });

    it('a graceful condemn carries no force', async () => {
      await appsRuntimeState.setCondemned('www_App', true);
      expect(store.get('www_App').condemnedForce).to.be.false;
    });

    it('clearing the stamp also clears the force mode', async () => {
      await appsRuntimeState.setCondemned('www_App', true, { force: true });
      await appsRuntimeState.setCondemned('www_App', false);
      expect(await appsRuntimeState.isCondemned('www_App')).to.be.false;
      expect(store.get('www_App').condemnedForce).to.be.false;
    });

    it('is a separate axis from operatorStopped (condemning does not set the operator lock)', async () => {
      await appsRuntimeState.setCondemned('www_App', true);
      expect(await appsRuntimeState.isOperatorStopped('www_App')).to.be.false;
    });
  });

  describe('restartHistory + backoff', () => {
    it('caps restartHistory at the ladder length', async () => {
      for (let i = 0; i < appsRuntimeState.MAX_HISTORY + 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App');
      }
      expect(store.get('www_App').restartHistory).to.have.lengthOf(appsRuntimeState.MAX_HISTORY);
    });

    it('restartWaitMs is 0 with no history (restart immediately)', async () => {
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(0);
    });

    it('returns the remaining ladder delay and counts down', async () => {
      const clock = sinon.useFakeTimers();
      await appsRuntimeState.recordRestart('www_App'); // history length 1 -> ladder[1] = 30s
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(30 * 1000);
      clock.tick(10 * 1000);
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(20 * 1000);
      clock.tick(20 * 1000);
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(0);
      clock.restore();
    });

    it('escalates up the ladder and caps at 30m', async () => {
      const clock = sinon.useFakeTimers();
      const ladder = appsRuntimeState.BACKOFF_DELAYS_MS;
      // record enough restarts to reach and exceed the cap, ticking past each wait
      for (let i = 1; i < ladder.length + 2; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App');
        // eslint-disable-next-line no-await-in-loop
        const wait = await appsRuntimeState.restartWaitMs('www_App');
        const expected = ladder[Math.min(i, ladder.length - 1)];
        expect(wait).to.equal(expected);
        clock.tick(expected); // advance to allow next
      }
      // capped at the last ladder entry (30m)
      clock.restore();
    });

  });

  // A run that something asked Docker to stop did not die: the reconciler reads
  // this record to tell the two apart, since both can exit 137.
  describe('a stop Docker was asked for', () => {
    const id = 'www_app';

    it('records Docker\'s time of the request and keeps the latest', async () => {
      await appsRuntimeState.setOperatorStopped(id, false);
      await appsRuntimeState.recordStopRequested(id, 2000);
      await appsRuntimeState.recordStopRequested(id, 1000);
      expect(store.get(id).lastStopRequestedAt).to.equal(2000);
    });

    it('writes no record for a component that has none', async () => {
      await appsRuntimeState.recordStopRequested(id, 2000);
      expect(store.has(id), 'a stop during removal brought the record back').to.be.false;
    });

    it('reads a request made since the run began as a stop, and one before it as not', async () => {
      await appsRuntimeState.setOperatorStopped(id, false);
      await appsRuntimeState.recordStopRequested(id, 5000);
      expect(await appsRuntimeState.stopRequestedSince(id, 4000), 'requested during the run').to.be.true;
      expect(await appsRuntimeState.stopRequestedSince(id, 5000), 'requested as the run began').to.be.true;
      expect(await appsRuntimeState.stopRequestedSince(id, 6000), 'requested of an earlier run').to.be.false;
      expect(await appsRuntimeState.stopRequestedSince(id, null), 'the run\'s start unknown').to.be.false;
    });

    it('judges the exit as a death when the record cannot be read', async () => {
      await appsRuntimeState.setOperatorStopped(id, false);
      await appsRuntimeState.recordStopRequested(id, 5000);
      readFails = true;
      expect(await appsRuntimeState.stopRequestedSince(id, 4000)).to.be.false;
    });

    it('clears the ladder: no rungs and an empty burst window', async () => {
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.clearRestartLadder(id);
      expect(store.get(id).restartHistory).to.deep.equal([]);
      expect(store.get(id).autoRestartWindow).to.deep.equal([]);
      expect(await appsRuntimeState.restartWaitMs(id)).to.equal(0);
    });
  });

  describe('exit + remove', () => {
    it('records the last exit code and time', async () => {
      await appsRuntimeState.recordExit('www_App', 137);
      const state = await appsRuntimeState.getState('www_App');
      expect(state.lastExitCode).to.equal(137);
      expect(state.lastDiedAt).to.be.a('number');
    });

    it('remove drops all runtime state for a component', async () => {
      await appsRuntimeState.setOperatorStopped('www_App', true);
      await appsRuntimeState.remove('www_App');
      expect(store.has('www_App')).to.be.false;
    });
  });

  describe('backoff ladder reset requires a stable RUN (not time since the attempt)', () => {
    // "Stable" must mean the container provably RAN for STABLE_RUN_MS - measured
    // from the last start to the death. Time spent sitting stopped in backoff is
    // not stability: resetting on time-since-attempt launders a crash loop's
    // history at any rung longer than STABLE_RUN_MS, making the cap unreachable.
    // Death evidence comes from the recorded die event OR docker's State.FinishedAt
    // (passed in by the reconciler from the inspect it already performed) - docker
    // records the true death time even when the event was missed (reboot, FluxOS
    // restart, stream gap).
    let clock;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: 1_000_000_000 });
    });

    afterEach(() => clock.restore());

    it('walks the full ladder to the cap on a continuous crash loop (waits honored)', async () => {
      const id = 'www_App';
      const runMs = 20 * 1000; // each run crashes after 20s
      let lastWait = null;

      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        let wait = await appsRuntimeState.restartWaitMs(id);
        if (wait > 0) {
          clock.tick(wait); // reconciler defers exactly this long
          // eslint-disable-next-line no-await-in-loop
          wait = await appsRuntimeState.restartWaitMs(id);
        }
        expect(wait).to.equal(0);
        lastWait = null;
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id);
        clock.tick(runMs);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordExit(id, 1);
        // eslint-disable-next-line no-await-in-loop
        lastWait = await appsRuntimeState.restartWaitMs(id);
      }

      // the cap rung must be reachable and sticky: 30m minus the 20s run
      expect(lastWait).to.equal(appsRuntimeState.BACKOFF_DELAYS_MS[appsRuntimeState.BACKOFF_DELAYS_MS.length - 1] - runMs);
      expect(store.get('www_App').restartHistory.length).to.be.at.least(4);
    });

    it('holds the history when docker FinishedAt shows the run was short (die event lost)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      const startedAt = Date.now();
      clock.tick(15 * 60 * 1000); // sat stopped for 15 minutes, death never recorded

      await appsRuntimeState.restartWaitMs(id, { lastFinishedAtMs: startedAt + 5000 }); // docker: died 5s after start

      expect(store.get('www_App').restartHistory).to.have.lengthOf(1); // not laundered
    });

    it('resets at boot when FinishedAt shows the previous run was stable (deaths unrecorded while FluxOS was down)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordExit(id, 1); // an old crash, long before this run
      clock.tick(1000);
      await appsRuntimeState.recordRestart(id);
      const startedAt = Date.now();
      clock.tick(3 * 24 * 60 * 60 * 1000); // ran for days; died during reboot, no event

      const wait = await appsRuntimeState.restartWaitMs(id, { lastFinishedAtMs: startedAt + (2 * 24 * 60 * 60 * 1000) });

      expect(wait).to.equal(0);
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });

    it('resets after a recorded stable run (die event present)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      clock.tick(11 * 60 * 1000); // ran 11 minutes
      await appsRuntimeState.recordExit(id, 1);

      const wait = await appsRuntimeState.restartWaitMs(id);

      expect(wait).to.equal(0);
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });

    it('resets when the container is running now and has been up past the stable window (unhealthy path)', async () => {
      // The unhealthy-restart path has no death to measure: the container is still
      // running. runningNow proves uptime since the last restart (docker RestartPolicy
      // 'no' means no auto-restart in between), so a sustained run resets the ladder.
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      clock.tick(11 * 60 * 1000); // up and healthy for 11 minutes, then a livenessProbe flip

      const wait = await appsRuntimeState.restartWaitMs(id, { runningNow: true });

      expect(wait).to.equal(0);
      expect(store.get('www_App').restartHistory).to.deep.equal([]);
    });

    it('holds the ladder for a rapid unhealthy flap (running, but up less than the stable window)', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id); // rung 1
      clock.tick(40 * 1000); // only up 40s before flipping unhealthy again

      const wait = await appsRuntimeState.restartWaitMs(id, { runningNow: true });

      // ladder[1] = 30s, already elapsed -> restart now, but the history is NOT laundered
      // so the next rapid flap climbs the ladder
      expect(wait).to.equal(0);
      expect(store.get('www_App').restartHistory).to.have.lengthOf(1);
    });

    it('holds the history when there is no death evidence at all', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id);
      clock.tick(60 * 60 * 1000); // an hour since the attempt, nothing else known

      const wait = await appsRuntimeState.restartWaitMs(id);

      expect(wait).to.equal(0); // the hour exceeds every rung - restart now
      expect(store.get('www_App').restartHistory).to.have.lengthOf(1); // but no laundering
    });
  });

  describe('a clean exit is not a crash (and the burst window is what catches the ones that lie)', () => {
    // Docker's exit code cannot be trusted to mean "no fault": an image whose
    // entrypoint is a wrapper script ending in `exit 0` reports a clean stop for
    // a segfault, and nothing we wrap around the container can recover a status
    // the image already threw away. So the code is used only in the direction it
    // is sound - non-zero PROVES a fault, zero proves nothing - and the burst
    // window is the backstop for everything the code hid.
    let clock;

    beforeEach(() => { clock = sinon.useFakeTimers({ now: 1_000_000_000 }); });
    afterEach(() => clock.restore());

    it('restarts a clean exit immediately and leaves the ladder untouched', async () => {
      await appsRuntimeState.recordRestart('www_App', false);
      expect(store.get('www_App').restartHistory, 'no ladder entry for a clean exit').to.be.undefined;
      expect(await appsRuntimeState.restartWaitMs('www_App')).to.equal(0);
    });

    // An operator restart is not "a clean exit" - it is appStart/appRestart
    // clearing the lock, and the rungs go with it. Recognising it by exit code
    // instead would hand the same exemption to a laundered segfault, which also
    // exits 0, and walk it out of every wait the ladder had put it in.
    it('does not spend a rung built by earlier crashes on an operator restart', async () => {
      await appsRuntimeState.recordRestart('www_App', true);
      await appsRuntimeState.recordRestart('www_App', true);
      expect(await appsRuntimeState.restartWaitMs('www_App'), 'a crash is still paced').to.be.above(0);

      clock.tick(1000);
      await appsRuntimeState.setOperatorStopped('www_App', false);

      expect(await appsRuntimeState.restartWaitMs('www_App'), 'the operator is not').to.equal(0);
      expect(store.get('www_App').restartHistory, 'the ladder went with the lock').to.deep.equal([]);
    });

    // The shape nothing else drives: a rung longer than a stable run, served in
    // full, then a death. The wait is time the component spent stopped, and
    // reading it as time the component spent running clears the ladder every
    // time a long rung fires - so it never reaches the cap.
    it('does not read a wait it just served as a stable run', async () => {
      const id = 'www_App';
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.recordRestart(id, true);
      await appsRuntimeState.recordRestart(id, true);
      expect(store.get(id).restartHistory, 'three rungs to reach one longer than a stable run').to.have.lengthOf(3);

      const wait = await appsRuntimeState.restartWaitMs(id);
      expect(wait, 'the rung must outlast STABLE_RUN_MS, or this proves nothing').to.be.above(appsRuntimeState.STABLE_RUN_MS);
      clock.tick(wait);

      // the wait ends: it starts, runs two seconds, and dies reporting success
      await appsRuntimeState.recordRestart(id, false);
      clock.tick(2000);
      await appsRuntimeState.recordExit(id, 0);

      expect(store.get(id).restartHistory, 'the ladder survived its own wait').to.have.lengthOf(4);
      expect(await appsRuntimeState.restartWaitMs(id, { lastFinishedAtMs: Date.now() }), 'and it climbs instead of starting over').to.be.above(0);
    });

    it('paces a container restarting faster than the burst window, whatever the exit code says', async () => {
      const id = 'www_App';
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect(await appsRuntimeState.restartWaitMs(id), `restart ${i} is free`).to.equal(0);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id, false);
        clock.tick(1000);
      }
      expect(store.get(id).restartHistory, 'still no ladder entry while under the burst').to.be.undefined;

      // The window is now full, so this restart is the one that carries the count
      // over - and it is counted, not held. restartWaitMs runs ahead of
      // recordRestart in the reconciler, so it sees an empty ladder and lets this
      // one straight back; the rung is earned on its way past. Asserted because
      // every comment describing the ceiling describes this step, and reordering
      // the two calls would change it with nothing to object.
      expect(await appsRuntimeState.restartWaitMs(id), 'the restart that crosses the line is not itself held').to.equal(0);
      await appsRuntimeState.recordRestart(id, false);
      expect(store.get(id).restartHistory, 'the trip is recorded as a crash would be').to.have.lengthOf(1);
      expect(await appsRuntimeState.restartWaitMs(id)).to.equal(appsRuntimeState.BACKOFF_DELAYS_MS[1]);
    });

    it('never trips on restarts spaced wider than the window', async () => {
      const id = 'www_App';
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT * 2; i += 1) {
        clock.tick(appsRuntimeState.RESTART_BURST_WINDOW_MS);
        // eslint-disable-next-line no-await-in-loop
        expect(await appsRuntimeState.restartWaitMs(id), `restart ${i}`).to.equal(0);
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id, false);
      }
      expect(store.get(id).restartHistory).to.be.undefined;
    });

    // How far the ceiling reaches is window/count, NOT the window: the check runs
    // BEFORE the append, so the five entries it judges span five gaps. Nothing
    // pinned that derived number, and the PR body described the reach as "a
    // minute or two" while the shipped values reached twelve seconds.
    const spacingIsPaced = async (id, spacingMs) => {
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT * 3; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        if (await appsRuntimeState.restartWaitMs(id) > 0) return true;
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart(id, false);
        clock.tick(spacingMs);
      }
      return false;
    };

    it('reaches restarts spaced window/count apart, and nothing slower', async () => {
      const reach = appsRuntimeState.RESTART_BURST_WINDOW_MS / appsRuntimeState.RESTART_BURST_COUNT;
      expect(await spacingIsPaced('atReach_App', reach), 'at the reach').to.equal(true);
      expect(await spacingIsPaced('pastReach_App', reach + 1), 'one millisecond past it').to.equal(false);
    });

    // The reach is a product decision, not just a mechanism: an image that
    // launders its exit status has no other protection, so what the shipped
    // configuration actually catches is the whole guarantee. Asserted in seconds
    // on purpose - a test derived from the same constants cannot notice them
    // being retuned, which is how the twelve-second reach went unnoticed.
    it('paces a laundered-exit container dying every 30 seconds', async () => {
      expect(await spacingIsPaced('halfMinute_App', 30_000)).to.equal(true);
    });

    it('leaves a container restarting every 90 seconds alone', async () => {
      expect(await spacingIsPaced('ninetySeconds_App', 90_000)).to.equal(false);
    });

    it('caps the burst window so a permanently restarting container cannot grow the document', async () => {
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT + 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App', false);
      }
      expect(store.get('www_App').autoRestartWindow).to.have.lengthOf(appsRuntimeState.RESTART_BURST_COUNT);
    });

    it('a deliberate start clears the burst window, not just the ladder', async () => {
      for (let i = 0; i < appsRuntimeState.RESTART_BURST_COUNT; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.recordRestart('www_App', false);
      }
      await appsRuntimeState.setOperatorStopped('www_App', false);
      expect(store.get('www_App').autoRestartWindow).to.deep.equal([]);
      expect(await appsRuntimeState.restartWaitMs('www_App'), 'starts from clean').to.equal(0);
    });
  });

  describe('config-tunable ladder (harness compression)', () => {
    it('reads the ladder and stable-run window from config when present', () => {
      const tuned = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {},
        config: asConfig({
          database: { appslocal: { database: 'localzelapps', collections: { appsRuntimeState: 'zelappsruntimestate' } } },
          fluxapps: {
            crashBackoffDelaysMs: [0, 1000, 2000],
            crashBackoffStableRunMs: 5000,
            restartBurstCount: 3,
            restartBurstWindowMs: 2000,
          },
        }),
      });
      expect(tuned.BACKOFF_DELAYS_MS).to.deep.equal([0, 1000, 2000]);
      expect(tuned.STABLE_RUN_MS).to.equal(5000);
      expect(tuned.MAX_HISTORY).to.equal(3);
      expect(tuned.RESTART_BURST_COUNT).to.equal(3);
      expect(tuned.RESTART_BURST_WINDOW_MS).to.equal(2000);
    });
  });

  describe('identifier namespace', () => {
    // The collection is keyed by the bare component identifier, and every caller
    // passes that form. This module deliberately does not normalize: it cannot
    // tell a docker name from a bare identifier, because `fluxproxy_App` is a
    // legitimate value of both. It used to strip a `flux` prefix here, which for
    // a component genuinely named `fluxproxy` keyed a DIFFERENT component's
    // operator lock, condemned stamp and crash ladder.
    it('stores a component named flux* under its own identifier', async () => {
      await appsRuntimeState.setOperatorStopped('fluxproxy_App', true);
      expect(store.has('fluxproxy_App')).to.be.true;
      expect(store.has('proxy_App')).to.be.false;
    });

    it('does not leak one component\'s operator lock onto another', async () => {
      await appsRuntimeState.setOperatorStopped('fluxproxy_App', true);
      expect(await appsRuntimeState.isOperatorStopped('proxy_App')).to.be.false;
    });

    it('removes under the identifier it was written with', async () => {
      await appsRuntimeState.setOperatorStopped('fluxproxy_App', true);
      await appsRuntimeState.remove('fluxproxy_App');
      expect(await appsRuntimeState.isOperatorStopped('fluxproxy_App')).to.be.false;
    });
  });

  describe('setFields duplicate-key retry', () => {
    // Under a unique index, the loser of a concurrent first-upsert THROWS E11000
    // instead of converting to an update (mongo behavior). The document exists at
    // that point, so one retry takes the update path; without it the loser's
    // write - possibly the operator stop lock - is silently dropped.
    let updateStub;
    let retryState;

    beforeEach(() => {
      updateStub = sinon.stub();
      retryState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => null,
          updateOneInDatabase: updateStub,
        },
      });
    });

    it('retries once when the upsert loses a concurrent-insert race (E11000)', async () => {
      const dup = new Error('E11000 duplicate key error');
      dup.code = 11_000;
      updateStub.onFirstCall().rejects(dup);
      updateStub.onSecondCall().resolves();

      await retryState.setOperatorStopped('www_App', true);

      expect(updateStub.callCount).to.equal(2);
      expect(updateStub.secondCall.args[3].$set.operatorStopped).to.equal(true);
      sinon.assert.notCalled(logStub.error);
    });

    it('gives up after one retry on a persistent duplicate-key failure and surfaces it', async () => {
      const dup = new Error('E11000 duplicate key error');
      dup.code = 11_000;
      updateStub.rejects(dup);

      let thrown = null;
      await retryState.setOperatorStopped('www_App', true).catch((e) => { thrown = e; });

      expect(updateStub.callCount).to.equal(2); // exactly one retry, no loop
      expect(thrown).to.be.an('error');
    });

    it('does not retry non-duplicate errors', async () => {
      updateStub.rejects(new Error('network blip'));

      let thrown = null;
      await retryState.setOperatorStopped('www_App', true).catch((e) => { thrown = e; });

      expect(updateStub.callCount).to.equal(1);
      expect(thrown).to.be.an('error');
    });

    // recordRestartGeneration reads like a recorder and sits among others that
    // swallow, but it is not history: it is the only thing that stops the next
    // pass bouncing the container again. Swallowed, a failed write read as
    // "recorded", and a node whose reads work while its writes do not restarted
    // the app every verify interval for as long as that lasted - on the one path
    // deliberately exempt from the backoff ladder.
    it('surfaces a failed restart-generation write rather than reporting it recorded', async () => {
      updateStub.rejects(new Error('not enough disk space'));

      let thrown = null;
      await retryState.recordRestartGeneration('www_App', 5).catch((e) => { thrown = e; });

      expect(thrown, 'the caller has to be able to tell the record did not land').to.be.an('error');
      expect(thrown.message).to.match(/disk space/);
    });

    it('propagates a lock-write failure to the caller (API must not report success)', async () => {
      // The stop lock is the contract that the reconciler will not restart the
      // app. Swallowing the write failure makes the API report success while the
      // lock silently never persisted - the reconciler then restarts the app the
      // operator just stopped.
      updateStub.rejects(new Error('db unavailable'));

      let thrown = null;
      await retryState.setOperatorStopped('www_App', true).catch((e) => { thrown = e; });

      expect(thrown).to.be.an('error');
      expect(thrown.message).to.include('db unavailable');
    });
  });

  describe('networkHealRemoval (durable "I removed this container on purpose")', () => {
    it('persists the flag and reads it back', async () => {
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);
      expect(await appsRuntimeState.isNetworkHealRemoval('www_App')).to.be.true;
    });

    it('defaults to false for an unknown component', async () => {
      expect(await appsRuntimeState.isNetworkHealRemoval('nope_App')).to.be.false;
    });

    it('clears the flag', async () => {
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);
      await appsRuntimeState.clearNetworkHeal('www_App');
      expect(await appsRuntimeState.isNetworkHealRemoval('www_App')).to.be.false;
    });

    it('a read failure throws rather than reporting "not a heal removal"', async () => {
      // reading false on a DB blip is the DESTRUCTIVE guess: the reconciler would
      // treat its own removal as a vanished container and can uninstall the app.
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => { throw new Error('db unavailable'); },
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
      });

      let thrown = null;
      await failing.isNetworkHealRemoval('www_App').catch((e) => { thrown = e; });

      expect(thrown, 'must not silently answer false').to.be.an('error');
    });

    it('is dropped with the rest of the component state on uninstall', async () => {
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);
      await appsRuntimeState.remove('www_App');
      expect(await appsRuntimeState.isNetworkHealRemoval('www_App')).to.be.false;
    });

    it('survives a process restart: a fresh module instance reads the persisted flag', async () => {
      // this is the whole point of the flag - an in-memory map would lose the fact
      // that the reconciler removed the container itself, and the next process would
      // read the absence as tampering
      await appsRuntimeState.setNetworkHealRemoval('www_App', true);

      const restarted = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async (_db, _coll, query) => store.get(query.identifier) || null,
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
      });

      expect(await restarted.isNetworkHealRemoval('www_App')).to.be.true;
    });
  });

  // A soft redeploy is an explicit "make it run", so the operator lock must not survive
  // it, while the record of which image the volume is does. Neither read may answer a
  // database that would not speak as "nothing here".
  describe('controller state and the image record', () => {
    it('a read failure throws rather than clearing nothing and reporting done', async () => {
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => { throw new Error('db unavailable'); },
          replaceOneInDatabase: async () => {},
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
      });

      let thrown = null;
      await failing.removeControllerState('www_App').catch((e) => { thrown = e; });

      expect(thrown, 'must not report a clear it did not make').to.be.an('error');
    });

    it('keeps the run facts and the legacy volume record, and drops everything else', async () => {
      const replaced = [];
      const kept = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => ({
            identifier: 'www_App',
            operatorStopped: true,
            hasEverStarted: true,
            hasSuccessfullyStarted: true,
            restartHistory: [1, 2, 3],
            volumeImagePath: '/mnt/data/img',
            volumeFsUuid: 'u-1',
            restoreUnfinished: true,
            restoreUnfinishedAt: 1_700_000_000_000,
            restoreScanned: false,
            removedByFluxOs: true,
          }),
          replaceOneInDatabase: async (_db, _coll, _query, doc) => { replaced.push(doc); },
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
      });

      await kept.removeControllerState('www_App');

      expect(replaced).to.have.lengthOf(1);
      expect(replaced[0].volumeImagePath, 'the record the adoption reads').to.equal('/mnt/data/img');
      expect(replaced[0].volumeFsUuid).to.equal('u-1');
      expect(replaced[0].operatorStopped, 'the operator lock survived a redeploy').to.equal(undefined);
      expect(replaced[0].restartHistory).to.equal(undefined);
      expect(replaced[0].hasSuccessfullyStarted, 'a rebuild erased that the component has run here').to.equal(true);
      expect(replaced[0].hasEverStarted).to.equal(true);
      expect(replaced[0], 'the unfinished restore of the volume the rebuild keeps').to.include({
        restoreUnfinished: true, restoreUnfinishedAt: 1_700_000_000_000, restoreScanned: false,
      });
      expect(replaced[0].removedByFluxOs, 'the rebuild\'s own removal is not tampering').to.equal(true);
    });

    it('a read failure throws rather than reporting "no image recorded"', async () => {
      // null is "this node recorded no image", and a caller acts on that by
      // searching the disks and trusting what it finds. A database that would
      // not answer has established nothing of the sort.
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => { throw new Error('db unavailable'); },
          updateOneInDatabase: async () => {},
          removeDocumentsFromCollection: async () => {},
        },
      });

      let thrown = null;
      await failing.getVolumeImage('www_App').catch((e) => { thrown = e; });

      expect(thrown, 'must not silently answer "no image"').to.be.an('error');
    });
  });

  describe('network heal ladder (separate from the crash-restart ladder)', () => {
    it('allows the first attempt immediately, then paces the next ones', async () => {
      expect(await appsRuntimeState.networkHealWaitMs('www_App')).to.equal(0);

      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      expect(await appsRuntimeState.networkHealWaitMs('www_App'), 'the second attempt waits').to.be.above(0);
    });

    it('does not touch the crash-restart backoff', async () => {
      // sharing restartHistory would hold down the very container the heal just
      // recreated (an activeStandby component is created, not started, so the next pass reads the
      // ladder the heal grew) - and would block a heal for a crash-looping container
      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      await appsRuntimeState.recordNetworkHealAttempt('www_App');

      expect(await appsRuntimeState.restartWaitMs('www_App'), 'the restart ladder is untouched').to.equal(0);
      expect(store.get('www_App').restartHistory).to.equal(undefined);
    });

    it('is reset once the container is healthy, so a later episode starts from the bottom', async () => {
      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      await appsRuntimeState.recordNetworkHealAttempt('www_App');
      expect(await appsRuntimeState.networkHealWaitMs('www_App')).to.be.above(0);

      await appsRuntimeState.clearNetworkHeal('www_App');

      expect(await appsRuntimeState.networkHealWaitMs('www_App')).to.equal(0);
    });
  });

  // A restore that began replacing a component's data and did not finish.
  describe('restoreUnfinished', () => {
    it('persists the record and reads it back', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.be.true;
      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.be.false;
    });

    it('reads as none for a component with no record', async () => {
      expect(await appsRuntimeState.isRestoreUnfinished('nope_App')).to.be.false;
    });

    it('says when the record was set, and nothing once it is cleared', async () => {
      const before = Date.now();
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const record = await appsRuntimeState.unfinishedRestore('www_App');
      expect(record.at).to.be.within(before, Date.now());
      expect(record.scanned).to.equal(false);

      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      expect(await appsRuntimeState.unfinishedRestore('www_App')).to.equal(null);
      expect(await appsRuntimeState.unfinishedRestore('nope_App')).to.equal(null);
    });

    it('marks the record it was asked for scanned, and a new record starts unscanned', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.unfinishedRestore('www_App');
      await appsRuntimeState.setRestoreScanned('www_App', at);
      expect(await appsRuntimeState.unfinishedRestore('www_App')).to.deep.equal({ at, scanned: true });

      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      expect((await appsRuntimeState.unfinishedRestore('www_App')).scanned).to.equal(false);
    });

    it('says when it marked a record scanned, and only then', async () => {
      const publish = sinon.stub(fluxEventBus, 'publish');
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.unfinishedRestore('www_App');
      publish.resetHistory();

      await appsRuntimeState.setRestoreScanned('www_App', at - 1);
      sinon.assert.notCalled(publish);
      await appsRuntimeState.setRestoreScanned('www_App', at);
      sinon.assert.calledOnceWithExactly(publish, 'restore:scanned', { identifier: 'www_App' });
    });

    it('leaves a record set again since the scan was asked for unscanned', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.unfinishedRestore('www_App');
      await appsRuntimeState.setRestoreScanned('www_App', at - 1);
      expect((await appsRuntimeState.unfinishedRestore('www_App')).scanned).to.equal(false);
    });

    it('leaves a cleared record cleared', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      const { at } = await appsRuntimeState.unfinishedRestore('www_App');
      await appsRuntimeState.setRestoreUnfinished('www_App', false);
      await appsRuntimeState.setRestoreScanned('www_App', at);
      expect(await appsRuntimeState.unfinishedRestore('www_App')).to.equal(null);
      expect(store.get('www_App').restoreScanned).to.equal(false);
    });

    it('rejects when the record\'s time cannot be read', async () => {
      readFails = true;
      const error = await appsRuntimeState.unfinishedRestore('www_App').catch((caught) => caught);
      expect(error).to.be.an('error');
    });

    it('rejects when the record cannot be read, rather than reading as none', async () => {
      readFails = true;
      const error = await appsRuntimeState.isRestoreUnfinished('www_App').catch((caught) => caught);
      expect(error).to.be.an('error');
    });

    it('is not touched by the operator lock', async () => {
      await appsRuntimeState.setRestoreUnfinished('www_App', true);
      await appsRuntimeState.setOperatorStopped('www_App', false);
      expect(await appsRuntimeState.isRestoreUnfinished('www_App')).to.be.true;
    });
  });

  // FluxOS took the container down: its absence is FluxOS's, not tampering.
  describe('removedByFluxOs', () => {
    it('is false for a component FluxOS never took down', async () => {
      expect(await appsRuntimeState.isRemovedByFluxOs('nope_App')).to.be.false;
    });

    it('clears the record', async () => {
      await appsRuntimeState.setRemovedByFluxOs('www_App', true);
      await appsRuntimeState.clearRemovedByFluxOs('www_App');
      expect(await appsRuntimeState.isRemovedByFluxOs('www_App')).to.be.false;
    });

    it('a read failure rejects rather than answering "not FluxOS"', async () => {
      readFails = true;
      const thrown = await appsRuntimeState.isRemovedByFluxOs('www_App').catch((caught) => caught);
      expect(thrown, 'an unread record answered false').to.be.an('error');
    });

    it('a clear that fails is logged, not thrown', async () => {
      const failing = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({}) }),
          findOneInDatabase: async () => ({ identifier: 'www_App', removedByFluxOs: true }),
          updateOneInDatabase: async () => { throw new Error('db unavailable'); },
          removeDocumentsFromCollection: async () => {},
        },
      });

      await failing.clearRemovedByFluxOs('www_App');

      sinon.assert.calledWithMatch(logStub.error, /www_App/);
    });
  });

  describe('prepareCollection (merge-dedupe + unique index)', () => {
    // Fleet nodes wrote into this collection before the unique index existed, so
    // same-identifier twins may exist - and because every later updateOne matched
    // an arbitrary twin, fields SCATTER across them (the lock on one, the backoff
    // history on the other). Dedupe must merge field-wise: dropping a doc whole
    // could drop a real operator lock, whose loss auto-starts a deliberately
    // stopped app. Then the unique index makes twins impossible.
    let docs;
    let removed;
    let upserts;
    let createIndexStub;
    let prepState;

    beforeEach(() => {
      removed = [];
      upserts = [];
      createIndexStub = sinon.stub().resolves();
      prepState = proxyquire('../../ZelBack/src/services/appManagement/appsRuntimeState', {
        '../../lib/log': logStub,
        '../dbHelper': {
          databaseConnection: () => ({ db: () => ({ collection: () => ({ createIndex: createIndexStub }) }) }),
          findInDatabase: async () => docs,
          removeDocumentsFromCollection: async (_db, _coll, query) => { removed.push(query.identifier); },
          updateOneInDatabase: async (_db, _coll, query, update) => { upserts.push({ query, set: update.$set }); },
        },
      });
    });

    // A field added later and not named by the merge survives only by being carried,
    // and the image record is the one pair that must not be merged field-wise: a path
    // from one twin and a stamp from another describe an image that never existed.
    it('keeps a record of an unfinished restore that any twin holds, though a newer one says none', async () => {
      docs = [
        { _id: 'older', identifier: 'www_App', restoreUnfinished: true, updatedAt: 1000 },
        { _id: 'newer', identifier: 'www_App', restoreUnfinished: false, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.restoreUnfinished).to.equal(true);
    });

    it('keeps the latest stop request of any twin', async () => {
      docs = [
        { identifier: 'www_App', lastStopRequestedAt: 9000, updatedAt: 1000 },
        { identifier: 'www_App', lastStopRequestedAt: 5000, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.lastStopRequestedAt).to.equal(9000);
    });

    it('takes an unfinished restore\'s time and scan state from the twin that holds it', async () => {
      docs = [
        {
          identifier: 'www_App', restoreUnfinished: true, restoreUnfinishedAt: 5000, restoreScanned: true, updatedAt: 1000,
        },
        // written later, holding no record: its nulls must not erase the held one's time
        {
          identifier: 'www_App', restoreUnfinished: false, restoreUnfinishedAt: null, restoreScanned: false, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.restoreUnfinished).to.equal(true);
      expect(merged.restoreUnfinishedAt, 'the held record lost the time a heal needs').to.equal(5000);
      expect(merged.restoreScanned).to.equal(true);
    });

    it('keeps a removal record any twin holds', async () => {
      docs = [
        { identifier: 'www_App', removedByFluxOs: true, updatedAt: 1000 },
        { identifier: 'www_App', removedByFluxOs: false, updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.removedByFluxOs, 'a removal FluxOS made would read as tampering').to.equal(true);
    });

    it('carries fields the merge does not name, from whichever twin has them', async () => {
      docs = [
        {
          identifier: 'www_App', fieldAddedLater: 'older-twin', updatedAt: 1000,
        },
        {
          identifier: 'www_App', anotherFieldAddedLater: 'newer-twin', updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.fieldAddedLater, 'a field only the older twin carried was dropped').to.equal('older-twin');
      expect(merged.anotherFieldAddedLater).to.equal('newer-twin');
    });

    it('takes the image path and its stamp from the same twin', async () => {
      docs = [
        {
          identifier: 'www_App', volumeImagePath: '/mnt/old.img', volumeFsUuid: 'u-old', updatedAt: 1000,
        },
        // a stamp with no path beside it: merged field-wise this newer value
        // lands on the older twin's path, describing an image that never was
        {
          identifier: 'www_App', volumeFsUuid: 'u-orphan', updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.volumeImagePath).to.equal('/mnt/old.img');
      expect(merged.volumeFsUuid, 'the stamp came from a twin that named another image').to.equal('u-old');
    });

    it('keeps a stamped image over a later twin that names none', async () => {
      docs = [
        {
          identifier: 'www_App', volumeImagePath: '/mnt/only.img', volumeFsUuid: 'u-only', updatedAt: 1000,
        },
        {
          identifier: 'www_App', operatorStopped: true, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.volumeImagePath).to.equal('/mnt/only.img');
      expect(merged.volumeFsUuid).to.equal('u-only');
    });

    it('takes the newest value when both twins carry the same field', async () => {
      docs = [
        { identifier: 'www_App', volumeImagePath: '/mnt/old.img', updatedAt: 1000 },
        { identifier: 'www_App', volumeImagePath: '/mnt/new.img', updatedAt: 9000 },
      ];

      await prepState.prepareCollection();

      expect(upserts[0].set.volumeImagePath).to.equal('/mnt/new.img');
    });

    it('merges twins field-wise: lock + start/proven flags are OR, histories union, newest exit wins', async () => {
      docs = [
        {
          identifier: 'www_App', operatorStopped: true, restartHistory: [100, 200], hasEverStarted: true, updatedAt: 1000,
        },
        {
          identifier: 'www_App', restartHistory: [200, 300], lastExitCode: 137, lastDiedAt: 5000, hasSuccessfullyStarted: true, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      expect(removed).to.deep.equal(['www_App']);
      expect(upserts).to.have.lengthOf(1);
      const merged = upserts[0].set;
      expect(merged.operatorStopped).to.equal(true); // the lock survives the merge
      expect(merged.hasEverStarted).to.equal(true); // started on either twin = started here (gates firstStart)
      expect(merged.hasSuccessfullyStarted).to.equal(true); // proven on either twin = proven here (ends the trial)
      expect(merged.restartHistory).to.deep.equal([100, 200, 300]);
      expect(merged.lastExitCode).to.equal(137);
      expect(merged.lastDiedAt).to.equal(5000);
      sinon.assert.called(logStub.warn);
    });

    // The merge builds from an explicit field list, so a field nobody adds here
    // is dropped silently. These two decide whether a container gets bounced and
    // how it gets stopped, and losing either is invisible until it matters.
    it('carries the restart request and the force mode through a merge', async () => {
      docs = [
        {
          identifier: 'www_App', restartGeneration: 7, actuatedRestartGeneration: 7, updatedAt: 1000,
        },
        {
          identifier: 'www_App', operatorStopForce: true, restartGeneration: 4, actuatedRestartGeneration: 2, updatedAt: 9000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      // a kill must never merge down into a graceful stop
      expect(merged.operatorStopForce).to.equal(true);
      // highest request, lowest actuation: a restart asked for on either doc is
      // still owed, so the container bounces once rather than not at all
      expect(merged.restartGeneration).to.equal(7);
      expect(merged.actuatedRestartGeneration).to.equal(2);
    });

    it('trims a merged history to the ladder length', async () => {
      const longA = Array.from({ length: 6 }, (_, i) => i + 1);
      const longB = Array.from({ length: 6 }, (_, i) => i + 100);
      docs = [
        { identifier: 'www_App', restartHistory: longA, updatedAt: 1 },
        { identifier: 'www_App', restartHistory: longB, updatedAt: 2 },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.restartHistory).to.have.lengthOf(prepState.MAX_HISTORY);
      // keeps the newest entries
      expect(merged.restartHistory[merged.restartHistory.length - 1]).to.equal(105);
    });

    it('leaves singleton documents untouched and still creates the unique index', async () => {
      docs = [
        { identifier: 'www_App', operatorStopped: true, updatedAt: 1 },
        { identifier: 'db_App', restartHistory: [1], updatedAt: 2 },
      ];

      await prepState.prepareCollection();

      expect(removed).to.deep.equal([]);
      expect(upserts).to.deep.equal([]);
      sinon.assert.calledOnce(createIndexStub);
      expect(createIndexStub.firstCall.args[0]).to.deep.equal({ identifier: 1 });
      expect(createIndexStub.firstCall.args[1]).to.deep.include({ unique: true });
    });

    it('OR-merges the condemned stamp + force so a boot dedupe never un-condemns a being-torn-down app', async () => {
      docs = [
        { identifier: 'www_App', restartHistory: [100], updatedAt: 1000 },
        {
          identifier: 'www_App', condemned: true, condemnedForce: true, updatedAt: 2000,
        },
      ];

      await prepState.prepareCollection();

      const merged = upserts[0].set;
      expect(merged.condemned).to.equal(true); // condemned on either twin = condemned (teardown intent survives)
      expect(merged.condemnedForce).to.equal(true);
    });
  });

  describe('rekey', () => {
    it('carries every field onto the new identifier and drops the old document', async () => {
      store.set('www_App', {
        identifier: 'www_App', operatorStopped: true, condemned: false, hasEverStarted: true, restartHistory: [1, 2], volumeImagePath: '/vol/old',
      });

      expect(await appsRuntimeState.rekey('www_App', 'www_bidentity')).to.equal(true);

      expect(store.has('www_App'), 'the old document is gone').to.equal(false);
      const moved = await appsRuntimeState.getState('www_bidentity');
      expect(moved).to.include({
        identifier: 'www_bidentity', operatorStopped: true, condemned: false, hasEverStarted: true, volumeImagePath: '/vol/old',
      });
      expect(moved.restartHistory).to.deep.equal([1, 2]);
    });

    it('keeps a field the new identifier already holds, so a repeated run changes nothing', async () => {
      store.set('www_App', { identifier: 'www_App', operatorStopped: true, volumeImagePath: '/vol/old' });
      store.set('www_bidentity', { identifier: 'www_bidentity', volumeImagePath: '/vol/new' });

      await appsRuntimeState.rekey('www_App', 'www_bidentity');

      const moved = await appsRuntimeState.getState('www_bidentity');
      expect(moved.volumeImagePath, 'the newer record outranks the carried one').to.equal('/vol/new');
      expect(moved.operatorStopped, 'what the new key lacked is carried').to.equal(true);
      expect(store.has('www_App')).to.equal(false);
    });

    it('answers false and writes nothing when there is nothing to carry', async () => {
      expect(await appsRuntimeState.rekey('www_App', 'www_bidentity')).to.equal(false);
      expect(store.has('www_bidentity')).to.equal(false);
    });

    it('throws rather than drop a state it cannot read', async () => {
      store.set('www_App', { identifier: 'www_App', operatorStopped: true });
      readFails = true;
      let thrown = null;
      await appsRuntimeState.rekey('www_App', 'www_bidentity').catch((error) => { thrown = error; });
      readFails = false;
      expect(thrown).to.be.an('error');
      expect(store.get('www_App').operatorStopped, 'the operator stop survives').to.equal(true);
    });
  });
});
