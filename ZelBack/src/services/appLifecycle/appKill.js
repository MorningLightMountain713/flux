'use strict';

/**
 * Kill every process of an app through its slice, without docker or the
 * database, and say whether any of them can still run.
 *
 * Every app container lives in its app's slice (appSlice; dockerService gives
 * each one the slice as its cgroup parent), so the kernel alone says which
 * containers an app has and which of its processes run. Where each cgroup is,
 * systemd says (appSlice.controlGroup).
 *
 * A process held in the kernel is not removed by a kill: it keeps the kill
 * pending and dies the moment the kernel lets it go, without running the app's
 * code again. So a cgroup whose every process has SIGKILL pending is as safe as
 * an empty one.
 */

const fs = require('fs').promises;
const path = require('path');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const appSlice = require('./appSlice');

const SIGKILL_MASK = 1n << 8n;
const CONTAINER_SCOPE = /^docker-([0-9a-f]{64})\.scope$/;

const DEFAULT_PATHS = {
  cgroupRoot: '/sys/fs/cgroup',
  procRoot: '/proc',
};
let paths = { ...DEFAULT_PATHS };

/**
 * @param {{cgroupRoot?: string, procRoot?: string}} options Where the cgroup
 *   filesystem and /proc are; each one given replaces it.
 */
function usePaths(options) {
  paths = { ...paths, ...options };
  appSlice.useCgroupRoot(paths.cgroupRoot);
}

/**
 * The cgroup of the app's slice.
 * @param {string} appName
 * @returns {Promise<string|null|undefined>} Its directory; null when the app has
 *   no slice; undefined when systemd does not answer.
 */
async function sliceCgroup(appName) {
  const unit = appSlice.sliceName(appName);
  if (!unit) return null;
  const dir = await appSlice.controlGroupAnswer(unit);
  if (!dir) return dir;
  return fs.access(path.join(dir, 'cgroup.procs')).then(() => dir, () => null);
}

/**
 * The ids of the app's containers: the container scopes in its slice.
 * @param {string} appName
 * @returns {Promise<string[]|null>} Empty when the app has no slice; null when
 *   systemd does not answer.
 */
async function containersOf(appName) {
  const dir = await sliceCgroup(appName);
  if (dir === undefined) return null;
  if (dir === null) return [];
  const entries = await fs.readdir(dir).catch(() => []);
  return entries.map((entry) => entry.match(CONTAINER_SCOPE)?.[1]).filter(Boolean);
}

/**
 * Send SIGKILL to every process in each cgroup.
 * @param {string} owner What the cgroups hold, for the log.
 * @param {string[]} cgroups
 */
async function killIn(owner, cgroups) {
  // eslint-disable-next-line no-restricted-syntax
  for (const dir of cgroups) {
    // eslint-disable-next-line no-await-in-loop
    const { error } = await serviceHelper.runCommand('sh', { runAsRoot: true, params: ['-c', 'echo 1 > "$1"', 'sh', path.join(dir, 'cgroup.kill')] });
    if (error) log.error(`appKill - ${owner}: the kill could not be sent to ${dir}: ${error.message}`);
  }
}

/**
 * Send SIGKILL to every process of the app.
 * @param {string} appName
 * @returns {Promise<string[]>} The cgroups it was sent to.
 */
async function kill(appName) {
  const dir = await sliceCgroup(appName);
  const cgroups = dir ? [dir] : [];
  await killIn(appName, cgroups);
  return cgroups;
}

/**
 * @param {string} pid
 * @returns {Promise<boolean>} Whether the process has SIGKILL pending, or is gone.
 */
async function killPendingOrGone(pid) {
  const status = await fs.readFile(path.join(paths.procRoot, pid, 'status'), 'utf8').catch(() => null);
  if (status === null) return true;
  return ['SigPnd', 'ShdPnd'].some((field) => {
    const match = status.match(new RegExp(`^${field}:\\s*([0-9a-f]+)$`, 'm'));
    return match ? (BigInt(`0x${match[1]}`) & SIGKILL_MASK) !== 0n : false;
  });
}

/**
 * Every process in a cgroup and the cgroups below it. A process lives only in a
 * leaf, so an app's processes are in the scopes under its slice, not the slice.
 * @param {string} dir
 * @returns {Promise<string[]>} Their pids.
 */
async function processesUnder(dir) {
  const own = (await fs.readFile(path.join(dir, 'cgroup.procs'), 'utf8').catch(() => ''))
    .split('\n').map((line) => line.trim()).filter(Boolean);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const below = await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => processesUnder(path.join(dir, entry.name))));
  return [...own, ...below.flat()];
}

/**
 * Every process in the cgroups that is neither gone nor has SIGKILL pending.
 * @param {string[]} cgroups
 * @returns {Promise<string[]>} Their pids.
 */
async function runnableIn(cgroups) {
  const pids = (await Promise.all(cgroups.map(processesUnder))).flat();
  const settled = await Promise.all(pids.map(killPendingOrGone));
  return pids.filter((pid, i) => !settled[i]);
}

/**
 * Which of the app's processes could still run its code: every one that is
 * neither gone nor has SIGKILL pending.
 * @param {string} appName
 * @returns {Promise<string[]|null>} Their pids; empty when the app can never run
 *   again; null when systemd does not answer.
 */
async function stillRunnable(appName) {
  const dir = await sliceCgroup(appName);
  if (dir === undefined) return null;
  return dir === null ? [] : runnableIn([dir]);
}

/**
 * Every app with a slice on this node, found without docker or the database.
 * @returns {Promise<string[]>}
 */
async function appsOnDisk() {
  const parent = await appSlice.controlGroup('flux-apps.slice');
  const slices = parent ? await fs.readdir(parent).catch(() => []) : [];
  return slices.map(appSlice.appOfSlice).filter(Boolean);
}

/** Restore the default paths. */
function reset() {
  usePaths(DEFAULT_PATHS);
}

module.exports = {
  containersOf,
  kill,
  stillRunnable,
  appsOnDisk,
  usePaths,
  reset,
};
