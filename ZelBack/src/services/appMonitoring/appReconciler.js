'use strict';
const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const fluxEventBus = require('../utils/fluxEventBus');
const { NODE_DOWN_GRACE_MS } = require('../utils/appConstants');
const serviceHelper = require('../serviceHelper');
const dockerService = require('../dockerService');
const volumeService = require('../utils/volumeService');
const globalState = require('../utils/globalState');
const capabilities = require('../utils/capabilities');
const nodeDosState = require('../nodeDosState');
const operationRegistry = require('../utils/operationRegistry');
const specLibs = require('../utils/specLibs');
const appInspector = require('../appManagement/appInspector');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appRecords = require('../appDatabase/appRecords');
const deploymentProvider = require('../appRuntime/deploymentProvider');
const appNetworkLinker = require('../appLifecycle/appNetworkLinker');
const relationshipResolver = require('../appLifecycle/relationshipResolver');
const meshReconciler = require('../appMesh/meshReconciler');
const appDockerNetwork = require('../appNetwork/appDockerNetwork');
const appVolumeService = require('../appLifecycle/appVolumeService');
const appSwapPoolService = require('../appLifecycle/appSwapPoolService');
const syncthingMonitorHelpers = require('./syncthingMonitorHelpers');
const containerHealthMonitor = require('./containerHealthMonitor');
const appUninstaller = require('../appLifecycle/appUninstaller');
const pendingTeardownStore = require('../appLifecycle/pendingTeardownStore');
const appTamperingDetectionService = require('../appTamperingDetectionService');
const telemetrySinkCache = require('../telemetrySinkCache');
const reconcilerQueue = require('./reconcilerQueue');
const mastershipGrantGate = require('../appLifecycle/mastershipGrantGate');

// The lightweight scheduling seam this engine drives: enqueue/scheduleRetry
// live there, and the engine registers its reconcile + onSettled below. A producer
// that only needs to enqueue depends on reconcilerQueue directly and never pulls this
// engine's heavy dependency tree (the import-hub that made every producer a cycle risk).
const { enqueueComponent, scheduleRetry, applyIntent } = reconcilerQueue;
// The mesh identity-drift registry: dependency-free by design, so reading it
// here closes no cycle with the mesh tree (which sits downstream of this one
// via the provisioner).
const meshIdentityDrift = require('../appMesh/meshIdentityDrift');

// The APP-IDENTITY SEGMENT of a container identifier, by flux-spec's own rule.
// This is a string decomposition and nothing more: every segment of
// `component_identity[_replica]` forbids `_`, so the split is exact — but what
// it yields is the segment an app's containers are NAMED from, which is only
// incidentally the app's name and stops resembling one once identities are
// minted rather than borrowed from the name. Turning it into an app requires
// asking a store (appFor below); no string rule can do it.
async function identityFromIdentifier(identifier) {
  const { DeploymentSpec } = await specLibs.getSpecBackend();
  return DeploymentSpec.identityFromIdentifier(identifier);
}

async function replicaFromIdentifier(identifier) {
  const { DeploymentSpec } = await specLibs.getSpecBackend();
  return DeploymentSpec.replicaFromIdentifier(identifier);
}

/**
 * The app a component identifier belongs to. Resolved ONCE at the top of a
 * reconcile and handed to everything below, so no two steps of one pass can
 * disagree about whose container they are acting on.
 *
 * The hosted instance, through the resources that name the container, for as
 * long as the instance is here: hosted, or marked owed by a removal, in which
 * case the record is what still names a component the reconciler must drive
 * to gone. An owed-teardown record a release before instance resources left names a
 * component the same way until its teardown clears it.
 *
 * Neither is a guess. A component in neither belongs to no app this node knows
 * about: there is nothing to enforce for it and no app-level lease to find,
 * because a lease is only ever taken by an operation on an app with one of
 * these records.
 *
 * @returns {Promise<{installed: object|null, name: string|null, owedTeardown: object|null}>}
 *   owedTeardown: the reference driveOwedTeardown takes, when a removal is owed
 */
async function appFor(identifier) {
  // The resources name the identifiers the instance's containers are named by, so
  // this is a lookup. Taking the identifier apart is the fallback for an
  // instance whose resources the node never wrote; info.apps.instanceResources counts
  // how many still need it, and that figure reaching zero fleet-wide is what
  // licenses deleting it.
  let installed = await appRecords.hostedInstanceByIdentifier(identifier);
  if (!installed) {
    const identity = await identityFromIdentifier(identifier);
    installed = await appRecords.hostedInstances().byIdentity(identity, { includeOwed: true });
  }
  if (installed?.owed) return { installed: null, name: installed.name, owedTeardown: { name: installed.name, replica: installed.replica } };
  if (installed) return { installed, name: installed.name, owedTeardown: null };
  const legacy = await pendingTeardownStore.teardownForComponent(identifier);
  return { installed: null, name: legacy?.name ?? null, owedTeardown: legacy ? { legacyKey: legacy.key } : null };
}

// The single, level-based actuator for app containers. Every trigger (docker
// container events via containerEventBridge, stream reconnect, hourly tick, boot,
// post-install, and the masterSlave/syncthing deciders) just enqueues a component
// identifier; one reconcile per identifier drives the actual Docker state toward the
// desired state. It is the sole authority for managed-app run-state: backup and
// restore stop and release through it (holdStopped, releaseHold), and install,
// removal and redeploy construct or destroy containers while the reconciler stands
// aside (isManagedElsewhere). The only other Docker run-state mutations are named
// exceptions: the uninstaller's terminal teardown (destruction), the test-install
// inline start (componentProvisioner), the non-Flux janitor
// (appController.stopAllNonFluxRunningApps), and the watchtower cleanup
// (imageUpdateService). The set is grep-enforced by reconcilerRunAuthority.guard.test.js.
// It also force-removes and recreates a container that came up detached from its own
// docker network (a stale libnetwork endpoint), which a start alone cannot fix.
//
// Desired state inputs:
//   operatorStopped (durable, appsRuntimeState) - user lock, wins over all.
//   restoreUnfinished (durable, appsRuntimeState) - a restore began replacing the
//                                                 component's data and did not finish.
//   operationDesired (in-memory, below)         - a backup or restore holding it stopped.
//   controllerDesired (in-memory, below)        - election/sync output for replicated components.
//   leavingCopies     (in-memory, below)        - a copy being handed back, any mode.
//   restart policy + actual exit code           - Docker-like restart policy.
//
// Durability rule for these inputs: anything a human ASKED for is durable — it must
// survive a crash until it is carried out (operatorStopped, and the forced-kill mode
// that rides with it: an operator's force-kill lost in a crash would silently downgrade
// to the app's graceful-shutdown window, which can be hours). State the reconciler
// RE-DERIVES from live truth each cycle is in-memory ONLY (controllerDesired from the
// FDM election, dataDesired from sync state): persisting a stale snapshot would act on a
// lie — start a deposed master, or wipe the only good copy. So: durable for human intent,
// transient only for what we can recompute from the live world.

// id -> 'running' | 'stopped'. In-memory: re-derived from live truth (FDM
// election + real syncthing sync state) by the deciders each cycle, so it is
// intentionally NOT persisted (a stale election after a reboot must not act).
//
// Every set and delete counts in `writes`, which is never reset. Some writers
// write at once and some await first (a lock read, docker); one that awaits
// compares the count it read before its awaits with the count after, and writes
// nothing when another writer spoke meanwhile (writeIfUnchanged).
const opinions = new Map();
const opinionWrites = new Map();
const controllerDesired = {
  get: (identifier) => opinions.get(identifier),
  has: (identifier) => opinions.has(identifier),
  forEach: (fn) => opinions.forEach(fn),
  writes: (identifier) => opinionWrites.get(identifier) ?? 0,
  set(identifier, state) {
    opinions.set(identifier, state);
    opinionWrites.set(identifier, this.writes(identifier) + 1);
  },
  delete(identifier) {
    opinions.delete(identifier);
    opinionWrites.set(identifier, this.writes(identifier) + 1);
  },
};

// Identifiers of copies an attempt to hand back holds stopped (leavingCopy). In
// memory, as the attempt is: a FluxOS restart forgets both, and the copy runs.
const leavingCopies = new Set();

// id -> 'stopped'. A backup or restore that needs the container down while it
// works on the volume, set by holdStopped and cleared by releaseHold. In memory, as the
// operation is: a FluxOS restart ends both, and the component goes back to what
// the other inputs say.
const operationDesired = new Map();



// Install converge-wait (Stage 5b): installApplication registers a per-component
// waiter via awaitConvergence and blocks on it. runReconcile resolves 'settled'
// once the reconciler stops trying to change a component (running | legitimately
// held | stopped-by-policy); a converging component that exhausts the install-window
// start attempts resolves 'failed' (-> install rollback); a generous backstop
// resolves 'provisional' (a NODE issue, e.g. docker down: never rolls back). This
// is a DIRECT in-process observer, never FluxEventBus (a prod no-op).
const convergeWaiters = new Map(); // id -> (verdict) => void
const convergeBackstops = new Map(); // id -> backstop timer
// rollback after this many total container-start attempts (initial + retries) for
// a component that has never proven a run; a COUNT not a wall clock, so a node
// issue (docker down: no attempt is ever made) never rolls back.
const CONVERGE_FAIL_ATTEMPTS = config.get('fluxapps.convergeFailAttempts');
const CONVERGE_BACKSTOP_MS = config.get('fluxapps.convergeBackstopMs');
// Pacing between install-trial start attempts. The crash ladder protects a node
// from an ESTABLISHED app gone bad - its minutes-long rungs would starve the
// bounded "can this run at all?" trial, so unproven converging components retry
// on this fixed pace instead; the ladder owns pacing from the first proven run.
const CONVERGE_RETRY_MS = config.get('fluxapps.convergeRetryMs');
// A probe-less service proves its first run by staying up this long. Probed
// components prove on the first healthy report; run-to-completion ones on a
// clean exit. Until proven, the install converge stays open - docker accepting
// a start is not proof (an exit-127 container "starts" a second before dying).
const FIRST_RUN_PROOF_MS = config.get('fluxapps.firstRunProofMs');

// serviceManager wires this to appShutdownCoordinator.requestGracefulStop. When set and
// it returns true, the daemon owns a graceful stop-but-keep of the app and this
// reconciler takes no docker action (the 'stopping' LB gate holds subsequent passes).
let requestGracefulStop = null;

function setRequestGracefulStop(callback) {
  requestGracefulStop = callback;
}

// while an install/remove/redeploy/backup/restore or a deliberate stop owns a
// container, defer and re-check shortly (the operation also re-enqueues on
// completion, so this is just a backstop)
const { MANAGED_RETRY_MS } = reconcilerQueue;

// How many consecutive passes may throw before the component is left to the
// hourly sweep. A pass that throws is by definition one whose failure nobody
// anticipated: every failure this file expects returns after deciding either to
// pace a retry (a transient fault) or deliberately not to (an invalid spec, which
// no retry can fix). An unhandled throw made neither decision, so it reached the
// sweep - and with the operator's stop now actuated here rather than inline, a
// container could keep running for an hour after a stop reported success.
// Retrying is safe because a pass is level-based: it re-derives desired against
// actual rather than resuming half-finished work. The bound is what keeps a

// an unmountable volume usually means its host filesystem is still coming up
// (e.g. the encrypted data partition after a reboot) - retry on a pace that
// won't spam, deferring until it mounts or the node-down grace passes
const VOLUME_MOUNT_RETRY_MS = 30 * 1000;

// A recreate is a full provision (registry verify + image pull), and a registry can
// black-hole rather than refuse (dead IP behind a stale DNS cache): unbounded, one
// hung pull wedges this component's reconcile single-flight forever - every later
// trigger coalesces into a pass that never runs. Cap the provision so the pass
// always terminates; the cap is a recreate failure like any other and the paced
// retry re-drives it. A capped provision that completes detached later is harmless:
// the next pass finds the container and starts it (the same level-based contract as
// the recreate-failed-but-container-exists re-check).
const RECREATE_PROVISION_CAP_MS = config.get('fluxapps.recreateProvisionCapMs');

// identifiers whose missing backing image was already recorded as a tampering
// event, so the paced retries don't re-record it every cycle
// The volume fault already recorded for a component, so a retry every few
// seconds does not re-record one a minute. Keyed by fault as well as
// component: an image that goes missing and an image that is replaced are
// different events, and noting one must not swallow the other.
const volumeFaultNoted = new Map();

// When each component's volume was first found unmounted, on the monotonic clock.
// A volume still unmounted a node-down grace later is given up: the app is removed
// here so its other holders, which wait for this one, run it.
const unmountedSince = new Map();

// A running container attached to NO network (a stale libnetwork endpoint left
// by an earlier failed start) is healed by recreating it (force-remove + fresh
// create; a plain start reuses the broken endpoint, and `network connect` does
// not restore published host ports). The remove is destructive, so it is guarded:
//
//   - Confirmed in-pass: on first sight of the detached state we settle, then
//     re-inspect, and only act if it is still detached. Counting observations
//     across reconciles would not do this - two reconciles can run back-to-back
//     (a die event lands while the sweep's pass is in flight, and the workqueue
//     re-runs the id immediately), so both "observations" can come from the same
//     instant. A settle + re-read guarantees the time separation the confirmation
//     is for: a transient inspect (dockerd mid-restart, the brief pre-IP window)
//     never destroys a healthy container.
//   - Paced, not capped: heal attempts walk their own durable ladder in
//     appsRuntimeState (same shape as the crash backoff, up to a 30m cap, but a
//     SEPARATE history - sharing one would let a heal's attempts hold down the
//     very container it just recreated, and would block the heal of a container
//     that happens to be crash-looping). A hard attempt cap would park the heal in
//     a terminal state until the FluxOS process restarts, which is not level-based
//     - a reconciler keeps trying at a bounded rate.
//     The app stays placed here while that runs. apprunning states which apps this
//     node holds, and a container that is broken or absent does not change that, so
//     the heal is this node's only route back to a working instance - nowhere else
//     picks the app up. Which is why the pacing is the bound and a cap is not: the
//     retries cost a paced recreate each, and stopping them strands the app on a
//     node that is still claiming it, with its bind-mounted data.
//   - Never uninstalls: unlike the vanished path, a failed heal recreate does not
//     escalate to removeAppLocally. The spec and image are fine; only the host
//     networking hit a conflict.
//
// The one fact that must survive a FluxOS restart is "I removed this container on
// purpose" (otherwise a restart between the remove and the recreate makes the next
// reconcile read the absence as tampering and, on a failed recreate, uninstall the
// app). That lives in appsRuntimeState.networkHealRemoval, not here.
// Windows tunable via config (harness compression); the literals are the
// production defaults - same idiom as the crash-backoff ladder.
const NETWORK_DETACH_CONFIRM_MS = config.get('fluxapps.networkHealConfirmMs');
// ...and the detach must ALSO have persisted for this long since we first saw it.
// A dockerd restart with live-restore can answer an inspect before libnetwork has
// re-populated endpoint IPs on running containers - and the event-stream reconnect
// sweep enqueues every component at exactly that moment, so a short confirm alone
// would rebuild every container on the node. This is wall-clock since the first
// sighting, NOT a count of reconcile passes (two passes can land in the same
// instant), so it is a real settle window whatever the trigger cadence.
const DETACHED_PERSIST_MS = config.get('fluxapps.networkHealDetachedPersistMs');
// id -> ms epoch of the first detached sighting of the current episode
const detachedSince = new Map();
// One container detached is a stale endpoint. Several at once is the daemon, not
// the containers - refuse to force-remove the whole node's workload on that read.
const DETACH_STORM_THRESHOLD = 3;
// a pruned network cannot be repaired by recreating the container - re-check on a
// slow pace so a restored network is picked up without an hour's wait
const NETWORK_PRUNED_RETRY_MS = config.get('fluxapps.networkHealPrunedRetryMs');
// a container is normally verified attached only on the reconcile after its start,
// i.e. the hourly sweep. But this pathology is BORN at start time, so re-check
// shortly after every start/recreate we perform: detached-at-boot then heals in
// under a minute, with the sweep as the backstop. (Docker network events cannot
// cover this: a container born detached never emits a disconnect.)
const POST_START_VERIFY_MS = config.get('fluxapps.postStartVerifyMs');

// identifiers whose detach/prune was already recorded as a tampering event, so the
// paced retries record it once per episode rather than once per attempt (the count
// feeds a node-level signal). Cleared once the container is seen attached.
const networkDetachedNoted = new Set();
const networkPrunedNoted = new Set();

// Backoff for re-driving an owed teardown that did not converge in one pass (a survivor,
// a host-cleanup blip). Indexed by the durable per-app attempt count so a persistently-
// failing teardown paces itself instead of hot-looping, and the pacing survives a crash.
// Mirrors the crash-restart ladder's shape.
const REMOVAL_BACKOFF_MS = [MANAGED_RETRY_MS, 30 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];
function removalBackoffMs(attempts) {
  const i = Math.min(Math.max(attempts, 0), REMOVAL_BACKOFF_MS.length - 1);
  return REMOVAL_BACKOFF_MS[i];
}

// A component can hold silently with no action: awaitingController (no decider has
// spoken) or awaitingDependency (a dependsOn target hasn't reached its condition). Both
// are correct in the moment, but a hold that outlives many sweep cycles means something
// is wedged - a stuck syncthing first-run gate, a dependency that never comes up - and
// that silence has hidden whole-node outages. Surface it by age.
const SILENT_HOLD_WARN_MS = 10 * 60 * 1000;
const silentHoldSince = new Map(); // id -> { since, warned }

// A component that is desired stopped AND already stopped has nothing for the pass to do,
// so it returned in silence - every cycle, for as long as the state lasted. The reason was
// computed and thrown away. That silence is what made four customer outages unreadable in
// 2026-07: the system had decided, correctly, and said nothing about the decision.
//
// Announced when it takes effect and again whenever the reason changes, never per pass.
// Unlike a silent hold these states are deliberate (an operator stop, a teardown, a
// controller's verdict) and can legitimately last weeks, so warning by age would be a
// false alarm - and a warning that is usually a false alarm gets skimmed past.
const stoppedReasonAnnounced = new Map(); // identifier -> the reason last announced

function announceSettledStop(identifier, reason) {
  if (stoppedReasonAnnounced.get(identifier) === reason) return;
  stoppedReasonAnnounced.set(identifier, reason);
  log.info(`appReconciler - ${identifier} is stopped and desired stopped: ${reason}`);
  fluxEventBus.publish('reconciler:actuated', { identifier, action: 'settledStopped', reason });
}

function trackSilentHold(identifier, reason) {
  const entry = silentHoldSince.get(identifier);
  if (!entry) {
    silentHoldSince.set(identifier, { since: Date.now(), warned: false });
    return;
  }
  const heldMs = Date.now() - entry.since;
  if (!entry.warned && heldMs > SILENT_HOLD_WARN_MS) {
    entry.warned = true;
    let detail = 'no masterSlave/syncthing decider has declared a desired state for it';
    if (reason === 'awaitingDependency') detail = 'a dependsOn target has not reached its condition';
    if (reason === 'awaitingAppDependency') detail = 'a dependency app has not reached its edge condition on this node';
    log.warn(`appReconciler - ${identifier} held at ${reason} for ${Math.round(heldMs / 60_000)}m - ${detail}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'silentHoldWarned', reason, heldMs });
  }
}

// --- restart policy ------------------------------------------------------
// getRestartPolicy is the ONLY place the policy source lives: the v9
// per-component spec field. Legacy versions (v1-v8) pin it to 'always' in
// their component classes and the deployment layer bridges absent values, so
// every component answers without a fallback here.
function getRestartPolicy(spec) {
  return spec.comp.restartPolicy;
}

/**
 * Whether a stopped container should be (re)started under the given policy and
 * its actual last exit code. exitCode === null means the container has never
 * run (Docker state 'created'), i.e. an initial start. Values are the v9 spec
 * vocabulary: always | onFailure | never. A clean exit (0) under onFailure
 * means the component completed its work - the run-once init/migration shape.
 */
function policyAllowsRun(policy, exitCode) {
  switch (policy) {
    case 'onFailure': return exitCode === null || exitCode !== 0;
    case 'never': return exitCode === null;
    default: return true; // always
  }
}

// --- desired/actual state ------------------------------------------------

/**
 * Resolves a component identifier to its DeploymentComponent view, given the
 * installed app it belongs to (already resolved by appFor — this never looks an
 * app up itself, so one pass cannot act on two different answers). The
 * deployment layer owns version dispatch, enterprise decryption, and
 * containerData parsing — the reconciler never reads raw spec documents.
 *
 * @param {string} identifier
 * @param {object} inst - HostedInstance of the app that owns this component
 */
async function getLocalComponentSpec(identifier, inst) {
  const mainAppName = inst.name;

  let deployments;
  try {
    const replica = await replicaFromIdentifier(identifier);
    if (replica != null) {
      // A qualified identifier names its exact identity - build that view.
      deployments = [await deploymentProvider.buildDeployment(inst, { replica })];
    } else {
      // Unqualified: every INSTALLED identity - loose yields the one unqualified
      // view; named yields each replica actually provisioned here. Assigned-but-
      // never-installed replicas are deliberately absent: actuating one would
      // hunt for a volume that was never created, which reads identically to a
      // vanished container and escalates to recreate. Installing it is the
      // spawner's job, not this loop's.
      deployments = await deploymentProvider.installedDeployments(inst);
      if (deployments.length === 0) {
        // Named placement that no longer targets this node: build the
        // unqualified view so a lingering container still resolves its spec -
        // the specReconciler's de-target rung owns the removal decision.
        deployments = [await deploymentProvider.buildDeployment(inst, { replica: null })];
      }
    }
  } catch (err) {
    if (inst.isEncrypted) {
      // Decryption failed (e.g. the enterprise key isn't loaded yet at boot).
      // Never act on ciphertext - defer and retry once the key is available.
      const error = new Error(`failed to decrypt enterprise spec for ${identifier}: ${err.message}`);
      error.transient = true;
      throw error;
    }
    // Structural failure (e.g. invalid containerData): the spec can never be
    // actuated - volume construction would throw on the same input - so fail
    // loud instead of looping. Retrying cannot fix an invalid spec.
    return { invalidSpec: true, invalidReason: err.message };
  }

  // A successful build is also the convergence point for telemetry routing:
  // the sink lives behind the same decryption this build just proved
  // available. The boot-time cache rebuild races fluxbenchd's unseal and
  // orphans the cache when it loses (observed live on cabbage); this seam
  // already defer-retries on exactly that dependency, so re-seed here.
  // The sink is spec-level (one per app), so any deployment view carries it.
  telemetrySinkCache.setSink(mainAppName, telemetrySinkCache.extractSink(deployments[0]));

  // Resolve by matching each component's own identifier - never by parsing
  // the string. A bare app name resolves directly only for v1-v3 flat
  // deployments (whose single component IS the app); for v4+ it matches
  // nothing, including a component named like the app, whose identifier is
  // the name_name stutter.
  let deployment;
  let comp;
  for (const d of deployments) {
    comp = d.componentForIdentifier(identifier);
    if (comp) { deployment = d; break; }
  }
  if (!comp) {
    // A component identifier that resolves to nothing is a real
    // mismatch (renamed component, stale enqueue, or a pre-qualification
    // container awaiting its requalifying adoption) - surface it instead of
    // dropping the recovery as if the app were uninstalled.
    return { missingComponent: true };
  }
  return {
    deployment, comp, owner: inst.owner, invalidSpec: false, invalidReason: null,
  };
}

/**
 * Reads the container's actual state from Docker. exitCode is null when the
 * container has never run (state 'created') so restart policies treat it as an
 * initial start.
 *
 * An inspect failure is ambiguous: the container may be genuinely gone, docker
 * may be unreachable (mid dockerd-restart), or the single inspect call failed
 * transiently while docker is fine. These surface as different,
 * version-dependent errors, so rather than pattern-match the error we probe
 * the daemon with a list call and use its ANSWER, not just its success:
 *   - list throws            -> docker is down: defer (reachable false)
 *   - container IS listed    -> the inspect failure was transient; the
 *                               container exists (indeterminate run-state):
 *                               defer, the next inspect succeeds. Treating it
 *                               as vanished here would falsely record
 *                               tampering, then recreate -> 409 -> uninstall a
 *                               healthy app.
 *   - container NOT listed   -> docker itself confirms absence: vanished.
 */
async function observedContainerState(identifier) {
  try {
    const info = await dockerService.dockerContainerInspect(identifier);
    // null is dockerContainerInspect's contract for "docker's own container list
    // has no match": docker answered and confirmed absence - vanished, no probe
    // needed (the probe below disambiguates FAILURES, not a definitive answer).
    if (info === null) {
      return {
        reachable: true, exists: false, running: false, exitCode: null, finishedAt: null, startedAt: null, health: null, networks: null,
      };
    }
    const everRan = info.State && info.State.Status !== 'created';
    // docker's record of the last death - the truth even when the die event was
    // missed (reboot, FluxOS restart, stream gap). Zero value (0001-01-01) means
    // the container never finished.
    const finishedParsed = Date.parse(info.State?.FinishedAt ?? '');
    const finishedAt = Number.isFinite(finishedParsed) && finishedParsed > 0 ? finishedParsed : null;
    // start of the CURRENT run (docker resets it on every start), on the same clock
    // as Docker's events - the first-run proof window measures uptime against it.
    // Zero value = never started.
    const startedParsed = Date.parse(info.State?.StartedAt ?? '');
    const startedAt = Number.isFinite(startedParsed) && startedParsed > 0 ? startedParsed : null;
    return {
      reachable: true,
      exists: true,
      // A PAUSED container reports Running: true - docker freezes the processes
      // and leaves the record saying they are up. Reading that as running is how
      // a frozen container became invisible to everything: this function said
      // "healthy, nothing to do", the sampler skipped it so its charts flatlined
      // with no explanation, and FDM went on routing traffic to something that
      // would never answer.
      //
      // It also put this function at odds with appStartupManager, which
      // enumerates boot candidates from the LISTING's State (where paused is not
      // 'running'). Boot handed the container over saying it needed starting and
      // this said it was already up - every boot, forever. The two now agree.
      running: !!(info.State && info.State.Running) && !info.State.Paused,
      paused: !!(info.State && info.State.Paused),
      // docker has begun removing it, and the removal may still be running
      // after the caller that asked for it stopped waiting
      removing: info.State?.Status === 'removing',
      exitCode: everRan ? (info.State.ExitCode ?? null) : null,
      // the kernel's verdict, not the entrypoint's: an image that swallows its
      // payload's status still cannot hide this one
      oomKilled: !!(info.State && info.State.OOMKilled),
      finishedAt,
      startedAt,
      // classified from THIS inspect so the running-branch network check needs no
      // second docker call (and no TOCTOU between two inspects).
      attachment: dockerService.classifyContainerNetworkAttachment(info),
      // docker HEALTHCHECK status from a v9 livenessProbe: healthy | unhealthy |
      // starting, or null when the component declares no probe.
      health: info.State?.Health?.Status ?? null,
      // docker-network memberships, for the network-membership convergence.
      // null (the error paths below) means unknown - never converge on it.
      networks: Object.keys(info.NetworkSettings?.Networks ?? {}),
      // The container's primary network BY NAME, and the docker id it recorded
      // for it. The id is the part that matters: docker binds to the id, so a
      // network rebuilt under the same name leaves this pointing at a network
      // that no longer exists - invisible by name, and fatal to every start.
      networkMode: info.HostConfig?.NetworkMode ?? null,
      networkId: info.NetworkSettings?.Networks?.[info.HostConfig?.NetworkMode]?.NetworkID ?? null,
    };
  } catch (err) {
    let containers;
    try {
      containers = await dockerService.dockerListContainers(true);
    } catch (probeErr) {
      return {
        reachable: false, exists: false, running: false, exitCode: null, health: null, networks: null,
      };
    }
    const dockerName = dockerService.getAppDockerNameIdentifier(identifier);
    const listed = containers.some((c) => Array.isArray(c.Names) && c.Names.includes(dockerName));
    if (listed) {
      return {
        reachable: true, exists: true, running: false, exitCode: null, health: null, indeterminate: true, networks: null,
      };
    }
    return {
      reachable: true, exists: false, running: false, exitCode: null, health: null, networks: null,
    };
  }
}

// The operations that build or tear down an app's containers. A backup or restore
// is not one: it holds run-state through operationDesired and the reconciler keeps
// actuating.
const CONSTRUCTING = new Set(['install', 'remove', 'redeploy', 'rebuild', 'reconcile', 'move']);

// app -> its component identifiers whose pass waits for the operation holding the
// app to end
const awaitingRelease = new Map();

/**
 * Converges the container's docker-network memberships on the deployment's
 * declared links: its own app network plus one per network.shareWith target.
 * Runs wherever the reconcile holds a live container - before a start, so a
 * recreated container is wired before it first runs, and on the steady-state
 * pass, so drift (a missed attach, an update that dropped a link, an external
 * disconnect) heals within one reconcile. Best-effort: a failure never blocks
 * the run decision - an app is not held down over a degraded link - it paces
 * a retry instead. No-op when the memberships are unknown (inspect failed).
 */
async function reconcileNetworkMembership(identifier, spec, actual) {
  if (!Array.isArray(actual.networks)) return;
  // Desired = own network + only the links that resolve to a currently-installed
  // same-owner app. A link that is gone or has changed hands drops out here, so
  // convergence disconnects it (never maintains a dangling or cross-tenant bridge)
  // instead of trusting the static spec forever.
  //
  // The own network is named from the app's IDENTITY, so it is taken from the
  // deployment rather than spelled from the name here: a name-spelled desired set
  // disconnects the container from the network it is actually on and attaches it
  // to one that does not exist.
  const desired = [
    spec.deployment.networkName,
    ...(await appNetworkLinker.resolveActiveLinkedNetworks(spec.owner, spec.deployment.linkedApps)),
  ];
  const result = await appNetworkLinker.ensureContainerNetworkMembership(identifier, desired, actual.networks);
  if (result.connected.length || result.disconnected.length || result.failed.length) {
    fluxEventBus.publish('reconciler:actuated', {
      identifier, action: 'networkMembership', connected: result.connected, disconnected: result.disconnected, failed: result.failed,
    });
  }
  if (result.failed.length) {
    scheduleRetry(identifier, MANAGED_RETRY_MS);
  }
}

/**
 * Whether the app is being built or torn down: an install, removal, redeploy,
 * rebuild or move of it holds it, or a removal of it is pending - the operation it stops
 * releases the app to that removal, never to a start.
 * @param {string|null} appName
 * @returns {boolean}
 */
function heldByConstruction(appName) {
  if (!appName) return false;
  return operationRegistry.isRemoving(appName) || CONSTRUCTING.has(operationRegistry.get(appName)?.type);
}

/**
 * Passes the component again once the operation holding its app ends - on the
 * next turn, after the app's next operation, if any, has taken it.
 * @param {string} identifier
 */
function deferUntilReleased(identifier, appName) {
  if (!awaitingRelease.has(appName)) awaitingRelease.set(appName, new Set());
  awaitingRelease.get(appName).add(identifier);
}

/**
 * Runs a rebuild of the component's container as an operation on its app: taken
 * now or refused, and while it runs nothing else runs on the app. Refused, the
 * component is passed again once the app is free; stopped by a removal, it ends
 * and the removal runs.
 * @param {string} identifier
 * @param {string} appName The component's app.
 * @param {function(object): Promise<void>} rebuild Given the operation.
 * @returns {Promise<void>}
 */
async function rebuildHolding(identifier, appName, rebuild) {
  try {
    await operationRegistry.submit(appName, 'rebuild', rebuild, { owner: `appReconciler ${identifier}` });
  } catch (error) {
    if (error instanceof operationRegistry.OperationRefusedError) {
      fluxEventBus.count('reconciler:deferred', identifier, 'operationHeld');
      deferUntilReleased(identifier, appName);
      return;
    }
    if (error instanceof operationRegistry.OperationPreemptedError) {
      log.info(`appReconciler - the rebuild of ${identifier} stopped for ${error.by}`);
      return;
    }
    throw error;
  }
}

operationRegistry.onReleased((mainAppName) => {
  const identifiers = awaitingRelease.get(mainAppName);
  if (!identifiers) return;
  awaitingRelease.delete(mainAppName);
  // eslint-disable-next-line no-use-before-define
  setImmediate(() => identifiers.forEach((identifier) => enqueueComponent(identifier)));
});

/**
 * Whether another subsystem currently owns this container - an install, removal or
 * redeploy of its app, or the transient window of a deliberate stop/restart/kill
 * (the component's stop marker). The reconciler must not actuate while one of
 * these is in flight. A backup, restore or owner action is not one: it holds the
 * component through operationDesired or the operator lock, and the reconciler
 * keeps acting on it.
 * @param {string} identifier
 * @param {string|null} appName The component's app, as appFor found it.
 * @returns {boolean}
 */
function isManagedElsewhere(identifier, appName) {
  // the component's own stop/restart/kill window: its marker, keyed on the
  // prefixed docker name as dockerService takes it
  if (operationRegistry.isHeld(dockerService.getAppIdentifier(identifier))) return true;
  // No app means no app this node has a record of, and an operation only ever
  // takes an app it has one for, so there is nothing to wait on.
  if (!appName) return false;
  if (heldByConstruction(appName)) return true;
  // an app being removed, including one whose removal is still cleaning up
  if (globalState.departingApps.has(appName)) return true;
  // an app boot has not yet confirmed this node still holds
  return globalState.unconfirmedApps.has(appName);
}

/**
 * The last exit code that the run decision should key on. docker inspect gives it
 * while the container exists; once it has vanished (pruned / removed) the live code is
 * null, so fall back to the durable record (appsRuntimeState.lastExitCode, written on
 * every genuine die and surviving a FluxOS restart). This makes `never` / `onFailure`
 * a real "exactly once / until success" guarantee and a `completed` dependency
 * satisfiable even after its container is gone — instead of re-running on amnesia.
 */
async function effectiveExitCode(identifier, actual) {
  if (actual.exists) return actual.exitCode;
  const rs = await appsRuntimeState.getState(identifier);
  return (rs && rs.lastExitCode !== undefined) ? rs.lastExitCode : actual.exitCode;
}

/**
 * Whether a dependsOn target has reached the required condition, read from its live
 * container state. `started` = running; `healthy` = livenessProbe healthy; `completed` =
 * ran to a clean exit (effective exit code 0, surviving a vanished container).
 */
async function dependencyConditionMet(condition, identifier, actual) {
  if (condition === 'healthy') return actual.health === 'healthy';
  if (condition === 'completed') {
    const exitCode = await effectiveExitCode(identifier, actual);
    return !actual.running && exitCode === 0;
  }
  return actual.running; // 'started'
}

/**
 * Whether a same-node target APP has reached an app-level edge's condition,
 * read from its containers' live state. `started` = every container running;
 * `healthy` = every container running and every probe-bearing one reporting
 * healthy. A target that is not installed here, has no containers yet, or
 * whose deployment cannot be resolved answers unmet — the gate holds, and the
 * presence axis (install gate / cascade / reap in relationshipResolver) is
 * what decides whether it will ever arrive.
 */
async function appDependencyConditionMet(targetAppName, condition) {
  let deployment;
  try {
    deployment = await deploymentProvider.getInstalledDeployment(targetAppName);
  } catch (err) {
    log.warn(`appReconciler - could not resolve deployment of dependency ${targetAppName}: ${err.message}`);
    return false;
  }
  if (!deployment) return false;
  const entries = deployment.componentEntries();
  if (!entries.length) return false;
  for (const [, comp] of entries) {
    // eslint-disable-next-line no-await-in-loop
    const actual = await observedContainerState(comp.identifier);
    if (!actual.running) return false;
    if (condition === 'healthy' && actual.health !== null && actual.health !== 'healthy') return false;
  }
  return true;
}

/**
 * What this component should be doing, why, and - when the answer is an operator
 * stop - whether that operator asked for a hard kill.
 *
 * The lock and the force flag come from one read. A read that fails rejects,
 * and the pass is retried without acting: an unread lock is not a lifted one.
 *
 * @returns {Promise<{desired: boolean|null, reason: string, force: boolean}>}
 */
async function effectiveDesiredRunning(identifier, spec, exitCode) {
  // condemned wins over everything: a being-torn-down component must stay stopped
  // (the deferred teardown worker removes it once the reconciler has stopped it) and
  // must never be started, even where the operator lock or a controller would run it.
  if (await appsRuntimeState.isCondemned(identifier)) return { desired: false, reason: 'condemned' };
  // A stalled host's apps are stopped, killed and removed by its unload
  // (hostStallUnload): while the stall holds the node out of service, nothing
  // else starts or stops one. A condemned component, above, is still torn down.
  if (nodeDosState.isStickyDosHeldBy(nodeDosState.StickyDosOwner.HOST_STALL)) return { desired: null, reason: 'hostStall' };
  const operatorStop = await appsRuntimeState.operatorStopState(identifier);
  if (operatorStop.stopped) {
    // A start the election has yet to decide keeps the lock, and is reported as
    // what it is waiting for.
    const reason = operatorStop.startRequested ? 'startAwaitsElection' : 'operatorStopped';
    return { desired: false, reason, force: operatorStop.force };
  }
  // Rejects when the read fails, as the lock does: an unread mark is not a cleared one.
  if (await appsRuntimeState.isRestoreUnfinished(identifier)) {
    return { desired: false, reason: 'restoreUnfinished', force: false };
  }
  if (operationDesired.get(identifier) === 'stopped') return { desired: false, reason: 'operationHold', force: false };
  if (leavingCopies.has(identifier)) return { desired: false, reason: 'leavingCopy', force: false };
  // The shutdown pipeline owns a draining/stopping app's containers: draining
  // ones must keep serving (no stop here) and stopped ones must stay down (no
  // restart that races the daemon's signal stage). Take no action while the LB
  // state holds — it self-expires at deadline+slack, and clear/expiry enqueue a
  // reconcile, so recovery resumes the moment the pipeline ends.
  const { appName } = spec.comp;
  if (globalState.getAppShutdownPipelineState(appName)) return { desired: null, reason: 'shutdownPipeline' };
  // The quorum-grant veto (mastership by grant): for activeStandby components
  // with the grant plane active, WHO runs is the grant's decision — veto-only.
  // A lost grant returns desired:false, an unknown one defers bounded while a
  // re-acquire runs, and a held one answers nothing at all: the data gates
  // below still decide readiness, exactly as today. Sits above the
  // controllerDesired block so grant loss outranks a standing 'running' from
  // a decider that has not re-run, and below operatorStopped so an
  // operator-stopped app can never restart on the strength of a grant.
  // Inert unless the feature gate and per-app holder unanimity both open.
  const grantVeto = await mastershipGrantGate.grantVerdict(identifier, spec.comp);
  if (grantVeto) return grantVeto;
  // Only decider-owned components hold for a controller opinion: activeStandby
  // (the election decides which instance runs) and sync-before-start (the sync
  // readiness decider starts it once its data is complete). Plain-sync
  // components replicate data but their run-state is nobody's decision - they
  // run like any other component; holding them would leave a crashed one down
  // forever.
  if (spec.comp.hasActiveStandbySyncthing() || spec.comp.requiresSyncBeforeStart()) {
    const cd = controllerDesired.get(identifier) ?? null;
    // No controller opinion yet. controllerDesired is in-memory, so a FluxOS
    // restart wipes it while the container keeps running (Docker is independent of
    // the FluxOS process). Take no action - leave the container as-is until the
    // masterSlave/syncthing decider re-derives intent. Treating "unset" as "stop"
    // here would bounce every running syncthing app on every FluxOS restart.
    if (cd === null) return { desired: null, reason: 'awaitingController', force: false };
    if (cd !== 'running') return { desired: false, reason: 'controllerDesired', force: false };
  }
  // Hold a dependent until each dependsOn target reaches its condition. dependsOn is a
  // same-node, same-app relationship, so the target's container state is read directly.
  // desired:null (not false) means "leave as-is" — a dependent already running is not
  // stopped if a dependency later flaps; dependsOn is a startup gate, not a runtime
  // kill-switch. The dependency's own start / health_status / clean-exit docker event
  // re-enqueues this dependent (the event bridge calls enqueueDependents), so the hold
  // lifts event-driven, never polled.
  if (spec.comp.hasDependencies()) {
    for (const [depName, condition] of spec.comp.dependencyEntries()) {
      const depComp = spec.deployment.getComponent(depName);
      // validateSemantics guarantees the target exists; skip defensively if not.
      // eslint-disable-next-line no-continue
      if (!depComp) continue;
      // eslint-disable-next-line no-await-in-loop
      const depActual = await observedContainerState(depComp.identifier);
      // eslint-disable-next-line no-await-in-loop
      const met = await dependencyConditionMet(condition, depComp.identifier, depActual);
      if (!met) {
        // An active-standby target runs on the elected node only, so on every other node
        // this hold is the placement working, not a stall: the dependent belongs with the
        // active instance and nowhere else, and it will never lift here. Report it as a
        // settled state so the wedge detector below stays meaningful — warning by age on
        // a hold that is correct forever trains people to skim past the warning that is not.
        const settled = depComp.hasActiveStandbySyncthing() && !depActual.running;
        return { desired: null, reason: settled ? 'awaitingElectedPeer' : 'awaitingDependency' };
      }
    }
  }
  // App-level dependency edges (the dependencies field, via the resolved
  // deployment view). Two couplings, per edge:
  //  - boundTo: a runtime kill-switch — the requirer is STOPPED while its
  //    target is not at condition, and restarts (per its own restartPolicy)
  //    when the target returns. desired:false, not null: this is the one
  //    edge strength whose author opted into being taken down by a
  //    dependency's death.
  //  - after: a startup gate exactly like component dependsOn — desired:null
  //    leaves a running requirer alone if the target later flaps; only a
  //    start is held. (boundTo edges are always after:true by schema, so the
  //    kill branch above subsumes their gate.)
  // Same-node reads only; the target's container events re-enqueue this app
  // through enqueueDependents' cross-app fan-out, so holds lift event-driven.
  const appEdges = spec.deployment.appDependencies || [];
  for (const [targetApp, edge] of appEdges) {
    if (edge.strength === 'boundTo') {
      // eslint-disable-next-line no-await-in-loop
      const met = await appDependencyConditionMet(targetApp, edge.condition);
      if (!met) return { desired: false, reason: 'boundToDependencyDown' };
    } else if (edge.after === true) {
      // eslint-disable-next-line no-await-in-loop
      const met = await appDependencyConditionMet(targetApp, edge.condition);
      if (!met) return { desired: null, reason: 'awaitingAppDependency' };
    }
  }
  const desired = policyAllowsRun(getRestartPolicy(spec), exitCode);
  // Only an operator asks for a hard kill; every other stop reason is a drain.
  return { desired, reason: desired ? 'running' : 'policy', force: false };
}

/**
 * The run state the reconciler would converge this component to right now, and
 * why — the same spec read, docker probe and policy a reconcile pass uses, so a
 * caller reporting on an operator command never re-derives the decision.
 *
 * `desired` is null for an activeStandby or syncFirst component whose decider has not spoken: the
 * reconciler takes no action, which is neither running nor stopped.
 *
 * Throws what getLocalComponentSpec throws — a transient spec read is not an
 * answer, and reporting one as "not running" would tell an operator their app
 * is held when nothing has decided anything.
 *
 * @param {string} identifier The bare component identifier.
 * @returns {Promise<{desired: boolean|null, reason: string, force: boolean}>}
 */
async function desiredRunState(identifier) {
  const { installed } = await appFor(identifier);
  if (!installed) return { desired: false, reason: 'notInstalled', force: false };
  const spec = await getLocalComponentSpec(identifier, installed);
  if (spec.missingComponent) return { desired: false, reason: 'notInstalled', force: false };
  if (spec.invalidSpec) return { desired: false, reason: 'invalidSpec', force: false };
  const actual = await observedContainerState(identifier);
  return effectiveDesiredRunning(identifier, spec, actual.exitCode);
}

/**
 * Whether any component of an app has run here: the asking component's runtime
 * record, or that of any component the app's installed deployments name.
 * Rejects when a record cannot be read.
 * @param {object} installed The app's registered record.
 * @param {string} identifier The component asking, counted whatever the deployments name.
 * @returns {Promise<boolean>}
 */
async function appHasRunHere(installed, identifier) {
  const ids = new Set([identifier, ...await componentIdsOf([installed])]);
  const states = await Promise.all([...ids].map((id) => appsRuntimeState.getState(id)));
  return states.some((state) => state?.hasSuccessfullyStarted === true);
}

/**
 * Recreates a vanished container (no Docker event fires for absence), recording
 * the tampering signals. When the recreate fails, an app with a component that
 * has run on this node is kept, the component down and retried on the restart
 * ladder; an app none of whose components ran here is removed, as a step of the
 * rebuild.
 * @param {string} identifier
 * @param {{installed: object|null, name: string|null}} app The owning app, as appFor found it.
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function recreateMissing(identifier, app, op) {
  const mainAppName = app.name;

  // `container_vanished` is the heaviest tampering signal this node emits and it
  // asserts one thing: a container went away and FluxOS did not take it. FluxOS
  // records each container it takes down before it sends the removal
  // (appsRuntimeState.setRemovedByFluxOs), and an absence FluxOS caused is
  // evidence of nothing. Either way the container is recreated below - only the
  // accusation is withheld. The record is cleared by the create, not by being
  // read here: a recreate that fails leaves the absence FluxOS's.
  let removedByFluxOs;
  try {
    removedByFluxOs = await appsRuntimeState.isRemovedByFluxOs(identifier);
  } catch (err) {
    log.warn(`appReconciler - cannot read whether FluxOS removed the missing ${identifier} (${err.message}); deferring rather than treating it as vanished`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (removedByFluxOs) {
    log.info(`appReconciler - ${identifier} is missing because FluxOS removed it; recreating without recording a tampering event`);
  } else {
    await appTamperingDetectionService.recordEvent(mainAppName, 'container_vanished', `Container ${identifier} missing, not found in Docker`);
  }
  try {
    const abortController = new AbortController();
    // a removal that stops the rebuild ends the provision as the cap does
    if (op.signal.aborted) abortController.abort(op.signal.reason);
    else op.signal.addEventListener('abort', () => abortController.abort(op.signal.reason), { once: true });
    let capped = false;
    const capTimer = setTimeout(() => {
      capped = true;
      abortController.abort();
    }, RECREATE_PROVISION_CAP_MS);
    if (capTimer.unref) capTimer.unref();
    // The rebuild holds the app until the provision has stopped, so no step of it
    // can create a container after the app is released.
    try {
      await containerHealthMonitor.recreateMissingContainers(identifier, app.installed, { abortSignal: abortController.signal });
    } catch (error) {
      if (capped) throw new Error(`recreate provisioning exceeded ${Math.round(RECREATE_PROVISION_CAP_MS / 1000)}s, aborted`);
      throw error;
    } finally {
      clearTimeout(capTimer);
    }
    log.info(`appReconciler - recreated missing container ${identifier} (created); enqueuing to start`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreated' });
    // The container is provisioned in Docker 'created' state (installComponent no
    // longer starts) — enqueue so the reconciler's start branch starts it,
    // registers monitoring, and emits firstStart. Coalesces into this in-flight
    // reconcile via dirty, so the start runs on the immediate follow-up pass.
    enqueueComponent(identifier);
    scheduleRetry(identifier, POST_START_VERIFY_MS); // verify it came up attached
  } catch (err) {
    // stopped for a removal, which runs next
    if (err instanceof operationRegistry.OperationPreemptedError) throw err;
    // Removal must be justified by the state of the world NOW, not at
    // classification time: a whole recreate attempt (image pull - up to
    // minutes) sits between them, during which a redeploy can legitimately
    // create the container (hasOperationLease is only sampled at reconcile
    // entry), or our own recreate can fail AFTER creating it (start/network
    // step). If the container exists, the failure is moot: no tamper events,
    // no removal - retry shortly and converge on the actual state.
    const containerExistsNow = await dockerService.getDockerContainer(identifier).catch(() => undefined);
    if (containerExistsNow) {
      log.info(`appReconciler - recreate of ${identifier} failed (${err.message}) but the container now exists; skipping removal`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    // A database that did not answer says nothing about the container: the
    // recreate never got as far as building it.
    if (dbHelper.isDatabaseError(err)) {
      log.warn(`appReconciler - recreate of ${identifier} could not read what it needs (${err.message}); retrying, not removing`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    log.error(`appReconciler - failed to recreate ${identifier}: ${err.message}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreateFailed', reason: err.message });
    await appTamperingDetectionService.recordEvent(mainAppName, 'recreation_failed', `Container recreation failure: ${err.message}`);
    if (appTamperingDetectionService.isNetworkMissingError(err.message)) {
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_pruned', `Docker network missing during recreation: ${err.message}`);
    }
    // An app with a component that has run here is kept, the failed component down
    // and its recreate retried on the ladder: a recreate that fails (an image that
    // cannot be pulled, a bad update, a registry blip) is no reason to delete an
    // established app and its data. An app none of whose components has run here
    // is a failed install, and is removed. A record that cannot be read decides
    // nothing.
    let ranHere;
    try {
      ranHere = await appHasRunHere(app.installed, identifier);
    } catch (stateError) {
      log.warn(`appReconciler - whether ${mainAppName} has run here could not be read (${stateError.message}); retrying, not removing`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    if (ranHere) {
      await appsRuntimeState.recordRestart(identifier);
      const wait = Math.max(await appsRuntimeState.restartWaitMs(identifier), MANAGED_RETRY_MS);
      log.warn(`appReconciler - ${identifier} could not be recreated but ${mainAppName} has run here; keeping it (down) and retrying in ${Math.round(wait / 1000)}s`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreateFailedKept', waitMs: wait });
      scheduleRetry(identifier, wait);
      return;
    }
    // A never-proven component that cannot even be rebuilt is a failed install. While
    // the install converge is open the verdict belongs to the installer: resolve
    // 'failed' so its rollback owns the teardown and the fluxappinstallingerror
    // broadcast. An uninstall issued from here would race that open converge — the
    // row disappears, the next pass no-ops, and onSettled would hand the installer a
    // 'settled' verdict for an app that was just removed.
    if (convergeWaiters.has(identifier)) {
      // ...unless the rebuild failed because the registry could not be REACHED
      // (transient class, tagged at the pull/verify source). That is a node
      // condition, not a verdict on the app: resolve 'provisional' (never rolls
      // back, no error broadcast, no spawn bench) and keep re-driving the
      // recreate ourselves - unlike 'failed', no rollback owns this component.
      if (err.registryErrorClass === 'transient') {
        log.warn(`appReconciler - ${identifier} recreate blocked by an unreachable registry; provisional (retrying)`);
        resolveConverge(identifier, 'provisional');
        scheduleRetry(identifier, MANAGED_RETRY_MS);
        return;
      }
      resolveConverge(identifier, 'failed');
      return;
    }
    log.warn(`REMOVAL REASON: Container recreation failure (never ran here) - ${mainAppName} (appReconciler)`);
    const removal = await appUninstaller.uninstallApplication(mainAppName, { broadcastRemoval: true });
    if (removal.status === appUninstaller.UninstallStatus.FAILED) {
      // The removal errored; the app is still in a bad state, so retry the reconcile
      // rather than assume it's gone. A PENDING removal stays sent and runs on its own.
      log.warn(`appReconciler - removal of ${mainAppName} ${removal.status} (${removal.reason}); scheduling retry`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
    }
  }
}

/**
 * Recreate a container that was removed to clear a detached network endpoint.
 * Deliberately NOT recreateMissing: a failure here must not escalate to
 * uninstalling the whole app (the trigger is a transient host-networking
 * conflict, not tampering). On failure we just re-arm a retry; the next pass
 * paces it on the heal ladder. The container is created, not started: the pass
 * this enqueues starts it against the desired state. The durable heal-removal flag
 * is NOT cleared here: only seeing the container back proves the heal worked.
 * @param {string} identifier
 * @param {{installed: object|null, name: string|null}} app The owning app, as appFor found it.
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function recreateForNetworkHeal(identifier, app, op) {
  const mainAppName = app.name;
  try {
    // allowVolumeCreation: false — creating a volume REFORMATS it (fallocate +
    // mke2fs). We removed a live container whose data was intact, so a recreate
    // that cannot verify the volume must fail and be retried - never wipe it.
    await containerHealthMonitor.recreateMissingContainers(identifier, app.installed, { allowVolumeCreation: false, abortSignal: op.signal });
    log.info(`appReconciler - recreated ${identifier} to clear a detached network endpoint`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreated', reason: 'networkDetached' });
    // The container is provisioned in Docker 'created' state (installComponent
    // never starts) — enqueue so the reconciler's start branch starts it,
    // registers monitoring, notifies the network, and arms the post-start
    // attachment verify.
    enqueueComponent(identifier);
  } catch (err) {
    // stopped for a removal, which runs next
    if (err instanceof operationRegistry.OperationPreemptedError) throw err;
    // Same diagnostics the vanished path emits - minus the uninstall escalation.
    // Without these a heal-removed container whose recreate keeps failing (e.g. its
    // network was pruned in the meantime) would loop with no operator-visible signal.
    log.error(`appReconciler - failed to recreate ${identifier} after network detach: ${err.message}; will retry (app NOT uninstalled)`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkHealRecreateFailed', reason: err.message });
    await appTamperingDetectionService.recordEvent(mainAppName, 'recreation_failed', `Container recreation failure after network detach: ${err.message}`).catch(() => {});
    if (appTamperingDetectionService.isNetworkMissingError(err.message) && !networkPrunedNoted.has(identifier)) {
      networkPrunedNoted.add(identifier);
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_pruned', `Docker network missing while recreating ${identifier}: ${err.message}`).catch(() => {});
    }
    scheduleRetry(identifier, MANAGED_RETRY_MS);
  }
}

/**
 * Drops all bookkeeping for a healthy container: the in-memory episode markers and
 * the durable heal state (the "I removed this on purpose" flag and the heal ladder).
 * Called whenever the container is seen to EXIST and not be detached - existing is
 * what makes the removal flag stale, so this must not be gated on `running`, or the
 * flag would leak on every path that leaves the container stopped (an activeStandby component
 * awaiting its controller, an operator stop) and would then divert a later, genuine
 * disappearance away from the vanished path forever.
 */
async function clearNetworkHealState(identifier) {
  networkDetachedNoted.delete(identifier);
  networkPrunedNoted.delete(identifier);
  detachedSince.delete(identifier);
  await appsRuntimeState.clearNetworkHeal(identifier);
}

/**
 * Whether a detached container can actually be recreated after we destroy it.
 * The heal removes FIRST and recreates second, so every precondition of the
 * recreate must hold BEFORE the remove - otherwise we turn a partially-alive
 * container into a permanently gone one. Returns null when it is safe to proceed,
 * or a reason string.
 */
async function networkHealBlocker(identifier, installed) {
  // A stateless component (persistentStorage.sizeGb 0) has no volume at all, so
  // "cannot verify a mount" is its permanent normal state — blocking on it would
  // make such a container unhealable forever. Resolve the same domain object the
  // recreate installs from and ask it. A spec that cannot be read is left to the
  // volume check below, which fails closed.
  const spec = installed
    ? await getLocalComponentSpec(identifier, installed).catch(() => null)
    : null;
  if (spec && spec.comp && spec.comp.isStateless) return null;

  // The recreate refuses to create/reformat a volume (allowVolumeCreation: false),
  // so an unverifiable volume means it would fail AFTER we destroyed the container.
  // Check the same thing the recreate checks, before committing. (Recreatability of
  // the spec itself is already proven: spec.deployment was built from the installed
  // app by getLocalComponentSpec, the same domain object the recreate installs from.)
  const volumeMounted = await volumeService
    .verifyAppVolumeMount(identifier)
    .catch(() => false);
  if (!volumeMounted) {
    return 'its data volume cannot be verified as mounted, so the recreate would fail';
  }
  return null;
}

/**
 * Heals a container that looks running-but-detached from its own docker network:
 * confirm it (settle + re-inspect), require its network to still exist, then
 * force-remove (keeping bind-mounted data) and recreate with a fresh endpoint.
 * Force-remove is required because the recreate path (appDockerCreate) 409s on an
 * existing container name; `docker network connect` on a live container does not
 * restore published host ports, so only a recreate fully heals it.
 */
async function healDetachedNetwork(identifier, app, networkName = null) {
  const mainAppName = app.name;
  // Confirm in-pass: a detached read can be transient (dockerd mid-restart, the
  // brief window before an endpoint gets its IP). Settle, then look again, and
  // only destroy on a state that survived the gap.
  log.warn(`appReconciler - ${identifier} appears detached from its docker network; confirming before acting`);
  await serviceHelper.delay(NETWORK_DETACH_CONFIRM_MS);
  const confirmed = await observedContainerState(identifier);
  if (!confirmed.reachable || confirmed.indeterminate || !confirmed.exists || !confirmed.running) {
    // docker went unhappy, or the container is no longer running: nothing here can
    // be justified on this read. The next pass reconciles whatever it actually is.
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (!dockerService.isContainerDetachedFromNetwork(confirmed.attachment)) {
    log.info(`appReconciler - ${identifier} is attached after all; no heal needed`);
    await clearNetworkHealState(identifier);
    return;
  }
  const { networkMode } = confirmed.attachment;

  // The detach must also have PERSISTED. A dockerd restart (live-restore) can serve
  // a successful inspect before libnetwork has re-populated endpoint IPs, and the
  // reconnect sweep enqueues everything at that moment - without a real settle
  // window we would rebuild every container on the node.
  if (!detachedSince.has(identifier)) {
    detachedSince.set(identifier, Date.now());
    log.warn(`appReconciler - ${identifier} detached; waiting for it to persist before healing`);
    scheduleRetry(identifier, DETACHED_PERSIST_MS);
    return;
  }
  const detachedFor = Date.now() - detachedSince.get(identifier);
  if (detachedFor < DETACHED_PERSIST_MS) {
    scheduleRetry(identifier, DETACHED_PERSIST_MS - detachedFor);
    return;
  }

  // Several containers detached at once is a daemon-level fault, not N stale
  // endpoints. Force-removing the node's whole workload on that read is never the
  // right answer - say so loudly and wait for the daemon to settle instead.
  if (detachedSince.size >= DETACH_STORM_THRESHOLD) {
    log.error(`appReconciler - ${detachedSince.size} containers look detached at once; treating this as a docker-level fault and NOT recreating any of them (including ${identifier})`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkDetachStorm', count: detachedSince.size });
    scheduleRetry(identifier, NETWORK_PRUNED_RETRY_MS);
    return;
  }

  // The recreate below attaches the new container to this network, so it has to
  // exist first. Absence must still be PROVEN: a failed network read is not
  // evidence of a missing network, and destroying a container on a bad read
  // leaves it gone and unrecreatable.
  const networkState = await dockerService.dockerNetworkState(networkMode);
  if (networkState === 'unknown') {
    log.warn(`appReconciler - cannot determine whether ${networkMode} exists; deferring the heal of ${identifier}`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (networkState === 'absent') {
    // Still worth recording once: an app network does not disappear on its own,
    // and whatever removed it acted from outside this node's lifecycle.
    if (!networkPrunedNoted.has(identifier)) {
      networkPrunedNoted.add(identifier);
      log.error(`appReconciler - ${identifier} detached because its network ${networkMode} is missing; rebuilding it before the heal`);
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_pruned', `Network ${networkMode} missing while ${identifier} runs detached`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkPruned' });
    }
    // Rebuilding it is this node's job, not an operator's - the network exists
    // because the app is installed. Until this could be done the heal had to
    // park here, since a remove it could not follow with a recreate would take
    // the container from partially-alive to gone.
    try {
      await appDockerNetwork.ensureAppNetworkPresent(mainAppName, networkName);
    } catch (err) {
      log.error(`appReconciler - cannot rebuild ${networkMode} for ${identifier} (${err.message}); leaving the container in place`);
      scheduleRetry(identifier, NETWORK_PRUNED_RETRY_MS);
      return;
    }
  }
  networkPrunedNoted.delete(identifier);

  await rebuildOntoNetwork(identifier, app, {
    action: 'networkDetached',
    why: 'running but not attached to its docker network; clearing the stale endpoint',
    blockedWhy: 'runs detached',
    recordAnomaly: async () => {
      if (networkDetachedNoted.has(identifier)) return;
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_detached', `Container ${identifier} running with no network endpoint on its own network`);
      networkDetachedNoted.add(identifier);
    },
  });
}

/**
 * Remove a container whose network binding cannot be repaired in place, and
 * recreate it. Shared by the two ways that happens: a running container holding
 * a stale libnetwork endpoint, and a container of any run state bound to a
 * network id that no longer exists.
 *
 * The remove is destructive, so every precondition is checked BEFORE it: the
 * volume must be verifiable, the heal ladder must permit an attempt, and no other
 * operation may hold the container. Recreation runs with allowVolumeCreation
 * false, so a transient volume-verify failure can never reformat the app's data.
 *
 * @param {string} identifier component identifier
 * @param {{installed: object|null, name: string|null}} app the owning app, resolved
 *   once at reconcile entry and carried here rather than looked up again
 * @param {{action: string, why: string, blockedWhy: string, recordAnomaly?: function}} desc
 */
async function rebuildOntoNetwork(identifier, app, {
  action, why, blockedWhy, recordAnomaly = null, detail = null,
}) {
  // Never destroy what we cannot rebuild: every precondition of the recreate must
  // hold BEFORE the remove, or this turns a half-alive container into a gone one.
  const blocker = await networkHealBlocker(identifier, app.installed);
  if (blocker) {
    log.error(`appReconciler - ${identifier} ${blockedWhy} but must NOT be recreated: ${blocker}; leaving the container in place (app NOT touched)`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkHealBlocked', reason: blocker });
    scheduleRetry(identifier, NETWORK_PRUNED_RETRY_MS);
    return;
  }

  // Paced on its OWN durable ladder (0, 30s, 5m, 15m, 30m cap), not the crash one:
  // a container that keeps coming back broken is retried forever but at a decaying
  // rate, without holding down (or being held down by) the restart backoff.
  const wait = await appsRuntimeState.networkHealWaitMs(identifier);
  if (wait > 0) {
    log.warn(`appReconciler - ${identifier} still needs a network rebuild, backing off ${Math.round(wait / 1000)}s before the next attempt`);
    scheduleRetry(identifier, wait);
    return;
  }

  // The ONLY ownership sample was at reconcile entry, and everything above this
  // point - the settle, the inspects, the network probe, the volume check - has
  // taken seconds. A redeploy/backup/uninstall may have taken a lease on the
  // container in the meantime, and force-removing it from under them is exactly
  // what the lease check exists to prevent. Re-check at actuation time (the same
  // re-read-before-acting discipline the controller verdict and recreateMissing use).
  if (isManagedElsewhere(identifier, app.name)) {
    log.info(`appReconciler - ${identifier} was taken over by another operation during the heal confirmation; aborting the recreate`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  // The remove and the recreate are one rebuild, an operation on the app: a backup
  // or restore reads and replaces the volume it rebuilds the container over.
  await rebuildHolding(identifier, app.name, (op) => clearStaleEndpoint(identifier, app, {
    action, why, recordAnomaly, detail,
  }, op));
}

/**
 * Removes a container that cannot reach its docker network and recreates it,
 * holding its app.
 * @param {string} identifier
 * @param {{installed: object|null, name: string|null}} app The owning app, as appFor found it.
 * @param {{action: string, why: string, recordAnomaly?: function, detail?: object}} desc
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function clearStaleEndpoint(identifier, app, {
  action, why, recordAnomaly = null, detail = null,
}, op) {
  log.warn(`appReconciler - ${identifier} ${why}`);
  fluxEventBus.publish('reconciler:actuated', { identifier, action, ...(detail && { detail }) });

  try {
    // Record the anomaly (once per episode) and the durable "I removed this on
    // purpose" flag BEFORE the remove: if FluxOS restarts in the window between the
    // remove and the recreate, the flag is the only thing that tells the next process
    // the absence was ours - without it, the vanished path records a false tampering
    // event and can uninstall the whole app on a failed recreate. The marker is only
    // set AFTER a successful record, so a failed write does not suppress the event.
    if (recordAnomaly) await recordAnomaly();
    await appsRuntimeState.recordNetworkHealAttempt(identifier);
    await appsRuntimeState.setNetworkHealRemoval(identifier, true);
  } catch (err) {
    // These writes are what make the remove safe and paced, so a failure must abort
    // it - and must re-arm a retry, or the container stays broken until the hourly
    // sweep (every other failure path here paces its own retry).
    log.error(`appReconciler - cannot record the network heal of ${identifier} (${err.message}); not removing the container, will retry`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // Stop the per-minute stats monitor before removing the container (mirrors the
  // uninstaller). Otherwise its interval runs against a gone container, leaking and
  // error-spamming. The recreate re-establishes it via startAppMonitoring.
  appInspector.stopAppMonitoring(identifier, true);
  try {
    // v=false: Flux data lives on bind mounts; the recreate reuses them without
    // volume creation (enforced: recreateForNetworkHeal passes allowVolumeCreation
    // false).
    await dockerService.appDockerForceRemove(identifier, false);
  } catch (err) {
    // The container is still there (or partially removed): put monitoring back so a
    // container we did NOT manage to remove is not left unmonitored. The heal flag
    // stays set on purpose - the remove may have partially succeeded, and a stale
    // flag only keeps us on the recreate path (never the uninstall one).
    appInspector.startAppMonitoring(identifier);
    log.error(`appReconciler - failed to remove ${identifier}: ${err.message}; will retry`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  await recreateForNetworkHeal(identifier, app, op);
}

/**
 * Recreates a component's missing container, holding its app: on the network-heal
 * ladder when FluxOS removed it to clear a stale endpoint, as a vanished container
 * otherwise.
 * @param {string} identifier
 * @param {{installed: object|null, name: string|null}} app The owning app, as appFor found it.
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function rebuildMissing(identifier, app, op) {
  // Durable, so it survives a FluxOS restart mid-heal: if WE removed this
  // container to clear a stale endpoint, its absence is not tampering. Keep
  // recreating it - paced on the heal ladder, never escalating to the vanished
  // path's uninstall-on-failure. Only a container that vanished by other means
  // takes that path.
  let healRemoved;
  try {
    healRemoved = await appsRuntimeState.isNetworkHealRemoval(identifier);
  } catch (err) {
    // We cannot tell whether we removed this container ourselves. Guessing "no" is
    // the destructive guess: it records a false tampering event and can uninstall
    // the whole app on a failed recreate. Defer until the state is readable.
    log.warn(`appReconciler - cannot read the heal state of the missing ${identifier} (${err.message}); deferring rather than treating it as vanished`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (healRemoved) {
    const wait = await appsRuntimeState.networkHealWaitMs(identifier);
    if (wait > 0) {
      log.warn(`appReconciler - ${identifier} awaiting recreation after a network heal, backing off ${Math.round(wait / 1000)}s`);
      scheduleRetry(identifier, wait);
      return;
    }
    try {
      await appsRuntimeState.recordNetworkHealAttempt(identifier);
    } catch (err) {
      // unpaced retries would hammer the recreate; defer instead
      log.error(`appReconciler - cannot pace the heal recreate of ${identifier} (${err.message}); will retry`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    await recreateForNetworkHeal(identifier, app, op);
    return;
  }
  await recreateMissing(identifier, app, op);
}

/**
 * Defers a component another subsystem owns: until the operation holding its app
 * ends, or, for the other owners, for MANAGED_RETRY_MS.
 * @param {string} identifier
 * @param {string|null} appName The component's app, as appFor found it.
 */
function deferManaged(identifier, appName) {
  if (heldByConstruction(appName)) deferUntilReleased(identifier, appName);
  // eslint-disable-next-line no-use-before-define
  else scheduleRetry(identifier, MANAGED_RETRY_MS);
}

// --- the reconcile -------------------------------------------------------

async function reconcile(identifier) {

  // Whose container is this? Asked ONCE, of the stores that state it, and handed
  // to every step below. A pass that re-asked per step could get two answers -
  // the app can be uninstalled underneath it - and act on the wrong one.
  let app;
  try {
    app = await appFor(identifier);
  } catch (err) {
    // A DB read failure is transient, not "not installed": defer rather than drop
    // the component's recovery, or worse, read absence as a vanished container.
    log.warn(`appReconciler - ${identifier} identity read failed, deferring: ${err.message}`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  const mainAppName = app.name;

  if (isManagedElsewhere(identifier, mainAppName)) {
    fluxEventBus.count('reconciler:deferred', identifier, 'managedElsewhere');
    deferManaged(identifier, mainAppName);
    return;
  }

  let spec;
  try {
    spec = app.installed ? await getLocalComponentSpec(identifier, app.installed) : null;
  } catch (err) {
    // transient failure reading the local spec (e.g. a momentary DB blip): defer and
    // retry rather than dropping the component's recovery as if it were uninstalled.
    log.warn(`appReconciler - ${identifier} spec read failed, deferring: ${err.message}`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (!spec) {
    // No hosted instance holds this component. Before concluding "not installed", check
    // the OTHER durable desired state: GONE. Every permanent removal marks the instance
    // owed (+ condemn stamps) before anything is torn down, so a component whose instance
    // is marked owed is not "uninstalled" - it is mid-removal, and its desired state is
    // fully gone. Drive the (idempotent) teardown to completion here, retrying with
    // backoff on a partial pass. This makes removal a converged desired state rather than
    // a one-shot job re-driven only at the next boot.
    //
    // Driven by the instance appFor found through this component's identifier: a
    // replica-targeted removal marks that instance alone, so the name alone would
    // not say which.
    const removal = app.owedTeardown
      ? await appUninstaller.driveOwedTeardown(app.owedTeardown)
      : { status: 'none', attempts: 0 };
    if (removal.status === 'removed') {
      silentHoldSince.delete(identifier);
      stoppedReasonAnnounced.delete(identifier);
      log.info(`appReconciler - ${identifier} teardown converged; component is gone`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'removed' });
      return;
    }
    if (removal.status === 'deferred') {
      const wait = removalBackoffMs(removal.attempts);
      log.warn(`appReconciler - ${identifier} removal owed, not yet converged (attempt ${removal.attempts}); retrying in ${Math.round(wait / 1000)}s`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'removalDeferred', attempts: removal.attempts });
      scheduleRetry(identifier, wait);
      return;
    }
    silentHoldSince.delete(identifier);
    stoppedReasonAnnounced.delete(identifier);
    // drop the in-memory heal markers for a gone app (its durable runtime-state doc
    // is dropped by the uninstaller via appsRuntimeState.remove)
    networkDetachedNoted.delete(identifier);
    networkPrunedNoted.delete(identifier);
    detachedSince.delete(identifier);
    log.info(`appReconciler - ${identifier} not installed here, nothing to enforce`);
    return;
  }

  if (spec.missingComponent) {
    log.error(`appReconciler - ${identifier} does not match any component of its installed deployment, not reconciling`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'missingComponent' });
    return;
  }

  // Invalid containerData (e.g. a sync flag on a non-primary mount, or an index-ref
  // primary): the spec can never be actuated — volume construction would throw — so
  // fail loud and stop. Do NOT scheduleRetry (retrying cannot fix an invalid spec)
  // and do NOT attempt a start. The hourly sweep re-surfaces it, so it stays visible
  // rather than silently looping "not ready".
  if (spec.invalidSpec) {
    log.error(`appReconciler - ${identifier} has invalid containerData, not reconciling: ${spec.invalidReason}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'invalidSpec', reason: spec.invalidReason });
    return;
  }

  // The component's data volume is level-based desired state owned HERE, not by
  // a @reboot crontab (unreconciled - its silent loss left volumes unmounted
  // after reboot). It must be mounted before ANY actuation touches the app dir:
  // mount-path creation or a container start against the bare
  // mountpoint writes to the host filesystem instead of the volume. It matters
  // even while the container stays stopped - an activeStandby or syncFirst component's syncthing
  // folder lives on it. An app whose volume cannot be mounted stays inert.
  // A stateless component (persistentStorage.sizeGb 0) has no volume and no app
  // dir, so there is nothing to mount and nothing an actuation could write to
  // the bare host path — the hazard this gate exists for cannot arise. Without
  // the exemption its volume reads as permanently missing: all actuation defers
  // forever AND every pass records a volume_missing tampering event.
  const volumeMount = spec.comp.isStateless
    ? { mounted: true, alreadyMounted: true }
    : await volumeService.ensureAppVolumeMounted(identifier);
  if (!volumeMount.mounted) {
    // A stop takes nothing from the app dir, and deferring it would leave the
    // container running over a missing volume with the mount-safety hold
    // unenforceable - the incident's app kept running through the gutted
    // window exactly this way. Honor a pending stop; defer everything else.
    //
    // Paused counts: observedContainerState reports a paused container as not running,
    // and this branch returns before the paused normalisation below is ever
    // reached - skipping the stop here would leave a frozen container over the
    // missing volume with nothing left to release it. docker stop works on a
    // paused container.
    // The operator's stop counts here for the same reason the controller's does,
    // and is the more urgent of the two: a volume that will not mount is the state
    // support reaches for a stop IN, so a stop that waits for the mount to come
    // back is a stop that never arrives when it is wanted. It outranks the
    // controller everywhere else in this pass (see effectiveDesiredRunning) and
    // reading only the controller here was the one place it did not.
    const operatorStop = await appsRuntimeState.operatorStopState(identifier);
    const leaving = leavingCopies.has(identifier);
    // A LOST grant is a pending stop too (desired:false only — a bounded
    // grant-unknown defer is not), or a deposed master would keep writing
    // over a missing volume exactly like the incident's app did.
    const grantLost = (await mastershipGrantGate.grantVerdict(identifier, spec.comp))?.desired === false;
    if (operatorStop.stopped || leaving || controllerDesired.get(identifier) === 'stopped' || grantLost) {
      try {
        const actualNow = await observedContainerState(identifier);
        if (actualNow.reachable && !actualNow.indeterminate && (actualNow.running || actualNow.paused)) {
          // Only an operator asks for a hard kill; every other stop reason is a
          // drain. Carried through here too, or an appkill against an unmounted
          // volume quietly becomes a graceful stop.
          const forceKill = operatorStop.stopped && operatorStop.force === true;
          // Precedence follows the guard above: the operator outranks a copy being
          // handed back, which outranks the controller, which outranks a lost grant.
          let reason = 'grantLost';
          if (operatorStop.stopped) reason = 'operatorStopped';
          else if (leaving) reason = 'leavingCopy';
          else if (controllerDesired.get(identifier) === 'stopped') reason = 'controllerDesired';
          log.info(`appReconciler - ${identifier} data volume unavailable but a stop is desired; ${forceKill ? 'killing' : 'stopping'} the container`);
          if (forceKill) {
            await dockerService.appDockerKill(identifier);
          } else {
            await dockerService.appDockerStop(identifier);
          }
          await appsRuntimeState.setStoppedByReconciler(identifier, true);
          appInspector.stopAppMonitoring(identifier, false);
          fluxEventBus.publish('reconciler:actuated', {
            identifier, action: 'stopped', reason, forced: forceKill,
          });
        }
      } catch (err) {
        log.error(`appReconciler - ${identifier} stop under unavailable volume failed: ${err.message}`);
      }
    }
    log.error(`appReconciler - ${identifier} data volume not mounted (${volumeMount.reason}); deferring all actuation`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'volumeUnavailable', reason: volumeMount.reason });
    // A mount fault is recorded under the same name the boot sweep uses, so a
    // fleet query for an event sees a node whether the fault was there at boot
    // or arose mid-run. Once per distinct reason per component, not every retry.
    const faultKey = String(volumeMount.reason).split(':')[0];
    if (volumeFaultNoted.get(identifier) !== faultKey) {
      volumeFaultNoted.set(identifier, faultKey);
      await appTamperingDetectionService.recordEvent(
        mainAppName,
        appTamperingDetectionService.classifyVolumeFault(volumeMount.reason),
        `Volume for ${identifier} not mountable: ${volumeMount.reason}`,
      );
    }
    if (!unmountedSince.has(identifier)) unmountedSince.set(identifier, performance.now());
    if (performance.now() - unmountedSince.get(identifier) >= NODE_DOWN_GRACE_MS) {
      log.warn(`REMOVAL REASON: Volume not mounted for the node-down grace (${volumeMount.reason}) - ${mainAppName} (appReconciler)`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'volumeGivenUp', reason: volumeMount.reason });
      const removal = await appUninstaller.uninstallApplication(mainAppName, { forceKill: true, broadcastRemoval: true });
      if (removal.status === appUninstaller.UninstallStatus.FAILED) {
        log.warn(`appReconciler - removal of ${mainAppName} ${removal.status} (${removal.reason}); scheduling retry`);
        scheduleRetry(identifier, VOLUME_MOUNT_RETRY_MS);
      }
      return;
    }
    scheduleRetry(identifier, VOLUME_MOUNT_RETRY_MS);
    return;
  }
  volumeFaultNoted.delete(identifier);
  unmountedSince.delete(identifier);
  if (!volumeMount.alreadyMounted) {
    log.info(`appReconciler - mounted data volume for ${identifier}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'volumeMounted' });
  }

  const actual = await observedContainerState(identifier);

  // docker unreachable (e.g. dockerd restarting): defer rather than misread the
  // container as vanished and recreate/uninstall it. A reconnect sweep and this
  // retry both re-reconcile once docker is back.
  if (!actual.reachable) {
    log.warn(`appReconciler - docker unreachable for ${identifier}, deferring reconcile`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // inspect failed but docker's own list shows the container exists: transient
  // inspect failure - defer, the next inspect succeeds (its run-state is
  // unknown right now, so neither start nor stop can be justified)
  if (actual.indeterminate) {
    log.warn(`appReconciler - ${identifier} inspect failed but the container exists, deferring reconcile`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // NORMALISE A PAUSED CONTAINER BEFORE DECIDING ANYTHING ELSE.
  //
  // Paused is a state nothing downstream can act on. It is not startable -
  // docker refuses with "cannot start a paused container, try unpause instead" -
  // and appDockerUnpause was retired with the rest of pause, so no primitive
  // remains that releases one directly. Left alone it is invisible and permanent.
  //
  // Stopping it converts an unrecognised state into a known one: docker stop
  // works on a paused container and leaves it exited. From there this function
  // needs no special case at all - the branches below start it on the normal path
  // (with the backoff pacing, the mount-path recreation, the controller re-read
  // and the CFS burst reapplication that appDockerStart owns), or leave it
  // stopped if that is what is wanted. Handled ahead of the desired-state branch
  // deliberately, so it is correct in both directions rather than only when the
  // component is meant to be running.
  //
  // Nothing can create a paused container from here on - pause is retired - so
  // this exists for the ones that already are, and for those a node that has not
  // upgraded yet can still make during the rollout. A daemon or host restart
  // clears them too (they come back exited), but a FluxOS restart does not, and
  // that is the one an upgrade performs.
  if (actual.paused) {
    log.warn(`appReconciler - ${identifier} is paused, which nothing can act on; stopping it so it can be reconciled normally`);
    try {
      await dockerService.appDockerStop(identifier);
      appInspector.stopAppMonitoring(identifier, false);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'unpaused' });
    } catch (err) {
      log.error(`appReconciler - failed to stop the paused ${identifier}: ${err.message}; retrying. No FluxOS primitive releases a paused container - manual remedy on the node: docker unpause ${dockerService.getAppIdentifier(identifier)}`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    // The container is exited now, so what was sampled at entry is stale in the
    // one field the branches below read. Re-enqueue rather than reason from it.
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // The heal state says "this container is absent because I removed it". The moment
  // the container exists and is not detached, that is stale - whatever its run state,
  // and whatever the desired state below turns out to be. Clearing here (rather than
  // only on the running+attached path) is what stops the flag leaking on every branch
  // that leaves a container stopped (awaiting-controller g:, operator stop), which
  // would otherwise divert a later, genuine disappearance away from the vanished path.
  // Docker is removing it: whatever is left when it finishes is the next pass's.
  // Until then it is neither present nor gone, and the records of a removal stand.
  if (actual.removing) {
    log.info(`appReconciler - docker is removing ${identifier}; reconciling it once that finishes`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (actual.exists && !dockerService.isContainerDetachedFromNetwork(actual.attachment)) {
    await clearNetworkHealState(identifier);
  }
  // The container exists, so no absence of it is left to account for.
  if (actual.exists) await appsRuntimeState.clearRemovedByFluxOs(identifier);

  // what this pass decides from: a start is carried out only while no opinion has
  // been written since (writeIfUnchanged's rule)
  const opinionWrites = controllerDesired.writes(identifier);
  const selfExitCode = await effectiveExitCode(identifier, actual);
  const { desired, reason, force } = await effectiveDesiredRunning(identifier, spec, selfExitCode);

  // null = a hold: no controller opinion yet for a replicated component, or a dependsOn
  // target that hasn't reached its condition. Neither start nor stop - leave the
  // container as-is until the decider speaks / the dependency comes up (event-driven),
  // but surface the hold once it has outlived any plausible cycle.
  if (desired === null) {
    // awaitingElectedPeer is deliberate and permanent on a non-elected node, so it is
    // announced once like any settled state rather than warned about by age. Any other
    // hold is not a settled stop, so the next stop is announced when it takes effect.
    if (reason === 'awaitingElectedPeer') announceSettledStop(identifier, reason);
    else stoppedReasonAnnounced.delete(identifier);
    if (reason === 'awaitingController' || reason === 'awaitingDependency' || reason === 'awaitingAppDependency') trackSilentHold(identifier, reason);
    return;
  }
  silentHoldSince.delete(identifier);

  if (!desired) {
    if (actual.running) {
      // A hard-kill skips the graceful shutdown window: an operator stop carrying the
      // durable operatorStopForce, or a condemned-with-force (operator hard-cancel,
      // durable condemnedForce). Every other stop (controllerDesired, policy, a
      // graceful condemn) is a graceful appDockerStop.
      //
      // The operator's flag arrives with the decision that read it, from the same
      // document and the same read as the lock itself, so there is no second read on
      // that path to disagree with the first. Only a condemn needs one, because the
      // condemned stamp carries its mode in a field the lock read does not return.
      const condemnedState = reason === 'condemned' ? await appsRuntimeState.getState(identifier) : null;
      const forceKill = reason === 'condemned'
        ? !!(condemnedState && condemnedState.condemnedForce)
        : force === true;
      log.info(`appReconciler - ${identifier} desired stopped, ${forceKill ? 'killing' : 'stopping'}`);
      try {
        if (forceKill) {
          await dockerService.appDockerKill(identifier);
        } else if (requestGracefulStop && await requestGracefulStop(identifier, reason)) {
          // flux-shutdownd owns a graceful drain of this app (Arcane). No docker action
          // here — the 'stopping' LB gate holds subsequent passes until the drain ends.
        } else {
          await dockerService.appDockerStop(identifier);
        }
      } catch (err) {
        if (err.code === 'ETRANSITIONHELD') {
          // A start ('actuating') is mid-flight on this container; don't race the stop.
          // Reschedule so we re-evaluate once it clears — a bare throw would be logged by
          // the queue WITHOUT a retry, stranding the container running when we wanted it
          // stopped.
          log.info(`appReconciler - ${identifier} stop deferred, a start is in flight`);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'stopDeferred', reason: err.message });
          scheduleRetry(identifier, MANAGED_RETRY_MS);
          return;
        }
        throw err;
      }
      // The exit this stop produces is the reconciler's own, not the container's
      // fault: the resume reads the mark instead of the exit code.
      await appsRuntimeState.setStoppedByReconciler(identifier, true);
      // Monitoring follows the container. The per-minute sampler otherwise runs
      // against a stopped container, logging an error a minute until something
      // else happens to stop it.
      appInspector.stopAppMonitoring(identifier, false);
      fluxEventBus.publish('reconciler:actuated', {
        identifier, action: 'stopped', reason, forced: forceKill,
      });
      // the stop above is its own log line; the settled state is announced on the pass
      // that next finds it down, so the reason is stated once the container is actually at rest
      stoppedReasonAnnounced.delete(identifier);
    } else {
      // a pass that found the component where it is meant to be, and why: the
      // only record of a decision to leave a stopped component stopped
      fluxEventBus.count('reconciler:held', identifier, reason);
      announceSettledStop(identifier, reason);
    }
    return;
  }

  stoppedReasonAnnounced.delete(identifier);

  if (actual.running) {
    // A running container is normally "already where we want it" - but a start
    // can succeed while leaving the container attached to NO network when
    // libnetwork holds a stale endpoint from an earlier failed "programming
    // external connectivity" (e.g. a host-port bind conflict on a restart after
    // an unclean reboot). It then runs with no IP, no embedded DNS (cannot
    // resolve sibling components by name) and no published ports, and no future
    // `docker start` repairs it - only a recreate clears the stale endpoint.
    // Verify the attachment (from the inspect observedContainerState already did) before
    // trusting "running"; heal by recreating, confirmed in-pass and paced. This
    // check runs before everything below: a detached container can only be
    // fixed by the heal (no restart repairs a stale endpoint, and converging
    // secondary memberships on a container about to be recreated is churn).
    if (dockerService.isContainerDetachedFromNetwork(actual.attachment)) {
      await healDetachedNetwork(identifier, app, spec.comp?.networkName ?? null);
      return;
    }
    // Steady state is where membership drift surfaces (a recreated linked app,
    // an update that dropped a link, an external disconnect) - converge before
    // the run-state decisions below.
    await reconcileNetworkMembership(identifier, spec, actual);
    // A mesh component whose container was created under one ordinal identity
    // but whose resolved slot now names another (a standby promoted after
    // boot, or a lost double-claim arbitration). Identity is fixed for a
    // container's lifetime, so the cure is a deliberate rebuild under the
    // current identity — the same remove-then-recreate discipline as the
    // network heals, with all of their preconditions (never destroy what
    // cannot be rebuilt, durable removed-on-purpose flag, no-uninstall
    // recreate, own pacing ladder). The registry only serves drifts the mesh
    // pass confirmed across two runs.
    const meshDrift = meshIdentityDrift.driftFor(identifier);
    if (meshDrift) {
      await rebuildOntoNetwork(identifier, app, {
        action: 'meshIdentityRebuild',
        why: `carries mesh identity ${meshDrift.is} but its resolved slot names it ${meshDrift.wants}; recreating under the current identity`,
        blockedWhy: 'carries a stale mesh identity',
        // The direction is the diagnosis: which identity the container carries
        // and which its resolved slot names.
        detail: { is: meshDrift.is, wants: meshDrift.wants },
      });
      return;
    }
    // A durable restart request (operator restart / mount or network repair) is a
    // level, not an action: it raises a generation and this bounces the container
    // once the generation passes the one already actuated, then records it.
    // Level-based and idempotent, so re-running will not re-bounce, and durable, so
    // an operator's restart survives a crash. Not paced by the backoff ladder - a
    // deliberate bounce is not crash recovery, and pacing it is what made six
    // restarts look like an app that could not stay up.
    const restartState = await appsRuntimeState.getState(identifier);
    const desiredGeneration = (restartState && restartState.restartGeneration) || 0;
    const actuatedGeneration = (restartState && restartState.actuatedRestartGeneration) || 0;
    if (desiredGeneration > actuatedGeneration) {
      log.info(`appReconciler - ${identifier} restart requested (generation ${desiredGeneration}); restarting`);
      try {
        await dockerService.appDockerRestart(identifier);
      } catch (err) {
        if (err.code === 'ETRANSITIONHELD') {
          // a stop/kill/remove is mid-flight on this container; don't race it, retry once it clears.
          log.info(`appReconciler - ${identifier} requested restart deferred, a container transition is in flight`);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartRequestedDeferred', reason: err.message });
          scheduleRetry(identifier, MANAGED_RETRY_MS);
          return;
        }
        log.error(`appReconciler - failed to restart ${identifier} on request: ${err.message}; retrying`);
        fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartRequestFailed', reason: err.message });
        scheduleRetry(identifier, MANAGED_RETRY_MS);
        return;
      }
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restarted', reason: 'operatorRequested' });
      // A restart is a start: it can come up detached the same way (stale endpoint
      // born at start time), so re-verify the attachment shortly. Surveillance for
      // a proven component (no converge hold); an unproven one still owes its
      // first-run proof, so there the armed pass must hold.
      scheduleRetry(identifier, POST_START_VERIFY_MS, { holdsSettle: !(restartState && restartState.hasSuccessfullyStarted) });
      // Last, because it throws. The bounce above already happened, so a write
      // failure must not also cost the event and the attachment check a successful
      // restart is owed - it is the record that failed, not the restart.
      //
      // The throw reaches the pass-level retry, which PACES it - a rate, not a
      // bound, and the difference matters. UNHANDLED_FAILURE_RETRIES clears only
      // on a pass that succeeds, so a database that reads but cannot write never
      // records the generation: four bounces over fifteen seconds, then one per
      // hourly sweep for as long as the condition holds. Bounding it needs that
      // condition to be something the node observes centrally rather than each
      // write site discovering it alone, which is its own change.
      await appsRuntimeState.recordRestartGeneration(identifier, desiredGeneration);
      return;
    }
    // A running container whose v9 livenessProbe HEALTHCHECK has failed its retries
    // (docker reports unhealthy) is restarted, paced by the SAME backoff ladder as crash
    // restarts so a permanently-unhealthy container is not restart-looped. The ladder
    // resets on a sustained healthy run (restartWaitMs runningNow). health is null when the
    // component declares no probe, so probe-less apps never enter here.
    if (actual.health === 'unhealthy') {
      const wait = await appsRuntimeState.restartWaitMs(identifier, { runningNow: true });
      if (wait > 0) {
        log.warn(`appReconciler - ${identifier} running but unhealthy, backing off ${Math.round(wait / 1000)}s before restart`);
        fluxEventBus.publish('reconciler:actuated', { identifier, action: 'unhealthyBackoff', waitMs: wait });
        scheduleRetry(identifier, wait);
        return;
      }
      try {
        await dockerService.appDockerRestart(identifier);
      } catch (err) {
        if (err.code === 'ETRANSITIONHELD') {
          // a stop/kill/remove is mid-flight; don't race it, and don't record a restart
          // attempt (a deferral is not one — recording it would advance the backoff
          // ladder spuriously). Retry once the transition clears.
          log.info(`appReconciler - ${identifier} unhealthy restart deferred, a container transition is in flight`);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartUnhealthyDeferred', reason: err.message });
          scheduleRetry(identifier, MANAGED_RETRY_MS);
          return;
        }
        if (err.code === 'ENOCONTAINER') {
          // removed out from under us mid-pass (out-of-band docker rm) — not a crash,
          // so never advances the ladder. The rm's destroy event drives the prompt
          // re-read; this paced retry is only the backstop.
          log.info(`appReconciler - ${identifier} unhealthy restart aborted, the container was removed mid-pass`);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartUnhealthyDeferred', reason: err.message });
          scheduleRetry(identifier, MANAGED_RETRY_MS);
          return;
        }
        // appDockerRestart owns the stop+start; a thrown restart leaves the container in
        // whatever state docker left it. Record the attempt so a persistent failure walks
        // the ladder, then pace the retry rather than hammering, mirroring the failed-start path.
        await appsRuntimeState.recordRestart(identifier);
        log.error(`appReconciler - failed to restart unhealthy ${identifier}: ${err.message}; retrying`);
        fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartUnhealthyFailed', reason: err.message });
        if (await failConvergeIfExhausted(identifier)) return;
        scheduleRetry(identifier, MANAGED_RETRY_MS);
        return;
      }
      // a real restart happened — record it so the backoff ladder paces repeated restarts.
      await appsRuntimeState.recordRestart(identifier);
      log.warn(`appReconciler - ${identifier} restarted (was unhealthy)`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartUnhealthy' });
      if (await failConvergeIfExhausted(identifier)) return;
      // A restart is a start: it can come up detached the same way (stale endpoint
      // born at start time), so re-verify the attachment shortly rather than
      // waiting for the hourly sweep. Surveillance for a proven component (no
      // converge hold); for an unproven one the armed pass also re-drives the
      // first-run proof, so it must hold.
      scheduleRetry(identifier, POST_START_VERIFY_MS, { holdsSettle: !(restartState && restartState.hasSuccessfullyStarted) });
      return;
    }
    // The container is where it should be; monitoring may not be. A stop turns
    // it off, and a stop docker never carried out leaves a running container
    // unmonitored with no later pass to notice.
    appInspector.ensureAppMonitoring(identifier);
    // A stop the reconciler asked for and the container outlived, a drain that
    // never came, says nothing about the container's next exit.
    if (restartState && restartState.stoppedByReconciler) {
      await appsRuntimeState.setStoppedByReconciler(identifier, false);
    }

    // First-run proof: an unproven component latches its proven marker here — a
    // declared probe reporting healthy IS proof; a probe-less service proves by
    // uptime. Until proven, keep a retry armed so the install converge cannot
    // settle on a start that is about to die (onSettled requires a retry-free pass).
    if (!(restartState && restartState.hasSuccessfullyStarted)) {
      if (actual.health === 'healthy') {
        await appsRuntimeState.setSuccessfullyStarted(identifier);
        fluxEventBus.publish('reconciler:actuated', { identifier, action: 'firstRunProven', by: 'probe' });
        return;
      }
      if (actual.health === null) {
        const uptime = actual.startedAt ? Date.now() - actual.startedAt : 0;
        if (uptime >= FIRST_RUN_PROOF_MS) {
          await appsRuntimeState.setSuccessfullyStarted(identifier);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'firstRunProven', by: 'uptime' });
          return;
        }
        scheduleRetry(identifier, Math.max(1000, FIRST_RUN_PROOF_MS - uptime));
        return;
      }
      // probe 'starting': its declared grace period is running — re-check shortly.
      // A probe that never leaves 'starting' rides the converge backstop
      // ('provisional', never a rollback), matching the node-issue philosophy.
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    return; // healthy / starting / probe-less — running and properly attached
  }

  // Everything below brings a container UP - recreating a missing one, or
  // starting one that exists - and every one of those needs the app's docker
  // network to be there. The network can go while the app stays installed (a
  // docker prune, a daemon restart, an operator), and nothing about the
  // container's own state reveals that: a container whose network vanished
  // simply fails to start, forever, because a failed start is not a state any
  // recreate path looks at.
  //
  // So the guarantee lives here, once, above the branches, rather than inside
  // whichever ones happen to recreate. Any future path that runs a container
  // inherits it. Costs one network state read on a pass that was about to
  // actuate anyway, and nothing at all in steady state - a running container
  // returns above this.
  await appDockerNetwork.ensureAppNetworkPresent(mainAppName, spec.comp?.networkName ?? null);

  // Having the network back is not the same as the container being able to reach
  // it. Docker binds a container to the network's ID, so a network rebuilt under
  // the same name is a different network to a container that predates it: its
  // recorded id points at one that no longer exists, and every start fails
  // "network not found" forever. Nothing about that is visible by name - the
  // container still lists the network as its own - so the ids have to be compared.
  // Only a recreate re-binds it.
  if (actual.exists && actual.networkId && actual.networkMode) {
    const liveNetworkId = await dockerService.dockerNetworkId(actual.networkMode);
    // A null read is "cannot tell", never "mismatched": this ends in a destructive
    // remove, so no evidence means leave the container alone.
    if (liveNetworkId && liveNetworkId !== actual.networkId) {
      await rebuildOntoNetwork(identifier, app, {
        action: 'networkRebound',
        why: `bound to a docker network that no longer exists (${actual.networkMode} was rebuilt under a new id); recreating it onto the live one`,
        blockedWhy: 'is bound to a dead docker network',
      });
      return;
    }
  }

  if (!actual.exists) {
    // The recreate is an operation on the app, taken only while nothing else holds
    // it - a backup or restore included: a recreate that cannot find the volume
    // mounted rebuilds it, under the archive being read or the data being replaced.
    // The checkpoint stands before the app is taken.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_RECREATE, identifier);
    await rebuildHolding(identifier, app.name, (op) => rebuildMissing(identifier, app, op));
    return;
  }

  // exists but stopped, should run
  const priorRuntimeState = await appsRuntimeState.getState(identifier);
  // A stop the reconciler made is resumed, not recovered from: the exit code is
  // the stop signal's, so the ladder neither paces the start nor learns from it.
  const resumed = !!(priorRuntimeState && priorRuntimeState.stoppedByReconciler);
  // exitCode null is a container that has never run - an initial start, not a death.
  let proven = !!(priorRuntimeState && priorRuntimeState.hasSuccessfullyStarted);
  // Docker's record of the run that ended proves the component ran here when it
  // lasted the proof window, whether or not a pass saw it running.
  if (!proven && actual.startedAt && actual.finishedAt && actual.finishedAt - actual.startedAt >= FIRST_RUN_PROOF_MS) {
    await appsRuntimeState.setSuccessfullyStarted(identifier);
    proven = true;
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'firstRunProven' });
  }
  // A run that ended because something asked Docker to stop it did not die, whatever
  // its exit code (a stop that outlasts its timeout ends in SIGKILL, 137). The start
  // after it is a deliberate start and, as an owner's start does, begins with a clear
  // ladder. An OOM kill is a death whoever asked for a stop.
  const stopRequested = !actual.oomKilled && await appsRuntimeState.stopRequestedSince(identifier, actual.startedAt);
  if (stopRequested) await appsRuntimeState.clearRestartLadder(identifier);
  const crashed = !resumed && !stopRequested && (!!actual.oomKilled || (actual.exitCode !== null && actual.exitCode !== 0));
  // A clean exit is a proven run: a run-to-completion component that exited 0 has
  // demonstrated viability even though policy wants it running again. Latch before
  // the trial check so a cleanly-exited converging component leaves the trial.
  if (!proven && actual.exitCode === 0) {
    await appsRuntimeState.setSuccessfullyStarted(identifier);
    proven = true;
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'firstRunProven', by: 'cleanExit' });
  }

  if (!proven && convergeWaiters.has(identifier)) {
    // Install trial: bounded attempts at a short fixed pace. The ladder's
    // minutes-long rungs are steady-state protection and would starve the trial.
    if (await failConvergeIfExhausted(identifier, priorRuntimeState)) return;
    const history = (priorRuntimeState && priorRuntimeState.restartHistory) || [];
    const lastAttempt = Math.max(
      history.length ? history[history.length - 1] : 0,
      actual.finishedAt || 0,
      (priorRuntimeState && priorRuntimeState.lastDiedAt) || 0,
    );
    const trialWait = lastAttempt ? Math.max(0, CONVERGE_RETRY_MS - (Date.now() - lastAttempt)) : 0;
    if (trialWait > 0) {
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'trialBackoff', waitMs: trialWait });
      scheduleRetry(identifier, trialWait);
      return;
    }
  } else if (!resumed) {
    // steady state -> restart paced by the ladder, and only when the stop carries
    // evidence of a fault (no sleeping; the worker re-enqueues when the backoff
    // window elapses). A clean exit goes back immediately: it is an
    // operator restarting their own app far more often than it is a crash, and
    // pacing that turns a deliberate restart into what looks like an outage.
    // exitCode null is a container that has never run - an initial start, not a death.
    const wait = await appsRuntimeState.restartWaitMs(identifier, { lastFinishedAtMs: actual.finishedAt });
    if (wait > 0) {
      // name which of the two put it here: a reported fault, or restarts arriving
      // fast enough to be one whatever the exit code said. Support cannot tell
      // these apart from the outside, and the difference decides what they do next.
      const cause = crashed
        ? `exit ${actual.exitCode}${actual.oomKilled ? ' (OOM-killed)' : ''}`
        : 'restarting too fast to be healthy';
      // How far up the ladder this is. waitMs alone cannot say: it is what REMAINS
      // of the rung, and the worker re-enqueues during a wait, so one rung reports
      // several times, each smaller than the last. Two backoffs cannot be compared
      // without it - which is how far a component has escalated, and whether it
      // ever went backwards. Read on the backoff path only, which is a paced
      // restart and therefore cold.
      // For the report only: a failed read leaves the rung unknown, never the wait.
      const backoffState = await appsRuntimeState.getState(identifier).catch(() => undefined);
      const rung = backoffState === undefined ? null : ((backoffState && backoffState.restartHistory) || []).length;
      log.warn(`appReconciler - ${identifier} stopped, ${cause}; backing off ${Math.round(wait / 1000)}s before restart (rung ${rung})`);
      fluxEventBus.publish('reconciler:actuated', {
        identifier, action: 'backoff', waitMs: wait, rung, crashed,
      });
      scheduleRetry(identifier, wait);
      return;
    }
  }

  // Recreate any bind-mount paths removed while the container was stopped (e.g.
  // Syncthing cleanup of a replicated data folder) before starting — otherwise the
  // start fails on a missing mount source and the app backoff-loops forever. A
  // changed ignore set gets a targeted scan: syncthing reloads .stignore only
  // before its next scan/sync, which on an idle folder is the rescan interval.
  const stignoreChanged = await appVolumeService.ensureMountSourcesExist(spec.comp);
  if (stignoreChanged) {
    await syncthingMonitorHelpers.requestFolderScan(spec.comp.syncFolderId);
  }

  // Wire the container's network memberships before it runs: every creation
  // path hands the container to this start in docker 'created' state, so this
  // is the attach-before-first-start guarantee for shareWith links (and heals
  // a stopped container's drift before a restart).
  await reconcileNetworkMembership(identifier, spec, actual);

  // The restart this start satisfies is the one requested before it: read now, so
  // a failed read defers before anything is started, and a restart requested
  // while the start runs is still owed afterwards.
  const startingState = await appsRuntimeState.getState(identifier);
  const pendingGeneration = (startingState && startingState.restartGeneration) || 0;
  const satisfiesRestart = pendingGeneration > ((startingState && startingState.actuatedRestartGeneration) || 0);

  // The grant verdict can flip the same way during the awaits above — a
  // demotion mid-reconcile must not be outrun by a start already in flight.
  // Both a veto and a bounded defer abort here: neither is permission.
  if (await mastershipGrantGate.blocksStart(identifier, spec.comp)) {
    log.info(`appReconciler - ${identifier} grant verdict changed during reconcile, aborting start`);
    return;
  }

  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_START, identifier);
  // condemned can also land during the awaits above (a cancel/expiry between this
  // reconcile's entry-time condemned read and now). Re-read at actuation so a start never
  // races a teardown's condemn — a container started here that the teardown then can't
  // gracefully remove. The teardown drives its own removal, so aborting needs no retry.
  if (await appsRuntimeState.isCondemned(identifier)) {
    log.info(`appReconciler - ${identifier} condemned during reconcile, aborting start`);
    return;
  }
  // A decider writes its opinion outside this single-flight, so one may have been
  // written during the awaits above; starting on what this pass read would undo it
  // (a folder a decider has just stopped). The writer's own enqueue
  // drives the next pass, so not starting here needs no retry. Nothing awaits
  // between this check and the start.
  if ((spec.comp.hasActiveStandbySyncthing() || spec.comp.requiresSyncBeforeStart()) && controllerDesired.writes(identifier) !== opinionWrites) {
    log.info(`appReconciler - ${identifier}: a controller opinion was written during this pass, not starting it`);
    return;
  }
  // firstStart vs restart keys on the durable hasEverStarted marker, read with the
  // restart generation above: a container docker has launched here before is a
  // restart even after a crash; one it never has is a first start. Proven implies
  // started (covers docs persisted before the marker split).
  const firstStart = !(startingState && (startingState.hasEverStarted || startingState.hasSuccessfullyStarted));
  // The attempt is recorded once it is made, whatever it came to: a pass that
  // does not start the component walks no ladder.
  let startError = null;
  try {
    await dockerService.appDockerStart(identifier);
  } catch (err) {
    if (err.code === 'ETRANSITIONHELD') {
      // A stop/kill/remove is mid-flight on this container (e.g. a teardown holds the
      // 'removing' lease). Don't race it, and don't record a restart attempt — a
      // deferral is not one, so it must not advance the backoff ladder. Retry once the
      // transition clears; if it was a teardown, the retry bails at the condemned gate above.
      log.info(`appReconciler - ${identifier} start deferred, a container transition is in flight`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'startDeferred', reason: err.message });
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    if (err.code === 'ENOCONTAINER') {
      // The container was removed out from under us between the state read and the
      // start (an out-of-band docker rm mid-pass). Not a crash — recording it would
      // advance the ladder for a removal the workload didn't cause. The rm's destroy
      // event drives the prompt re-read; this paced retry is only the backstop, and
      // the next pass sees the vanish (recreateMissing).
      log.info(`appReconciler - ${identifier} start aborted, the container was removed mid-pass`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'startDeferred', reason: err.message });
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    startError = err;
  }
  // The ladder paces repeated crashes, so what it records is a start that failed -
  // a start that never runs reaches the ladder by filling the burst window - and a
  // genuine restart. A successful first start is not a restart: seeding the history
  // with it makes the ladder's immediate first-retry rung (index 0) unreachable, and
  // a container that crashes before its first stable run backs off 30s instead of
  // retrying at once. Nor is a start that resumes a stop the reconciler made: its
  // exit code is the signal's, not a crash's.
  if (startError || (!firstStart && !resumed)) await appsRuntimeState.recordRestart(identifier, crashed);
  if (startError) {
    // No die event fires for a failed start (the container never ran), so a
    // dropped throw here leaves the component down until the hourly sweep.
    // Schedule our own retry. A start that never ran carries no exit code, so it
    // is not a fault and does not walk the ladder directly - it reaches the
    // ladder by filling the burst window, which these retries do comfortably
    // (restartBurstCount x MANAGED_RETRY_MS against restartBurstWindowMs). That
    // relationship is what bounds a permanently failing start, and the config
    // comment on the window is where it is stated.
    log.error(`appReconciler - failed to start ${identifier}: ${startError.message}; retrying`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'startFailed', reason: startError.message });
    await failConvergeIfExhausted(identifier);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  // A stop the reconciler made itself is resumed, not recovered from: the start that
  // resumes it clears the mark once it is running.
  if (resumed) await appsRuntimeState.setStoppedByReconciler(identifier, false);
  appInspector.startAppMonitoring(identifier);
  // Under the marker split a first start only proves docker accepted it; the
  // proven marker is latched by the first-run proof pass above.
  if (firstStart) await appsRuntimeState.setEverStarted(identifier);
  // A restart of a container that was already stopped IS this start, so the
  // request is satisfied here. Left pending, the pass that next finds it running
  // would bounce a container the operator has just watched come up.
  log.info(`appReconciler - ${identifier} ${firstStart ? 'started (first start)' : 'restarted'}`);
  fluxEventBus.publish('reconciler:actuated', { identifier, action: firstStart ? 'firstStart' : 'restart', exitCode: actual.exitCode });
  // A mesh component's veth reaches into the container's network namespace,
  // which exists only once the container runs — so the mesh converge rides
  // every successful start of a mesh app's container.
  if (spec.deployment.meshEnabled) {
    meshReconciler.noteAppRuntimeChange(spec.deployment.appName);
  }
  // A start is exactly when a container can come up attached to no network (a stale
  // endpoint left by an earlier failed start). The attachment we hold was sampled
  // BEFORE this start, so verify the new one shortly - otherwise a detached-at-boot
  // container waits for the hourly sweep. For a PROVEN component this is pure
  // surveillance and must not hold a converge open (holdsSettle false - the settle
  // verdict was never a promise beyond the reconciler's standing watch). For an
  // UNPROVEN one the same armed pass drives the first-run proof (the running branch
  // latches on probe-healthy or uptime and re-arms until proven), so there it IS the
  // proof-window hold.
  scheduleRetry(identifier, POST_START_VERIFY_MS, { holdsSettle: !proven });
  // Last, because it throws - the start above already happened, and the record
  // failing must not cost the bookkeeping that start is owed.
  if (satisfiesRestart) {
    await appsRuntimeState.recordRestartGeneration(identifier, pendingGeneration);
  }
}

/**
 * The component identifiers of a set of installed apps.
 *
 * Asked of the deployment view, one app at a time, because that is what decides
 * every container name on this node: an identifier's second segment is the app's
 * IDENTITY, not its name, and the two stop being equal the moment an identity is
 * minted. Building `<component>_<appname>` from the row instead produced ids that
 * matched no container for exactly those apps, so the restart they were asked for
 * was recorded against a key nothing reads and silently never happened. The
 * deployment carries the identifier already built, so there is nothing here to
 * spell.
 *
 * Lenient, per app: getInstalledDeployments logs and answers empty for one whose
 * spec cannot be resolved, which must not cost the rest their components.
 *
 * An app that cannot be resolved is enumerated from the containers docker is
 * already holding for it - selected by the app LABEL rather than by a suffix on
 * the name, for the same reason as above: the name carries the identity, so a
 * suffix test against the app's name matches nothing for a minted one. That
 * source can only see components that EXIST, which is the most that can be known
 * about such an app anyway: a vanished component of one cannot be recreated
 * either, because recreating it needs the spec.
 *
 * The listing is taken once for the whole set, and only if something failed.
 *
 * @param {Array<import('@runonflux/flux-spec-backend').RegisteredSpec>} installed The registered record of each app this node hosts.
 * @returns {Promise<string[]>} Bare component identifiers across every app given
 *   - one spelling whichever source they came from, and the same one the
 *   reconciler queue and appsRuntimeState are keyed on.
 */
async function componentIdsOf(installed) {
  const ids = [];
  const unresolved = [];

  // eslint-disable-next-line no-restricted-syntax
  for (const app of installed) {
    // eslint-disable-next-line no-await-in-loop
    const deployments = await deploymentProvider.getInstalledDeployments(app.name);
    if (!deployments.length) {
      unresolved.push(app);
      // eslint-disable-next-line no-continue
      continue;
    }
    deployments.forEach((deployment) => {
      // Keyed by component name, not an array.
      Object.values(deployment.components).forEach((component) => ids.push(component.identifier));
    });
  }

  if (!unresolved.length) return ids;

  let containers;
  try {
    containers = await dockerService.dockerListContainers(true);
  } catch (err) {
    // The list is returned short rather than refused, so one app's failure
    // cannot cost the resolved apps their sweep. Named at error level because a
    // short list is indistinguishable from a complete one at every call site:
    // the app is simply absent from what the caller acts on.
    log.error(`appReconciler - cannot list containers, dropping unresolvable apps [${unresolved.map((app) => app.name).join(', ')}]: ${err.message}`);
    return ids;
  }

  const { LABEL_KEYS, readLabel } = await specLibs.getSpecBackend();
  const wanted = new Set(unresolved.map((app) => app.name));
  containers.forEach((container) => {
    const row = { labels: container.Labels, name: container.Names && container.Names[0] };
    if (!wanted.has(dockerService.containerAppName(row, LABEL_KEYS))) return;
    // The bare identifier is the exact join key against a DeploymentSpec, and
    // the form the queue this feeds holds.
    const identifier = dockerService.containerIdentifier(row, { LABEL_KEYS, readLabel });
    if (identifier) ids.push(identifier);
  });
  return ids;
}

// --- install converge-wait (direct observer; resolved by the reconcile loop) ---

// Registered with reconcilerQueue: called after each reconcile pass that armed no
// retry and is not re-running (the final pass for that id). A converging component
// that reached a settled verdict (running | legitimately held | stopped-by-policy)
// resolves here. The queue owns the pass loop; the verdict reads engine state.
function onSettled(identifier, { retryArmed }) {
  if (convergeWaiters.has(identifier) && !retryArmed) {
    resolveConverge(identifier, 'settled');
  }
}

function resolveConverge(identifier, verdict) {
  const resolve = convergeWaiters.get(identifier);
  if (!resolve) return;
  convergeWaiters.delete(identifier);
  const timer = convergeBackstops.get(identifier);
  if (timer) {
    clearTimeout(timer);
    convergeBackstops.delete(identifier);
  }
  resolve(verdict);
}

// A converging component that has exhausted its install-trial start attempts with
// no proven run is a failed install — resolve its waiter 'failed' so
// installApplication rolls it back. Attempts = TOTAL container starts: every retry
// and every start-throw records into restartHistory, and the one successful,
// deliberately-unrecorded first start is re-added via hasEverStarted (proven
// implies started, covering docs persisted before the marker split). A genuine
// node issue makes no start attempt, so this never fires (the backstop handles
// that). Returns true when it resolved the verdict, so callers stop actuating —
// the rollback owns the container from here.
async function failConvergeIfExhausted(identifier, priorState = null) {
  if (!convergeWaiters.has(identifier)) return false;
  const rs = priorState ?? await appsRuntimeState.getState(identifier);
  if (rs && rs.hasSuccessfullyStarted) return false;
  const history = (rs && rs.restartHistory) || [];
  const attempts = history.length + (rs && rs.hasEverStarted ? 1 : 0);
  if (attempts >= CONVERGE_FAIL_ATTEMPTS) {
    resolveConverge(identifier, 'failed');
    return true;
  }
  return false;
}

/**
 * Await each just-installed component reaching a settled verdict. Registers a
 * per-component waiter, enqueues a reconcile, and blocks until each resolves:
 * 'settled' (running | legitimately held | stopped-by-policy), 'failed' (it
 * exhausted the install-window start attempts → caller rolls back), or
 * 'provisional' (the anti-hang backstop — a node issue, never rolls back).
 *
 * @param {string[]} ids bare component identifiers of the installed app
 * @param {object} [opts]
 * @param {number} [opts.backstopMs]
 * @returns {Promise<{converged: boolean, failed: string[]}>}
 */
async function awaitConvergence(ids, opts = {}) {
  const backstopMs = opts.backstopMs ?? CONVERGE_BACKSTOP_MS;
  const verdicts = await Promise.all(ids.map((id) => new Promise((resolve) => {
    convergeWaiters.set(id, resolve);
    const timer = setTimeout(() => {
      convergeWaiters.delete(id);
      convergeBackstops.delete(id);
      resolve('provisional');
    }, backstopMs);
    if (timer.unref) timer.unref();
    convergeBackstops.set(id, timer);
    enqueueComponent(id);
  })));
  const failed = ids.filter((id, i) => verdicts[i] === 'failed');
  return { converged: failed.length === 0, failed };
}

/**
 * Enqueue one APP's components, by app name — for callers that hold a name and
 * nothing else (the hourly sweep, boot recovery, reconnect, redeploy recovery).
 *
 * The app is resolved to its component identifiers HERE rather than inside the
 * reconcile pass, so the workqueue only ever holds components — the single thing
 * the reconciler actuates. The identifiers come off the installed rows, which
 * record them exactly so this is a lookup: no spec build, no decryption, and
 * therefore nothing to defer. Rows written before that index existed fall back to
 * the deployment layer, which is the only other place that knows them.
 *
 * Never rejects: producers fire this without awaiting, and one app that cannot be
 * resolved must not take a sweep — or an unhandled rejection — with it.
 *
 * @param {string} name
 */
async function enqueueApp(name) {
  let identifiers = [];
  try {
    identifiers = (await appRecords.instanceResources().instancesOf(name)).flatMap((resources) => resources.identifiers());
    if (identifiers.length === 0) {
      const inst = await appRecords.hostedInstances().byName(name);
      // Not installed here: nothing to converge. A row-deleted app mid-removal is
      // driven per component by the uninstaller and replayed at boot from the owed
      // records, neither of which needs this path.
      if (!inst) return;
      const installedViews = await deploymentProvider.installedDeployments(inst);
      const deployments = installedViews.length > 0
        ? installedViews
        : [await deploymentProvider.buildDeployment(inst, { replica: null })];
      identifiers = deployments.flatMap((d) => d.componentEntries().map(([, c]) => c.identifier));
    }
  } catch (err) {
    // Transient (DB blip, or an enterprise spec whose key isn't loaded yet): the next
    // tick re-drives it. Never act on, nor expand onto, a spec that would not resolve.
    log.warn(`appReconciler - enqueueApp ${name} could not resolve its components: ${err.message}`);
    return;
  }
  identifiers.forEach((id) => enqueueComponent(id));
}

/**
 * Enqueue every installed app (hourly tick / reconnect / boot drift), each fanned
 * out to its own components by enqueueApp.
 */
async function enqueueAll(reason = 'resync') {
  let installed;
  try {
    installed = (await appRecords.hostedInstances().apps()).map((record) => record.record);
  } catch (error) {
    log.error(`appReconciler - cannot read the installed apps for the ${reason} sweep: ${error.message}`);
    return;
  }
  let count = 0;
  for (const app of installed) {
    // eslint-disable-next-line no-await-in-loop
    await enqueueApp(app.name);
    count += 1;
  }
  count += await enqueueOwedTeardowns(reason);
  fluxEventBus.publish('reconciler:swept', { reason, count });
}

/**
 * Enqueue every component of a removal still owed: an instance marked owed in
 * the resources, and a legacy owed-teardown record. A removal is a desired state
 * the sweep converges like any other, whatever backoff its last partial pass
 * left it with, so the sweep docker's return runs drives it on at once.
 *
 * @param {string} reason The sweep, for the log.
 * @returns {Promise<number>} how many instances were enqueued
 */
async function enqueueOwedTeardowns(reason) {
  let owed;
  let legacy;
  try {
    owed = await appRecords.hostedInstances().owed();
    legacy = await pendingTeardownStore.readAllTeardowns();
  } catch (error) {
    log.warn(`appReconciler - cannot read the owed teardowns for the ${reason} sweep: ${error.message}`);
    return 0;
  }
  const identifiers = [];
  for (const instance of owed) {
    // eslint-disable-next-line no-await-in-loop
    const resources = await appRecords.instanceResources().byInstance(instance.name, instance.replica);
    identifiers.push(...(resources?.identifiers() ?? []));
  }
  for (const doc of legacy) {
    identifiers.push(...(doc.components || []).map((component) => component.identifier));
  }
  identifiers.forEach((identifier) => enqueueComponent(identifier));
  return owed.length + legacy.length;
}

/**
 * Ask every component of these apps to restart, and let the normal machinery
 * carry it out.
 *
 * For a caller that knows the node has changed underneath its apps - the address
 * moved, so the containers have to come up on the new one - and knows nothing
 * else about them. Everything an app is made of is worked out here rather than by
 * the caller: which components it has, whether its specs can be read, and what a
 * restart request even is.
 *
 * Durable and paced, deliberately. A generation survives a FluxOS restart part
 * way through, where a docker call issued from the caller is simply lost, and it
 * queues behind the same slot as every other intent instead of racing it. Each
 * request is independent: one component that cannot be recorded must not cost the
 * others theirs.
 *
 * @param {Array<import('@runonflux/flux-spec-backend').RegisteredSpec>} installed The registered record of each app this node hosts.
 * @param {string} reason Why, for the log.
 * @param {string} [key] What the restart is for: a repeat of the key restarts
 *   nothing again (appsRuntimeState.requestRestart).
 * @returns {Promise<{asked: number, components: number}>} How many components
 *   were asked, of how many.
 */
async function requestRestartOf(installed, reason, key) {
  return requestRestartOfComponents(await componentIdsOf(installed), reason, key);
}

/**
 * Ask these components to restart, as requestRestartOf does for whole apps.
 * @param {string[]} ids Component identifiers.
 * @param {string} reason Why, for the log.
 * @param {string} [key] What the restart is for: a repeat of the key restarts
 *   nothing again (appsRuntimeState.requestRestart).
 * @returns {Promise<{asked: number, components: number}>}
 */
async function requestRestartOfComponents(ids, reason, key) {
  let asked = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    await applyIntent(id, async () => {
      await appsRuntimeState.requestRestart(id, { key });
    }).then(() => { asked += 1; })
      .catch((err) => log.error(`appReconciler - could not request restart of ${id} (${reason}): ${err.message}`));
  }
  log.info(`appReconciler - restart requested for ${asked}/${ids.length} components (${reason})`);
  return { asked, components: ids.length };
}

/**
 * Re-evaluate the dependents of a component whose state just changed — called by the
 * event bridge when a container reaches a dependsOn milestone (start, health_status
 * healthy, or a clean exit). Each dependent re-checks its own condition in
 * effectiveDesiredRunning, so this only enqueues them; it never decides. dependsOn is a
 * same-app relationship, so the dependents live in the same deployment.
 */
async function enqueueDependents(identifier) {
  let spec;
  try {
    const app = await appFor(identifier);
    spec = app.installed ? await getLocalComponentSpec(identifier, app.installed) : null;
  } catch (err) {
    // transient (DB / decryption): the dependency's next event, the reconnect sweep, or
    // the hourly tick re-evaluates dependents. Nothing to actuate here.
    log.warn(`appReconciler - enqueueDependents ${identifier} spec read failed: ${err.message}`);
    return;
  }
  if (!spec || !spec.deployment || !spec.comp) return;
  for (const depName of spec.deployment.dependentsOf(spec.comp.name)) {
    const dependent = spec.deployment.getComponent(depName);
    if (dependent) enqueueComponent(dependent.identifier);
  }
  await enqueueAppDependents(spec.deployment.appName);
}

/**
 * Enqueue every installed app whose gating edges (after: true, or boundTo)
 * name the given app — the cross-app counterpart of dependentsOf, called when
 * one of the target's containers reaches a milestone (start, health, die).
 * Each requirer re-checks its own edges in effectiveDesiredRunning; this only
 * enqueues, it never decides. Cleartext requirers answer without a decrypt;
 * an installed encrypted one resolves through the same view read the graph
 * functions use.
 */
async function enqueueAppDependents(appName) {
  let installed;
  try {
    installed = (await appRecords.hostedInstances().apps()).map((record) => record.record);
  } catch (err) {
    log.warn(`appReconciler - enqueueAppDependents ${appName} read failed: ${err.message}`);
    return;
  }
  if (!installed || !installed.length) return;
  const lower = appName.toLowerCase();
  const { viewsByName } = await relationshipResolver.buildViewsByName(installed);
  for (const app of installed) {
    if (!app || !app.name || app.name.toLowerCase() === lower) continue;
    const gated = relationshipResolver.edgesOf(viewsByName, app.name.toLowerCase())
      .some(([target, edge]) => target.toLowerCase() === lower
        && (edge.after === true || edge.strength === 'boundTo'));
    if (gated) enqueueApp(app.name);
  }
}

// --- controllerDesired seam (written by masterSlave/syncthing deciders) ---

/**
 * A decider (masterSlave election / syncthing readiness) declares the desired
 * run-state of a replicated component and triggers enforcement. The decider does its
 * own synchronous data-safety steps (permission-fix) first; this
 * only records intent and enqueues.
 */
function setControllerDesired(identifier, state, reason) {
  // Same-state repeats are no-ops: deciders re-assert their verdict on poll
  // ticks (syncthing ensure-running, every ~3s through a sync window), and only
  // a transition warrants the log/event/enqueue - re-driving stalled work is
  // the retry machinery's job, not the decider's.
  if (controllerDesired.get(identifier) === state) return;
  controllerDesired.set(identifier, state);
  log.info(`appReconciler - controllerDesired[${identifier}] = ${state} (${reason})`);
  fluxEventBus.publish('reconciler:desiredChanged', { identifier, state, reason });
  enqueueComponent(identifier);
}

/**
 * setControllerDesired, returning once the reconcile it causes has run, so the
 * caller can act on what was done rather than on what was asked for.
 * @param {string} identifier The bare component identifier.
 * @param {string} state 'running' | 'stopped'
 * @param {string} reason Why, for the log and the event.
 * @returns {Promise<boolean>} False when nothing has acted on it yet - see applyIntent.
 */
async function setControllerDesiredAndWait(identifier, state, reason) {
  return applyIntent(identifier, () => {
    controllerDesired.set(identifier, state);
    log.info(`appReconciler - controllerDesired[${identifier}] = ${state} (${reason})`);
    fluxEventBus.publish('reconciler:desiredChanged', { identifier, state, reason });
  }, { awaitPass: true });
}

/**
 * Holds a set of components stopped for a backup or restore, above policy and
 * the election, below the operator lock, and answers from the pass the hold
 * causes: each component is down once that pass has run, or the operation is
 * refused. Nothing waits past that pass - a pass held aside by another operation
 * on the node, a docker that cannot answer, or a stop that failed is a refusal
 * the operator retries. The hold stays whatever the answer; releaseHold lifts it.
 *
 * @param {string[]} ids Bare component identifiers.
 * @returns {Promise<{stopped: boolean, refused: Array<{identifier: string,
 *  reason: 'nodeStarting'|'unavailable'|'busy'|'running'}>}>}
 *  nodeStarting: the boot gate is shut, so no pass ran. unavailable: docker
 *  cannot answer for it. busy: another operation on the node held the pass aside.
 *  running: the pass ran and the container is still up.
 */
async function holdStopped(ids) {
  const reasons = await Promise.all(ids.map(async (identifier) => {
    const dockerName = dockerService.getAppIdentifier(identifier);
    const passed = await applyIntent(identifier, async () => {
      // Read in the slot, so no pass moves the container between this read and
      // the hold: what was up now is what the operation takes down.
      if ((await observedContainerState(identifier)).running) globalState.operationStoppedContainers.add(dockerName);
      operationDesired.set(identifier, 'stopped');
      log.info(`appReconciler - operation hold on ${identifier}: held stopped`);
      fluxEventBus.publish('reconciler:operationHold', { identifier, held: true });
    }, { awaitPass: true });
    if (!passed) return 'nodeStarting';
    const actual = await observedContainerState(identifier);
    if (!actual.reachable || actual.indeterminate) return 'unavailable';
    if (!actual.running) return null;
    const { name } = await appFor(identifier);
    return isManagedElsewhere(identifier, name) ? 'busy' : 'running';
  }));
  const refused = ids
    .map((identifier, index) => ({ identifier, reason: reasons[index] }))
    .filter(({ reason }) => reason !== null);
  return { stopped: refused.length === 0, refused };
}

/**
 * Lifts holdStopped's hold. Each component goes where its other inputs put it -
 * an operator-stopped component or a standby stays down - on the pass this
 * enqueues; starting it is the reconciler's, retried as any start is.
 * @param {string[]} ids Bare component identifiers.
 * @returns {Promise<void>} Once the release is written.
 */
async function releaseHold(ids) {
  await Promise.all(ids.map((identifier) => applyIntent(identifier, () => {
    operationDesired.delete(identifier);
    globalState.operationStoppedContainers.delete(dockerService.getAppIdentifier(identifier));
    log.info(`appReconciler - operation hold on ${identifier}: released`);
    fluxEventBus.publish('reconciler:operationHold', { identifier, held: false });
  })));
}

/**
 * Whether a backup or restore holds this component stopped.
 * @param {string} identifier The bare component identifier.
 * @returns {boolean}
 */
function isOperationHeld(identifier) {
  return operationDesired.get(identifier) === 'stopped';
}

/**
 * Holds a copy being handed back stopped, whatever its mode, until
 * releaseLeavingCopy. Returns once the reconcile it causes has run.
 * @param {string} identifier Component identifier.
 * @returns {Promise<boolean>} False when nothing has acted on it yet - see applyIntent.
 */
async function holdLeavingCopy(identifier) {
  return applyIntent(identifier, () => {
    leavingCopies.add(identifier);
    log.info(`appReconciler - ${identifier} held stopped: a copy being handed back`);
    fluxEventBus.publish('reconciler:desiredChanged', { identifier, state: 'stopped', reason: 'leavingCopy' });
  }, { awaitPass: true });
}

/**
 * Ends holdLeavingCopy's hold; the component's other inputs decide again.
 * @param {string} identifier Component identifier.
 * @returns {void}
 */
function releaseLeavingCopy(identifier) {
  if (!leavingCopies.delete(identifier)) return;
  log.info(`appReconciler - ${identifier} no longer held: the copy stays`);
  enqueueComponent(identifier);
}

/** What a request to run a component came to (setRunningUnlessOperatorStopped). */
const RunRequest = Object.freeze({
  WRITTEN: 'written',
  // the operator has it stopped, and the lock holds it
  OPERATOR_STOPPED: 'operatorStopped',
  // a restore of its data did not finish, and the record holds it
  RESTORE_UNFINISHED: 'restoreUnfinished',
  // the caller's `unless` answered true
  STOOD_DOWN: 'stoodDown',
  // another writer decided while this awaited
  SUPERSEDED: 'superseded',
});

/**
 * Writes a controller opinion decided across awaits, if nothing else decided in
 * the meantime: `writes` is the opinion's write count read before the awaits.
 * @param {string} identifier The bare component identifier.
 * @param {number} writes
 * @param {'running'|'stopped'} state
 * @returns {boolean} whether it was written
 */
function writeIfUnchanged(identifier, writes, state) {
  if (controllerDesired.writes(identifier) !== writes) return false;
  controllerDesired.set(identifier, state);
  return true;
}

/**
 * Asks for a component to run unless its operator has it stopped, decided in
 * the per-key slot the operator's own writes go through. A desire to run is
 * never written behind the stop lock: an operator stop clears the desire, and a
 * desire written after it would start the component the moment the lock lifted
 * by any route, with no election pass. In the slot, either this lands first and
 * the stop clears it, or the stop lands first and this writes nothing.
 *
 * Another writer's opinion written while the lock was read supersedes it: the
 * other writer decided last.
 * @param {string} identifier The bare component identifier.
 * @param {string} reason Why, for the log and the event.
 * @param {object} [options]
 * @param {() => boolean} [options.unless] Asked once the slot is held and again
 *   after the lock is read; true at either writes nothing.
 * @returns {Promise<string>} A RunRequest.
 * @throws When the lock or the restore record cannot be read: an unread hold is
 *   not an absent one.
 */
async function setRunningUnlessOperatorStopped(identifier, reason, { unless = () => false } = {}) {
  let outcome = RunRequest.SUPERSEDED;
  await applyIntent(identifier, async () => {
    const writes = controllerDesired.writes(identifier);
    if (unless()) {
      outcome = RunRequest.STOOD_DOWN;
      return;
    }
    if (await appsRuntimeState.operatorStoppedOrThrow(identifier)) {
      outcome = RunRequest.OPERATOR_STOPPED;
      return;
    }
    if (await appsRuntimeState.isRestoreUnfinished(identifier)) {
      outcome = RunRequest.RESTORE_UNFINISHED;
      return;
    }
    // `unless` is set from outside the slot, so it is asked again after the reads
    if (unless()) {
      outcome = RunRequest.STOOD_DOWN;
      return;
    }
    if (!writeIfUnchanged(identifier, writes, 'running')) return;
    log.info(`appReconciler - controllerDesired[${identifier}] = running (${reason})`);
    fluxEventBus.publish('reconciler:desiredChanged', { identifier, state: 'running', reason });
    outcome = RunRequest.WRITTEN;
  });
  return outcome;
}

/**
 * Retract the controller's opinion about whether this component should run,
 * leaving every other desired input standing.
 */
function clearControllerDesired(identifier) {
  controllerDesired.delete(identifier);
}

/**
 * Whether this process holds a controller opinion for the component. False is
 * "unknown": no decider has spoken since this process started, or an operator
 * stop retracted what one said.
 */
function hasControllerOpinion(identifier) {
  return controllerDesired.has(identifier);
}

/**
 * Record a decider's verdict for a component this process holds no opinion on,
 * where the container already matches it.
 *
 * The opinion is in-memory and the container is not: a FluxOS restart leaves a
 * component running (or stopped) where the previous process's decision put it,
 * with no opinion recorded. A decider whose verdict agrees with the container
 * has nothing to actuate, so it never reaches setControllerDesired, which is
 * how a decider changes what the container does. This is how it records the
 * verdict instead. Until one is recorded, every pass takes no action on the
 * component, including a restart the operator asked for.
 *
 * Resolves an unknown opinion only: an existing one is a decision, and only a
 * decision changes it. Checked inside the component's intent slot, against the
 * operator lock and the container as they are now rather than as the decider
 * sampled them - an operator stop that lands mid-pass must not be followed by
 * an adoption that outlives its lock, and a verdict is adopted only while the
 * container still shows it. An opinion written by any writer while those are
 * read decided last, so nothing is adopted (writeIfUnchanged). The slot enqueues
 * a pass on release,
 * which carries out anything that was held for want of an opinion: a pending
 * operator restart.
 *
 * @param {string} identifier The bare component identifier.
 * @param {'running'|'stopped'} state
 * @param {string} reason
 * @returns {Promise<boolean>} true if the verdict was recorded.
 */
async function adoptControllerDesired(identifier, state, reason) {
  let adopted = false;
  await applyIntent(identifier, async () => {
    const writes = controllerDesired.writes(identifier);
    if (controllerDesired.has(identifier)) return;
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_ADOPT, identifier);
    try {
      if (await appsRuntimeState.operatorStoppedOrThrow(identifier)) return;
      // a component a restore left part replaced is not adopted as running
      if (state === 'running' && await appsRuntimeState.isRestoreUnfinished(identifier)) return;
    } catch (error) {
      // an unread hold is not an absent one
      log.warn(`appReconciler - ${identifier}: not adopting ${state}, the operator lock or restore record could not be read: ${error.message}`);
      return;
    }
    const actual = await observedContainerState(identifier);
    // An unreachable daemon reports the container absent.
    if (!actual.exists || actual.indeterminate) return;
    if (actual.running !== (state === 'running')) return;
    // a writer that decided while this read the lock and docker decided last
    if (!writeIfUnchanged(identifier, writes, state)) return;
    adopted = true;
    log.info(`appReconciler - controllerDesired[${identifier}] = ${state} (adopted: ${reason})`);
    fluxEventBus.publish('reconciler:desiredChanged', {
      identifier, state, reason, adopted: true,
    });
  });
  return adopted;
}

/**
 * Forget every desired input for a component - it is gone, and nothing about it
 * is worth acting on. Removal only: for anything short of that, retract the
 * specific opinion.
 */
function forgetDesiredState(identifier) {
  controllerDesired.delete(identifier);
  leavingCopies.delete(identifier);
  // A removed component keeps no failure history: these are keyed by identifier
  // and a reinstall under the same name would otherwise start part-way up the
  // count and reach the sweep sooner than a first failure should - or, for the
  // noted maps, have a new fault swallowed as one already recorded.
  reconcilerQueue.forgetFailures(identifier);
  volumeFaultNoted.delete(identifier);
  unmountedSince.delete(identifier);
  networkDetachedNoted.delete(identifier);
  networkPrunedNoted.delete(identifier);
  detachedSince.delete(identifier);
}

/**
 * Component identifiers this node is committed to running, from its own state
 * alone. The running containers are the caller's to add - this is the part Docker
 * cannot answer.
 * @returns {string[]}
 */
function committedIdentifiers() {
  const ids = new Set();
  controllerDesired.forEach((state, identifier) => {
    if (state === 'running') ids.add(identifier);
  });
  return [...ids];
}

/**
 * The run-state a decider has declared for a component, or undefined if none.
 * Lets the masterSlave election see that a prior pass already promoted a
 * component, so it leaves the retrying to the reconciler instead of re-electing.
 * @param {string} identifier
 * @returns {string|undefined} 'running' | 'stopped' | undefined
 */
function getControllerDesired(identifier) {
  return controllerDesired.get(identifier);
}

// --- lifecycle -----------------------------------------------------------

let started = false;

async function start() {
  if (started) return;
  started = true;
  reconcilerQueue.startQueue();
  await capabilities.whenUp('bootReconcileDecided', { for: 'bootReconcilePassed' });
  // Load flux-spec-backend once at boot rather than on the first reconcile.
  // This used to be load-bearing — the sync identifier helpers threw unless it
  // had already run — but every caller awaits now, so it only warms the cache.
  await specLibs.getSpecBackend();
  // Provision + swapon the per-app swap pool before any app starts (no-op without
  // the new-mechanism host config). Best-effort: a failure must not wedge the boot
  // drain — per-container memory.swap.max still bounds usage and install/uninstall
  // reconciles retry.
  await appSwapPoolService.reconcile().catch((error) => {
    log.warn(`appReconciler - boot swap-pool reconcile failed: ${error.message}`);
  });
  // hand the boot-held queue to the scheduling seam to drain, now that daemon/DB are ready
  reconcilerQueue.beginBootDrain();
  // A component held while the node was out of service is decided again once it is back.
  nodeDosState.onNodeDosCleared(() => { enqueueAll('dosCleared'); });
}

/**
 * Stop reconciling: nothing is enqueued or retried until the next start(). A pass
 * already running finishes, and schedules nothing.
 */
function stop() {
  started = false;
  reconcilerQueue.stopQueue();
  // resolve any in-flight install waiters so a stopped reconciler never hangs an
  // install; 'provisional' never rolls back (the app is provisioned, just unstarted).
  convergeBackstops.forEach((timer) => clearTimeout(timer));
  convergeWaiters.forEach((resolve) => resolve('provisional'));
  convergeWaiters.clear();
  convergeBackstops.clear();
}

// Wire the engine into the scheduling seam: the queue drives reconcile() and hands
// each final pass to onSettled() for converge resolution. One-way (queue never
// imports the engine), so producers can depend on the queue without this heavy tree.
reconcilerQueue.setReconcile(reconcile);
reconcilerQueue.setOnSettled(onSettled);

module.exports = {
  RunRequest,
  // Producers say which they hold: a component identifier, or an app name.
  enqueueComponent,
  enqueueApp,
  applyIntent,
  enqueueAll,
  requestRestartOf,
  requestRestartOfComponents,
  enqueueDependents,
  awaitConvergence,
  setControllerDesired,
  clearControllerDesired,
  hasControllerOpinion,
  adoptControllerDesired,
  forgetDesiredState,
  setControllerDesiredAndWait,
  holdLeavingCopy,
  releaseLeavingCopy,
  setRunningUnlessOperatorStopped,
  holdStopped,
  releaseHold,
  isOperationHeld,
  committedIdentifiers,
  getControllerDesired,
  setRequestGracefulStop,
  bootDrainingIds: reconcilerQueue.bootDrainingIds,
  start,
  stop,
  // The one answer to "what is this container actually doing" - it probes the
  // daemon rather than pattern-matching an inspect error, so it can tell docker
  // being unreachable from the container being gone. Anything that acts on a
  // container's run state needs that distinction, not just the reconciler.
  observedContainerState,
  // What the reconciler would do with this component now, for a caller that has
  // to report an operator command's outcome truthfully.
  desiredRunState,
  // What an app is actually made of. Enterprise specs keep their component names
  // inside an encrypted blob, so reading `compose` off a stored spec yields an
  // empty list and silently addresses nothing - which is why every caller that
  // needs an app's components asks here rather than working it out again.
  componentIdsOf,
  // exposed for tests
  reconcile,
  policyAllowsRun,
  getRestartPolicy,
};
