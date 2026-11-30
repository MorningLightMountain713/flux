'use strict';

const log = require('../../lib/log');
const dockerService = require('../dockerService');
const dockerEventStream = require('../utils/dockerEventStream');
const { getSpecBackend } = require('../utils/specLibs');
const capabilities = require('../utils/capabilities');
const operationRegistry = require('../utils/operationRegistry');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appReconciler = require('./appReconciler');

// Bridges the Docker container event stream into the reconcile workqueue. A thin
// translator only: it turns "container X did Y" into the right reconciler call and
// never decides anything itself (restart policy, backoff, dependsOn conditions all
// live in appReconciler). On stream reconnect it sweeps every component to catch
// containers orphaned while the stream was down (e.g. a dockerd restart underneath a
// running FluxOS). It listens for:
//   die           -> a flux container exited: enqueue it (the reconciler applies the
//                    restart policy + backoff). A clean exit (0) can also satisfy a
//                    dependsOn 'completed', so wake the dependents too.
//   destroy       -> a flux container was REMOVED. A deliberate teardown holds its
//                    stop-aligned lease for the duration (skip, like die); anything
//                    else is an out-of-band removal (a docker rm -f under us) —
//                    enqueue so the reconciler discovers the vanish now. Without
//                    this the die often races the rm window (container still listed,
//                    "exists but stopped") and the vanish is only found by a paced
//                    retry or the hourly sweep.
//   stop          -> something asked Docker to stop a flux container: recorded on the
//                    component at Docker's time, which is how the reconciler tells a
//                    run that was stopped from one that died (both can exit 137).
//                    Recorded whoever asked, a deliberate teardown included; a stop
//                    missed while the stream was down is judged as a death.
//   start         -> a container came up: can satisfy a dependsOn 'started' -> wake dependents.
//   health_status -> reconcile the container AND its dependents; the reconciler reads the
//                    authoritative .State.Health.Status from docker inspect and decides
//                    (restart if unhealthy; a dependsOn 'healthy' dependent starts once the
//                    target reads healthy). The event's status is NOT parsed.
//   disconnect    -> (network event) a container lost an endpoint on a fluxDockerNetwork_*
//                    network. A live external disconnect leaves the container running but
//                    unreachable, and no container-type event ever fires for it - without
//                    this the network-detach heal waits for the hourly sweep. Enqueue only;
//                    the reconciler re-reads the attachment and owns every heal decision
//                    (confirm, persistence window, storm guard), so a spurious or already-
//                    stale event is at most one no-op reconcile.

let subscription = null;

// Docker puts a container's labels in the same Actor.Attributes bag it puts
// `name` in, so an event carries everything the ownership test needs.
function eventContainer(event) {
  return { labels: event.Actor?.Attributes, name: event.Actor?.Attributes?.name };
}

// The bare component identifier the reconciler and appsRuntimeState are keyed by.
// This bridge holds a DOCKER NAME, so it converts here, at its own boundary, rather
// than handing the name on for a shared layer to guess at: `fluxproxy_myapp` is both
// a docker name and a bare identifier, and only the holder knows which it has.
//
// The identity label states it outright and is preferred. The strip is the fallback
// for containers created before the labels shipped — exact here, because this value
// is known to be a docker name.
function identifierFor(container, labelKeys) {
  const labelled = container.labels && container.labels[labelKeys.IDENTIFIER];
  if (labelled) return labelled;
  return container.name ? dockerService.getBaseAppName(container.name) : null;
}

// Wake the dependents of a container that just reached a dependsOn milestone.
// Fire-and-forget with a guard: enqueueDependents already logs spec-read failures,
// this only catches anything unexpected so a bad event can never crash the handler.
function wakeDependents(identifier) {
  appReconciler.enqueueDependents(identifier).catch((err) => {
    log.error(`containerEventBridge - enqueueDependents ${identifier} failed: ${err.message}`);
  });
}

async function handleContainerDie(event, labelKeys) {
  const container = eventContainer(event);
  const containerName = container.name;
  if (!dockerService.isManagedContainer(container, labelKeys)) return;
  const identifier = identifierFor(container, labelKeys);
  if (!identifier) return;

  // A deliberate teardown of the container (a stop/kill/restart, or a teardown's
  // remove) holds a stop-aligned component lease for the duration of the operation;
  // its die needs no reconcile - the operation already recorded the desired state
  // before acting. Skip to avoid churn. A die while an 'actuating' (create/start)
  // lease is held is the opposite: a genuine crash-on-start that MUST be recorded and
  // re-reconciled, so it falls through. Best-effort only: the lease is released by the
  // operation itself when it settles (never by this event), so a die that arrives
  // after the operation resolved simply falls through to a desired-state no-op.
  const lease = operationRegistry.get(containerName);
  if (lease && operationRegistry.isStopAligned(lease.type)) {
    return;
  }

  const parsed = parseInt(event.Actor?.Attributes?.exitCode, 10);
  const exitCode = Number.isNaN(parsed) ? null : parsed;

  // best-effort diagnostics; the reconciler reads the authoritative exit code
  // from Docker, so a failure here (e.g. DB not ready during boot) is harmless
  await appsRuntimeState.recordExit(identifier, exitCode);
  appReconciler.enqueueComponent(identifier);
  // a clean exit can satisfy a dependsOn 'completed' (run-once init/migration),
  // and ANY genuine death must reach cross-app dependents: a boundTo requirer
  // is stopped while its target is down, so the death itself is the milestone.
  // For intra-app dependents a crash is at most one no-op re-check.
  wakeDependents(identifier);
}

function handleContainerDestroy(event, labelKeys) {
  const container = eventContainer(event);
  if (!dockerService.isManagedContainer(container, labelKeys)) return;
  const identifier = identifierFor(container, labelKeys);
  if (!identifier) return;
  // same skip as die: a deliberate teardown (uninstall/redeploy remove) holds a
  // stop-aligned lease while it destroys — its removal needs no reconcile.
  const lease = operationRegistry.get(container.name);
  if (lease && operationRegistry.isStopAligned(lease.type)) {
    return;
  }
  appReconciler.enqueueComponent(identifier);
}

// Docker's own time for the request, so the reconciler compares it with the
// container's StartedAt on one clock.
async function handleContainerStop(event, labelKeys) {
  const container = eventContainer(event);
  if (!dockerService.isManagedContainer(container, labelKeys)) return;
  const identifier = identifierFor(container, labelKeys);
  if (!identifier) return;
  const atMs = event.timeNano ? Math.floor(Number(event.timeNano) / 1e6) : Number(event.time) * 1000;
  if (!Number.isFinite(atMs) || atMs <= 0) return;
  await appsRuntimeState.recordStopRequested(identifier, atMs);
}

function handleContainerStart(event, labelKeys) {
  const container = eventContainer(event);
  if (!dockerService.isManagedContainer(container, labelKeys)) return;
  const identifier = identifierFor(container, labelKeys);
  if (identifier) wakeDependents(identifier);
}

function handleContainerHealth(event, labelKeys) {
  const container = eventContainer(event);
  if (!dockerService.isManagedContainer(container, labelKeys)) return;
  const identifier = identifierFor(container, labelKeys);
  if (!identifier) return;
  // Don't parse the status out of the event — docker only carries it as a free-form
  // Action suffix ("health_status: unhealthy"), with no structured field. Re-reconcile
  // the container (the reconciler reads the authoritative .State.Health.Status from
  // inspect and restarts it if unhealthy; a deliberate stop in flight is handled by its
  // hasOperationLease guard) and its dependents (a dependsOn 'healthy' dependent starts
  // once the target reads healthy). Health events are transition-only, so this is at most
  // one no-op reconcile per transition.
  appReconciler.enqueueComponent(identifier);
  wakeDependents(identifier);
}

async function handleNetworkDisconnect(event, labelKeys) {
  const networkName = event.Actor?.Attributes?.name;
  if (!networkName || !networkName.startsWith('fluxDockerNetwork_')) return;
  const containerId = event.Actor?.Attributes?.container;
  if (!containerId) return;
  // The event carries the container ID, not its name - resolve it ourselves (no
  // getDockerContainerOnly: its not-found error log would fire on every legitimate
  // teardown, whose disconnect trails the container's removal).
  const containers = await dockerService.dockerListContainers(true);
  const match = containers.find((c) => c.Id === containerId);
  if (!match) return; // container already gone - absence belongs to the destroy handler
  const containerName = (match.Names?.[0] || '').replace(/^\//, '');
  const container = { labels: match.Labels, name: containerName };
  if (!dockerService.isManagedContainer(container, labelKeys)) return;
  const identifier = identifierFor(container, labelKeys);
  if (!identifier) return;
  // same skip as die/destroy: a deliberate teardown disconnects its own endpoints
  // under a stop-aligned lease - that disconnect needs no reconcile.
  const lease = operationRegistry.get(containerName);
  if (lease && operationRegistry.isStopAligned(lease.type)) {
    return;
  }
  appReconciler.enqueueComponent(identifier);
}

async function handleContainerEvent(event) {
  // Dropped at the edge, before anything routes. A playground session runs under
  // the spec's own app name, so it is a managed container and would otherwise be
  // recorded and enqueued like an installed component - leaving an
  // appsRuntimeState row for something that was never installed, and asking the
  // reconciler to converge a container with no desired state.
  //
  // It must never be reconciled: a session component that dies IS the result its
  // owner is being shown, so restarting it would report a passing session for an
  // app that in fact crashes. playgroundRunner owns these containers and watches
  // them on its own subscription.
  const { LABEL_KEYS } = await getSpecBackend();
  if (event.Actor?.Attributes?.[LABEL_KEYS.PLAYGROUND_SESSION]) return undefined;

  const action = event.Action || event.status || '';
  if (event.Type === 'network') {
    if (action === 'disconnect') return handleNetworkDisconnect(event, LABEL_KEYS);
    return undefined;
  }
  if (action === 'die') return handleContainerDie(event, LABEL_KEYS);
  if (action === 'stop') return handleContainerStop(event, LABEL_KEYS);
  if (action === 'destroy') return handleContainerDestroy(event, LABEL_KEYS);
  if (action === 'start') return handleContainerStart(event, LABEL_KEYS);
  if (action.startsWith('health_status')) return handleContainerHealth(event, LABEL_KEYS);
  return undefined;
}

// Events during an outage are gone, so a re-established stream cannot assume it
// saw every death: reconcile every component from actual state to catch the
// containers orphaned while it was down.
function onReconnect() {
  if (!capabilities.isUp('bootReconcileDecided')) return undefined;
  log.info('containerEventBridge - stream reconnected, reconciling all components');
  return appReconciler.enqueueAll('reconnect');
}

/**
 * Subscribe to docker's container events. The stream's edges are docker's
 * reachability as this node sees it: `onConnected` on every connection, the
 * first included, `onDisconnected(reason)` on every loss.
 * @param {{ onConnected?: function, onDisconnected?: function }} [edges]
 */
async function start({ onConnected = null, onDisconnected = null } = {}) {
  if (!subscription) {
    subscription = dockerEventStream.createDockerEventStream({
      label: 'containerEventBridge',
      filters: { type: ['container', 'network'], event: ['die', 'stop', 'destroy', 'start', 'health_status', 'disconnect'] },
      onEvent: handleContainerEvent,
      onReconnect,
      onConnected,
      onDisconnected,
    });
  }
  await subscription.start();
}

function stop() {
  if (subscription) subscription.stop();
}

module.exports = {
  start,
  stop,
  // exposed for tests
  handleContainerEvent,
  handleContainerDie,
  handleContainerDestroy,
  handleContainerStop,
  handleContainerStart,
  handleContainerHealth,
  handleNetworkDisconnect,
};
