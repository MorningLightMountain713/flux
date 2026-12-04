'use strict';

const config = require('config');
const log = require('../lib/log');
const serviceHelper = require('./serviceHelper');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const nodeIdentityRepository = require('./appDatabase/nodeIdentityRepository');
const ownAddressRepository = require('./appDatabase/ownAddressRepository');
const nodeDosState = require('./nodeDosState');
const networkStateService = require('./networkStateService');
const fluxnodeAddressRecord = require('./fluxnodeAddressRecord');
const fluxCommunicationUtils = require('./fluxCommunicationUtils');
const geolocationService = require('./geolocationService');
const daemonStatus = require('./daemonService/daemonStatus');
const nodeConfirmationService = require('./nodeConfirmationService');
const fluxEventBus = require('./utils/fluxEventBus');
const spawnerControl = require('./utils/spawnerControl');
const publicPorts = require('./utils/publicPorts');
const ufw = require('./utils/ufw');
const { peerManager } = require('./utils/peerState');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const {
  normalizeSocketAddress, extractIp, extractPort, socketAddressesMatch, ipsMatch,
} = require('./utils/socketAddressUtils');
// App-lifecycle dependencies. This service sits above both the network
// primitives (fluxNetworkHelper) and app-lifecycle, so it requires the
// orchestrators directly at the top level.
const appUninstaller = require('./appLifecycle/appUninstaller');
const registryManager = require('./appDatabase/registryManager');
const appRecords = require('./appDatabase/appRecords');
const availabilitySourceTest = require('./utils/availabilitySourceTest');
const { blockWindowRule, holdEnded, inWindow } = require('./utils/blockWindowHolds');

// How far back the limit on IP changes counts, in blocks, and how many changes
// it allows in that time. Counted in blocks, the window is the chain's: neither
// a restart nor the node's clock moves it. 2400 blocks is 20 hours of 30 s
// blocks.
const IP_CHANGE_WINDOW_BLOCKS = 2400;
const IP_CHANGES_ALLOWED = 1;

const IP_CHANGES_MESSAGE = 'IP changes over the limit allowed, one in 20 hours';
const UPNP_BOOT_MESSAGE_PREFIX = 'UPnP is enabled for this node';

const { isCollisionMessage } = fluxNetworkHelper;
let maxNumberOfIpChanges = 0;

// Fired with the apps that survived an address change, after the node's public IP
// has moved, and the move's key. serviceManager wires it to
// appReconciler.requestRestartOf.
let onAddressChanged = null;

function setOnAddressChanged(callback) {
  onAddressChanged = callback;
}

// Fired with a move of this node's own address. serviceManager wires it to
// fluxCommunication.handleOwnAddressMove.
let onOwnAddressMoved = null;

function setOnOwnAddressMoved(callback) {
  onOwnAddressMoved = callback;
}

// Fired with an address the chain moved this node's collateral away from to
// this node's own, when this machine never held it. serviceManager wires it to
// fluxCommunication.tellAddressReleased.
let onFormerAddressReleased = null;

function setOnFormerAddressReleased(callback) {
  onFormerAddressReleased = callback;
}

// The installed apps the network lists at a socket address. serviceManager wires
// it to appQueryService.installedAppsListedAt.
let installedAppsListedAt = null;

function setInstalledAppsListedAt(callback) {
  installedAppsListedAt = callback;
}

/**
 * Whether this node ran apps at `socketAddress`: an app installed here is one the
 * network lists there. A configuration names an address, and a machine started on
 * a copy of another's names that machine's; only apps left there show this node
 * held it. `null` when that cannot be read.
 * @param {string} socketAddress
 * @returns {Promise<boolean|null>}
 */
async function ranAppsAt(socketAddress) {
  if (!installedAppsListedAt) return false;
  try {
    return (await installedAppsListedAt(socketAddress)).length > 0;
  } catch (error) {
    log.warn(`own address - whether this node ran apps at ${socketAddress} cannot be read: ${error.message}`);
    return null;
  }
}

/**
 * Removes every hosted app of a node whose IP changes went over the limit, each
 * removal told to the network: sent now when peers accept this node's messages,
 * kept and sent once they do otherwise.
 * @param {number} ipChanges How many IP changes the window holds.
 * @returns {Promise<void>}
 */
async function removeAppsOverIpChangeLimit(ipChanges) {
  let names = [];
  try {
    names = await appRecords.hostedInstances().names();
  } catch (error) {
    log.error(`ipChangesOverLimit - cannot list the hosted apps: ${error.message}`);
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const name of names) {
    log.warn(`REMOVAL REASON: Too many IP changes - ${name} being removed due to ${ipChanges} IP changes in 20 hours`);
    // eslint-disable-next-line no-await-in-loop
    await appUninstaller.uninstallApplication(name, { forceKill: true, broadcastRemoval: true }).catch((error) => log.error(error));
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.delay(500);
  }
}

function getMaxNumberOfIpChanges() {
  return maxNumberOfIpChanges;
}

// The IP change hold this node's own address record holds, `{ fromHeight }`, as
// last read or written: null when none stands.
let ipChangeHold = null;

/**
 * Holds this node out of service, a sticky DOS of its own owner, while its IP
 * change hold stands: until the chain is IP_CHANGE_WINDOW_BLOCKS past the height
 * it started at, and while no height is known, or none was when it started.
 * Releases that owner's DOS otherwise.
 * @returns {boolean} Whether the node is held.
 */
function applyIpChangeHold() {
  const height = daemonStatus.chainHeight();
  const fromHeight = ipChangeHold?.fromHeight ?? null;
  if (ipChangeHold && (!height || fromHeight === null || height - fromHeight < IP_CHANGE_WINDOW_BLOCKS)) {
    nodeDosState.setStickyDos(nodeDosState.StickyDosOwner.IP_CHANGES, IP_CHANGES_MESSAGE);
    return true;
  }
  nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.IP_CHANGES);
  return false;
}

/**
 * The IP change rule's state at a height: the changes inside the window and the
 * hold. Over the limit with no hold standing, a hold starts at the height of the
 * newest change; over the limit with one standing, a change after the hold's
 * start moves the start to it, so a node that keeps changing stays held. A hold
 * ends IP_CHANGE_WINDOW_BLOCKS after its start.
 * @param {{exists: boolean, heights: Array<number|null>, hold: object|null}} state
 * @param {number} height The chain's height; 0 when unknown.
 * @returns {object} The state at `height`.
 */
function judgeIpChanges(state, height) {
  if (!state.exists || !height) return state;
  const heights = inWindow(state.heights, height, IP_CHANGE_WINDOW_BLOCKS);
  maxNumberOfIpChanges = heights.length;
  const newest = Math.max(...heights);
  let { hold } = state;
  if (!hold && heights.length > IP_CHANGES_ALLOWED) {
    hold = { fromHeight: newest, blocks: IP_CHANGE_WINDOW_BLOCKS };
    log.error(IP_CHANGES_MESSAGE);
  } else if (hold && hold.fromHeight === null) {
    hold = { ...hold, fromHeight: height };
  } else if (hold && heights.length > IP_CHANGES_ALLOWED && newest > hold.fromHeight) {
    hold = { ...hold, fromHeight: newest };
  } else if (holdEnded(hold, height)) {
    hold = null;
  }
  return { ...state, heights, hold };
}

/**
 * The IP change rule's state as this node's own address record holds it: the
 * record keeps each change's height with the move that made it, so a change is
 * counted once however often the move is acted on.
 * @returns {Promise<object>}
 */
async function loadIpChanges() {
  const record = await ownAddressRepository.read();
  const stored = { heights: record?.ipChangeHeights, hold: record?.ipChangeHold };
  return {
    exists: Boolean(record),
    heights: stored.heights ?? [],
    hold: stored.hold ? { fromHeight: stored.hold.fromHeight ?? null, blocks: IP_CHANGE_WINDOW_BLOCKS } : null,
    stored,
  };
}

/**
 * Writes the rule's state to the own address record while the record still
 * holds what was read: a move writes its change to the same record.
 * @param {object} before The state read.
 * @param {object} after The state to store.
 * @returns {Promise<boolean>} False when the record changed since it was read.
 */
async function saveIpChanges(before, after) {
  if (!before.exists) return true;
  const hold = after.hold ? { fromHeight: after.hold.fromHeight } : null;
  if (JSON.stringify(before.heights) === JSON.stringify(after.heights)
    && JSON.stringify(before.stored.hold ?? null) === JSON.stringify(hold)) return true;
  return ownAddressRepository.updateIf(
    {
      ipChangeHeights: before.stored.heights === undefined ? { $exists: false } : before.stored.heights,
      ipChangeHold: before.stored.hold ?? null,
    },
    { ipChangeHeights: after.heights, ipChangeHold: hold },
  );
}

const ipChangeRule = blockWindowRule({
  load: loadIpChanges,
  save: saveIpChanges,
  judge: judgeIpChanges,
  apply: (state) => {
    ipChangeHold = state.hold ? { fromHeight: state.hold.fromHeight } : null;
    applyIpChangeHold();
  },
});

/**
 * Brings the IP change hold to what this node's own address record holds at
 * the daemon's height, and holds the node by it: the one place the hold this
 * node acts on is set or ended. Passes run one after another, so the record a
 * writer has just written is read by a pass that began after the write.
 * @returns {Promise<boolean>} Whether the node is held.
 */
async function enforceIpChangeHold() {
  await ipChangeRule.pass();
  return applyIpChangeHold();
}

// Stops the IP change hold's watch of the daemon's height, while it watches.
let stopIpChangeHoldWatch = null;

/**
 * Enforces the IP change hold this node's own address record holds, now and at
 * each height the daemon reports from here on. Watches once however often it
 * is called.
 * @returns {function(): void} Stops the watch.
 */
function startIpChangeHoldWatch() {
  if (!stopIpChangeHoldWatch) {
    stopIpChangeHoldWatch = ipChangeRule.watch((error) => log.error(`IP change hold - ${error.message}`));
  }
  return () => {
    if (stopIpChangeHoldWatch) stopIpChangeHoldWatch();
    stopIpChangeHoldWatch = null;
  };
}

/**
 * Adopts the address this node holds now in place of the one it held: the move is
 * recorded as this node's own address record, and the node brought to it by
 * reconcileOwnMove. With `announceMove` the move is also told to the network,
 * which carries the node's rows at the old address to the new one.
 * @param {string} previous The socket address the node held.
 * @param {string} current The socket address it holds now.
 * @param {object} [options]
 * @param {boolean} [options.announceMove] Whether the change is told as a move.
 * @returns {Promise<void>}
 */
async function adjustExternalIp(previous, current, { announceMove = true } = {}) {
  if (typeof previous !== 'string' || typeof current !== 'string') {
    log.warn(`Gathered address ${current} is not a valid format`);
    return;
  }
  const previousSocket = normalizeSocketAddress(previous);
  const currentSocket = normalizeSocketAddress(current);
  const ip = extractIp(currentSocket);
  // https://github.com/sindresorhus/ip-regex/blob/master/index.js#L8
  const v4 = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)){3}';
  const v4exact = new RegExp(`^${v4}$`);
  if (!v4exact.test(ip)) {
    log.warn(`Gathered IP ${ip} is not a valid format`);
    return;
  }
  if (socketAddressesMatch(previousSocket, currentSocket)) return;
  log.info(`New public Ip detected: ${currentSocket}, old Ip: ${previousSocket} , updating the FluxNode info on the network`);
  await recordOwnMove(previousSocket, currentSocket, announceMove);
  await reconcileOwnMove();
}

/**
 * Removes the installed apps that cannot follow this node to a new IP and returns
 * the rest: a static-IP app, and one another instance already holds at the new IP.
 * `complete` is false when an app could not be judged or removed, so the next pass
 * judges again. An app already removed is no longer installed, so a pass repeated
 * removes nothing twice.
 * @param {string} previousSocket This node's former socket address.
 * @param {string} currentSocket Its new socket address.
 * @returns {Promise<{staying: object[], complete: boolean}>}
 */
async function appsStayingThroughIpMove(previousSocket, currentSocket) {
  const staying = [];
  let complete = true;
  // Gone, or never there: either way not installed here now.
  const removed = async (appName) => {
    const outcome = await appUninstaller.uninstallApplication(appName, { forceKill: true, broadcastRemoval: true })
      .catch((error) => { log.error(error); return null; });
    return outcome?.status === appUninstaller.UninstallStatus.REMOVED || outcome?.status === appUninstaller.UninstallStatus.SKIPPED;
  };
  let apps;
  try {
    apps = (await appRecords.hostedInstances().apps()).map((record) => record.record);
  } catch (error) {
    log.error(`own address - the installed apps cannot be read: ${error.message}`);
    return { staying, complete: false };
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const app of apps) {
    // An app that requires a static IP cannot stay once the IP changes. Every
    // version's record answers this from its placement, which an encrypted spec
    // carries in the clear.
    if (app.placement.staticIp === true) {
      log.info(`Application ${app.name} requires static IP but node IP has changed, uninstalling app`);
      log.warn(`REMOVAL REASON: Static IP required - ${app.name} requires static IP but node IP changed from ${previousSocket} to ${currentSocket}`);
      // eslint-disable-next-line no-await-in-loop
      if (!await removed(app.name)) complete = false;
      // eslint-disable-next-line no-continue
      continue;
    }

    // eslint-disable-next-line no-await-in-loop
    const runningAppList = await registryManager.appLocation(app.name);
    // An instance at this IP means the ports are taken and this node cannot run the
    // app: one instance per IP is enforced by the host port mapping, so a UPnP
    // sibling on another port holds them just as surely as a node that owns the
    // address alone. That is why the address is compared at IP granularity.
    //
    // This node's OWN row is not that: it stores its own running-app row at the
    // address benchmark reports. Own-ness is the full socket address, which is what
    // separates it from the sibling that shares only the IP.
    const duplicateInstance = runningAppList.find((instance) => ipsMatch(instance.ip, currentSocket)
      && !socketAddressesMatch(instance.ip, currentSocket));
    if (duplicateInstance) {
      log.info(`Aplication: ${app.name}, was found on the network already running under the same ip, uninstalling app`);
      log.warn(`REMOVAL REASON: Duplicate IP detected - ${app.name} already running on network with IP ${extractIp(currentSocket)} (after IP change)`);
      // eslint-disable-next-line no-await-in-loop
      if (!await removed(app.name)) complete = false;
    } else {
      staying.push(app);
    }
  }
  return { staying, complete };
}

/**
 * Adopts `socketAddress` as this node's own without a move.
 * @param {string} socketAddress
 * @returns {Promise<void>}
 */
async function writeOwnAddressRecord(socketAddress) {
  fluxNetworkHelper.noteOwnAddress(socketAddress, null);
  await ownAddressRepository.adopt(socketAddress);
}

/**
 * Records this node's move from `previousSocket` to `currentSocket` as its own
 * address record, before anything acts on it: the one decision a move makes. A
 * move to an address the record already holds as a move is decided already, so a
 * second caller decides nothing, and the IP change is counted once however often
 * the move is acted on.
 * @param {string} previousSocket
 * @param {string} currentSocket
 * @param {boolean} announce Whether the move is told to the network.
 * @returns {Promise<void>}
 */
async function recordOwnMove(previousSocket, currentSocket, announce) {
  const record = await ownAddressRepository.read();
  if (record?.movedFrom && socketAddressesMatch(record.socketAddress, currentSocket)) return;
  const movedAt = Date.now();
  const ipChanged = !ipsMatch(previousSocket, currentSocket);
  const height = daemonStatus.chainHeight();
  const recorded = record?.ipChangeHeights ?? [];
  const ipChangeHeights = height ? inWindow(recorded, height, IP_CHANGE_WINDOW_BLOCKS) : [...recorded];
  // A change made while no height is known is taken as made at the first one known.
  if (ipChanged) ipChangeHeights.push(height || null);
  fluxNetworkHelper.noteOwnAddress(currentSocket, previousSocket);
  await ownAddressRepository.recordMove({
    socketAddress: currentSocket, movedFrom: previousSocket, movedAt, ipChanged, announce, ipChangeHeights,
  });
  if (announce) fluxNetworkHelper.setOwnMoveUnderway(true);
  if (!ipChanged) return;
  const heldBefore = ipChangeHold !== null;
  if (await enforceIpChangeHold() && !heldBefore) await removeAppsOverIpChangeLimit(maxNumberOfIpChanges);
}

/**
 * Whether the chain lists this node at its new address, and if not, asks for a
 * confirmation that lists it there, once per move: a refused one is asked for
 * again on the next pass.
 * @param {object} record This node's own address record.
 * @returns {Promise<boolean>} Whether the chain lists it there.
 */
async function confirmOwnAddress(record) {
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
  const listed = status?.status === 'success' ? status.data?.ip : null;
  if (listed && socketAddressesMatch(listed, record.socketAddress)) {
    await publicPorts.setConfirmedApiPort(extractPort(record.socketAddress));
    return true;
  }
  if (record.confirmationAcceptedAt === record.movedAt) return false;
  const { value, reason } = await daemonServiceFluxnodeRpcs.createConfirmationTransaction();
  if (value && value.status !== 'Fail to send') {
    log.info(`createConfirmationTransaction: ${JSON.stringify(value)}`);
    await ownAddressRepository.update({ confirmationAcceptedAt: record.movedAt });
  } else {
    log.warn(`own address - the confirmation of ${record.socketAddress} was refused, asked again on the next pass: ${JSON.stringify(reason ?? value)}`);
  }
  return false;
}

/**
 * Brings this node to the move its own address record holds, doing only what is
 * not yet so: its last known IP written, its address confirmed on chain, the apps
 * the move cannot keep removed and the rest restarted, the move recorded and told
 * to the network, its geolocation refreshed. Each step either reads what is so
 * before acting or is keyed to the move, so a pass repeated - on each change of
 * this node's address, each node list refresh, and boot - finishes a move a
 * failure or a restart left part done and does nothing twice.
 *
 * The chain is how the network durably learns the new address, and it needs no
 * peers: it is asked first, so nothing below can delay it. The move is settled once
 * the chain lists the new address and every app has been handled. Runs only on the
 * own-address queue.
 *
 * The spawner is stopped while the move has apps or a geolocation to handle,
 * between the move's passes as well as during them, and starts again once both
 * are handled: a decision taken meanwhile would be taken at the place the node
 * left.
 * @returns {Promise<void>}
 */
async function reconcileOwnMove() {
  const record = await ownAddressRepository.read();
  if (record?.socketAddress && (!record.movedFrom || record.settledAt === record.movedAt)) {
    await publicPorts.setConfirmedApiPort(extractPort(record.socketAddress));
  }
  if (!record?.movedFrom || !record.movedAt || record.settledAt === record.movedAt) {
    await spawnerControl.setMoveDue(false);
    return;
  }
  if (placementDue(record)) await spawnerControl.setMoveDue(true);
  try {
    await reconcileMoveSteps(record);
  } finally {
    // what the pass left: the spawner stays stopped until the move's apps and
    // geolocation are handled, which a later pass finishes
    await spawnerControl.setMoveDue(placementDue(await ownAddressRepository.read().catch(() => record)));
  }
}

/**
 * Whether a move still has apps or a geolocation to handle, which decide where
 * the node may take new apps.
 * @param {object|null} record This node's own address record.
 * @returns {boolean}
 */
function placementDue(record) {
  return Boolean(record?.movedFrom && record.movedAt && record.settledAt !== record.movedAt && record.ipChanged
    && (record.appsHandledAt !== record.movedAt || record.geolocatedAt !== record.movedAt));
}

/**
 * One pass over an unsettled move's steps.
 * @param {object} record This node's own address record.
 * @returns {Promise<void>}
 */
async function reconcileMoveSteps(record) {
  const {
    socketAddress: to, movedFrom: from, movedAt, ipChanged, announce,
  } = record;
  if (announce && record.announcedAt !== movedAt) fluxNetworkHelper.setOwnMoveUnderway(true);
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.OWN_ADDRESS_BEFORE_RECONCILE, to);
  const ip = extractIp(to);
  if (ipChanged && ip !== await nodeIdentityRepository.getLastKnownIp()) {
    log.info(`Adjusting External IP to ${ip}`);
    await nodeIdentityRepository.setLastKnownIp(ip);
  }
  const confirmed = await confirmOwnAddress(record);
  const appsDue = ipChanged && record.appsHandledAt !== movedAt;
  // Before the move is recorded: until then this node's own rows are at the old
  // address, which is what keeps them from reading as another instance at the new
  // one.
  const apps = appsDue ? await appsStayingThroughIpMove(from, to) : null;
  // The seam records and tells a move once whatever this node's record says, so a
  // pass that told it and stopped before writing announcedAt repeats nothing.
  if (announce && onOwnAddressMoved && record.announcedAt !== movedAt) {
    await onOwnAddressMoved(from, to, movedAt);
    await ownAddressRepository.update({ announcedAt: movedAt });
  }
  fluxNetworkHelper.setOwnMoveUnderway(false);
  let appsHandled = !appsDue;
  if (appsDue) {
    let restarted = true;
    if (apps.staying.length && onAddressChanged) {
      const asked = await onAddressChanged(apps.staying, `node ip changed to ${ip}`, `ownMove:${movedAt}`);
      restarted = Boolean(asked) && asked.asked === asked.components;
    }
    appsHandled = apps.complete && restarted;
    if (appsHandled) await ownAddressRepository.update({ appsHandledAt: movedAt });
    else log.warn(`own address - not every app was handled for the move to ${to}; the next pass handles the rest`);
  }
  let geolocated = !ipChanged || record.geolocatedAt === movedAt;
  if (!geolocated) {
    await geolocationService.setNodeGeolocation();
    // The lookup reports no failure of its own: the node is located once what it
    // holds is for this address. Until then the spawner waits, and the next pass
    // asks again.
    const located = await geolocationService.getNodeGeolocation().catch(() => null);
    geolocated = located?.ip === ip;
    if (geolocated) await ownAddressRepository.update({ geolocatedAt: movedAt });
    else log.warn(`own address - the geolocation of ${ip} is not known yet; the next pass asks again`);
  }
  // Settled only once its apps are handled and it is located: a settled move is
  // not reconciled again.
  if (confirmed && appsHandled && geolocated) await ownAddressRepository.update({ settledAt: movedAt });
}

// Work on this node's own address, one piece at a time in the order it came.
let ownAddressWork = Promise.resolve();
function serialiseOwnAddressWork(work) {
  const run = ownAddressWork.then(work).catch((error) => log.error(`own address - ${error.message}`));
  ownAddressWork = run;
  return run;
}

/**
 * The address this node held before `reported`, for a node that has adopted no
 * address yet: its last known IP when `reported` is on another IP, at the port the
 * network lists this node's collateral at on that IP or else the reported port;
 * `reported` itself otherwise.
 * @param {string} reported
 * @returns {Promise<string>}
 */
async function configuredFormerAddress(reported) {
  const knownIp = await nodeIdentityRepository.getLastKnownIp();
  if (!knownIp || ipsMatch(knownIp, reported)) return reported;
  const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus().catch(() => null);
  const listed = status?.status === 'success' ? status.data?.ip : null;
  if (listed && ipsMatch(listed, knownIp)) return normalizeSocketAddress(listed);
  return normalizeSocketAddress(`${knownIp}:${extractPort(reported)}`);
}

/**
 * Whether a Flux node answers at `socketAddress`.
 * @param {string} socketAddress
 * @returns {Promise<boolean>}
 */
async function fluxAnswersAt(socketAddress) {
  let answered = true;
  await serviceHelper.axiosGet(`http://${extractIp(socketAddress)}:${extractPort(socketAddress)}/flux/version`, { timeout: 5000 })
    .catch(() => { answered = false; });
  return answered;
}

// How long a node that does not answer is given to come back before it is judged
// gone: a restart.
const ANSWER_GRACE_MS = 60 * 1000;

/**
 * Whether a Flux node answers at `socketAddress`, now or once the grace a
 * restarting node is given has passed.
 * @param {string} socketAddress
 * @returns {Promise<boolean>}
 */
async function fluxStillAnswersAt(socketAddress) {
  if (await fluxAnswersAt(socketAddress)) return true;
  await serviceHelper.delay(ANSWER_GRACE_MS);
  return fluxAnswersAt(socketAddress);
}

// How many peers must find nothing at an address before this node judges the node
// there gone, and how many it draws to find them.
const PEERS_FINDING_NOTHING = 2;
const PEER_DRAWS = 5;

// What peers find at an address.
const PeerFinding = Object.freeze({
  NOTHING: 'nothing',
  REACHED: 'reached',
  UNKNOWN: 'unknown',
});

/**
 * What peers find at `socketAddress`: this node's own view of one address can fail
 * where the network's does not. Asks distinct random peers, as the availability
 * check does. REACHED as soon as one reaches a Flux node there; NOTHING once
 * PEERS_FINDING_NOTHING have answered that nothing is available there; UNKNOWN when
 * too few answer to say.
 * @param {string} socketAddress
 * @returns {Promise<string>} One of PeerFinding.
 */
async function peersFindAt(socketAddress) {
  const asked = [socketAddress];
  let foundNothing = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (let draw = 0; draw < PEER_DRAWS && foundNothing < PEERS_FINDING_NOTHING; draw += 1) {
    // eslint-disable-next-line no-await-in-loop
    const peer = await networkStateService.getRandomExternalObserver(fluxNetworkHelper.getCachedLocalSocketAddress(), { exclude: asked });
    if (!peer) break;
    asked.push(peer);
    const url = `http://${extractIp(peer)}:${extractPort(peer)}/flux/checkfluxavailability?ip=${extractIp(socketAddress)}&port=${extractPort(socketAddress)}`;
    // eslint-disable-next-line no-await-in-loop
    const answer = await serviceHelper.axiosGet(url, { timeout: 15_000 }).catch(() => null);
    const status = answer?.data?.status;
    if (status === 'success') {
      log.info(`${peer} reaches a Flux node at ${socketAddress}`);
      return PeerFinding.REACHED;
    }
    // A peer that does not list the address has not looked there.
    if (status === 'error' && !fluxNetworkHelper.isNotListedAnswer(answer.data)) foundNothing += 1;
  }
  if (foundNothing >= PEERS_FINDING_NOTHING) return PeerFinding.NOTHING;
  log.info(`too few peers answered whether a Flux node is at ${socketAddress} to say`);
  return PeerFinding.UNKNOWN;
}

/**
 * Whether the Flux node at `socketAddress` is gone: nothing answers this node
 * there, now or once a restart's grace has passed, and peers find nothing there
 * either.
 * @param {string} socketAddress
 * @returns {Promise<boolean>}
 */
async function fluxGoneFrom(socketAddress) {
  if (await fluxStillAnswersAt(socketAddress)) return false;
  return await peersFindAt(socketAddress) === PeerFinding.NOTHING;
}

/**
 * Adopts `current` in place of `previous`, the configured address, which this node
 * has no record of leaving. Told to the network as a move only when this node ran
 * apps there. While that cannot be read nothing is adopted: the collision check
 * that calls this finds the same listing on its next pass and asks again.
 * @param {string} previous
 * @param {string} current
 * @returns {Promise<void>}
 */
function leaveConfiguredAddress(previous, current) {
  return serialiseOwnAddressWork(async () => {
    const from = normalizeSocketAddress(previous);
    const ran = await ranAppsAt(from);
    if (ran === null) return;
    await adjustExternalIp(from, current, { announceMove: ran });
  });
}

// How long an adoption deferred on an unreadable database waits before this node's
// address is acted on again; the retry pending, while one is.
const OWN_ADDRESS_RETRY_MS = 60 * 1000;
let ownAddressRetry = null;

/**
 * Acts on an address reported as this node's own. One that differs from the address
 * the node last adopted is a move, whichever way it came and whether or not the
 * chain has already listed the node there. A node that has adopted none compares
 * it with its last known address, which a machine started on a copy of another's
 * data shares with that machine: until the Flux node there is gone (fluxGoneFrom) it
 * adopts the reported address and the collision check judges it; once it is, it
 * adopts the reported address in place of the former one, told as a move only when
 * it ran apps there. While that cannot be read it adopts nothing, and acts on the
 * address it knows again after OWN_ADDRESS_RETRY_MS.
 * @param {string} current The reported socket address.
 * @returns {Promise<void>}
 */
function handleOwnAddress(current) {
  return serialiseOwnAddressWork(async () => {
    const reported = normalizeSocketAddress(current);
    if (!reported) return;
    const record = await ownAddressRepository.read();
    if (record) fluxNetworkHelper.noteOwnAddress(record.socketAddress, record.movedFrom);
    const previous = record ? record.socketAddress : await configuredFormerAddress(reported);
    if (!socketAddressesMatch(previous, reported)) {
      if (!record && !await fluxGoneFrom(previous)) {
        log.warn(`own address - a Flux node is at ${previous}, the configured address, so ${reported} is not a move from it`);
        await writeOwnAddressRecord(reported);
        return;
      }
      const announceMove = record ? true : await ranAppsAt(previous);
      if (announceMove === null) {
        ownAddressRetry ??= setTimeout(() => {
          ownAddressRetry = null;
          handleOwnAddress(fluxNetworkHelper.getKnownLocalSocketAddress() || reported);
        }, OWN_ADDRESS_RETRY_MS);
        return;
      }
      await adjustExternalIp(previous, reported, { announceMove });
    } else if (!record) {
      await writeOwnAddressRecord(reported);
    } else {
      await reconcileOwnMove();
    }
  });
}

/**
 * Brings this node to the move its own address record holds, on the own-address
 * queue.
 * @returns {Promise<void>}
 */
function requestOwnMoveReconcile() {
  return serialiseOwnAddressWork(reconcileOwnMove);
}

/**
 * The ports behind one API port: the UI's, the API's, HTTPS and syncthing's.
 * @param {number} apiPort
 * @returns {number[]}
 */
function portsOfApiPort(apiPort) {
  return [apiPort - 1, apiPort, apiPort + 1, apiPort + 2];
}

/**
 * What a change of the proxy's ports does to the firewall.
 * @param {{apiPort: number, alsoServing: number[]}} ports
 * @param {{apiPort: number, alsoServing: number[]}|null} previous
 * @returns {{open: number[], close: number[]}}
 */
function firewallChanges({ apiPort, alsoServing }, previous) {
  const served = [apiPort, ...alsoServing].flatMap(portsOfApiPort);
  const before = previous ? [previous.apiPort, ...previous.alsoServing].flatMap(portsOfApiPort) : [];
  return {
    open: served.filter((port) => !before.includes(port)),
    close: before.filter((port) => !served.includes(port)),
  };
}

/**
 * Follows the ports the proxy serves. Each one served is open in the firewall, a
 * port kept through a move included, and a port no longer served is closed. A new
 * API port drops the peers this node dialled, so they meet it at the new port, and
 * takes the new address, which runs the own-address move.
 * @param {{apiPort: number, alsoServing: number[]}} ports
 * @param {{apiPort: number, alsoServing: number[]}|null} previous - the ports
 *   before this change, null at the first
 * @returns {Promise<void>}
 */
async function followPublicPorts({ apiPort, alsoServing }, previous) {
  if (await ufw.isFirewallActive()) {
    const { open, close } = firewallChanges({ apiPort, alsoServing }, previous);
    await Promise.all(open.map((port) => fluxNetworkHelper.allowPort(port)));
    await Promise.all(close.map((port) => fluxNetworkHelper.deleteAllowPortRule(port)));
  }
  if (apiPort === previous?.apiPort) return;
  log.info(`own address - the proxy now serves the API on ${apiPort}`);
  peerManager.dropOutboundConnections();
  const known = fluxNetworkHelper.getKnownLocalSocketAddress();
  if (known) fluxNetworkHelper.setLocalSocketAddress(`${extractIp(known)}:${apiPort}`);
}

// The listener watching this node's own address, while one is, and the node list
// listener that finishes a move.
let ownAddressListener = null;
let stopListUpdates = null;

/**
 * Acts on every change of this node's own address from here on, and on the one it
 * already knows, reconciles a move on each node list refresh, and follows the
 * proxy's ports. Watches once
 * however often it is called: a boot that is run again does not add a second
 * watcher.
 * @returns {function(): void} Stops the watch.
 */
function startOwnAddressWatch() {
  if (!ownAddressListener) {
    ownAddressListener = (address) => { handleOwnAddress(address); };
    fluxNetworkHelper.onLocalSocketAddressChange(ownAddressListener);
    stopListUpdates = networkStateService.onUpdated(requestOwnMoveReconcile);
    publicPorts.onChange(followPublicPorts);
    const known = fluxNetworkHelper.getKnownLocalSocketAddress();
    if (known) handleOwnAddress(known);
  }
  return () => {
    if (ownAddressListener) fluxNetworkHelper.offLocalSocketAddressChange(ownAddressListener);
    publicPorts.offChange(followPublicPorts);
    ownAddressListener = null;
    if (stopListUpdates) stopListUpdates();
    stopListUpdates = null;
    clearTimeout(ownAddressRetry);
    ownAddressRetry = null;
  };
}

// Observers a pass may find silent before a silent one counts against this node.
// An observer that does not answer says nothing about whether it can reach us:
// it may be down itself, so the pass does not ask it again. Silence from several
// distinct observers is this node's own network failing, and from the next one
// on it counts.
const SILENT_OBSERVERS_UNCOUNTED = 2;

/**
 * To check user's FluxNode availability.
 * @param {number} retryNumber Number of retries.
 * @param {string[]} silent The observers this pass asked that did not answer, none
 *   of which it asks again.
 * @returns {Promise<boolean>} Return value is only for testing
 */
async function checkMyFluxAvailability(retryNumber = 0, silent = []) {
  if (nodeDosState.isStickyDosHeldBy(nodeDosState.StickyDosOwner.IP_CHANGES)) return false;

  const localSocketAddress = fluxNetworkHelper.getCachedLocalSocketAddress();
  if (localSocketAddress === null) return false;

  const fluxBenchVersionAllowed = await fluxNetworkHelper.checkFluxbenchVersionAllowed();
  if (!fluxBenchVersionAllowed) {
    return false;
  }

  // An external observer. This asks a peer whether it can reach US, and a Flux
  // node sharing our public address cannot answer: reaching us means leaving the
  // router and being sent straight back in, which most consumer routers do not
  // do. Asking one produced a false "unreachable" and two points of dosState,
  // on exactly the shared-address topology this release is about.
  const randomSocketAddress = await networkStateService.getRandomExternalObserver(
    fluxNetworkHelper.getCachedLocalSocketAddress(),
    { exclude: silent },
  );

  // Nobody outside this address left to ask, so nothing more is learned and
  // nothing is concluded - dosState is deliberately untouched here, unlike every
  // failure path below it. The next cycle asks again.
  if (!randomSocketAddress) {
    log.warn('checkMyFluxAvailability - no Flux node outside this address could be asked; skipping this pass');
    return false;
  }

  const remoteIp = extractIp(randomSocketAddress);
  const remotePort = extractPort(randomSocketAddress);

  const axiosConfig = {
    timeout: 7000,
  };

  const localIp = extractIp(fluxNetworkHelper.getCachedLocalSocketAddress());
  const localApiPort = extractPort(fluxNetworkHelper.getCachedLocalSocketAddress());

  // The observer calls this node with the nonce, so the address its call arrives
  // from can be checked against the observer's own (availabilitySourceTest).
  const nonce = availabilitySourceTest.open(remoteIp);
  const url = `http://${remoteIp}:${remotePort}/flux/`
    + `checkfluxavailability?ip=${localIp}&port=${localApiPort}&nonce=${nonce}`;

  const resMyAvailability = await serviceHelper.axiosGet(url, axiosConfig).catch(
    (error) => {
      log.error(`checkMyFluxAvailability - ${remoteIp}:${remotePort}`
        + ` is not reachable. ${error.message}`);

      return null;
    },
  );
  const source = availabilitySourceTest.close(nonce);

  // The observer does not list this address yet - typically a move it has not seen
  // confirmed - so it has not looked: nothing is concluded from it, dosState is
  // untouched, and the next observer is asked.
  if (resMyAvailability && fluxNetworkHelper.isNotListedAnswer(resMyAvailability.data)) {
    log.info(`checkMyFluxAvailability - ${remoteIp}:${remotePort} does not list ${localIp}:${localApiPort} yet; asking another`);
    if (retryNumber <= 6) return checkMyFluxAvailability(retryNumber + 1, silent);
    return false;
  }

  // A failed check asks another observer at once, up to seven times, and each
  // failure that counts adds 2 to dosState. The re-check a failure schedules
  // clears it.
  if (!resMyAvailability) {
    const silentObservers = [...silent, randomSocketAddress];
    if (silentObservers.length <= SILENT_OBSERVERS_UNCOUNTED) {
      if (retryNumber <= 6) return checkMyFluxAvailability(retryNumber + 1, silentObservers);
      return false;
    }
    nodeDosState.countUnreachable(2);
    if (nodeDosState.effectiveDosState() > 10) {
      nodeDosState.holdAvailabilityDos(nodeDosState.UNREACHABLE_MESSAGE);
      log.error(nodeDosState.getRawDosMessage());
      return false;
    }
    if (retryNumber <= 6) return checkMyFluxAvailability(retryNumber + 1, silentObservers);
    return false;
  }
  if (resMyAvailability.data.status === 'error' || resMyAvailability.data.data.message.includes('not')) {
    log.error(`My Flux unavailability detected from: ${remoteIp}:${remotePort}`);
    // Asked Flux cannot reach me lets check if ip changed
    if (retryNumber === 4 || nodeDosState.effectiveDosState() > 10) {
      log.info('Getting publicIp from fluxd or FluxBench');
      const publicIp = await fluxNetworkHelper.getPublicIp();
      if (publicIp.status === 'warning') {
        log.info(`No public IP to compare: ${publicIp.data.message}`);
      } else if (publicIp.status === 'success') {
        log.info(`Public IP reported: ${publicIp.data}`);
        const benchMyIP = publicIp.data.length > 5 ? publicIp.data : null;
        if (benchMyIP && extractIp(benchMyIP) !== localIp) {
          log.info('New IP found... updating network');
          nodeDosState.releaseUnreachable();
          // Read afresh: a new address is a change of this node's own address, which
          // its one handler acts on.
          await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
          return true;
        } if (benchMyIP && extractIp(benchMyIP) === localIp) {
          log.info('Public IP reported is the one already in use');
        } else {
          log.info('FluxBench reported a invalid IP');
          nodeDosState.holdAvailabilityDos(nodeDosState.BENCH_PUBLIC_IP_MESSAGE, { replace: true });
          nodeDosState.countUnreachable(15);
          log.error('FluxBench wasnt able to detect flux node public ip');
        }
      } else {
        log.info('FluxBench reported returned error on getpublicipcall');
        nodeDosState.holdAvailabilityDos(nodeDosState.BENCH_PUBLIC_IP_MESSAGE, { replace: true });
        nodeDosState.countUnreachable(15);
        log.error(nodeDosState.getRawDosMessage());
        return false;
      }
    }
    nodeDosState.countUnreachable(2);
    if (nodeDosState.effectiveDosState() > 10) {
      nodeDosState.holdAvailabilityDos(nodeDosState.UNAVAILABLE_MESSAGE);
      log.error(nodeDosState.getRawDosMessage());
      return false;
    }
    if (retryNumber <= 6) return checkMyFluxAvailability(retryNumber + 1, silent);
    return false;
  }
  // Reached, but from an address that is not the observer's: something rewrites
  // the sources of this node's inbound connections, or the observer's egress is
  // not its listed address. Counted as a failed ask, so only several observers
  // agreeing hold the node.
  if (source.verdict === 'mismatch') {
    log.error(`checkMyFluxAvailability - ${remoteIp}:${remotePort} reached this node from ${source.seenFrom}`);
    nodeDosState.countUnreachable(2);
    if (nodeDosState.effectiveDosState() > 10) {
      nodeDosState.holdAvailabilityDos(nodeDosState.SOURCE_NAT_MESSAGE);
      log.error(nodeDosState.getRawDosMessage());
      return false;
    }
    if (retryNumber <= 6) return checkMyFluxAvailability(retryNumber + 1, silent);
    return false;
  }
  const measuredUptime = fluxNetworkHelper.fluxUptime();
  if (measuredUptime > config.get('fluxapps.minUpTime')) { // node has been running for 30 minutes. Upon starting a node, there can be dos that needs resetting
    const found = await fluxCommunicationUtils.getFluxnodeFromFluxList(fluxNetworkHelper.getCachedLocalSocketAddress());
    const nodeCount = await fluxCommunicationUtils.getNodeCount();

    if (nodeCount > config.get('fluxapps.minIncoming') + config.get('fluxapps.minOutgoing') && found) { // our node MUST be in confirmed list in order to have some peers
      // check sufficient connections
      const communication = fluxNetworkHelper.isCommunicationEstablished();
      if (!communication.established) {
        // Reachable: what this check counted against reaching it no longer holds.
        // The count for too few peers goes on, and depends on other nodes being able
        // to connect to this one.
        nodeDosState.releaseUnreachable();
        nodeDosState.countPeerShortfall(config.get('fluxapps.peerShortfallDosPerMinute'));
        if (nodeDosState.effectiveDosState() > 10) {
          nodeDosState.holdAvailabilityDos(communication.reason);
          log.error(nodeDosState.getRawDosMessage());
          return false;
        }
        return true; // availability ok
      }
    }
  }
  nodeDosState.releaseUnreachable();
  nodeDosState.releaseShortfall();
  // Reached over its api port: the router maps it.
  nodeDosState.releaseDosOwnedBy((message) => message.startsWith(UPNP_BOOT_MESSAGE_PREFIX));
  return true;
}

/**
 * A peer connected: once this node has the connections it needs, what the
 * availability check counted for too few of them ends now rather than at its next
 * pass.
 * @returns {void}
 */
function onPeerConnected() {
  if (!nodeDosState.peerShortfallStands()) return;
  if (!fluxNetworkHelper.isCommunicationEstablished().established) return;
  nodeDosState.releaseShortfall();
}

/**
 * To check deterministic node collisions (i.e. if multiple FluxNode instances detected).
 * @returns {void} Return statement is only used here to interrupt the function and nothing is returned.
 */
async function checkDeterministicNodesCollisions() {
  try {
    // After the work on this node's own address already asked for: a move it is
    // recording is its own, not a collision.
    await ownAddressWork;
    // get my external ip address
    // get node list with filter on this ip address
    // if it returns more than 1 object, shut down.
    // another precatuion might be comparing node list on multiple nodes. evaulate in the future
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (localSocketAddr) {
      const syncStatus = daemonStatus.daemonSyncState();
      if (!syncStatus.synced) return;
      // An unknown list reads as an empty one to every accessor below, which would
      // find no collision anywhere.
      if (!networkStateService.isReady()) return;
      // Both halves of this check — the node list and our own status — come from the
      // daemon. Without a current answer it would only re-derive the conclusion it
      // reached last time, so there is nothing to gain by running it.
      if (!nodeConfirmationService.isDaemonReachable()) {
        return;
      }
      const nodeList = await fluxCommunicationUtils.deterministicFluxList();
      const result = nodeList.filter((node) => socketAddressesMatch(node.ip, localSocketAddr));
      const nodeStatus = nodeConfirmationService.getNodeStatus();
      if (nodeStatus) { // different scenario is caught elsewhere
        const myCollateral = nodeStatus.collateral;
        const myNode = result.find((node) => node.collateral === myCollateral);
        const nodeCollateralDifferentIp = nodeList.find((node) => node.collateral === myCollateral && !socketAddressesMatch(node.ip, localSocketAddr));
        if (result.length > 1) {
          log.warn('Multiple Flux Node instances detected');
          if (myNode) {
            const myBlockHeight = myNode.readded_confirmed_height || myNode.confirmed_height; // todo we may want to introduce new readded heights and readded confirmations
            const filterEarlierSame = result.filter((node) => (node.readded_confirmed_height || node.confirmed_height) <= myBlockHeight);
            // keep running only older collaterals
            if (filterEarlierSame.length >= 1) {
              log.error(`Flux earlier collision detection on ip:${localSocketAddr}`);
              nodeDosState.setDosStateValue(100);
              nodeDosState.setDosMessage(`Flux earlier collision detection on ip:${localSocketAddr}`);
              return;
            }
          }
          // prevent new activation
        } else if (result.length === 1) {
          if (!myNode) {
            log.error('Flux collision detection. Another ip:port is confirmed on flux network with the same collateral transaction information.');
            nodeDosState.setDosStateValue(100);
            nodeDosState.setDosMessage('Flux collision detection. Another ip:port is confirmed on flux network with the same collateral transaction information.');
            return;
          }
        }
        // A listing at the address this node recorded moving from is its own move,
        // waiting for its confirmation: nothing to judge.
        const ownRecord = nodeCollateralDifferentIp ? await ownAddressRepository.read() : null;
        const movedFromHere = Boolean(ownRecord?.movedFrom) && socketAddressesMatch(ownRecord.movedFrom, nodeCollateralDifferentIp?.ip);
        // Listed nowhere it should not be: whatever this check said no longer holds.
        if (!nodeCollateralDifferentIp || movedFromHere) {
          nodeDosState.releaseDosOwnedBy(isCollisionMessage);
          unansweredCollateral = null;
        }
        if (nodeStatus.status === 'CONFIRMED' && myNode && !nodeCollateralDifferentIp) {
          await releaseFormerAddress(myNode, localSocketAddr);
        }
        if (nodeStatus.status === 'CONFIRMED' && nodeCollateralDifferentIp && !movedFromHere) {
          const otherAddress = normalizeSocketAddress(nodeCollateralDifferentIp.ip);
          const askingIP = extractIp(otherAddress);
          const askingIpPort = extractPort(otherAddress);
          log.info(`Detected same collateral on different IP: ${askingIP}:${askingIpPort}. Checking if other node is reachable...`);

          if (await fluxAnswersAt(otherAddress)) {
            // Other node is reachable and confirmed - this is a collision
            unansweredCollateral = null;
            log.error(`Flux collision detection. Node at ${askingIP}:${askingIpPort} is confirmed and reachable on flux network with the same collateral transaction information.`);
            nodeDosState.setDosStateValue(100);
            nodeDosState.setDosMessage(`Flux collision detection. Node at ${askingIP}:${askingIpPort} is confirmed and reachable on flux network with the same collateral transaction information.`);
            return;
          }

          // A node that does not answer is given ANSWER_GRACE_MS to come back - a
          // restart - and judged by a later pass that finds the list showing the
          // collateral at the same address, still unanswered.
          const now = Date.now();
          if (unansweredCollateral?.address !== otherAddress) {
            unansweredCollateral = { address: otherAddress, since: now };
            log.info(`Other node at ${askingIP}:${askingIpPort} appears unreachable. Judged once it has stayed so for ${ANSWER_GRACE_MS / 1000} seconds`);
            return;
          }
          if (now - unansweredCollateral.since < ANSWER_GRACE_MS) return;

          const peersFind = await peersFindAt(otherAddress);
          const gone = peersFind === PeerFinding.NOTHING;
          fluxEventBus.publish('collision:judged', {
            address: otherAddress, answersHere: false, peersFind, gone,
          });
          // The collateral listed at the IP this node last knew as its own, and nothing
          // answering there: not another machine, but this node, which has moved and
          // has no record of where it was. Handled as the move it is, recorded and told
          // to the network before the new address is confirmed.
          if (gone && askingIP === await nodeIdentityRepository.getLastKnownIp()) {
            log.info(`Our collateral is listed at ${otherAddress}, this node's own former address - handling the move to ${localSocketAddr}`);
            await leaveConfiguredAddress(otherAddress, localSocketAddr);
          } else if (gone) {
            // Other node is confirmed offline after grace period - take over the collateral.
            // A confirmation not yet mined is asked for again only once the grace has
            // run again.
            unansweredCollateral = { address: otherAddress, since: now };
            log.info(`Other node at ${askingIP}:${askingIpPort} confirmed offline. Creating confirmation transaction to take over collateral...`);
            const daemonResult = await daemonServiceFluxnodeRpcs.createConfirmationTransaction();
            log.info(`node was confirmed on a different machine ip - createConfirmationTransaction: ${JSON.stringify(daemonResult)}`);
            nodeDosState.releaseDosOwnedBy(isCollisionMessage);
          } else if (peersFind === PeerFinding.UNKNOWN) {
            log.info(`Whether the node at ${askingIP}:${askingIpPort} is gone cannot be said yet; the next pass asks again`);
          } else {
            // Reached by peers: the other node is there, so this is a collision.
            unansweredCollateral = null;
            log.error(`Flux collision detection. Node at ${askingIP}:${askingIpPort} is confirmed and reachable on flux network with the same collateral transaction information.`);
            nodeDosState.setDosStateValue(100);
            nodeDosState.setDosMessage(`Flux collision detection. Node at ${askingIP}:${askingIpPort} is confirmed and reachable on flux network with the same collateral transaction information.`);
          }
        }
      }
    }
  } catch (error) {
    log.error(error);
  }
}

// The chain moves this node's collateral recorded as released, by
// `<from>><to>@<height>`: each is told once per process.
const formerAddressesReleased = new Set();

/**
 * Tells the network that this node holds nothing from the address the chain
 * moved its collateral here from, when this machine never held that address:
 * it has no move of its own from there and has never known that IP as its own.
 * A machine started afresh on a collateral, or a copy of one confirmed at a new
 * address, holds none of the apps announced at the old one, and while it runs
 * none it announces nothing that could say so. A node that moved there itself
 * tells its move instead.
 * @param {{txhash: string, outidx: string|number}} listed This node's list entry.
 * @param {string} localSocketAddr This node's socket address.
 * @returns {Promise<void>}
 */
async function releaseFormerAddress(listed, localSocketAddr) {
  if (!onFormerAddressReleased) return;
  let arrival;
  try {
    arrival = await fluxnodeAddressRecord.arrivedFrom(fluxnodeAddressRecord.collateralOf(listed.txhash, listed.outidx));
  } catch (error) {
    log.warn(`releaseFormerAddress - the fluxnode address record cannot be read, the next pass asks again: ${error.message}`);
    return;
  }
  if (!arrival || !socketAddressesMatch(arrival.to, localSocketAddr)) return;
  const key = `${arrival.from}>${arrival.to}@${arrival.height}`;
  if (formerAddressesReleased.has(key)) return;
  const ownRecord = await ownAddressRepository.read();
  const heldThere = (Boolean(ownRecord?.movedFrom) && socketAddressesMatch(ownRecord.movedFrom, arrival.from))
    || extractIp(arrival.from) === await nodeIdentityRepository.getLastKnownIp();
  if (heldThere) return;
  if (await onFormerAddressReleased(arrival.from, localSocketAddr)) formerAddressesReleased.add(key);
}

// The address a collision pass last found holding this node's collateral and not
// answering, and when it first did.
let unansweredCollateral = null;

// The collision check runs one pass at a time; a trigger arriving during a pass
// asks for one more pass after it.
let collisionCheckRunning = null;
let collisionCheckAgain = false;

async function runCollisionChecks() {
  do {
    collisionCheckAgain = false;
    // eslint-disable-next-line no-await-in-loop
    await checkDeterministicNodesCollisions();
  } while (collisionCheckAgain);
}

/**
 * Runs the collision check now, or once more after the pass already running.
 * @returns {Promise<void>}
 */
async function requestCollisionCheck() {
  if (collisionCheckRunning) {
    collisionCheckAgain = true;
    return collisionCheckRunning;
  }
  collisionCheckRunning = runCollisionChecks();
  try {
    await collisionCheckRunning;
  } finally {
    collisionCheckRunning = null;
  }
  return undefined;
}

// Whether what syncthing's listener for its peers is has been known: a peer asked
// whether it can reach this node tests that port along with its api and home ports.
let syncthingListenerKnown = false;
// Whether the availability check's next ask is scheduled at the address this node
// holds now. While it is not, every change that can make the question answerable
// asks it.
let availabilityScheduled = false;
let availabilityTimer = null;
let availabilityRunning = null;

/**
 * Whether asking a peer if it can reach this node can be answered yet: the node is
 * confirmed and listed at its current address - a peer refuses any other - and what
 * the peer tests on it is known. On a network of few nodes the question waits for
 * six hours of uptime.
 * @returns {Promise<boolean>}
 */
async function availabilityCanBeAnswered() {
  if (!syncthingListenerKnown || !networkStateService.isReady()) return false;
  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  if (!localSocketAddr) return false;
  if (nodeConfirmationService.getNodeStatus()?.status !== 'CONFIRMED') return false;
  if (!await fluxCommunicationUtils.socketAddressInFluxList(localSocketAddr)) return false;
  const nodeCount = await fluxCommunicationUtils.getNodeCount();
  if (nodeCount > config.get('fluxapps.minIncoming') + config.get('fluxapps.minOutgoing')) return true;
  return fluxNetworkHelper.fluxUptime() > config.get('fluxapps.minUpTime') * 12;
}

function scheduleAvailabilityCheck(delayMs) {
  clearTimeout(availabilityTimer);
  // eslint-disable-next-line no-use-before-define
  availabilityTimer = setTimeout(requestAvailabilityCheck, delayMs);
}

/**
 * Asks whether this node can be reached, when that can be answered, and schedules
 * the next ask: sooner after a failure, so a false verdict clears. One that cannot
 * be answered schedules nothing, and the next node list refresh, change of address
 * or known syncthing listener asks again.
 * @returns {Promise<void>}
 */
async function runAvailabilityCheck() {
  try {
    if (!await availabilityCanBeAnswered()) {
      availabilityScheduled = false;
      return;
    }
    availabilityScheduled = true;
    const available = await checkMyFluxAvailability();
    fluxEventBus.publish('availability:checked', { available, ...nodeDosState.getDosData() });
    scheduleAvailabilityCheck(config.get(available ? 'fluxapps.availabilityCheckIntervalMs' : 'fluxapps.availabilityRecheckMs'));
  } catch (error) {
    log.error(`availability check - ${error.message}`);
    scheduleAvailabilityCheck(config.get('fluxapps.availabilityRecheckMs'));
  }
}

/**
 * Runs the availability check now, unless a run is already under way.
 * @returns {Promise<void>}
 */
async function requestAvailabilityCheck() {
  if (!availabilityRunning) {
    availabilityRunning = runAvailabilityCheck();
    try {
      await availabilityRunning;
    } finally {
      availabilityRunning = null;
    }
  }
}

/**
 * The availability check, when none is scheduled. Once one is, the check runs on its
 * own schedule.
 * @returns {Promise<void>}
 */
async function requestUnscheduledAvailabilityCheck() {
  if (!availabilityScheduled) await requestAvailabilityCheck();
}

/**
 * Notes that what syncthing's listener for its peers is has been known.
 * @returns {void}
 */
function noteSyncthingListenerKnown() {
  syncthingListenerKnown = true;
  requestUnscheduledAvailabilityCheck();
}

function setSyncthingListenerKnown(value) {
  syncthingListenerKnown = value;
}

let publicIpAskTimer = null;
let emptyPublicIpAsks = 0;

/**
 * This node knows its address: stops asking for it, and ends the DOS that asking in
 * vain set.
 * @returns {void}
 */
function ownAddressKnown() {
  clearTimeout(publicIpAskTimer);
  publicIpAskTimer = null;
  emptyPublicIpAsks = 0;
  nodeDosState.releaseDosOwnedBy((message) => message === nodeDosState.IP_DETECTION_FAILED_MESSAGE);
}

async function askOnceForPublicIp() {
  const publicIp = await fluxNetworkHelper.getPublicIp();
  if (publicIp.status === 'success') log.info(`Public IP reported while this node had none: ${publicIp.data}`);
  const address = await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
  if (address) {
    ownAddressKnown();
    return;
  }
  emptyPublicIpAsks += 1;
  if (emptyPublicIpAsks >= config.get('fluxapps.publicIpAsksBeforeDos') && nodeDosState.effectiveDosState() <= 10) {
    nodeDosState.setDosStateValue(11);
    nodeDosState.setDosMessage(nodeDosState.getRawDosMessage() || nodeDosState.IP_DETECTION_FAILED_MESSAGE);
    log.error(nodeDosState.getRawDosMessage());
  }
  // eslint-disable-next-line no-use-before-define
  askForPublicIpWhileUnknown();
}

async function askForPublicIp() {
  publicIpAskTimer = null;
  try {
    await askOnceForPublicIp();
  } catch (error) {
    log.error(`public ip - ${error.message}`);
    // eslint-disable-next-line no-use-before-define
    askForPublicIpWhileUnknown();
  }
}

/**
 * While this node knows no address of its own, asks benchmark to detect its public IP
 * every publicIpAskIntervalMs. After publicIpAsksBeforeDos asks in a row find none, the
 * node is out of service until one arrives.
 * @returns {void}
 */
function askForPublicIpWhileUnknown() {
  if (!publicIpAskTimer) publicIpAskTimer = setTimeout(askForPublicIp, config.get('fluxapps.publicIpAskIntervalMs'));
}

/**
 * A new address of this node's own: what was checked at the old one no longer holds.
 * @returns {void}
 */
function onOwnAddressChanged() {
  ownAddressKnown();
  availabilityScheduled = false;
  clearTimeout(availabilityTimer);
  requestCollisionCheck();
  requestUnscheduledAvailabilityCheck();
}

/**
 * What a node list refresh runs.
 * @returns {Promise<Array>} Settles once each has.
 */
function onNetworkListUpdated() {
  return Promise.all([requestCollisionCheck(), requestUnscheduledAvailabilityCheck()]);
}

// Stops the node list listener of the own-standing watch, while it runs.
let stopStandingListUpdates = null;

/**
 * Reads this node's address afresh, which tells the watch what it is.
 * @returns {Promise<void>}
 */
async function readOwnAddress() {
  try {
    await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
  } catch (error) {
    log.error(`own standing - ${error.message}`);
  }
}

/**
 * Stops the own-standing watch.
 * @returns {void}
 */
function stopOwnStandingWatch() {
  if (stopStandingListUpdates) stopStandingListUpdates();
  stopStandingListUpdates = null;
  fluxNetworkHelper.offLocalSocketAddressChange(onOwnAddressChanged);
  fluxNetworkHelper.offLocalSocketAddressUnresolved(askForPublicIpWhileUnknown);
  peerManager.off('peerConnected', onPeerConnected);
  clearTimeout(availabilityTimer);
  clearTimeout(publicIpAskTimer);
  publicIpAskTimer = null;
  emptyPublicIpAsks = 0;
  availabilityScheduled = false;
}

/**
 * Watches what decides whether this node stands on the network as itself: its own
 * address, the node list, and whether it can be reached. Starts once however often it
 * is called.
 * @returns {function(): void} Stops the watch.
 */
function startOwnStandingWatch() {
  if (!stopStandingListUpdates) {
    stopStandingListUpdates = networkStateService.onUpdated(onNetworkListUpdated);
    fluxNetworkHelper.onLocalSocketAddressChange(onOwnAddressChanged);
    fluxNetworkHelper.onLocalSocketAddressUnresolved(askForPublicIpWhileUnknown);
    peerManager.on('peerConnected', onPeerConnected);
    readOwnAddress();
  }
  return stopOwnStandingWatch;
}

/** Test seam: forgets every IP change seen, so a test starts with none on record. */
function resetForTests() {
  maxNumberOfIpChanges = 0;
  ipChangeHold = null;
  nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.IP_CHANGES);
  unansweredCollateral = null;
  formerAddressesReleased.clear();
  onFormerAddressReleased = null;
}

module.exports = {
  ANSWER_GRACE_MS,
  resetForTests,
  setOnAddressChanged,
  getMaxNumberOfIpChanges,
  enforceIpChangeHold,
  startIpChangeHoldWatch,
  adjustExternalIp,
  handleOwnAddress,
  leaveConfiguredAddress,
  requestOwnMoveReconcile,
  setInstalledAppsListedAt,
  setOnOwnAddressMoved,
  setOnFormerAddressReleased,
  startOwnAddressWatch,
  firewallChanges,
  followPublicPorts,
  checkMyFluxAvailability,
  onPeerConnected,
  checkDeterministicNodesCollisions,
  requestCollisionCheck,
  requestAvailabilityCheck,
  noteSyncthingListenerKnown,
  setSyncthingListenerKnown,
  startOwnStandingWatch,
  stopOwnStandingWatch,
};
