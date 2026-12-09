'use strict';

// The give-up-an-app pass: a node that must stop hosting hands its apps back,
// one at a time.
//
// Every part of this already existed and nothing ran them. residentialNodeDos
// decides WHEN a node should evacuate and paces which app's turn it is;
// appEvacuationSafety decides whether a given app may go; appUninstaller does the
// removing. serviceManager's own comment said "the single give-up-an-app pass in
// appOperations does that" - and there was no such pass, so a residential node
// logged "evacuation begins, N apps to hand back" and handed back none, forever.
//
// It lives in its own module rather than in appOperations, which is where
// development kept it, for two reasons: it has its own cadence and its own
// entry point, and the three events below are the only description anything
// outside gets of what it decided - one file makes their single source obvious.
//
// The pass is deliberately slow and refuses easily. Nothing here has a deadline,
// and the cost of waiting is a delay while the cost of being wrong is an
// unrecoverable rm -rf.

const config = require('config');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const operationRegistry = require('../utils/operationRegistry');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const registryManager = require('../appDatabase/registryManager');
const daemonServiceUtils = require('../daemonService/daemonServiceUtils');
const appRecords = require('../appDatabase/appRecords');
const residentialNodeDosService = require('../residentialNodeDosService');
const hwRequirements = require('../appRequirements/hwRequirements');
const handbackTurns = require('../utils/handbackTurns');
const appEvacuationSafety = require('./appEvacuationSafety');
const appUninstaller = require('./appUninstaller');
const appReconciler = require('../appMonitoring/appReconciler');
const dockerService = require('../dockerService');
const syncthingFolderStateMachine = require('../appMonitoring/syncthingFolderStateMachine');
const syncthingService = require('../syncthingService');
const nodeDownStore = require('../appMessaging/nodeDownStore');
const nodeDownService = require('../nodeDownService');
const syncthingIgnorePolicy = require('../appSystem/syncthingIgnorePolicy');
const leavingCopy = require('./leavingCopy');
const deploymentProvider = require('../appRuntime/deploymentProvider');
const updatePlan = require('./updatePlan');
const { compareInstanceSeniority } = require('../utils/instanceOrdering');
const { socketAddressesMatch } = require('../utils/socketAddressUtils');
const peerComponent = require('../appMonitoring/peerComponent');
const peerFolderLiveness = require('../appMonitoring/peerFolderLiveness');
const strandedIndex = require('../appMonitoring/strandedIndex');

// One answer, one reason. SURPLUS: the app runs on more nodes than it needs and
// this node holds the junior instance. EVACUATION: the node is shedding what it
// holds because it is no longer fit to serve. MISPLACED: the published location
// table places this node outside the app's geolocation. OUTGROWN: the app's
// registered specification asks for more cpu, ram or disk than this node can give
// it, counted without the app's own share. UNSUITED: the registered specification
// asks for a kind of node this one is not - a static IP or a data centre. Each
// but SURPLUS hands the app back in its turn; until then an OUTGROWN or UNSUITED
// app runs here at the specification it has. NONE: none applies.
//
// Both are decided HERE, in one place, and both then go through the same safety
// gate. The count-based trim that used to live in specReconciler is this
// function's SURPLUS branch now - a count has never been able to tell a
// redundant copy from the last one holding the data, and that trim asked
// nothing else.
const GiveUpReason = Object.freeze({
  SURPLUS: 'SURPLUS', EVACUATION: 'EVACUATION', MISPLACED: 'MISPLACED', OUTGROWN: 'OUTGROWN', UNSUITED: 'UNSUITED', NONE: 'NONE',
});

// App name -> when this node FIRST refused to hand it back, unbroken.
//
// A NODE STUCK HERE IS INVISIBLE WITHOUT IT. The refusal is one info line, so a
// node whose safety gate has refused the same app for a week reads exactly like
// one that had nothing to hand back - both are quiet. The app is over-served
// rather than down, so nothing alerts; the node simply never finishes draining
// and nobody finds out.
//
// A timestamp, so the line says HOW LONG. That is the question being asked, and
// it needs no threshold to answer: every line carries it, so one grep separates
// a node on its first refusal from one on its four hundredth.
//
// NO REMOVAL EVER FOLLOWS, however long it lasts, and that is deliberate. Every
// reason the gate refuses is a reason removing would be wrong: either the peers
// really are incomplete, so this copy is one of the few that is not, or this
// node cannot see them, which is not evidence about them. Deleting after a
// timeout does not fix a wedged folder, it loses the data more slowly.
//
// In memory: a restart forgets that the node was stuck, and the duration starts
// again from the next refusal. Worth knowing when reading it, and not worth a
// collection - what it answers is "is this node stuck right now", which the
// next pass re-establishes.
const refusedSince = new Map();

// Component identifier -> { appName, turn }: the app it belongs to and the
// hand-back turn it stood down in.
//
// A stood-down component is one this node stopped so it could hand the app
// back. THIS IS WHAT KEEPS IT STOPPED: the election runs every few seconds and
// would otherwise find the component not running here, find no peer running it
// yet, and start it again - undoing the stand-down within a cycle, every
// cycle. The election reads it as "not a candidate right now", which is the
// whole mechanism: no wire state, no negotiation, this node declining to stand
// for an office it is trying to leave.
const standingDown = new Map();

// Whether a give-up pass is running on this node.
let passRunning = false;

/**
 * Whether the give-up pass has this component standing down, so the election
 * leaves it stopped.
 *
 * @param {string} identifier component identifier
 * @returns {boolean}
 */
function isStandingDown(identifier) {
  return standingDown.has(identifier);
}

/**
 * Forget every stand-down. For tests, which share the module's record.
 */
function forgetStandDowns() {
  standingDown.clear();
}

/**
 * End the stand-downs that have nothing left to hold: one for an app this node
 * no longer holds left by some route this pass never saw, and one for an app
 * this node is no longer leaving has nothing left to wait for, so it stands for
 * election again. Run before the pass acts on any app, so a stopped component
 * is not held a pass longer by an action on another.
 *
 * @param {Set<string>} heldNames apps installed on this node
 * @param {function(string): boolean} stillLeaving whether this node is still
 *   leaving an app
 */
function releaseStandDowns(heldNames, stillLeaving) {
  for (const [identifier, { appName }] of [...standingDown]) {
    if (!heldNames.has(appName)) {
      standingDown.delete(identifier);
    } else if (!stillLeaving(appName)) {
      standingDown.delete(identifier);
      log.warn(`giveUp - ${identifier} stood down on a node no longer leaving ${appName}; standing for election again`);
      fluxEventBus.publish('giveUp:standDownReleased', { identifier, reason: 'NOT_LEAVING' });
    }
  }
}

/**
 * Where the app's global specification places this node, and whether this node
 * can take it. Misplaced only on a FAIL that rests on the location table; a FAIL
 * on the node's own report and an unproven region move nothing. Outgrown and
 * unsuited only for a registered specification this node has not taken: one whose
 * cpu, ram or disk does not fit counted without the app's own share, or one that
 * asks for a kind of node this one is not. Unread when the specification or the
 * geolocation verdict cannot be had: that says nothing has changed. A node that
 * cannot read what it has, holds or is has outgrown nothing and suits.
 *
 * @param {string} appName
 * @returns {Promise<{misplaced: object|null, outgrown: string|null, unsuited: string|null, unread: boolean}>}
 */
async function placementOf(appName) {
  const none = {
    misplaced: null, outgrown: null, unsuited: null, unread: true,
  };
  try {
    const registered = await appRecords.registry().byName(appName);
    if (!registered) return none;
    const geo = await hwRequirements.appGeolocationVerdict(registered.spec);
    const onTable = geo.verdict === hwRequirements.GeoVerdict.FAIL && geo.source === hwRequirements.GeoSource.TABLE;
    return {
      misplaced: onTable ? geo : null,
      ...await unfitFor(appName, registered),
      unread: geo.verdict === hwRequirements.GeoVerdict.UNKNOWN,
    };
  } catch (error) {
    log.warn(`giveUp - the placement of ${appName} could not be read: ${error.message}`);
    return none;
  }
}

/**
 * Why this node cannot take an app's registered specification it has not taken.
 * @param {string} appName
 * @param {object} registered - hydrated registry row
 * @returns {Promise<{outgrown: string|null, unsuited: string|null}>}
 */
async function unfitFor(appName, registered) {
  const installed = await appRecords.hostedInstances().byName(appName);
  if (!installed || installed.hash === registered.hash) return { outgrown: null, unsuited: null };
  const outgrown = await updatePlan.plannedReplacement(installed, registered)
    .then(({ replacing }) => (replacing.length ? hwRequirements.replacementShortfall(appName, replacing) : null))
    .catch((error) => {
      log.warn(`giveUp - whether ${appName} fits at its registered specification could not be read: ${error.message}`);
      return null;
    });
  const unsuited = await hwRequirements.nodeKindShortfall(registered).catch((error) => {
    log.warn(`giveUp - whether this node is the kind of node ${appName} asks for could not be read: ${error.message}`);
    return null;
  });
  return { outgrown, unsuited };
}

/**
 * Whether a holder handing an app back has its turn. Such holders leave one per
 * refill, never all at once: a departure takes the app below its instance
 * count, and every other holder leaving it waits until a node that can hold it
 * has taken the gap. With nowhere to go, the gap stays open and the rest stay
 * where they are: an app running where it no longer belongs keeps its data and
 * keeps serving, which is better than an app that has neither.
 *
 * @param {{name: string, instances: number}} app
 * @param {string} why what this node gives the app back for
 * @param {{holders: Array<{key: string, expireAt: Date}>, ownKey: string|null,
 *   pass: {timeMs: number, previousTimeMs: number}}} turn as evacuationVerdict's
 * @returns {{giveUp: boolean, code: string|null, detail: string}}
 */
function handBackVerdict(app, why, { holders, ownKey, pass }) {
  const minInstances = app.instances || config.get('fluxapps.minimumInstances');
  const verdict = handbackTurns.mayHandBack(holders, ownKey, minInstances, pass, residentialNodeDosService.TURN_MS);
  if (verdict.ok) return { giveUp: true, code: verdict.code, detail: why };
  return { giveUp: false, code: verdict.code, detail: verdict.reason };
}

/**
 * Why this node hands an app back, or null when it does not: evacuating, then
 * misplaced, outgrown and unsuited, in that order.
 * @param {boolean} evacuating
 * @param {object} placement placementOf's answer
 * @returns {{reason: string, why: string}|null}
 */
function handBackReason(evacuating, { misplaced, outgrown, unsuited }) {
  if (evacuating) return { reason: GiveUpReason.EVACUATION, why: null };
  if (misplaced) return { reason: GiveUpReason.MISPLACED, why: `the location table places this node outside the app's geolocation (${misplaced.reason})` };
  if (outgrown) return { reason: GiveUpReason.OUTGROWN, why: `this node cannot hold the app at its registered specification (${outgrown})` };
  if (unsuited) return { reason: GiveUpReason.UNSUITED, why: `this node cannot run the app at its registered specification (${unsuited})` };
  return null;
}

/**
 * End this app's stand-downs whose component has owned a whole turn since it
 * stood down without the app leaving: a component stopped here and running
 * nowhere is worse than the state the stand-down exists to end, so it stands
 * for election again.
 *
 * @param {string} appName
 * @param {string[]} holderKeys the app's holders by their signed announcements
 * @param {string|null} ownKey this node's signing key
 * @param {number} currentTurn
 */
function releaseOwnedTurnStandDowns(appName, holderKeys, ownKey, currentTurn) {
  for (const [identifier, stoodDown] of [...standingDown]) {
    if (stoodDown.appName === appName
      && residentialNodeDosService.ownedTurnSince(holderKeys, ownKey, stoodDown.turn, currentTurn)) {
      standingDown.delete(identifier);
      log.warn(`giveUp - ${identifier} stood down and owned a turn since without being able to leave; standing for election again`);
      fluxEventBus.publish('giveUp:standDownReleased', { identifier, reason: 'OWNED_TURN_PASSED' });
    }
  }
}

/**
 * Say that this pass refused to hand `appName` back, and for how long that has
 * now been true.
 *
 * @param {string} appName
 * @param {string} detail what to say
 */
function noteRefusal(appName, detail) {
  const since = refusedSince.get(appName) ?? Date.now();
  refusedSince.set(appName, since);
  const minutes = Math.round((Date.now() - since) / 60_000);
  log.info(`giveUp - ${appName} ${detail} (refused for ${minutes}m)`);
}

/**
 * Forget an app that is no longer being refused, so the duration is an UNBROKEN
 * stretch rather than the time since the first refusal ever. Called where the
 * refusal stops mattering: the app was handed back, or this pass no longer
 * wants to.
 *
 * @param {string} appName
 */
function clearRefusals(appName) {
  refusedSince.delete(appName);
}

/**
 * Whether this node is running a component right now, by container identifier.
 * A local fact, needing neither FDM nor the election.
 *
 * @param {string} identifier bare component identifier
 * @returns {Promise<boolean>}
 */
async function isComponentRunningLocally(identifier) {
  const containers = await dockerService.dockerListContainers(false);
  const name = dockerService.getAppIdentifier(identifier);
  return (containers || []).some(
    (container) => (container.Names || []).some((n) => n.replace(/^\//, '') === name),
  );
}

/**
 * Syncthing device ids of the peers the network has agreed are leaving, whose
 * copies are about to go: a peer off the node list, a peer locked out (it
 * removes every app it holds), and a peer under a standing node-down
 * certificate. Each is a fact every node reads alike. A device is named by its
 * node's socket address (syncthingMonitorHelpers), and one whose name the list
 * does not carry counts as leaving: excluding a peer only keeps a copy longer.
 *
 * @returns {Promise<Set<string>>}
 */
async function departingDevices() {
  const devices = (await syncthingService.getConfigDevices()) ?? [];
  const leaving = await Promise.all(devices.map(async ({ name }) => {
    const subject = nodeDownStore.listedSubjectAt(name);
    if (!subject) return true;
    if ((await nodeDownStore.lockoutFor(subject)).lockedOut) return true;
    return (await nodeDownStore.standingCertificateFor(subject)) !== null;
  }));
  return new Set(devices.filter((_device, index) => leaving[index]).map(({ deviceID }) => deviceID));
}

/**
 * findSyncedPeer, held to a peer whose FluxOS answers the probe a juror makes.
 * A machine going down stops its FluxOS first and its syncthing last, so for a
 * while its syncthing is connected and reports every folder complete; until it
 * answers again, or is certified and so departing, it is no proof that a copy
 * is held elsewhere. A peer that does not answer is passed over for the next.
 *
 * @param {string} folderId
 * @param {{exclude?: Set<string>}} [options] device ids findSyncedPeer passes over
 * @returns {Promise<{deviceID: string, globalBytes: number}|null>}
 */
async function answeringSyncedPeer(folderId, { exclude = new Set() } = {}) {
  const skip = new Set(exclude);
  const names = new Map(((await syncthingService.getConfigDevices()) ?? []).map(({ deviceID, name }) => [deviceID, name]));
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const peer = await syncthingFolderStateMachine.findSyncedPeer(folderId, { exclude: skip });
    if (!peer) return null;
    const socketAddress = names.get(peer.deviceID);
    // eslint-disable-next-line no-await-in-loop
    const answers = socketAddress ? await nodeDownService.probe(socketAddress).catch(() => false) : false;
    if (answers) return peer;
    log.info(`giveUp - ${folderId}: ${socketAddress ?? peer.deviceID} holds it in full but its FluxOS does not answer; not counted`);
    skip.add(peer.deviceID);
  }
}

/**
 * Whether this node's copy of a component's folder holds nothing of the owner's,
 * scoped by the folder's own ignore lines.
 *
 * @param {string} folderId
 * @param {object} deployComp the installed DeploymentComponent
 * @returns {Promise<boolean>}
 */
async function copyHoldsNothing(folderId, deployComp) {
  return syncthingFolderStateMachine.folderHoldsNothing(folderId, await syncthingIgnorePolicy.ignoreLinesFor(deployComp));
}

/**
 * Whether an app may be removed from this node, with the attempt the answer can
 * call for. A sync or syncFirst copy can write after any check, so the safety
 * check answers STOP_REQUIRED for it: the copies are stopped, scanned and waited
 * on until a peer holds each (leavingCopy), and the check is asked again on what
 * that leaves, naming them handed back.
 *
 * The caller ends an attempt: leavingCopy.removed once the app is removed,
 * leavingCopy.giveBack otherwise. Until then the copies are held stopped.
 *
 * Each verdict is published as giveUp:safety, and the attempt as giveUp:attempt.
 *
 * @param {string} appName
 * @param {string} reason the GiveUpReason the removal is for
 * @param {{isElectedPrimary: Function, isComponentRunningLocally: Function}} deps
 * @returns {Promise<{safety: {safe: boolean, code: string, reason: string}, attempted: ?Array<object>}>}
 *   `attempted` is the components held stopped, or null when there was no attempt
 */
async function removalSafety(appName, reason, { isElectedPrimary, isComponentRunningLocally: runningLocally }) {
  const report = (verdict) => fluxEventBus.publish('giveUp:safety', {
    appName, reason, safe: verdict.safe, code: verdict.code, detail: verdict.reason,
  });
  const ask = (handedBack) => appEvacuationSafety.canSafelyRemoveApp(appName, {
    appLocation: registryManager.appLocation,
    getApplicationGlobalSpecifications: async (name) => {
      const row = await appRecords.registry().byName(name);
      return row ? row.spec : null;
    },
    getInstalledDeployment: deploymentProvider.getInstalledDeployment,
    findSyncedPeer: answeringSyncedPeer,
    folderHoldsNothing: copyHoldsNothing,
    isElectedPrimary,
    isComponentRunningLocally: runningLocally,
    departingDevices,
    handedBack,
  });
  const safety = await ask();
  report(safety);
  if (safety.code !== 'STOP_REQUIRED') return { safety, attempted: null };

  const attempted = safety.stop;
  const attempt = await leavingCopy.stopAndProve(attempted, async ({ folderId, deployComp }) => {
    const exclude = await departingDevices();
    return Boolean(await answeringSyncedPeer(folderId, { exclude }))
      || copyHoldsNothing(folderId, deployComp);
  });
  fluxEventBus.publish('giveUp:attempt', {
    appName, reason, proven: attempt.proven, code: attempt.code, detail: attempt.reason,
  });
  if (!attempt.proven) {
    return { safety: { safe: false, code: attempt.code, reason: attempt.reason }, attempted };
  }
  const again = await ask(new Set(attempted.map(({ identifier }) => identifier)));
  report(again);
  return { safety: again, attempted };
}

/**
 * An app's activeStandby components: the ones that run on a single node at a time,
 * its primary, and write to the volume, each as its identifier and its syncthing
 * folder id. A primary runs them all; its owner may stop any of them alone.
 *
 * Read from the deployment this node runs, through appEvacuationSafety, so the
 * identifiers are the ones the containers and the election carry.
 *
 * @param {?object} deployment the DeploymentSpec installed on this node
 * @returns {Array<{identifier: string, folderId: string}>}
 */
function writerComponents(deployment) {
  if (!deployment) return [];
  return appEvacuationSafety.syncedComponents(deployment).filter((c) => c.activeStandby)
    .map((c) => ({ identifier: c.identifier, folderId: c.folderId }));
}

/**
 * Whether this node holds a SURPLUS copy of an app, and should trim it.
 *
 * Only the reason is decided here. Whether it is SAFE to act on is
 * appEvacuationSafety's question, and both must agree - a count has never been
 * able to tell a redundant copy from the last one that holds the data.
 *
 * Called by specReconciler, which owns the trim as a rung of its convergence.
 * The rule is development's; the cadence and the place are v9's.
 *
 * @param {{name: string, deployment: ?object, instances: number}} app the
 *   deployment this node runs for it
 * @param {object[]} locations instance locations for the app
 * @param {string} localSocketAddr
 * @param {{runningLocally: Function, liveness: object}} deps
 * @returns {Promise<{giveUp: boolean, code: string|null, detail: string}>}
 */
async function surplusVerdict(app, locations, localSocketAddr, deps) {
  const { runningLocally, liveness } = deps;
  const minInstances = app.instances || config.get('fluxapps.minimumInstances');
  if (locations.length <= minInstances) {
    return { giveUp: false, code: null, detail: '' };
  }

  // Junior end first: the newest instance stands aside, ties broken by the
  // shared ordering so every node names the same surplus.
  const ordered = [...locations].sort((a, b) => compareInstanceSeniority(b, a));
  const index = ordered.findIndex((x) => socketAddressesMatch(x.ip, localSocketAddr));
  const writers = writerComponents(app.deployment);
  const writer = writers.map((each) => each.identifier).join(', ');
  const detail = `running on ${locations.length} instances (max: ${minInstances}) and this node is the newest`;

  // "THE NEWEST STANDS ASIDE" IS A STAND-IN FOR "THE LEAST VALUABLE COPY STANDS
  // ASIDE", and when the newest copy is the one WRITING the stand-in is
  // backwards - that is the most valuable copy on the network, not the least.
  // The election may seat the writer anywhere in the order: it skips instances
  // whose data has not finished syncing, and the designated-leader branch leaves
  // the order outright. So the two rules can land on the same node.
  //
  // The node stays and the next copy trims instead. What it does NOT do is stop
  // the writer to make the ordering come true: an app is over-served, not down,
  // and interrupting the one node serving it to tidy up the count is a worse
  // outcome than the count being wrong for another pass.
  if (index === 0) {
    const runsWriter = (await Promise.all(writers.map((each) => runningLocally(each.identifier)))).includes(true);
    if (!runsWriter) return { giveUp: true, code: 'NEWEST', detail };
    return {
      giveUp: false,
      code: 'NEWEST_HOLDS_WRITER',
      detail: `this node is the newest but holds ${writer}; the next copy trims instead`,
    };
  }

  // The next copy, and it steps in ONLY on a positive confirmation that the
  // newest is running the writer. Every node ranks the same shared order, but
  // "who is writing" is each node's own reading and FDM's registration lags it
  // by ~110s - so a second node acting on a guess is how two copies leave at
  // once, which is the failure the shared order exists to prevent.
  //
  // Silence, a timeout, a refusal, "not running": all mean this node does
  // nothing. The rule can only ever fail towards no trim, never towards two.
  if (index === 1 && writers.length && liveness) {
    const newestState = await peerComponent.peerComponentState(ordered[0].ip, {
      appIds: [...new Set(writers.flatMap((each) => [each.identifier, each.folderId]))],
      folderIds: writers.map((each) => each.folderId),
      identifier: writers[0].identifier,
      appName: app.name,
      liveness,
      label: 'the newest copy',
      logPrefix: 'giveUpApp',
    });
    if (newestState === peerComponent.PeerComponent.RUNNING) {
      return {
        giveUp: true,
        code: 'NEWEST_CONFIRMED_WRITER',
        detail: detail.replace('this node is the newest', `the newest copy holds ${writer}, so this node trims`),
      };
    }
    // DECLINING IS A DECISION, and it is reported as one. Falling through
    // silently would make "there is a surplus and I will not act on a guess"
    // read exactly like "there is nothing here to trim" - and that difference is
    // the single observation that catches this rule failing open.
    return {
      giveUp: false,
      code: 'WRITER_UNCONFIRMED',
      detail: `${detail} but the newest copy could not be confirmed to hold ${writer} (${newestState}); nothing is trimmed`,
    };
  }

  return { giveUp: false, code: null, detail: '' };
}

/**
 * Whether this node is shedding what it holds, and this app's turn has come.
 * The pacing half of the drain; says nothing about safety.
 *
 * @param {{name: string, instances: number}} app
 * @param {{holders: Array<{key: string, expireAt: Date}>, ownKey: string|null,
 *   pass: {timeMs: number, previousTimeMs: number}}} turn the app's holders by
 *   their signed announcements, this node's signing key, and the block times the
 *   pass and the one before it fell due on
 * @returns {{giveUp: boolean, code: string|null, detail: string}}
 */
function evacuationVerdict(app, { holders, ownKey, pass }) {
  if (!residentialNodeDosService.isEvacuating()) {
    return { giveUp: false, code: null, detail: '' };
  }
  const minInstances = app.instances || config.get('fluxapps.minimumInstances');
  const verdict = residentialNodeDosService.mayEvacuateApp(holders, ownKey, minInstances, pass);
  if (verdict.ok) {
    return {
      giveUp: true, code: verdict.code, detail: 'node is not fit to serve and is handing its apps back',
    };
  }
  return { giveUp: false, code: verdict.code, detail: verdict.reason };
}

/**
 * The holder the probe shows running a component, other than this node.
 * @param {Array<{ip: string}>} locations The app's holders.
 * @param {string} localSocketAddr
 * @param {object} ctx peerComponentState's context, less its label
 * @returns {Promise<string|null>}
 */
async function peerRunningComponent(locations, localSocketAddr, ctx) {
  // eslint-disable-next-line no-restricted-syntax
  for (const { ip } of locations) {
    if (!socketAddressesMatch(ip, localSocketAddr)) {
      // eslint-disable-next-line no-await-in-loop
      const state = await peerComponent.peerComponentState(ip, { ...ctx, label: 'holder', logPrefix: 'giveUp' });
      if (state === peerComponent.PeerComponent.RUNNING) return ip;
    }
  }
  return null;
}

/**
 * On a hand-back refused because no peer can be shown to hold an activeStandby
 * copy in full: whether the copy is holding deletes the node running the
 * component made and never delivered, and if so the copy hears its index again.
 * Asked by every refusal, a surplus trim's and an evacuation's alike.
 * @param {string} appName
 * @param {{code: string, component?: object}} safety the refusal
 * @param {Array<{ip: string}>} locations the app's holders
 * @param {string} localSocketAddr
 * @param {object} liveness this pass's peer folder liveness
 * @returns {Promise<boolean>} whether the folder restarted: the pass's one action
 */
async function repairIfStrandedOnRefusal(appName, safety, locations, localSocketAddr, liveness) {
  if (safety.code !== 'NO_SYNCED_PEER' || !safety.component?.activeStandby) return false;
  const { component } = safety;
  const primary = await peerRunningComponent(locations || [], localSocketAddr, {
    appIds: [component.identifier, component.folderId], folderIds: [component.folderId], identifier: component.identifier, appName, liveness,
  });
  const stranded = primary ? await strandedIndex.repairIfStranded(component.folderId, primary, localSocketAddr) : null;
  if (stranded) {
    fluxEventBus.publish('giveUp:strandedIndex', { appName, folderId: component.folderId, code: stranded.code });
  }
  return stranded?.code === strandedIndex.StrandedCode.REFETCHED;
}

// What one app's hand-back did: an action ends the pass, as the pass acts once.
const ACTED = Object.freeze({ acted: true, gaveUp: null });
const NOT_ACTED = Object.freeze({ acted: false });

/**
 * One pass: consider each installed app for hand-back, and act on at most one.
 *
 * At most one, because removing takes the app to N-1 and every other draining
 * holder then sees it short and waits while the spawner fills the gap. Two
 * departures in a pass would take a second copy off an app that is already
 * mid-replacement.
 *
 * Every node judges a pass at the block times it and the pass before it fell
 * due on, so the turn each holder computes is the same however late it runs.
 *
 * @param {object} deps
 * @param {{timeMs: number, previousTimeMs: number}} deps.pass the block times,
 *   epoch ms, of the block this pass fell due on and of the one before it
 * @param {number} deps.dueHeight the height this pass fell due on
 * @param {number} deps.period blocks between passes
 * @param {function} [deps.isElectedPrimary]
 * @param {function} [deps.runningLocally] injected for testing
 * @returns {Promise<{considered: number, gaveUp: string|null}>}
 */
async function runPass(deps) {
  const {
    pass,
    dueHeight,
    period,
    isElectedPrimary,
    runningLocally = isComponentRunningLocally,
  } = deps;

  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GIVEUP_BEFORE_PASS);

  const evacuating = residentialNodeDosService.isEvacuating();
  const names = await residentialNodeDosService.listInstalledApps() || [];
  // Once per app per pass.
  const placements = new Map();
  // eslint-disable-next-line no-restricted-syntax
  for (const appName of names) {
    // eslint-disable-next-line no-await-in-loop
    placements.set(appName, await placementOf(appName));
  }
  // A placement that could not be read says nothing has changed: only an answer
  // ends a leave, and an owned turn ends it for good.
  releaseStandDowns(new Set(names), (appName) => handBackReason(evacuating, placements.get(appName)) !== null
    || placements.get(appName).unread);
  const leaving = names.filter((appName) => handBackReason(evacuating, placements.get(appName)) !== null);
  // Every app this node is not leaving is judged too, so a reader can tell the
  // pass that declined from the pass that never ran.
  names.filter((appName) => !leaving.includes(appName)).forEach((appName) => {
    fluxEventBus.publish('giveUp:considered', {
      appName, giveUp: false, reason: GiveUpReason.NONE, code: null, detail: '',
    });
  });
  if (!leaving.length) return { considered: 0, gaveUp: null };

  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  if (!localSocketAddr) {
    log.warn('giveUp - local socket address unknown, holding this pass');
    return { considered: 0, gaveUp: null };
  }

  const currentTurn = residentialNodeDosService.turnOf(pass.timeMs);
  const previousTurn = residentialNodeDosService.turnOf(pass.previousTimeMs);
  const ownKey = await fluxNetworkHelper.getFluxNodePublicKey();

  // One peer view for the pass. A peer's liveness must not be carried into the
  // next one: held over, it reports a recovered holder as dead or a dead one as
  // serving, which is the judgement this path exists to make.
  const liveness = peerFolderLiveness.createPeerFolderLiveness();
  let considered = 0;
  for (const appName of leaving) {
    // eslint-disable-next-line no-await-in-loop
    const locations = await registryManager.appLocation(appName);
    // eslint-disable-next-line no-await-in-loop
    const installed = await appRecords.hostedInstances().byName(appName);
    if (!installed) continue;

    // eslint-disable-next-line no-await-in-loop
    const holders = await registryManager.signedHoldersOf(appName, pass.timeMs);
    const holderKeys = holders.map((holder) => holder.key);
    // What this node judged the turn on, so nodes judging one pass can be compared.
    fluxEventBus.publish('giveUp:turn', {
      appName,
      dueHeight,
      turn: currentTurn,
      previousTurn,
      owner: residentialNodeDosService.turnOwner(holderKeys, currentTurn),
      holders: holderKeys,
    });
    releaseOwnedTurnStandDowns(appName, holderKeys, ownKey, currentTurn);

    const app = { name: appName, instances: installed.spec.instances };
    const { reason, why } = handBackReason(evacuating, placements.get(appName));
    const decision = reason === GiveUpReason.EVACUATION
      ? { reason, ...evacuationVerdict(app, { holders, ownKey, pass }) }
      : { reason, ...handBackVerdict(app, why, { holders, ownKey, pass }) };
    considered += 1;
    // Emitted once per app per pass, whichever way it went, so a reader can tell
    // "the pass declined" from "the pass never ran" - which the logs cannot,
    // since a pass with nothing to give up says nothing at all.
    fluxEventBus.publish('giveUp:considered', {
      appName,
      giveUp: decision.giveUp,
      reason: decision.reason,
      code: decision.code,
      detail: decision.detail,
    });
    if (!decision.giveUp) {
      // No longer a candidate, so any streak ends here. Without this the count
      // is a lifetime total across intermittent candidacy, and the escalation
      // fires on an app that has been refused twelve times over a month rather
      // than one that is stuck.
      clearRefusals(appName);
      // eslint-disable-next-line no-continue
      continue;
    }

    // The hand-back is an operation on the app: from its first safety check to its
    // removal nothing else runs on the app, so the copy it proved is the copy it
    // removes, at the turn it decided on. Taken now or refused; a busy app is
    // asked again next pass.
    // eslint-disable-next-line no-loop-func
    const handBack = async (op) => {
      // The SAFETY half, asked separately and independently: both must agree.
      const { safety, attempted } = await removalSafety(appName, decision.reason, {
        isElectedPrimary, isComponentRunningLocally: runningLocally,
      });

      if (!safety.safe) {
        // Not a refusal to leave - an instruction to stop writing first. The
        // components are told to stand down and the app is asked again next pass,
        // by which time the election has given the role to a peer and the safety
        // check means something stronger.
        if (safety.code === 'STAND_DOWN_REQUIRED' && safety.standDown?.length) {
          for (const identifier of safety.standDown) {
            // Excluded from the election from here on, or the election hands the
            // role straight back. A stand-down renewed here starts its wait for an
            // owned turn again. Unmarked unless the component is confirmed stopped:
            // one this node still runs is one it must stay electable for, and the
            // next pass tries again.
            standingDown.set(identifier, { appName, turn: currentTurn });
            try {
              // The CONTROLLER, not docker: a container stopped behind the
              // controller's back is restarted by the next reconcile pass, which is
              // the standby coming up against the election's intent. Its stop may be
              // a graceful drain that ends after the pass, so the copy is watched
              // until it is down.
              await appReconciler.setControllerDesiredAndWait(identifier, 'stopped', 'standing down to hand the app back');
              const actual = await leavingCopy.untilStopped(identifier);
              if (!actual.reachable || actual.indeterminate || actual.running) {
                standingDown.delete(identifier);
                log.error(`giveUp - ${appName}: could not stand down ${identifier}: it is not confirmed stopped`);
              }
            } catch (error) {
              standingDown.delete(identifier);
              log.error(`giveUp - ${appName}: could not stand down ${identifier}: ${error.message}`);
            }
          }
          fluxEventBus.publish('giveUp:standDown', {
            appName, identifiers: safety.standDown, reason: decision.reason,
          });
          noteRefusal(appName, `standing down ${safety.standDown.join(', ')} before handing it back`);
        } else {
          noteRefusal(appName, `not handed back yet: ${safety.reason}`);
        }
        // An attempt stopped copies for this app: it is the one action of the pass.
        if (attempted) {
          leavingCopy.giveBack(attempted);
          return ACTED;
        }
        // A folder restart is the one action of this pass.
        if (await repairIfStrandedOnRefusal(appName, safety, locations, localSocketAddr, liveness)) return ACTED;
        return NOT_ACTED;
      }

      clearRefusals(appName);

      // The next holder to own a turn decides no sooner than two passes after the
      // one this decided on. A removal tells the network before it tears anything
      // down, and one started within a pass of its decision leaves a whole pass for
      // that to reach every holder first. Later, it is left to a later turn.
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.GIVEUP_BEFORE_REMOVAL, appName);
      const count = await daemonServiceUtils.executeCall('getBlockCount', [], { useCache: false });
      const tip = count?.status === 'success' ? count.data : null;
      if (tip === null || tip >= dueHeight + period) {
        log.warn(`giveUp - ${appName} not handed back: the chain is at ${tip ?? 'an unknown height'} and this pass decided on ${dueHeight}; a later turn asks again`);
        fluxEventBus.publish('giveUp:decisionStale', { appName, dueHeight, tip });
        if (attempted) leavingCopy.giveBack(attempted);
        return ACTED;
      }

      log.warn(`REMOVAL REASON: ${decision.reason} - ${appName} (${decision.detail}; ${safety.reason})`);
      let result;
      try {
        result = await appUninstaller.uninstallApplication(appName, { broadcastRemoval: true, wait: true, parent: op });
      } catch (error) {
        if (attempted) leavingCopy.giveBack(attempted);
        throw error;
      }
      if (result.status !== appUninstaller.UninstallStatus.REMOVED) {
        log.warn(`giveUp - ${appName} was not removed (${result.status}): ${result.reason ?? 'no reason given'}`);
        if (attempted) {
          leavingCopy.giveBack(attempted);
          return ACTED;
        }
        return NOT_ACTED;
      }
      if (attempted) leavingCopy.removed(attempted);
      // Paces the NEXT departure, and only an EVACUATION departure: the pacing is
      // the residential drain's, and a surplus trim is not part of it.
      if (decision.reason === GiveUpReason.EVACUATION) residentialNodeDosService.noteEvacuated(appName);
      return { acted: true, gaveUp: appName };
    };
    let handed;
    try {
      // eslint-disable-next-line no-await-in-loop
      handed = await operationRegistry.submit(appName, 'giveup', handBack, { owner: 'appGiveUp' });
    } catch (error) {
      if (!(error instanceof operationRegistry.OperationRefusedError)) throw error;
      log.info(`giveUp - ${appName} not handed back this pass: ${error.message}`);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (handed.acted) return { considered, gaveUp: handed.gaveUp };
  }

  return { considered, gaveUp: null };
}

/**
 * One give-up pass at a time. The block scanner starts a pass without awaiting
 * it, so the chain is never held by a pass waiting on a removal; a pass that
 * falls due while one is still running is skipped and says so.
 *
 * @param {object} deps runPass's, and the tip height the pass started at
 * @param {number} deps.height the tip block that started this pass
 * @returns {Promise<{considered: number, gaveUp: string|null, skipped?: true}>}
 */
async function checkAndGiveUpAnApp(deps) {
  const { height } = deps;
  if (passRunning) {
    log.info('giveUp - pass skipped: another give-up pass is running');
    fluxEventBus.publish('giveUp:passSkipped', { height });
    return { considered: 0, gaveUp: null, skipped: true };
  }
  passRunning = true;
  fluxEventBus.publish('giveUp:passStarted', { height });
  try {
    return await runPass(deps);
  } finally {
    passRunning = false;
    fluxEventBus.publish('giveUp:passEnded', { height });
  }
}

module.exports = {
  noteRefusal,
  clearRefusals,
  isStandingDown,
  forgetStandDowns,
  checkAndGiveUpAnApp, surplusVerdict, evacuationVerdict, writerComponents,
  isComponentRunningLocally, departingDevices, answeringSyncedPeer, copyHoldsNothing, removalSafety, GiveUpReason,
  repairIfStrandedOnRefusal,
};
