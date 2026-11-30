'use strict';

// Resource admission for operations that put an app on the node. Installs of
// different apps run at once, so a check of the node's free cpu, ram and disk and
// the claim on what it found free are one step: the check and the reservation of
// the app's footprint run under a node-wide lock, and every check counts the
// reservations. An app holding a reservation is counted by it instead of by its
// row, so an app is counted once whether or not its row exists at that moment - a
// redeploy's row is gone between its teardown and its reinstall, and its
// reservation keeps the room. A reservation made under an app's name lasts until
// the operation holding the app ends; the lock is released when its check ends.
// Nothing is released on a timer. In memory only: after a restart no operation is
// in progress.
//
// A playground session reserves under its session id, never an app's name, and its
// reservation is reclaimable: the session is free, interruptible work, so paid work
// that cannot otherwise fit asks for it back rather than being refused. The session
// releases its own reservation when it ends.

const operationRegistry = require('./operationRegistry');

// key -> { cpu, memory, hdd, reclaimable } (the units appsResources sums: cpu
// cores, memory MB, hdd GB); the key is an app's name, or a session id
const reservations = new Map();

// the end of the last admission queued, which the next one runs after
let tail = Promise.resolve();

// Called to give reclaimable capacity back, registered by whoever holds it.
// A registration rather than an import so this module - which every resource
// check already depends on - does not acquire a dependency on the feature that
// happens to hold reclaimable reservations today.
let reclaimer = null;

/**
 * Runs `fn` alone among admissions: the next one starts when this one settles. The
 * callback performs the resource check and, only if it passes, reserves - so a
 * concurrent admission cannot read the resource total between this caller's check
 * and its reserve.
 * @param {function(): Promise<*>} fn
 * @returns {Promise<*>} What `fn` returns.
 */
function withLock(fn) {
  const run = tail.then(() => fn());
  tail = run.catch(() => {});
  return run;
}

/**
 * Records a footprint so every resource check counts it. Idempotent per key
 * (re-reserve overwrites).
 * @param {string} key - an app's name for an operation holding the app, the session
 *   id for a playground session
 * @param {object|object[]} deployments - a DeploymentSpec, or every one of an app's
 *   deployments, summed
 * @param {object} [options]
 * @param {boolean} [options.reclaimable] - this reservation can be given back on
 *   demand, because the work behind it is free and interruptible.
 */
function reserve(key, deployments, options = {}) {
  let cpu = 0;
  let memory = 0;
  let hdd = 0;
  [deployments].flat().forEach((deployment) => {
    const totals = deployment.resourceTotals();
    cpu += totals.cpu;
    memory += totals.memoryMb;
    hdd += deployment.reservableHostDiskGb();
  });
  reservations.set(key, {
    cpu, memory, hdd, reclaimable: options.reclaimable === true,
  });
}

/**
 * Drops a reservation. Idempotent.
 * @param {string} key
 * @returns {boolean} whether a reservation was dropped
 */
function release(key) {
  return reservations.delete(key);
}

/**
 * @returns {Map<string, {cpu: number, memory: number, hdd: number, reclaimable: boolean}>}
 *   Every reservation, by key.
 */
function reserved() {
  return new Map(reservations);
}

/**
 * The summed footprint of the reservations that can be given back.
 *
 * A subset of what appsResources counts, never a separate total: it is what a
 * capacity reading ADDS BACK to answer "would this fit if the reclaimable work were
 * not here", which is a different question from "does this fit".
 * @returns {{cpu: number, memory: number, hdd: number}}
 */
function reclaimableResources() {
  let cpu = 0;
  let memory = 0;
  let hdd = 0;
  reservations.forEach((r) => {
    if (!r.reclaimable) return;
    cpu += r.cpu;
    memory += r.memory;
    hdd += r.hdd;
  });
  return { cpu, memory, hdd };
}

/**
 * Register the handler that gives reclaimable capacity back.
 *
 * @param {(totals: object) => Promise<void>} fn - asked to free at least this
 *   much; it decides what to give up and how
 */
function setReclaimer(fn) {
  reclaimer = fn;
}

/**
 * Ask for reclaimable capacity back, for work that cannot otherwise fit.
 *
 * Called outside the admission lock: reclaiming tears down containers, and every
 * other admission would wait behind it. Re-check on the next attempt rather than
 * assuming the capacity is now yours: nothing promises another admission did not
 * take it first.
 *
 * @param {object} totals - ResourceTotals the caller could not fit
 * @returns {Promise<boolean>} whether anything was asked to yield
 */
async function requestReclaim(totals) {
  if (!reclaimer) return false;
  await reclaimer(totals);
  return true;
}

/** Drops every reservation. In-memory only, so this is for boot reset and tests. */
function clear() {
  reservations.clear();
  tail = Promise.resolve();
}

operationRegistry.onReleased(release);

module.exports = {
  withLock,
  reserve,
  release,
  reserved,
  reclaimableResources,
  setReclaimer,
  requestReclaim,
  clear,
};
