// fleet: 5
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { dbClient } from '../framework/db-client.js';
import {
  advanceBlocks, driveUntil, startTicker, stopTicker, setSystemSecure, clearSystemSecure,
} from '../framework/daemon-control.js';
import { waitFor, waitForGiveUpSafety } from '../framework/wait.js';
import { setPeerHasData, setSynced } from '../framework/syncthing-control.js';
import { sleepUnlessInfraDead } from '../framework/infra-death.js';
import { electMaster, startFdmOutage, endFdmOutage } from '../framework/fdm-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { componentIdentifier, folderIdOf } from '../framework/container.js';
import { loadSharedConfig } from '../framework/coupled-knobs.js';
import {
  subnet, TARGET, SECOND_TARGET, bootResidentialFleet, seedApp, returnToService,
  elapseSettleWindow, runningComponents, departureWaitMs, RESIDENTIAL_PACING, PASS_MS, fleetNodes,
} from '../framework/residential-fleet.js';
import { allowFromNow } from '../framework/time-budget.js';
import { keysOf, untilOwnedTurnEndsMs } from '../framework/handback-turns.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// Where an app runs, as node 2 derives it from its app state event log and
// serves it: rows carry the holder's ip:port.
async function locationsOf(env, name) {
  const res = await env.clients[2].getAppLocations(name);
  return Array.isArray(res?.data) ? res.data : [];
}

// A FLEET OF ITS OWN, and the reason is arithmetic.
//
// Every app suite 55 seeds asks for five instances on a five-node fleet, so
// each one lands on every node, and nothing removes them between tests. By the
// end of suite 55, node 1 holds seven apps, and evacuation gives up ONE
// app per departure interval - so the stand-down tests would queue behind six
// unrelated apps. These tests need one node that is the elected primary of one
// app and is draining. A second fleet costs one boot and gives them exactly that.
describe('Residential node evacuation: standing down as the elected primary', function () {
  let env;
  dumpLogsOnFailure(() => env);

  // The turn primaryapp's stand-down happened in, and its pass's event id, for the test that follows it.
  let stoodDownTurn = null;
  let stoodDownPass = null;
  // The give-up pass's account of the turn it judged primaryapp on, last before `beforeId`.
  const turnBefore = (beforeId) => env.clients[TARGET - 1].getEventBuffer()
    .filter((e) => e.event === 'giveUp:turn' && e.data?.appName === 'primaryapp' && e.id < beforeId)
    .pop();

  before(async function () {
    this.timeout(600000);
    env = await bootResidentialFleet(this);
  });

  afterTeardown(async function () {
    await clearSystemSecure().catch(() => {});
    await stopTicker().catch(() => {});
    if (env) await env.teardown();
  });

  it('stands down as the elected primary rather than handing the app back from under itself', async function () {
    this.timeout(900000);

    // The elected primary is the node WRITING to the volume. Handing the app
    // back from under it drops whatever it has written since the peer last
    // reported the folder complete. So it stops the component on one pass of a
    // turn it owns and removes on a later pass of a turn it owns, by which time
    // the election has given the role to a peer.
    await returnToService(env, SECOND_TARGET);
    // Node 1 too - it is still held from the previous test, and a held node
    // takes no new apps, so the app would reach four instances and never five.
    await returnToService(env, TARGET);

    // FDM names node 1 the primary before the app is installed, so no other
    // holder starts it first: a node FDM names does not start a component a
    // peer is already running.
    await electMaster('primaryapp', subnet.nodeIp(TARGET));

    const primaryApp = await seedApp(env, 'primaryapp', { instances: 5, syncMode: 'activeStandby' });
    const primaryIdentifier = componentIdentifier(primaryApp, 'primaryapp');
    const primaryContainer = await dbClient(TARGET).appContainerName('primaryapp', 'primaryapp');
    await setSynced({ folder: folderIdOf(primaryApp, 'primaryapp') });
    await setPeerHasData({ folder: folderIdOf(primaryApp, 'primaryapp') });
    await advanceBlocks(3);
    await waitFor(async () => (await locationsOf(env, 'primaryapp')).length >= 5,
      { timeout: 300000, label: 'primaryapp reaches its instance count across the fleet' });
    // Only the node running the activeStandby component is the writer, so only it can be
    // asked to stand down.
    await waitFor(async () => (await runningComponents(env, TARGET)).includes(primaryContainer),
      { timeout: 300000, label: 'the elected primary is running the activeStandby component' });

    // And the component has to be RUNNING here before the drain starts: the gate asks
    // the election question only of a node running the activeStandby component, so a pass that
    // reaches a node the election has not yet started answers SYNCED_ELSEWHERE and
    // hands the app back, which is correct and tests nothing.
    await waitFor(async () => (await runningComponents(env, TARGET)).includes(primaryContainer),
      { timeout: 300000, label: 'the elected primary is running the activeStandby component' });

    await setSystemSecure(subnet.nodeIp(TARGET), false);
    await waitFor(async () => (await dbClient(TARGET).residentialMarker()) !== null,
      { timeout: 120000, label: 'the settling window starts' });
    await elapseSettleWindow(TARGET);

    let standDownVerdict = null;
    const stoodDown = waitForGiveUpSafety(env.clients[TARGET - 1], 'primaryapp',
      (d) => d.safe === false && d.code === 'STAND_DOWN_REQUIRED', 600000)
      .then((v) => { standDownVerdict = v; return v; });
    stoodDown.catch(() => {});

    // This fleet is fresh: the node holds primaryapp and nothing else, so the
    // stand-down is the first thing its evacuation reaches.
    await stopTicker();
    await driveUntil(env.clients[TARGET - 1], async () => standDownVerdict !== null,
      { timeoutMs: departureWaitMs([TARGET], env.nodeCount) });
    await startTicker();

    const verdict = await stoodDown;
    expect(verdict.data.code).to.equal('STAND_DOWN_REQUIRED');
    // In a turn it owns, on that turn's second pass.
    const turn = turnBefore(verdict.id);
    expect(turn?.data?.owner, JSON.stringify(turn?.data)).to.equal(keysOf([TARGET])[0]);
    expect(turn.data.previousTurn, 'stood down on the first pass of its turn').to.equal(turn.data.turn);
    stoodDownTurn = turn.data.turn;
    stoodDownPass = turn.id;

    // STANDING DOWN IS A TRANSITION, so it is read as one. The reconciler
    // publishes the desired state it sets and the reason it set it, which is
    // what two samples of container state can never be: a transition that
    // completes between the samples is invisible to them, and the only thing
    // that used to make it visible was an image that ignored SIGTERM and so
    // spent docker's whole stop grace on its way out.
    //
    // The reason is half the property. A stopped container says nothing about
    // WHY it stopped, so sampling could not tell a stand-down from a crash or
    // from a component that was never running. This can. It also names the
    // identifier, which is what stops the negative assertion below being
    // satisfied by an empty answer - `!includes(...)` over an empty list is
    // true, so a failed request or a changed shape would otherwise read as
    // "stopped" while the node is still writing.
    const desired = await env.clients[TARGET - 1].waitForEvent(
      'reconciler:desiredChanged',
      (d) => d.identifier === primaryIdentifier && d.state === 'stopped',
      180000,
      // ANCHORED ON THE VERDICT, because the stand-down is what this transition
      // has to have been caused by. The install stops the component too, with
      // its own reason, and that lands whenever the local lifecycle gets there -
      // after the location count this test waits on, which is a database
      // reading. Anchoring anywhere before the decision picks that one up.
      { afterId: verdict.id },
    );
    expect(desired.data.reason, 'the component stopped for some reason other than standing down')
      .to.contain('standing down');

    // The intent above, carried out. Both are worth having: the reconciler can
    // record a desired state it never applies.
    await waitFor(async () => !(await runningComponents(env, TARGET)).includes(primaryContainer),
      { timeout: 180000, label: 'the activeStandby component is stopped on the standing-down node' });

    // And it must STAY stopped. appReconciler takes an activeStandby component's desired
    // state from controllerDesired, so a stand-down that stops the container
    // without telling the controller is undone on the next sweep.
    await advanceBlocks(3);
    expect(await runningComponents(env, TARGET)).to.not.include(primaryContainer);
  });

  it('hands the app back on a later pass of a turn it owns, and the app survives elsewhere', async function () {
    this.timeout(900000);
    expect(stoodDownTurn, 'the test above did not stand down').to.not.equal(null);

    // Runs on from the test above: node TARGET has stopped primaryapp's g:
    // component and is no longer a candidate for it, so a later pass of a turn
    // it owns finds the component not running here, re-proves a connected peer
    // holds the folder with nothing left to write, and removes.
    const client = env.clients[TARGET - 1];
    const removal = () => client.getEventBuffer().find((e) => e.event === 'app:removed' && e.data?.name === 'primaryapp');
    await stopTicker();
    // The pass it stood down on may be the last of its turn, so the budget runs to
    // the end of the next turn it owns; a later pass of the same turn comes sooner.
    const budgetMs = untilOwnedTurnEndsMs({
      holders: keysOf(fleetNodes(env)),
      owners: keysOf([TARGET]),
      turnMs: RESIDENTIAL_PACING.handbackTurnMs,
      fromMs: (stoodDownTurn + 1) * RESIDENTIAL_PACING.handbackTurnMs,
    }) + (2 * PASS_MS);
    allowFromNow(this, budgetMs + 180000);
    await driveUntil(client, async () => removal() !== undefined, { timeoutMs: budgetMs });
    await startTicker();
    const removed = removal();

    const turn = turnBefore(removed.id);
    expect(turn?.data?.owner, JSON.stringify(turn?.data)).to.equal(keysOf([TARGET])[0]);
    expect(turn.id, 'removed on the pass it stood down on').to.be.above(stoodDownPass);
    expect(turn.data.previousTurn, 'removed on the first pass of its turn').to.equal(turn.data.turn);

    await waitFor(async () => {
      const locations = await locationsOf(env, 'primaryapp');
      return !locations.map((l) => l.ip.split(':')[0]).includes(subnet.nodeIp(TARGET));
    }, { timeout: 120000, label: 'the departure reaches the rest of the fleet' });
    const locations = await locationsOf(env, 'primaryapp');
    expect(locations.length).to.be.greaterThan(0);
  });

  it('will not hand back an activeStandby app it is running while no FDM can name the primary', async function () {
    this.timeout(900000);

    // The other half of the same question, and the one that used to answer
    // "safe". An election that has NOT RUN and an election that named another
    // node were the same answer - false - and the gate deleted the volume on
    // it. Every other unavailable input in that gate refuses.
    //
    // SEEDS ITS OWN APP. This used to run on from the stand-down tests, on the
    // strength of node TARGET still holding primaryapp and still being its
    // primary - but that state only ever existed because the stand-down was
    // BROKEN: the container was stopped and the reconciler started it again, so
    // the node could never hand the app back and stayed primary indefinitely.
    // With the stand-down working the app leaves, nothing considers it again,
    // and the refusal under test is unreachable - the test was passing on the
    // defect. A scenario a test depends on is a scenario it has to build.
    await returnToService(env, TARGET);

    // Elected before the app is installed, so no other holder starts it first,
    // and while FDM is still answering: the refusal under test is a verdict
    // going STALE, not one that never existed.
    await electMaster('lockedapp', subnet.nodeIp(TARGET));

    const lockedApp = await seedApp(env, 'lockedapp', { instances: 5, syncMode: 'activeStandby' });
    const lockedContainer = await dbClient(TARGET).appContainerName('lockedapp', 'lockedapp');
    await setSynced({ folder: folderIdOf(lockedApp, 'lockedapp') });
    await setPeerHasData({ folder: folderIdOf(lockedApp, 'lockedapp') });
    await advanceBlocks(3);
    await waitFor(async () => (await locationsOf(env, 'lockedapp')).length >= 5,
      { timeout: 300000, label: 'lockedapp reaches its instance count across the fleet' });

    // A peer holds the folder in full, so the synced-peer loop PASSES and the
    // pass reaches the election question. That ordering is the safety property
    // this suite proves elsewhere; here it is the precondition, because a node
    // refused at the peer loop never gets far enough to refuse on the election.

    // The component has to be RUNNING here before FDM goes down. The gate
    // asks the election question only of a node running the activeStandby component - a
    // node not running it cannot be the writer - so without this the pass
    // answers SYNCED_ELSEWHERE and hands the app back, which is correct and
    // tests nothing. masterSlaveApps only starts the component because FDM
    // named this node, so taking FDM down first means it never starts at all.
    await waitFor(async () => (await runningComponents(env, TARGET)).includes(lockedContainer),
      { timeout: 300000, label: 'the elected primary is running the activeStandby component' });

    // The stub closes its listening socket, not an empty ips array. An empty
    // array is FDM ANSWERING that nobody is primary; this is nobody answering,
    // and a refused connection is the signature a real FDM outage carries - the
    // error reaches the node with no response on it at all. The gate is allowed
    // to act on the first and must not act on the second.
    await startFdmOutage('refuse');

    // The try opens HERE rather than after the staging below. Everything between
    // the outage and the assertions can throw - the settling-marker wait carries a
    // 120s timeout - and 'refuse' closes the stub's listening socket rather than
    // answering 503, so an outage left behind is a dead socket for whatever runs
    // next. Contained today only because this is the last test in the file and the
    // stub dies with the env, and neither is a property anyone maintains on purpose.
    try {
      // THE ORDER HERE IS THE TEST. The verdict has to go stale BEFORE the node
      // starts draining, and it is the stand-down that makes that so: a draining
      // node that still remembers being primary now hands the app over and
      // leaves, so the verdict never survives long enough to expire. Withdrawing
      // attestation first - which is what this test used to inherit from the
      // stand-down tests before them - reaches STAND_DOWN_REQUIRED instead, and
      // ELECTION_UNKNOWN becomes unreachable.
      //
      // Waited rather than observed, because staleness has no external signal:
      // primaryElectionCheckedAt is refreshed only where FDM ANSWERED, so with
      // no region answering at all nothing touches it and it ages out on wall clock.
      // Derived from the knob it is a multiple of, never written as a literal -
      // PRIMARY_ELECTION_STALE_MS is masterSlaveIntervalMs x 10, and the harness
      // compresses that knob to 3s, so this costs ~30s here and tracks the knob
      // if it moves. One extra cycle of margin so the expiry is past, not level.
      const electionCycleMs = loadSharedConfig().fluxapps.masterSlaveIntervalMs;
      await sleepUnlessInfraDead((electionCycleMs * 10) + electionCycleMs);

      await setSystemSecure(subnet.nodeIp(TARGET), false);
      await waitFor(async () => (await dbClient(TARGET).residentialMarker()) !== null,
        { timeout: 120000, label: 'the settling window starts' });
      await elapseSettleWindow(TARGET);

      let unknownRefusal = null;
      const refused = waitForGiveUpSafety(env.clients[TARGET - 1], 'lockedapp',
        (d) => d.safe === false && d.code === 'ELECTION_UNKNOWN', 600000)
        .then((v) => { unknownRefusal = v; return v; });
      refused.catch(() => {});

      // Driven from the start rather than after a sleep. The verdict has to age
      // past PRIMARY_ELECTION_STALE_MS before the gate reports ELECTION_UNKNOWN,
      // and until it does the pass refuses with ELECTION_PRIMARY instead - so
      // the passes in between are not wasted, they are the evidence that the
      // node kept answering from what it knew while FDM was up. Waiting for the
      // refusal to change rather than sleeping for the window means the test
      // ends when the property holds, not when a timer says it should.
      //
      // That window is ten election cycles derived from masterSlaveIntervalMs,
      // which the harness already compresses 10x to 3s - so this costs ~30s and
      // shortening it means compressing masterSlaveIntervalMs further, which
      // has its own couplings to check first.
      await stopTicker();
      await driveUntil(env.clients[TARGET - 1], async () => unknownRefusal !== null,
      { timeoutMs: departureWaitMs([TARGET], env.nodeCount) });
      await startTicker();

      const verdict = await refused;

      expect(verdict.data.code).to.equal('ELECTION_UNKNOWN');
      expect(verdict.data.detail).to.contain('cannot say who is primary');
      // And the app is still here. A refusal that let the removal through
      // anyway would satisfy the assertions above and lose the volume.
      const stillInstalled = await env.clients[TARGET - 1].get('/apps/installedapps');
      expect(stillInstalled.data.map((a) => a.name)).to.include('lockedapp');
    } finally {
      await endFdmOutage();
    }
  });
});
