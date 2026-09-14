'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const childProcess = require('node:child_process');

const config = require('config');

// Blocks of headroom before the confirmation window opens. Confirming takes around
// twelve minutes, so stopping a node inside this margin risks it missing the window.
const MAINTENANCE_MARGIN_BLOCKS = 30;
const configDefault = require('../../config/default');

const log = require('../lib/log');
const { callerAddress, socketPath } = require('./utils/apiSocket');
const publicPorts = require('./utils/publicPorts');
const packageJson = require('../../../package.json');
const serviceHelper = require('./serviceHelper');
const verificationHelper = require('./verificationHelper');
const verificationHelperUtils = require('./verificationHelperUtils');
const messageHelper = require('./messageHelper');
const dbHelper = require('./dbHelper');
const nodeIdentityRepository = require('./appDatabase/nodeIdentityRepository');
const appsRepository = require('./appDatabase/appsRepository');
const daemonServiceUtils = require('./daemonService/daemonServiceUtils');
const daemonServiceBlockchainRpcs = require('./daemonService/daemonServiceBlockchainRpcs');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceControlRpcs = require('./daemonService/daemonServiceControlRpcs');
const daemonServiceBenchmarkRpcs = require('./daemonService/daemonServiceBenchmarkRpcs');
const benchmarkService = require('./benchmarkService');
const cloudUIUpdateService = require('./cloudUIUpdateService');
const generalService = require('./generalService');
const chainReadApi = require('./chainReadApi');
const fluxCommunication = require('./fluxCommunication');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const fluxNetworkMonitor = require('./fluxNetworkMonitor');
const nodeDosState = require('./nodeDosState');
const geolocationService = require('./geolocationService');
// The four subscription-backed sources, for /flux/info. Each settles on push or poll
// at startup depending on whether the DAEMON publishes its topic — which FluxOS's own
// version cannot guarantee, so it is a per-node fact that is otherwise unobservable
// from outside. A node degraded to poll is minutes behind on the node list and up to a
// poll interval behind on the chain tip; nothing said so before this.
const chainTipSource = require('./daemonService/chainTipSource');
const fluxnodeStatusSource = require('./daemonService/fluxnodeStatusSource');
const reorgSource = require('./daemonService/reorgSource');
const nodeListSource = require('./nodeListSource');
const syncthingService = require('./syncthingService');
const dockerService = require('./dockerService');
const upnpService = require('./upnpService');
const uplinkService = require('./uplinkService');
const kernelService = require('./kernelService');
const containerRuntimeService = require('./containerRuntimeService');
const enterpriseConfig = require('./utils/enterpriseConfig');
const { answerDaemonUnavailable } = require('./utils/routeGuards');

// for streamChain endpoint
const zlib = require('node:zlib');
const tar = require('tar/create');
const stream = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { Privilege, authOf } = require('./utils/privileges');
const fluxEventBus = require('./utils/fluxEventBus');

const globalState = require('./utils/globalState');

/**
 * What an endpoint that updates FluxOS's own code answers on this node type, or
 * null where FluxOS updates itself. On Arcane the watchdog updates FluxOS: it
 * stops the service, pulls, installs the dependencies and starts it again.
 * @param {boolean} arcane
 * @returns {object|null} The refusal message, or null
 */
function selfUpdateRefusal(arcane) {
  return arcane
    ? messageHelper.createErrorMessage('FluxOS on ArcaneOS is updated by its watchdog, not by this endpoint')
    : null;
}

/**
 * The refusal of a daemon or benchmark control on ArcaneOS, where each runs under its own unit and
 * the endpoints' scripts and apt updates are a legacy node's.
 * @returns {object} Message.
 */
function daemonControlRefusal() {
  return messageHelper.createErrorMessage('The daemon and the benchmark are managed by the system on ArcaneOS');
}

/**
 * Runs a daemon or benchmark control, refused on ArcaneOS.
 * @param {Function} control - takes the request and response
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {Promise<object>} Message.
 */
function controlOffArcane(control, req, res) {
  return globalState.isArcane() ? res.json(daemonControlRefusal()) : control(req, res);
}

const stopDaemon = (req, res) => controlOffArcane(daemonServiceControlRpcs.stop, req, res);
const stopBenchmark = (req, res) => controlOffArcane(benchmarkService.stop, req, res);
const startBenchmarkByDaemon = (req, res) => controlOffArcane(daemonServiceBenchmarkRpcs.startBenchmarkD, req, res);
const stopBenchmarkByDaemon = (req, res) => controlOffArcane(daemonServiceBenchmarkRpcs.stopBenchmarkD, req, res);

// Where this node's checkout is, named once. Every command below that reads or
// writes the repository is told it, rather than inheriting whatever directory
// the process happens to be running in: `git checkout` and `git fetch` write,
// and a write is not something to leave to the launcher's habits.
const REPO_ROOT = path.join(__dirname, '../../../');

// Cache for OS distribution information
let cachedOSDistInfo = null;

/**
 * Stream chain lock, so only one request at a time
 */
let lock = false;

/**
 * Stream chain prep lock, so only one request at a time
 */
let prepLock = false;

/**
 * If fluxd needs to be restarted
 */
let daemonStartRequired = false;

/**
 * Only disabled if a stream fails to meet minimum
 * throughput criteria. I.e. 200Mbps.
 */
let streamChainDisabled = false;

/**
 * For testing
 */
function getStreamLock() {
  return lock;
}

/**
 * For testing
 */
function unlockStreamLock() {
  lock = false;
}

/**
 * For testing
 */
function lockStreamLock() {
  lock = true;
}

/**
 * For testing
 */
function disableStreaming() {
  streamChainDisabled = true;
}

/**
 * For testing
 */
function enableStreaming() {
  streamChainDisabled = false;
}

/**
 * To show the directory on the node machine where FluxOS files are stored.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function fluxBackendFolder(req, res) {
  const projectRoot = process.env.FLUXOS_PATH;

  const backendDir = projectRoot
    ? path.join(projectRoot, 'ZelBack')
    : path.join(__dirname, '../../');

  const message = messageHelper.createDataMessage(backendDir);
  return res.json(message);
}

/**
 * To show the current short commit id.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function getCurrentCommitId() {
  // An image holds no .git; its build records the commit.
  if (socketPath()) {
    const built = await fs.readFile(path.join(REPO_ROOT, 'BUILD'), 'utf8').catch(() => null);
    if (built) return built.trim().slice(0, 7);
  }

  // Fix - this breaks if head in detached state? (or something, can't remember)
  const { stdout: commitId, error } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    logError: false, params: ['rev-parse', '--short', 'HEAD'],
  });

  if (error) throw error;

  return commitId.trim();
}

/**
 * The commit this install is on, or null when it cannot be read.
 *
 * @returns {Promise<string|null>}
 */
async function commitOrNull() {
  try {
    return await getCurrentCommitId();
  } catch {
    return null;
  }
}

// Long enough for the reply to the request that changed the code to go out.
const RESTART_AFTER_REPLY_MS = 5000;

/**
 * Runs the code now on disk, on a node whose FluxOS runs under pm2.
 *
 * pm2 starts FluxOS through start.sh, which installs its dependencies first, so
 * a restart through pm2 runs the new code with the modules it needs. It is asked
 * for when the checkout moved, or always for an update that installed the
 * modules again, and a moment later so the reply goes out first. A FluxOS that
 * pm2 does not run runs the new code from its next start.
 *
 * @param {string|null} before The commit before the change
 * @param {{always?: boolean}} [options]
 * @returns {Promise<boolean>} Whether a restart was asked for
 */
async function runNewCode(before, { always = false } = {}) {
  const pm2Id = process.env.pm_id;
  if (pm2Id === undefined) return false;
  if (!always) {
    const after = await commitOrNull();
    if (after === null || after === before) return false;
  }
  log.info(`FluxOS code changed on disk, asking pm2 to restart process ${pm2Id} in ${RESTART_AFTER_REPLY_MS}ms`);
  setTimeout(async () => {
    const { error } = await serviceHelper.runCommand('pm2', { params: ['restart', String(pm2Id)] });
    if (error) log.error(`pm2 could not restart FluxOS to run its new code: ${error.message}`);
  }, RESTART_AFTER_REPLY_MS);
  return true;
}

// How long pm2 waits for FluxOS to exit on a stop before killing it. The whole
// shutdown has to fit: apiServer.js's SHUTDOWN_BUDGET_MS, containers stopped and
// folders drained to peers, is taken from it. pm2's systemd unit stops through
// `pm2 kill`, which waits this long, inside systemd's 90s default stop timeout.
// The multitool registers new nodes with the same value.
const PM2_KILL_TIMEOUT_MS = 60_000;

// pm2's commands wait on its daemon with no time limit of their own, so a daemon
// that has stopped answering holds a command, and whatever waits on it, for good.
// How long pm2 has to list its processes.
const PM2_LIST_TIMEOUT_MS = 30_000;
// How long FluxOS waits for pm2 to restart it with the new kill timeout: the
// longest a working pm2 takes to stop it, which is under the new kill timeout,
// and its own command around that.
const PM2_RESTART_WAIT_MS = PM2_KILL_TIMEOUT_MS + 30_000;

// Where FluxOS records the machine boot on which it last asked pm2 for the
// kill timeout, as that boot's id.
const PM2_KILL_TIMEOUT_REQUEST = path.join(os.homedir(), '.flux-pm2-kill-timeout-request');
const BOOT_ID = '/proc/sys/kernel/random/boot_id';

/**
 * Gives this FluxOS's pm2 registration a kill timeout of at least
 * PM2_KILL_TIMEOUT_MS, on a node whose FluxOS runs under pm2, and resolves once
 * FluxOS is to boot on.
 *
 * The timeout belongs to the registration, so it is changed by a pm2 restart
 * with the new value, and saved so the registration pm2 resurrects at boot
 * carries it. The restart ends this process and pm2 kills its process tree, so
 * the command runs in a new session re-parented away from it, and this does
 * not resolve while the restart is under way. A restart that fails signals
 * this process with SIGUSR2, and one pm2 has not carried out within
 * PM2_RESTART_WAIT_MS is left to it: either way FluxOS boots on with the kill
 * timeout it has. A restart left to pm2 that fails later still signals this
 * process, and is recorded rather than ending it. A pm2 that does not list its processes within
 * PM2_LIST_TIMEOUT_MS is left alone.
 *
 * pm2 is asked once per machine boot: a FluxOS that finds its kill timeout
 * still short on the boot it asked on boots on with it. A registration that
 * cannot be read, or a boot that cannot be identified, is left alone.
 *
 * @returns {Promise<void>}
 */
async function ensurePm2KillTimeout() {
  const pm2Id = process.env.pm_id;
  if (pm2Id === undefined) return;
  if (!/^\d+$/.test(pm2Id)) {
    log.warn(`pm2 id ${pm2Id} is not a number; leaving FluxOS's pm2 registration alone`);
    return;
  }
  const { stdout, error } = await serviceHelper.runCommand('pm2', { params: ['jlist'], maxBuffer: 16 * 1024 * 1024, timeout: PM2_LIST_TIMEOUT_MS });
  let killTimeout;
  try {
    if (error) throw error;
    const own = JSON.parse(stdout).find((proc) => String(proc.pm_id) === pm2Id);
    if (!own) throw new Error(`process ${pm2Id} is not in pm2's list`);
    killTimeout = own.pm2_env?.kill_timeout ?? null;
  } catch (err) {
    log.warn(`Could not read FluxOS's pm2 registration, leaving it alone: ${err.message}`);
    fluxEventBus.publish('pm2:registrationUnread', { error: err.message });
    return;
  }
  if (Number(killTimeout) >= PM2_KILL_TIMEOUT_MS) return;

  const bootId = (await fs.readFile(BOOT_ID, 'utf8').catch(() => '')).trim();
  if (!bootId) {
    log.warn(`FluxOS's pm2 kill timeout is ${killTimeout ?? "pm2's default"}, and this machine boot cannot be identified to ask pm2 only once; leaving it`);
    return;
  }
  const askedOn = (await fs.readFile(PM2_KILL_TIMEOUT_REQUEST, 'utf8').catch(() => '')).trim();
  if (askedOn === bootId) {
    log.error(`pm2 kept FluxOS's kill timeout at ${killTimeout ?? "pm2's default"} after FluxOS asked it for ${PM2_KILL_TIMEOUT_MS}ms on this boot; FluxOS boots with it`);
    fluxEventBus.publish('pm2:killTimeoutUnchanged', { killTimeout });
    return;
  }
  await fs.writeFile(PM2_KILL_TIMEOUT_REQUEST, bootId);

  log.info(`FluxOS's pm2 kill timeout is ${killTimeout ?? "pm2's default"}; re-registering process ${pm2Id} with ${PM2_KILL_TIMEOUT_MS}ms`);
  let failed;
  let unanswered;
  const outcome = await new Promise((resolve) => {
    failed = () => resolve('failed');
    process.once('SIGUSR2', failed);
    unanswered = setTimeout(() => resolve('unanswered'), PM2_RESTART_WAIT_MS);
    const reregister = `if pm2 restart ${pm2Id} --kill-timeout ${PM2_KILL_TIMEOUT_MS}; then pm2 save; else kill -USR2 ${process.pid}; fi`;
    const child = childProcess.spawn('sh', ['-c', `setsid sh -c '${reregister}' >/dev/null 2>&1 </dev/null &`], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', failed);
    child.unref();
  });
  clearTimeout(unanswered);
  process.removeListener('SIGUSR2', failed);
  if (outcome === 'unanswered') {
    // The request is still out, and SIGUSR2 with no listener ends the process.
    process.once('SIGUSR2', () => {
      log.error(`pm2 could not restart FluxOS to raise its kill timeout from ${killTimeout ?? "pm2's default"}, after FluxOS had booted on with it`);
      fluxEventBus.publish('pm2:killTimeoutRaiseFailedLate', { killTimeout });
    });
    log.error(`pm2 did not restart FluxOS within ${PM2_RESTART_WAIT_MS}ms to raise its kill timeout from ${killTimeout ?? "pm2's default"}; FluxOS boots with it`);
    fluxEventBus.publish('pm2:killTimeoutRaiseUnanswered', { killTimeout });
    return;
  }
  log.error(`pm2 could not restart FluxOS to raise its kill timeout from ${killTimeout ?? "pm2's default"}; FluxOS boots with it`);
  fluxEventBus.publish('pm2:killTimeoutRaiseFailed', { killTimeout });
}

/**
 * To show the current short commit id. Flux team only: which code a node runs is not the operator's to choose or to read.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function getCurrentCommitIdApi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }

  try {
    return res.json(messageHelper.createSuccessMessage(await getCurrentCommitId()));
  } catch (error) {
    return res.json(messageHelper.createErrorMessage(
      `Error getting current commit id of Flux: ${error.message}`,
      error.name,
      error.code,
    ));
  }
}

/**
 * To show the currently selected branch.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function getCurrentBranch() {
  // ToDo: Fix - this breaks if head in detached state (or something similar)
  const { stdout: branch, error } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    logError: false, params: ['rev-parse', '--abbrev-ref', 'HEAD'],
  });

  if (error) throw error;

  return branch.trim();
}

/**
 * To show the currently selected branch. Flux team only: which code a node runs is not the operator's to choose or to read.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function getCurrentBranchApi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }

  try {
    return res.json(messageHelper.createSuccessMessage(await getCurrentBranch()));
  } catch (error) {
    return res.json(messageHelper.createErrorMessage(
      `Error getting current branch of Flux: ${error.message}`,
      error.name,
      error.code,
    ));
  }
}

/**
 * Bring a branch onto a node that has no reference to it, without widening what the
 * clone tracks.
 *
 * The installer clones `--depth 1 --single-branch`, so a node carries exactly the branch
 * it was installed on: no local branch for any other, and no remote-tracking ref either,
 * because `remote.origin.fetch` maps only the one. Nothing on such a node can check out
 * another branch, and that is not a state a switch should refuse - it is the ordinary
 * state of every node.
 *
 * Fetched into `refs/heads/<branch>` rather than a tracking ref, because git decides what
 * counts as a remote branch from the configured refspec: with a single-branch mapping it
 * refuses to check out or track a `refs/remotes/origin/<branch>` this fetch created,
 * saying it "is not a branch". Fetching the local branch directly sidesteps that, and
 * leaves `remote.origin.fetch` exactly as the installer set it - the clone stays
 * single-branch and stays shallow.
 *
 * The upstream is then written by hand for the same reason, and it is not optional: the
 * update paths run `git pull`, which has nothing to pull without it.
 *
 * The depth is conditional. Passing `--depth` to a fetch on a FULL clone makes that
 * repository shallow - a legacy node would be quietly truncated by a branch switch - so
 * it is passed only where the repository already is.
 *
 * @param {string} branch The branch to bring down
 * @returns {Promise<void>}
 */
async function fetchBranch(branch) {
  const { stdout: shallow } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    params: ['rev-parse', '--is-shallow-repository'],
  });

  const depth = String(shallow).trim() === 'true' ? ['--depth', '1'] : [];

  const { error: fetchError } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    params: ['fetch', ...depth, 'origin', `${branch}:refs/heads/${branch}`],
  });

  if (fetchError) throw new Error(`Branch ${branch} is not on this node and could not be fetched: ${fetchError.message}`);

  const { error: remoteError } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    params: ['config', `branch.${branch}.remote`, 'origin'],
  });
  const { error: mergeError } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    params: ['config', `branch.${branch}.merge`, `refs/heads/${branch}`],
  });

  if (remoteError || mergeError) throw new Error(`Fetched ${branch} but could not set it to track origin`);
}

/**
 * Check out a branch this node can reach.
 *
 * Each step names itself when it fails, because the caller reports the reason to whoever
 * asked and "could not switch branch" does not distinguish a branch this node has never
 * fetched from a working tree with changes in it.
 *
 * The branch is looked for where `git checkout` looks. A node carries only the branch it
 * was installed on and remote-tracking refs for the rest - the installer clones shallow
 * but tracks every head - and checkout creates the local branch from origin/<branch> when
 * there is no local one. `rev-parse --verify <branch>` never resolves a remote-tracking
 * ref, so asking only that refuses a switch the node can perfectly well make: on an
 * Arcane node sitting on master, `origin/development` resolves and `development` does not.
 *
 * @param {string} branch The branch to checkout
 * @param {{pull?: Boolean}} options
 * @returns {Promise<void>}
 */
async function checkoutBranch(branch, options = {}) {
  // ToDo: this will break if multiple remotes
  const { error: localMissing } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    params: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
  });

  if (localMissing) {
    const { error: trackingMissing } = await serviceHelper.runCommand('git', {
      cwd: REPO_ROOT,
      params: ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`],
    });

    if (trackingMissing) await fetchBranch(branch);
  }

  const { error: checkoutError } = await serviceHelper.runCommand('git', {
    cwd: REPO_ROOT,
    params: ['checkout', branch],
  });

  if (checkoutError) throw new Error(`Could not check out ${branch}: ${checkoutError.message}`);

  if (options.pull) {
    const { error: pullError } = await serviceHelper.runCommand('git', { cwd: REPO_ROOT, params: ['pull'] });
    if (pullError) throw new Error(`Checked out ${branch} but could not pull it: ${pullError.message}`);
  }
}

/**
 * Where the working tree actually sits, read back from git.
 *
 * Returns null rather than throwing. This describes an operation that has already
 * succeeded, so a tree it cannot name - a detached HEAD, or a node not deployed from a
 * checkout at all - must not turn a completed switch into a reported failure.
 *
 * @returns {Promise<string|null>}
 */
async function currentCheckout() {
  try {
    const [branch, commitId] = await Promise.all([getCurrentBranch(), getCurrentCommitId()]);
    return `${branch} at ${commitId}`;
  } catch (error) {
    log.warn(`Could not read the current checkout: ${error.message}`);
    return null;
  }
}

/**
 * To switch to master branch of FluxOS. Flux team only: an operator updates along the branch their node is on, and does not choose a different one.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function enterMaster() {
  const before = await commitOrNull();
  await checkoutBranch('master');
  await runNewCode(before);
}

/**
 * To switch to master branch of FluxOS. Flux team only: an operator updates along the branch their node is on, and does not choose a different one.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function enterMasterApi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }
  const refusal = selfUpdateRefusal(globalState.isArcane());
  if (refusal) return res.json(refusal);

  try {
    await enterMaster();
    const at = await currentCheckout();
    return res.json(messageHelper.createSuccessMessage(
      at ? `Master branch successfully entered, now on ${at}` : 'Master branch successfully entered',
    ));
  } catch (error) {
    return res.json(messageHelper.createErrorMessage(`Error entering master branch of Flux: ${error.message}`, error.name, error.code));
  }
}

/**
 * To switch to development branch of FluxOS. Flux team only: an operator updates along the branch their node is on, and does not choose a different one.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function enterDevelopment() {
  const before = await commitOrNull();
  await checkoutBranch('development');
  await runNewCode(before);
}

/**
 * To switch to development branch of FluxOS. Flux team only: an operator updates along the branch their node is on, and does not choose a different one.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function enterDevelopmentApi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }
  const refusal = selfUpdateRefusal(globalState.isArcane());
  if (refusal) return res.json(refusal);

  try {
    await enterDevelopment();
    const at = await currentCheckout();
    return res.json(messageHelper.createSuccessMessage(
      at ? `Development branch successfully entered, now on ${at}` : 'Development branch successfully entered',
    ));
  } catch (error) {
    return res.json(messageHelper.createErrorMessage(`Error entering development branch of Flux: ${error.message}`, error.name, error.code));
  }
}

/**
 * To update FluxOS version (executes the command `npm run updateflux` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Proimse<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function updateFlux(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }
  const refusal = selfUpdateRefusal(globalState.isArcane());
  if (refusal) return res.json(refusal);

  const before = await commitOrNull();
  const { error } = await serviceHelper.runCommand('npm', { cwd: REPO_ROOT, params: ['run', 'updateflux'] });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error updating Flux: ${error.message}`, error.name, error.code);
    return res.json(errMessage);
  }

  await runNewCode(before);
  const message = messageHelper.createSuccessMessage('Flux successfully updated');
  return res.json(message);
}

/**
 * To soft update FluxOS version (executes the command `npm run softupdate` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function softUpdateFlux() {
  const before = await commitOrNull();
  const { error } = await serviceHelper.runCommand('npm', { cwd: REPO_ROOT, params: ['run', 'softupdate'] });

  if (error) throw error;
  await runNewCode(before);
}

/**
 * To soft update FluxOS version (executes the command `npm run softupdate` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function softUpdateFluxApi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }
  const refusal = selfUpdateRefusal(globalState.isArcane());
  if (refusal) return res.json(refusal);

  try {
    await softUpdateFlux();
    return res.json(messageHelper.createSuccessMessage('Flux successfully soft updated'));
  } catch (error) {
    return res.json(messageHelper.createErrorMessage(`Error soft updating Flux: ${error.message}`, error.name, error.code));
  }
}

/**
 * To install the soft update of FluxOS (executes the command `npm run softupdateinstall` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function softUpdateFluxInstall() {
  const before = await commitOrNull();
  const { error } = await serviceHelper.runCommand('npm', { cwd: REPO_ROOT, params: ['run', 'softupdateinstall'] });

  if (error) throw error;
  await runNewCode(before);
}

/**
 * To install the soft update of FluxOS (executes the command `npm run softupdateinstall` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function softUpdateFluxInstallApi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    return res.json(messageHelper.errUnauthorizedMessage());
  }
  const refusal = selfUpdateRefusal(globalState.isArcane());
  if (refusal) return res.json(refusal);

  try {
    await softUpdateFluxInstall();
    return res.json(messageHelper.createSuccessMessage('Flux successfully soft updated with installation'));
  } catch (error) {
    return res.json(messageHelper.createErrorMessage(`Error soft updating Flux with installation: ${error.message}`, error.name, error.code));
  }
}

/**
 * To hard update FluxOS version (executes the command `npm run hardupdateflux` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function hardUpdateFlux(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }
  const refusal = selfUpdateRefusal(globalState.isArcane());
  if (refusal) return res ? res.json(refusal) : refusal;

  const { error } = await serviceHelper.runCommand('npm', { cwd: REPO_ROOT, params: ['run', 'hardupdateflux'] });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error hard updating Flux: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  // The update installed the modules again, and a running FluxOS loads some of
  // them later, so it restarts onto them whether or not the code moved.
  await runNewCode(null, { always: true });
  const message = messageHelper.createSuccessMessage('Flux successfully hard updated');
  return res ? res.json(message) : message;
}

/**
 * To rebuild the Flux UI by fetching the published CloudUI release again. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function rebuildUi(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  // Refused on ArcaneOS, where the watchdog owns CloudUI: the periodic check
  // stands aside there for that reason, and this must not walk under that by
  // reaching the script directly. Answered rather than done quietly, so the
  // caller learns which component to ask.
  if (cloudUIUpdateService.watchdogManagesCloudUI()) {
    const errMessage = messageHelper.createErrorMessage('CloudUI is managed by the watchdog on ArcaneOS, so it is not rebuilt from here');
    return res.json(errMessage);
  }

  // The UI is fetched, not built here. It is a published release of a separate
  // repository, so rebuilding it means taking that release again through the one path
  // that knows which host to ask - the same path the periodic check uses.
  //
  // Whatever is on disk, unlike the periodic check: that one stands down when the
  // installed hash already matches the release, and a CloudUI which is damaged
  // rather than out of date matches all the same. Repairing one is what this is
  // for, so it takes the release again.
  //
  // Not while another update is in progress: the caller is answered at once rather
  // than held behind it, and that update installs the release anyway.
  const outcome = await cloudUIUpdateService.rebuildIfIdle();

  if (outcome === 'busy') {
    const errMessage = messageHelper.createErrorMessage('A Flux UI update is already in progress on this node, try again once it has finished');
    return res.json(errMessage);
  }

  if (outcome !== 'installed') {
    const errMessage = messageHelper.createErrorMessage('Error rebuilding Flux UI, see the node log for what the fetch reported');
    return res.json(errMessage);
  }

  const message = messageHelper.createSuccessMessage('Flux UI successfully rebuilt');
  return res.json(message);
}

/**
 * To update Flux daemon version (executes the command `bash updateDaemon.sh` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function updateDaemon(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const cwd = path.join(__dirname, '../../../helpers');
  const scriptPath = path.join(cwd, 'updateDaemon.sh');

  const { error } = await serviceHelper.runCommand(scriptPath, { cwd });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error updating Daemon: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Daemon successfully updated');
  return res ? res.json(message) : message;
}

/**
 * To update Flux benchmark version (executes the command `bash updateBenchmark.sh` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function updateBenchmark(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const cwd = path.join(__dirname, '../../../helpers');
  const scriptPath = path.join(cwd, 'updateBenchmark.sh');

  const { error } = await serviceHelper.runCommand(scriptPath, { cwd });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error updating Benchmark: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Benchmark successfully updated');
  return res ? res.json(message) : message;
}

/**
 * To start Flux benchmark (executes the command `fluxbenchd -daemon` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function startBenchmark(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const bin = await fs
    .access('/usr/local/bin/fluxbenchd', fs.constants.F_OK)
    .then(() => 'fluxbenchd')
    .catch(() => 'zelbenchd');

  const { error } = await serviceHelper.runCommand(bin, { params: ['-daemon'] });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error starting Benchmark: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Benchmark successfully started');
  return res ? res.json(message) : message;
}

/**
 * To restart Flux benchmark (executes the command `bash restartBenchmark.sh` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
// eslint-disable-next-line consistent-return
async function restartBenchmark(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const cwd = path.join(__dirname, '../../../helpers');
  const scriptPath = path.join(cwd, 'restartBenchmark.sh');

  const { error } = await serviceHelper.runCommand(scriptPath, { cwd });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error restarting Benchmark: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Benchmark successfully restarted');
  return res ? res.json(message) : message;
}

/**
 * To start Flux daemon (executes the command `fluxd` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function startDaemon(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const bin = await fs
    .access('/usr/local/bin/fluxd', fs.constants.F_OK)
    .then(() => 'fluxd')
    .catch(() => 'zelcashd');

  const { error } = await serviceHelper.runCommand(bin);

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error starting Daemon: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Daemon successfully started');
  return res ? res.json(message) : message;
}

/**
 * To restart Flux daemon (executes the command `bash restartDaemon.sh` on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
// eslint-disable-next-line consistent-return
/**
 * Reads or changes the running FluxOS log level. Without a level parameter it
 * returns the current level; with one it sets it for this process (not
 * persisted - a restart returns to the configured level). Only accessible by
 * admins and flux team.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function adjustLogLevel(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res ? res.json(errMessage) : errMessage;
  }

  const loglevel = req.params.loglevel || req.query.loglevel;
  if (!loglevel) {
    const message = messageHelper.createDataMessage({ logLevel: log.getLevel() });
    return res ? res.json(message) : message;
  }
  if (!log.setLevel(loglevel)) {
    const errMessage = messageHelper.createErrorMessage(`Invalid log level: ${loglevel}. Valid levels: fatal, error, warn, info, debug, trace`);
    return res ? res.json(errMessage) : errMessage;
  }
  log.info(`Log level set to ${loglevel} via API`);
  const message = messageHelper.createSuccessMessage(`Log level set to ${loglevel}`);
  return res ? res.json(message) : message;
}

async function restartDaemon(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const cwd = path.join(__dirname, '../../../helpers');
  const scriptPath = path.join(cwd, 'restartDaemon.sh');

  const { error } = await serviceHelper.runCommand(scriptPath, { cwd });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error restarting Daemon: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Daemon successfully restarted');
  return res ? res.json(message) : message;
}

/**
 * To reindex Flux daemon database (executes the command `bash reindexDaemon.sh` on the node machine). Only accessible by admins.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Proise<object>} Message.
 */
// eslint-disable-next-line consistent-return
async function reindexDaemon(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }

  if (globalState.isArcane()) return res.json(daemonControlRefusal());

  const cwd = path.join(__dirname, '../../../helpers');
  const scriptPath = path.join(cwd, 'reindexDaemon.sh');

  const { error } = await serviceHelper.runCommand(scriptPath, { cwd });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error reindexing Daemon: ${error.message}`, error.name, error.code);
    return res ? res.json(errMessage) : errMessage;
  }

  const message = messageHelper.createSuccessMessage('Daemon successfully reindexing');
  return res ? res.json(message) : message;
}

/**
 * To show FluxOS version.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getFluxVersion(req, res) {
  const { version } = packageJson;
  const message = messageHelper.createDataMessage(version);
  return res ? res.json(message) : message;
}

/**
 * To show NodeJS version.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getNodeJsVersions(req, res) {
  const { versions } = process;
  const message = messageHelper.createDataMessage(versions);
  return res ? res.json(message) : message;
}

/**
 * To show FluxOS IP address.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function getFluxIP(req, res) {
  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
  const message = messageHelper.createDataMessage(localSocketAddr);
  return res ? res.json(message) : message;
}

/**
 * To show the current user's Flux ID that is being used to access FluxOS.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getFluxZelID(req, res) {
  const { userconfig } = globalThis;
  const zelID = userconfig.initial.zelid;
  const message = messageHelper.createDataMessage(zelID);
  return res ? res.json(message) : message;
}

/**
 * Returns Flux Team and Support Team Flux IDs.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} JSON response with team IDs
 */
function getFluxIds(req, res) {
  const fluxConfig = {
    fluxTeamFluxID: configDefault.fluxTeamFluxID,
    // An array. Read through the helper, which normalises the single-string form an
    // older local config may still hold, so every node reports the same shape.
    fluxSupportTeamFluxID: verificationHelperUtils.fluxSupportTeamZelids(),
  };

  const message = messageHelper.createDataMessage(fluxConfig);
  return res ? res.json(message) : message;
}

/**
 * To show the if FluxNode is running under a known static ip ISP/Org.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function isStaticIPapi(req, res) {
  const staticIp = geolocationService.isStaticIP();
  const message = messageHelper.createDataMessage(staticIp);
  return res ? res.json(message) : message;
}

/**
 * Returns FluxNode IP information/geolocation.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getFluxGeolocation(req, res) {
  const geo = await geolocationService.getNodeGeolocation();
  const message = messageHelper.createDataMessage(geo);
  return res ? res.json(message) : message;
}

/**
 * To show the node pgp public key
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
async function getFluxPGPidentity(req, res) {
  const identity = await nodeIdentityRepository.getPgpIdentity();
  const message = messageHelper.createDataMessage(identity ? identity.publicKey : '');
  return res ? res.json(message) : message;
}

/**
 * To show the current user's Router IP setup in configuration file that is being used with FluxOS.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getRouterIP(req, res) {
  const { userconfig } = globalThis;
  const routerIP = userconfig.initial.routerIP || '';
  const message = messageHelper.createDataMessage(routerIP);
  return res ? res.json(message) : message;
}

/**
 * To show the current user's Api Port setup in configuration file that is being used with FluxOS.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getAPIPort(req, res) {
  const message = messageHelper.createDataMessage(publicPorts.getApiPort());
  return res ? res.json(message) : message;
}

/**
 * To show the list of enterprise app owners the network authorizes.
 *
 * Answers 503 while the owner map has not been loaded — the window between the API
 * accepting traffic and the boot sequence reaching policyStore. Serving the empty union
 * then would be a lie a caller cannot detect: it is byte-identical to a network with no
 * enterprise nodes, and the route caches success for an hour, so one poll landing in that
 * window would publish it long after the node had the real map. routeGuards' cache admits
 * status 200 and nothing else, so the 503 is never stored and the next poll re-asks.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getEnterpriseAppOwners(req, res) {
  if (!enterpriseConfig.isOwnerMapLoaded()) {
    const errMessage = messageHelper.createErrorMessage('Enterprise owner map is not loaded yet', 'NotReady', 503);
    return res ? res.status(503).json(errMessage) : errMessage;
  }
  const enterpriseAppOwners = enterpriseConfig.getEnterpriseAppOwners();
  // An unknown policy is reported as an error, not as an empty list. Callers use this to
  // decide who may pick priority nodes, and "nobody is eligible" is a different answer
  // from "this node cannot say yet".
  if (enterpriseAppOwners === null) {
    const errorResponse = messageHelper.createErrorMessage('Network policy not yet obtained');
    return res ? res.json(errorResponse) : errorResponse;
  }
  const message = messageHelper.createDataMessage(enterpriseAppOwners);
  return res ? res.json(message) : message;
}

/**
 * The marketplace listing URL.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {object} Message.
 */
function getMarketplaceURL(req, res) {
  const marketPlaceUrl = `${config.get('stats.baseUrl')}/marketplace/listapps`;
  const message = messageHelper.createDataMessage(marketPlaceUrl);
  return res ? res.json(message) : message;
}

/**
 * To download Flux daemon debug logs. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Debug.log file for Flux daemon.
 */
async function daemonDebug(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }
  const filepath = path.join(daemonServiceUtils.fluxdDataDir(), config.daemon.chainSubdir, 'debug.log');

  return res.download(filepath, 'debug.log');
}

/**
 * To download Flux benchmark debug logs. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Debug.log file for Flux benchmark.
 */
async function benchmarkDebug(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    return res.json(errMessage);
  }
  const homeDirPath = path.join(__dirname, '../../../../');
  const newBenchmarkPath = process.env.FLUXBENCH_PATH || path.join(homeDirPath, '.fluxbenchmark');

  const datadir = await fs
    .access(newBenchmarkPath, fs.constants.F_OK)
    .then(() => newBenchmarkPath)
    .catch(() => path.join(homeDirPath, '.zelbenchmark'));

  const filepath = path.join(datadir, 'debug.log');

  return res.download(filepath, 'debug.log');
}

/**
 * To get Flux daemon tail debug logs (executes the command `tail -n 100 debug.log` in the relevent daemon directory on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function tailDaemonDebug(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    res.json(errMessage);
    return;
  }

  const filepath = path.join(daemonServiceUtils.fluxdDataDir(), config.daemon.chainSubdir, 'debug.log');

  const { stdout, error } = await serviceHelper.runCommand('tail', {
    params: ['-n', '100', filepath],
  });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error obtaining Daemon debug file: ${error.message}`, error.name, error.code);
    res.json(errMessage);
    return;
  }

  const message = messageHelper.createSuccessMessage(stdout);
  res.json(message);
}

/**
 * To get Flux benchmark tail debug logs (executes the command `tail -n 100 debug.log` in the relevent benchmark directory on the node machine). Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function tailBenchmarkDebug(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    res.json(errMessage);
    return;
  }

  const homeDirPath = path.join(__dirname, '../../../../');
  const newBenchmarkPath = process.env.FLUXBENCH_PATH || path.join(homeDirPath, '.fluxbenchmark');

  const datadir = await fs
    .access(newBenchmarkPath, fs.constants.F_OK)
    .then(() => newBenchmarkPath)
    .catch(() => path.join(homeDirPath, '.zelbenchmark'));

  const filepath = path.join(datadir, 'debug.log');

  const { stdout, error } = await serviceHelper.runCommand('tail', {
    params: ['-n', '100', filepath],
  });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(`Error obtaining Benchmark debug file: ${error.message}`, error.name, error.code);
    res.json(errMessage);
    return;
  }

  const message = messageHelper.createSuccessMessage(stdout);
  res.json(message);
}

/**
 * FluxOS log reading, sink-aware (see lib/log.js sinkInfo): under systemd
 * the journal owns the lines (journalctl -u fluxos -o json); elsewhere the
 * rolling fluxos.N.log file does. Lines are NDJSON either way; each is
 * rendered back to "<iso-time> <LEVEL> <msg>" (+ stack) so these endpoints
 * keep serving human-readable text.
 *
 * Level selection mirrors the retired per-level files: error/warn/info
 * serve exactly their level (error includes fatal), debug serves
 * everything — debug.log always carried every line.
 */
const LOG_LEVEL_LABELS = {
  10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL',
};
const JOURNAL_READ_CAP = 100_000; // lines; the retired files capped at 25MB

function logRecordMatches(level, record) {
  if (level === 'debug') return true;
  if (level === 'error') return record.level >= 50;
  if (level === 'warn') return record.level === 40;
  return record.level === 30; // info
}

function renderLogRecord(record) {
  const {
    level, time, msg, err, ...fields
  } = record;
  const label = LOG_LEVEL_LABELS[level] || String(level);
  const extras = Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
  let line = `${time} ${label} ${msg !== undefined ? msg : ''}${extras}`;
  if (err && typeof err.stack === 'string') line += `\n${err.stack}`;
  return line;
}

/**
 * Optional filters from an endpoint's query string. All backward compatible —
 * absent params mean the pre-filter behavior.
 * - lines: keep only the last N (capped; tails default to 100 regardless)
 * - since: ISO 8601 timestamp, or relative <N>{s|m|h|d} (e.g. "30m", "2h")
 * - grep: case-insensitive substring over the rendered line
 */
function parseLogFilters(query) {
  const q = query || {};
  const filters = {};
  if (q.lines !== undefined) {
    const n = Number.parseInt(q.lines, 10);
    if (Number.isFinite(n) && n > 0) filters.tail = Math.min(n, 100_000);
  }
  if (q.since) {
    const rel = /^(\d+)([smhd])$/.exec(String(q.since));
    const cutoff = rel
      ? new Date(Date.now() - Number(rel[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2]])
      : new Date(String(q.since));
    if (!Number.isNaN(cutoff.getTime())) filters.since = cutoff;
  }
  if (q.grep) filters.grep = String(q.grep).toLowerCase();
  return filters;
}

/**
 * The selected level's lines as rendered text. Journal MESSAGE payloads (or
 * file lines) that are not NDJSON — stray stdout from dependencies — count
 * as info-level so they stay visible without a level of their own (they
 * carry no timestamp, so a `since` filter drops them).
 * @param {string} level - error | warn | info | debug
 * @param {object} [filters] - { tail, since, grep } from parseLogFilters
 * @returns {Promise<string>}
 */
async function readFluxLog(level, { tail = null, since = null, grep = null } = {}) {
  const sink = log.sinkInfo();
  let rawLines;
  if (sink.journald) {
    // _TRANSPORT=stdout narrows -u to the unit's own stream (service stdout
    // AND stderr ride the stdout transport): without it the journal also
    // returns systemd manager lines about the unit ("Started
    // fluxos.service…"), which are not FluxOS log lines and the retired
    // files never carried.
    const params = ['-u', 'fluxos', '_TRANSPORT=stdout', '-o', 'json', '-n', String(JOURNAL_READ_CAP), '--no-pager'];
    // Bound the journal read server-side too; the per-record check below
    // still applies (file mode has no such pre-filter).
    if (since) params.push('--since', `@${Math.floor(since.getTime() / 1000)}`);
    const { stdout, error } = await serviceHelper.runCommand('journalctl', { params });
    if (error) throw error;
    rawLines = stdout.split('\n').filter(Boolean).map((entry) => {
      try {
        return JSON.parse(entry).MESSAGE;
      } catch {
        return null;
      }
    }).filter((m) => typeof m === 'string');
  } else if (sink.file) {
    const content = await fs.readFile(sink.file, 'utf8').catch(() => '');
    rawLines = content.split('\n').filter(Boolean);
  } else {
    rawLines = [];
  }

  const rendered = [];
  for (const raw of rawLines) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      record = null;
    }
    let line = null;
    if (record && typeof record.level === 'number') {
      if (logRecordMatches(level, record)
        && (!since || (record.time && new Date(record.time) >= since))) {
        line = renderLogRecord(record);
      }
    } else if ((level === 'debug' || level === 'info') && !since) {
      line = raw;
    }
    if (line !== null && (!grep || line.toLowerCase().includes(grep))) {
      rendered.push(line);
    }
  }
  const kept = tail ? rendered.slice(-tail) : rendered;
  return kept.join('\n');
}

/**
 * To download a specified FluxOS log level as a .log file, honoring the
 * optional lines/since/grep query filters.
 * @param {import('express').Request} req Request (may be undefined for legacy callers).
 * @param {import('express').Response} res
 * @param {string} filelog Log level (error | warn | info | debug).
 * @returns {Promise<void>}
 */
async function fluxLog(req, res, filelog) {
  const text = await readFluxLog(filelog, parseLogFilters(req && req.query));
  res.attachment(`${filelog}.log`);
  res.send(text);
}

/**
 * To download FluxOS error log. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {void} Return statement is only used here to interrupt the function and nothing is returned.
 */
async function fluxErrorLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized !== true) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    fluxLog(req, res, 'error');
  } catch (error) {
    log.error(error);
  }
}

/**
 * To download FluxOS warn log. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>} Return statement is only used here to interrupt the function and nothing is returned.
 */
async function fluxWarnLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized !== true) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    fluxLog(req, res, 'warn');
  } catch (error) {
    log.error(error);
  }
}

/**
 * To download FluxOS info log. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>} Return statement is only used here to interrupt the function and nothing is returned.
 */
async function fluxInfoLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized !== true) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    fluxLog(req, res, 'info');
  } catch (error) {
    log.error(error);
  }
}

/**
 * To download FluxOS debug log. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<void>} Return statement is only used here to interrupt the function and nothing is returned.
 */
async function fluxDebugLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized !== true) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    fluxLog(req, res, 'debug');
  } catch (error) {
    log.error(error);
  }
}

/**
 * To get the last 100 lines of a FluxOS log level. Only accessible by admins
 * and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Promise<string>} logfile Log level (error | warn | info | debug).
 */
async function tailFluxLog(req, res, logfile) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    res.json(errMessage);
    return;
  }

  try {
    const stdout = await readFluxLog(logfile, { tail: 100, ...parseLogFilters(req && req.query) });
    const message = messageHelper.createSuccessMessage(stdout);
    res.json(message);
  } catch (error) {
    const errMessage = messageHelper.createErrorMessage(`Error obtaining Flux log file: ${error.message}`, error.name, error.code);
    res.json(errMessage);
  }
}

/**
 * To get FluxOS tail error logs. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function tailFluxErrorLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized === true) {
      await tailFluxLog(req, res, 'error');
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To get FluxOS tail warn logs. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function tailFluxWarnLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized === true) {
      await tailFluxLog(req, res, 'warn');
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To get FluxOS tail info logs. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function tailFluxInfoLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized === true) {
      await tailFluxLog(req, res, 'info');
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To get FluxOS tail debug logs. Only accessible by admins and Flux team members.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function tailFluxDebugLog(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
    if (authorized === true) {
      await tailFluxLog(req, res, 'debug');
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * To get FluxOS time zone.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
function getFluxTimezone(req, res) {
  try {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const message = messageHelper.createDataMessage(timezone);
    return res ? res.json(message) : message;
  } catch (error) {
    log.error(error);
    const message = 'Unknown';
    return res ? res.json(message) : message;
  }
}

/**
 * Helper function to get Linux distribution information (cached)
 * @returns {Promise<object>} Object containing distribution name and version
 */
async function getOSDistributionInfo() {
  // Return cached value if available
  if (cachedOSDistInfo) {
    return cachedOSDistInfo;
  }

  try {
    if (os.platform() === 'linux') {
      const osReleaseContent = await fs.readFile('/etc/os-release', 'utf8');
      const lines = osReleaseContent.split('\n');
      const osInfo = {};

      lines.forEach((line) => {
        const [key, value] = line.split('=');
        if (key && value) {
          osInfo[key] = value.replace(/"/g, '');
        }
      });

      cachedOSDistInfo = {
        distribution: osInfo.NAME || 'Unknown',
        version: osInfo.VERSION_ID || osInfo.VERSION || 'Unknown',
        prettyName: osInfo.PRETTY_NAME || `${osInfo.NAME} ${osInfo.VERSION_ID}`,
      };
    } else {
      // For non-Linux systems, return basic OS info
      cachedOSDistInfo = {
        distribution: os.type(),
        version: os.release(),
        prettyName: `${os.type()} ${os.release()}`,
      };
    }
  } catch (error) {
    // Fallback if /etc/os-release doesn't exist or can't be read
    cachedOSDistInfo = {
      distribution: os.type(),
      version: os.release(),
      prettyName: `${os.type()} ${os.release()}`,
    };
  }

  return cachedOSDistInfo;
}

/**
 * To get info (version, status etc.) for daemon, node, benchmark, FluxOS and apps.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<object>} Message.
 */
async function getFluxInfo(req, res) {
  try {
    const info = {
      daemon: {},
      node: {},
      benchmark: {},
      flux: {},
      apps: {},
      // null while this process knows no geolocation.
      geolocation: await geolocationService.getNodeGeolocation().catch((error) => {
        log.warn(`flux info - geolocation unreadable: ${error.message}`);
        return null;
      }),
    };
    const versionRes = await getFluxVersion();
    if (versionRes.status === 'error') {
      throw versionRes.data;
    }
    info.flux.version = versionRes.data;
    // The installed UI release; each is null where the update script has not written it.
    info.flux.cloudUI = {
      tag: cloudUIUpdateService.getLocalVersionTag(),
      sha256: cloudUIUpdateService.getLocalVersionHash(),
    };
    const nodeJsVersionsRes = await getNodeJsVersions();
    if (nodeJsVersionsRes.status === 'error') {
      throw nodeJsVersionsRes.data;
    }
    info.flux.nodeJsVersion = nodeJsVersionsRes.data.node;
    const syncthingVersion = await syncthingService.systemVersion();
    info.flux.syncthingVersion = syncthingVersion.version;
    const dockerVersion = await dockerService.dockerVersion();
    info.flux.dockerVersion = dockerVersion.Version;
    info.flux.mongoDbVersion = await dbHelper.getMongoDbVersion();
    const osDistInfo = await getOSDistributionInfo();
    // Never allowed to break the endpoint: a source that has not started yet reports
    // null rather than throwing, and getFluxInfo already fails hard on enough of its
    // other lookups.
    const subscriptionMode = (source) => {
      try {
        return source.currentMode() ?? 'unstarted';
      } catch {
        return 'unknown';
      }
    };
    info.daemon.subscriptions = {
      chainTip: subscriptionMode(chainTipSource),
      fluxnodeStatus: subscriptionMode(fluxnodeStatusSource),
      reorg: subscriptionMode(reorgSource),
      nodeList: subscriptionMode(nodeListSource),
    };
    info.flux.os = osDistInfo.distribution;
    info.flux.osVersion = osDistInfo.version;
    info.flux.osPrettyName = osDistInfo.prettyName;
    const ipRes = await getFluxIP();
    if (ipRes.status === 'error') {
      throw ipRes.data;
    }
    info.flux.ip = ipRes.data;
    info.flux.staticIp = geolocationService.isStaticIP();
    info.flux.uplink = uplinkService.getUplinkSummary();
    info.flux.kernel = await kernelService.getTaintSummary();
    // How far this node is through being staged out of service, or null. Read
    // beside `dos` below, which reports the last stage: the three read together
    // as HOLD, then EVACUATE, then EVACUATE with a DOS.
    //
    // Reported at all because the first stage is otherwise invisible. A held
    // node stops taking new apps and looks in every other way like one that has
    // simply not been given work - and that stage is the whole settling window,
    // the only part of this where an operator can still put the node right and
    // lose nothing.
    //
    // Lazily required: this service is loaded by half the tree and the enforcer
    // reaches back into fluxNetworkHelper, which reaches here.
    // eslint-disable-next-line global-require
    info.flux.dosStaging = require('./residentialNodeDosService').getDosStaging();
    info.flux.upnp = upnpService.isUPNP();
    info.flux.maxNumberOfIpChanges = fluxNetworkMonitor.getMaxNumberOfIpChanges();
    const zelidRes = await getFluxZelID();
    if (zelidRes.status === 'error') {
      throw zelidRes.data;
    }
    info.flux.zelid = zelidRes.data;
    const pgp = await getFluxPGPidentity();
    if (pgp.status === 'error') {
      throw pgp.data;
    }
    const timeResult = await getFluxTimezone();
    if (timeResult.status === 'error') {
      throw timeResult.data;
    }
    info.flux.timezone = timeResult.data;
    info.flux.dos = nodeDosState.getDosData();
    info.flux.containerRuntime = containerRuntimeService.getStatus();
    // eslint-disable-next-line global-require
    const appInspector = require('./appManagement/appInspector');
    const dosAppsResult = await appInspector.getAppsDOSState();
    if (dosAppsResult.status === 'error') {
      throw dosAppsResult.data;
    }
    const arcaneHumanVersion = process.env.FLUXOS_HUMAN_VERSION;
    const arcaneVersion = process.env.FLUXOS_VERSION;
    if (arcaneVersion) {
      info.flux.arcaneVersion = arcaneVersion;
    }
    if (arcaneHumanVersion) {
      info.flux.arcaneHumanVersion = arcaneHumanVersion;
    }
    info.flux.appsDos = dosAppsResult.data;
    // No node runs in a development mode; the field stays in the v1 response.
    info.flux.development = false;
    const daemonInfoRes = await daemonServiceControlRpcs.getInfo();
    if (daemonInfoRes.status === 'error') {
      throw daemonInfoRes.data;
    }
    info.daemon.info = daemonInfoRes.data;
    const zmqEnabled = Boolean(daemonServiceUtils.getConfigValue('zmqpubhashblock'));
    info.daemon.zmqEnabled = zmqEnabled;
    const daemonNodeStatusRes = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
    if (daemonNodeStatusRes.status === 'error') {
      throw daemonNodeStatusRes.data;
    }
    info.node.status = daemonNodeStatusRes.data;
    const benchmarkInfoRes = await benchmarkService.getInfo();
    if (benchmarkInfoRes.status === 'error') {
      throw benchmarkInfoRes.data;
    }
    info.benchmark.info = benchmarkInfoRes.data;
    const benchmarkStatusRes = await benchmarkService.getStatus();
    if (benchmarkStatusRes.status === 'error') {
      throw benchmarkStatusRes.data;
    }
    info.benchmark.status = benchmarkStatusRes.data;
    const benchmarkBenchRes = await benchmarkService.getBenchmarks();
    if (benchmarkBenchRes.status === 'error') {
      throw benchmarkBenchRes.data;
    }
    info.benchmark.bench = benchmarkBenchRes.data;

    // eslint-disable-next-line global-require
    const resourceQueryService = require('./appQuery/resourceQueryService');
    const apppsFluxUsage = await resourceQueryService.fluxUsage();
    if (apppsFluxUsage.status === 'error') {
      throw apppsFluxUsage.data;
    }
    info.apps.fluxusage = apppsFluxUsage.data;
    // eslint-disable-next-line global-require
    const appQueryService = require('./appQuery/appQueryService');
    const appsRunning = await appQueryService.listRunningApps();
    if (appsRunning.status === 'error') {
      throw appsRunning.data;
    }
    // The same public view /apps/listrunningapps serves, from the same function.
    // This endpoint carries the container listing too, and a projection applied
    // at one exit and not the other is the shape it exists to avoid.
    info.apps.runningapps = appQueryService.publicContainerView(appsRunning.data);
    const appsResources = await resourceQueryService.appsResources();
    // The same three numbers /apps/appsresources publishes. This endpoint embeds
    // them, and a field kept from one exit and not the other is the shape that
    // catches this file out.
    info.apps.resources = resourceQueryService.publicResourceView(appsResources.data);
    // How much of this node's container population carries the identity label.
    // Every consumer that reads identity off a label still carries a name-parsing
    // fallback for the containers that predate it; those fallbacks can only be
    // deleted once the whole fleet reports covered, so the figure is published
    // rather than only logged. Best-effort: a docker read failure must not fail
    // the whole info payload.
    // eslint-disable-next-line global-require
    const containerLabelBackfill = require('./appLifecycle/containerLabelBackfill');
    info.apps.containerLabels = await containerLabelBackfill.labelCoverage().catch((error) => {
      log.warn(`getFluxInfo - container label coverage unavailable: ${error.message}`);
      return null;
    });
    // Same reason: the two derivations that recover an app from a container name
    // or from image filenames on disk can only be deleted once the fleet reports
    // every installed row states its components.
    info.apps.componentIdentifiers = await appsRepository.componentIdentifierCoverage()
      .catch((error) => {
        log.warn(`getFluxInfo - component identifier coverage unavailable: ${error.message}`);
        return null;
      });
    // eslint-disable-next-line global-require
    const registryManager = require('./appDatabase/registryManager');
    const appHashes = await registryManager.getAppHashes();
    if (appHashes.status === 'error') {
      throw appHashes.data;
    }
    const hashesOk = appHashes.data.filter((data) => data.height >= config.fluxapps.epochstart);
    info.appsHashesTotal = hashesOk.length;
    const mesOK = hashesOk.filter((mes) => mes.message === true);
    info.hashesPresent = mesOK.length;
    const explorerScannedHeight = await chainReadApi.getScannedHeight();
    if (explorerScannedHeight.status === 'error') {
      throw explorerScannedHeight.data;
    }
    info.flux.explorerScannedHeigth = explorerScannedHeight.data;
    const connectionsOut = fluxCommunication.connectedPeersInfo();
    if (connectionsOut.status === 'error') {
      throw connectionsOut.data;
    }
    info.flux.numberOfConnectionsOut = connectionsOut.data.length;
    const connectionsIn = fluxNetworkHelper.getIncomingConnectionsInfo();
    if (connectionsIn.status === 'error') {
      throw connectionsIn.data;
    }
    info.flux.numberOfConnectionsIn = connectionsIn.data.length;

    const response = messageHelper.createDataMessage(info);
    return res ? res.json(response) : response;
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res ? res.json(errorResponse) : errorResponse;
  }
}

/**
 * Reports that a withdrawn endpoint is gone, and says where its subject went.
 *
 * An error rather than a success no-op: a setter exists to make something take
 * effect, so a caller told `status: success` believes it did, and a reader handed an
 * empty success believes the answer is "none". Most clients branch on status, which
 * makes an error the only reply that actually informs them. The routes stay so
 * callers get this rather than a 404. Their privilege checks do not: the reply is a
 * fixed string, and there is no longer any state behind it to protect.
 *
 * @param {string} detail What replaced it, or why it is gone.
 * @returns {Function} Express handler
 */
function withdrawnEndpoint(detail) {
  return async (req, res) => {
    const errMessage = messageHelper.createErrorMessage(detail, 'Gone', 410);
    res.json(errMessage);
  };
}

/**
 * The API port also lives in fluxbench's own config, which FluxOS cannot write, and
 * fluxbench's copy is the one the network resolves this node by — so changing it here
 * only ever produced a node listening on one port and announcing another.
 */
const adjustAPIPort = withdrawnEndpoint(
  'The API port is set by the node installer, not FluxOS. Change it in the ArcaneOS '
  + 'configuration TUI, or in fluxbench.conf on a legacy node, so FluxOS and fluxbench agree.',
);

/**
 * The kadena account was a userconfig field that went with the rest of the settings
 * withdrawn when userconfig.js became operator input with one writer per platform.
 * Nothing in FluxOS reads it now, so neither endpoint has an answer to give.
 */
const KADENA_WITHDRAWN = 'FluxOS no longer holds a kadena account. The field was '
  + 'withdrawn from userconfig.js and nothing reads it.';

const getFluxKadena = withdrawnEndpoint(KADENA_WITHDRAWN);

const adjustKadenaAccount = withdrawnEndpoint(KADENA_WITHDRAWN);

/**
 * The router address is installer-recorded network topology, and it is one field of a
 * set the rest of the network config is derived from — changing it alone was rarely the
 * fix an operator needed. On ArcaneOS flux-configd owns the file and re-renders it from
 * the installer yaml, so FluxOS was a second front door to a setting it does not own;
 * elsewhere it was the last thing FluxOS wrote to config/userconfig.js, which is now
 * operator input with no runtime writer at all.
 */
const adjustRouterIP = withdrawnEndpoint(
  'The router address is set by the node installer, not FluxOS. Change it in the ArcaneOS '
  + 'configuration TUI, or in config/userconfig.js on a legacy node, and restart FluxOS.',
);

/**
 * To get the tier of the FluxNode (Cumulus, Nimbus or Stratus). Checks the node tier against the node collateral.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function getNodeTier(req, res) {
  try {
    const { tier } = await generalService.nodeCollateralTier();
    if (!tier) throw new Error('Unrecognised Flux Node tier');
    const response = messageHelper.createDataMessage(tier.nodeTier);
    res.json(response);
  } catch (error) {
    if (answerDaemonUnavailable(res, error)) return;
    log.error(error);
    const errMessage = messageHelper.createErrorMessage(error.message, error.name, error.code);
    res.json(errMessage);
  }
}

/**
 * Restart FluxOS through pm2 (executes `pm2 restart flux`).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function restartFluxOS(req, res) {
  const authorized = await verificationHelper.verifyPrivilege(Privilege.NODE_OPERATOR_OR_FLUX_TEAM, authOf(req));
  if (authorized !== true) {
    const errMessage = messageHelper.errUnauthorizedMessage();
    res.json(errMessage);
    return;
  }

  if (globalState.isArcane()) {
    res.json(messageHelper.createErrorMessage('FluxOS is managed by the system on ArcaneOS'));
    return;
  }

  log.info('Restarting FluxOS..');

  const { error } = await serviceHelper.runCommand('pm2', { params: ['restart', 'flux'] });

  if (error) {
    const errMessage = messageHelper.createErrorMessage(error.message, error.name, error.code);
    res.json(errMessage);
    return;
  }

  const response = messageHelper.createDataMessage('Restarting FluxOS');
  res.json(response);
}

// How long docker is given to list the app networks before a request that needs them is turned away.
const DOCKER_NETWORKS_TIMEOUT_MS = 3 * 1000;

/**
 * Whether an address is on one of the docker networks flux puts app containers
 * on. A container reaching the host arrives on INPUT with its network's
 * address, which is private, so it must be told apart from a machine on the
 * host's own network - and by the networks that exist, not by a range: an
 * owner's LAN may sit in the same range as the app networks.
 * @param {string} ip IPv4 address.
 * @returns {Promise<boolean>}
 * @throws {Error} When docker does not say which networks there are.
 */
async function isContainerAddress(ip) {
  let timer;
  const timedOut = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('docker did not answer')), DOCKER_NETWORKS_TIMEOUT_MS);
  });
  try {
    const subnets = await Promise.race([dockerService.getFluxDockerNetworkSubnets(), timedOut]);
    return subnets.some((subnet) => serviceHelper.ipInSubnet(ip, subnet));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Helper function to safely set response status
 * @param {Response} res HTTP response
 * @param {number} status HTTP status code
 * @param {string} message Status message
 */
function safeSetResponseStatus(res, status, message) {
  if (res && typeof res.status === 'function') {
    res.statusMessage = message;
    res.status(status).end();
  }
}

/**
 * Refuses a chain stream request behind the front proxy, which hands both routes to
 * flux-chainstreamd.
 * @param {Response} res HTTP response
 * @returns {boolean} true when the request was refused
 */
function refuseStreamChainBehindProxy(res) {
  if (!socketPath()) return false;
  safeSetResponseStatus(res, 404, 'Behind the front proxy the chain is streamed by flux-chainstreamd.');
  return true;
}

/*
* @param {Request} req HTTP request
* @param {Response} res HTTP response
* @returns {Promise<void>}
*/
async function streamChainPreparation(req, res) {
  if (refuseStreamChainBehindProxy(res)) return;
  if (streamChainDisabled) {
    safeSetResponseStatus(res, 422, 'Failed minimium throughput criteria. Disabled.');
    return;
  }

  if (lock || prepLock) {
    safeSetResponseStatus(res, 503, 'Streaming of chain already in progress, server busy.');
    return;
  }

  /**
   * Use the remote address here, don't need to worry about x-forwarded-for headers as
   * we only allow the local network. Also, using the remote address is fine as FluxOS
   * won't confirm if the upstream is natting behind a private address. I.e public
   * connections coming in via a private address. (Flux websockets need the remote address
   * or they think there is only one inbound connnection)
   */
  try {
    prepLock = true;

    let ip = callerAddress(req);
    if (!ip) {
      safeSetResponseStatus(res, 400, 'Socket closed.');
      return;
    }

    // convert from IPv4-mapped IPv6 address format to straight IPv4 (from socket)
    ip = ip.replace(/^.*:/, ''); // this is greedy, so will remove ::ffff:

    let fromAppNetwork = false;
    if (serviceHelper.isPrivateAddress(ip)) {
      try {
        fromAppNetwork = await isContainerAddress(ip);
      } catch (error) {
        // not knowing is not a pass: an app container is exactly what must not get through
        log.warn(`Could not read the flux docker networks: ${error.message}`);
        safeSetResponseStatus(res, 503, 'Cannot tell yet whether the request comes from an app network, try again shortly.');
        return;
      }
    }
    if (!serviceHelper.isPrivateAddress(ip) || fromAppNetwork) {
      safeSetResponseStatus(res, 403, 'Request must be from an address on the same private network as the host.');
      return;
    }

    log.info(`Stream chain preparation request received from: ${ip}`);

    // Check if local daemon is synced using local RPC only (no external explorer dependency)
    const { status: chainInfoStatus, data: chainInfo } = await daemonServiceBlockchainRpcs.getBlockchainInfo();

    if (chainInfoStatus !== 'success' || !chainInfo?.bestblockhash) {
      safeSetResponseStatus(res, 503, 'Error getting blockchain info from local Flux Daemon.');
      return;
    }

    const { status: blockStatus, data: bestBlock } = await daemonServiceBlockchainRpcs.getBlock({ hashheight: chainInfo.bestblockhash, verbosity: 1 });

    if (blockStatus !== 'success' || !bestBlock?.time) {
      safeSetResponseStatus(res, 503, 'Error getting best block from local Flux Daemon.');
      return;
    }

    // 10 minutes ≈ 20 blocks at 30s block times
    const tipAgeSecs = Math.floor(Date.now() / 1000) - bestBlock.time;
    if (tipAgeSecs > 10 * 60) {
      safeSetResponseStatus(res, 503, `Error local Daemon is not synced (tip age: ${tipAgeSecs}s).`);
      return;
    }

    const blockCount = chainInfo.blocks;

    const { status: fluxNodeStatus, data: fluxNodeInfo } = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();

    if (fluxNodeStatus !== 'success') {
      safeSetResponseStatus(res, 503, 'Error getting fluxNodeStatus from local Flux Daemon.');
      return;
    }

    // A node re-confirms between confirmWindowOpensBlocks and confirmExpirationBlocks
    // after its last confirmation. Stopping it once that window is close risks missing
    // it, and confirming takes around twelve minutes, so the margin below buys enough
    // blocks to finish. Both bounds come from fluxd and are configured rather than
    // written here, because they moved at the PON upgrade and this check did not.
    const blocksSinceConfirmed = blockCount - fluxNodeInfo.last_confirmed_height;
    const opensIn = config.get('confirmation.confirmWindowOpensBlocks') - blocksSinceConfirmed;

    if (fluxNodeInfo.status === 'CONFIRMED' && fluxNodeInfo.last_confirmed_height > 0
      && opensIn < MAINTENANCE_MARGIN_BLOCKS) {
      safeSetResponseStatus(res, 503, 'Error Fluxnode is not in maintenance window.');
      return;
    }

    // on non Arcane, we check if the stop commands return successfully, as there is no guarantee that the
    // node is running using zelcash or pm2 etc

    // stop services
    if (globalState.isArcane()) {
      await serviceHelper.runCommand('systemctl', { runAsRoot: false, params: ['stop', 'flux-watchdog.service', 'fluxd.service'] });
    } else {
      const { error: watchdogError } = await serviceHelper.runCommand('pm2', { runAsRoot: false, params: ['stop', 'watchdog'] });
      if (watchdogError) {
        safeSetResponseStatus(res, 503, 'Error: unable to stop watchdog');
        return;
      }

      log.info('pm2 watchdog service has been stopped');

      const { error: zelcashError } = await serviceHelper.runCommand('systemctl', { runAsRoot: true, params: ['stop', 'zelcash.service'] });

      if (zelcashError) {
        safeSetResponseStatus(res, 503, 'Error: unable to stop zelcash service');
        // if zelcash failed, it means watchdog was successful, we need to restart (no await)
        serviceHelper.runCommand('pm2', { runAsRoot: false, params: ['start', 'watchdog', '--watch'] });
        return;
      }

      log.info('zelcash service has been stopped');
    }

    daemonStartRequired = true;
    const response = messageHelper.createSuccessMessage('Daemon stopped, you can start stream chain functionality');
    res.json(response);
  } finally {
    // check if restart required
    setTimeout(() => {
      if (!lock && daemonStartRequired) {
        daemonStartRequired = false;
        log.info('Stream chain prep timeout hit: restarting services');
        if (globalState.isArcane()) {
          serviceHelper.runCommand('systemctl', { runAsRoot: false, params: ['start', 'fluxd.service', 'flux-watchdog.service'] });
        } else {
          serviceHelper.runCommand('systemctl', { runAsRoot: true, params: ['start', 'zelcash.service'] });
          serviceHelper.runCommand('pm2', { runAsRoot: false, params: ['start', 'watchdog', '--watch'] });
        }
      } else {
        log.info('Stream chain prep timeout hit: services already restarted or stream in progress');
      }
      prepLock = false;
    }, 30 * 1000);
  }
}

/**
 * Streams the blockchain via http at breakneck speeds.
 *
 * Designed for UPnP nodes.
 *
 * Leverages the fact that a lot of nodes run on the same hypervisor, where
 * they share a brige or v-switch. In this case - the transfer is as fast as your
 * SSD. Real life testing showed speeds of 3.2Gbps on an Evo 980+ SSD. Able to
 * download the entire chain UNCOMPRESED in 90 seconds.
 *
 * Even in a traditional LAN, most consumer grade hardware is 1Gbps - this should be
 * easily achievable in your average home network.
 *
 * During normal operation, the flux daemon (fluxd) must NOT be running, this is so
 * the database is in a consistent state when it is read. However, during testing,
 * and WITHOUT compression, as long as the chain transfer is reasonably fast, there is
 * minimal risk of a db compaction happening, and corrupting the new data.
 *
 * This method can transfer data compressed (using gzip) or uncompressed. It is recommended
 * to only stream the data uncompressed. If using compression on the fly, this uses a lot of
 * CPU and will slow the transfers down by 10-20 times, while only saving ~30% on file size.
 * If the daemon is still running during this time, IT WILL CORRUPT THE NEW DATA. (tested)
 * Due to this, if compression is used, the daemon MUST not be running.
 *
 * There is an unsafe mode, where a user can transfer the chain while the daemon is still
 * running, USE AT YOUR OWN RISK. Of note, the data being copied will not be corrupted,
 * only the new chain.
 *
 * Only allows one stream at a time - will return 503 if stream in progress.
 *
 *  Able to be used by curl. Result is a tarfile.
 *
 * If passing in options, the `Content-Type` header must be set to `application/json`
 *
 * **Example:**
 * ```bash
 *   curl -X POST http://<Node IP>:16187/flux/streamchain -o flux_explorer_bootstrap.tar.gz
 * ```
 *
 * **Post Data:**
 *
 * `unsafe:` <boolean> Will overide the flux daemon running check and run anyway. Only
 *   overideable if compress is not used.
 *
 * `compress:` <boolean> If the file stream should use gzip compression. Very slow.
 *
 * @param {Request} req HTTP request
 * @param {Response} res HTTP response
 * @returns {Promise<void>}
 */

async function streamChain(req, res) {
  if (refuseStreamChainBehindProxy(res)) return;
  if (streamChainDisabled) {
    safeSetResponseStatus(res, 422, 'Failed minimium throughput criteria. Disabled.');
    return;
  }

  if (lock) {
    safeSetResponseStatus(res, 503, 'Streaming of chain already in progress, server busy.');
    return;
  }

  let monitorTimer = null;

  try {
    lock = true;

    /**
     * Use the remote address here, don't need to worry about x-forwarded-for headers as
     * we only allow the local network. Also, using the remote address is fine as FluxOS
     * won't confirm if the upstream is natting behind a private address. I.e public
     * connections coming in via a private address. (Flux websockets need the remote address
     * or they think there is only one inbound connnection)
     */
    let ip = callerAddress(req);
    if (!ip) {
      safeSetResponseStatus(res, 400, 'Socket closed.');
      return;
    }

    // convert from IPv4-mapped IPv6 address format to straight IPv4 (from socket)
    ip = ip.replace(/^.*:/, ''); // this is greedy, so will remove ::ffff:

    let fromAppNetwork = false;
    if (serviceHelper.isPrivateAddress(ip)) {
      try {
        fromAppNetwork = await isContainerAddress(ip);
      } catch (error) {
        // not knowing is not a pass: an app container is exactly what must not get through
        log.warn(`Could not read the flux docker networks: ${error.message}`);
        safeSetResponseStatus(res, 503, 'Cannot tell yet whether the request comes from an app network, try again shortly.');
        return;
      }
    }
    if (!serviceHelper.isPrivateAddress(ip) || fromAppNetwork) {
      safeSetResponseStatus(res, 403, 'Request must be from an address on the same private network as the host.');
      return;
    }

    log.info(`Stream chain request received from: ${ip}`);

    const base = path.join(daemonServiceUtils.fluxdDataDir(), config.daemon.chainSubdir);

    // the order can matter when doing the stream live, the level db's can be volatile
    const folders = [
      'determ_zelnodes',
      'chainstate',
      'blocks',
    ];

    const folderPromises = folders.map(async (f) => {
      try {
        const stats = await fs.stat(path.join(base, f));
        return stats.isDirectory();
      } catch {
        return false;
      }
    });

    const foldersExist = await Promise.all(folderPromises);
    const chainExists = foldersExist.every((x) => x);

    if (!chainExists) {
      safeSetResponseStatus(res, 500, 'Unable to find chain');
      return;
    }

    let fluxdRunning = null;
    let compress = false;
    let safe = true;

    const processedBody = serviceHelper.ensureObject(req.body);

    // use unsafe for the client end to illistrate that they should think twice before using
    // it, and use safe here for readability
    safe = processedBody.unsafe !== true;
    compress = processedBody.compress || false;

    if (!safe && compress) {
      safeSetResponseStatus(res, 422, 'Unable to compress blockchain in unsafe mode, it will corrupt new db.');
      return;
    }

    if (safe) {
      // we have to build the client here so that we can avoid the cache. We should have an option for he
      // blockChainRpcs thing to skip cache. A fluxd that publishes no RPC port is not running.
      const fluxdClient = await daemonServiceUtils.buildFluxdClient().catch((error) => {
        if (error.code === daemonServiceUtils.FLUXD_RPC_PORT_UNPUBLISHED) return null;
        throw error;
      });
      const blockCountRes = fluxdClient
        ? await fluxdClient.run('getBlockCount', { params: [] }).catch((err) => err)
        : null;
      fluxdRunning = fluxdClient !== null
        && !(blockCountRes instanceof Error && blockCountRes.code === 'ECONNREFUSED');
    }

    if (safe && fluxdRunning) {
      safeSetResponseStatus(res, 503, 'Flux daemon still running, unable to clone blockchain.');
      return;
    }

    const infoPromises = folders.map(
      (f) => serviceHelper.dirInfo(path.join(base, f), { padFiles: 512 }),
    );
    const info = await Promise.all(infoPromises).catch(() => [{ count: 0, size: 0 }]);

    const { count, size } = info.reduce((prev, current) => (
      { count: prev.count + current.count, size: prev.size + current.size }), { count: 0, size: 0 });

    const tarHeaderSize = count * 512;
    // if we get an error getting size, just set eof to 0, which will make totalSize 0
    const tarEof = size ? 512 * 2 : 0;

    const totalSize = size + tarHeaderSize + tarEof;

    // We can't set this as the actual content length. As it can change slightly during transfer.
    // However we need to set some size, so that the image installer can get a rought idea
    // how log the transfer will take.
    res.setHeader('Approx-Content-Length', totalSize.toString());

    const workflow = [];
    const passThrough = new stream.PassThrough();
    let bytesTransferred = 0;

    const monitorStreamWorker = () => {
      // this may not trigger after exactly 35s, but close enough. We use 35 seconds,
      // so that it can be guaranteed that the timeout set in streamChainPreparation has
      // already triggered. Also gives us a better approximation of throughput as TCP can
      // take quite a bit of time to wind up sometimes.
      const timeoutMs = 35_000;
      const thresholdMbps = 200;

      // data transfer rates are usually Megabytes per second (not Mebibytes)
      return setTimeout(() => {
        const mbps = ((bytesTransferred / 1000 ** 2) / (timeoutMs / 1000)) * 8;

        if (mbps < thresholdMbps) {
          log.info(`Stream chain transfer rate too slow: ${mbps.toFixed(2)} Mbps, cancelling stream and disabling further streams`);
          streamChainDisabled = true;
          passThrough.destroy();
        } else {
          log.info(`Stream chain transfer rate: ${mbps.toFixed(2)} Mbps, proceeding`);
        }
      }, timeoutMs);
    };

    passThrough.once('data', () => {
      monitorTimer = monitorStreamWorker();
    });

    passThrough.on('data', (chunk) => {
      bytesTransferred += chunk.byteLength;
    });

    const readStream = tar.create({ cwd: base }, folders);

    workflow.push(readStream, passThrough);

    if (compress) {
      log.info('Compression requested... adding gzip. This can be 10-20x slower than sending uncompressed');
      workflow.push(zlib.createGzip());
    }

    workflow.push(res);

    const error = await pipeline(...workflow).catch((err) => err);

    if (error) log.warn(`Stream error: ${error.code}`);
  } catch (error) {
    log.error(error);
  } finally {
    clearTimeout(monitorTimer);
    // start services
    if (daemonStartRequired) {
      daemonStartRequired = false;

      if (globalState.isArcane()) {
        await serviceHelper.runCommand('systemctl', { runAsRoot: false, params: ['start', 'fluxd.service', 'flux-watchdog.service'] });
      } else {
        await serviceHelper.runCommand('systemctl', { runAsRoot: true, params: ['start', 'zelcash.service'] });
        await serviceHelper.runCommand('pm2', { runAsRoot: false, params: ['start', 'watchdog', '--watch'] });
      }
    }

    lock = false;
  }
}

/**
 * Returns information if node is running ArcaneOS
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function isArcaneOs(req, res) {
  const response = messageHelper.createDataMessage(globalState.isArcane());
  res.json(response);
}

module.exports = {
  runNewCode,
  startBenchmarkByDaemon,
  stopBenchmark,
  stopBenchmarkByDaemon,
  stopDaemon,
  ensurePm2KillTimeout,
  PM2_KILL_TIMEOUT_MS,
  PM2_LIST_TIMEOUT_MS,
  PM2_RESTART_WAIT_MS,
  adjustAPIPort,
  adjustKadenaAccount,
  getFluxKadena,
  adjustRouterIP,
  benchmarkDebug,
  checkoutBranch,
  daemonDebug,
  enterDevelopment,
  enterDevelopmentApi,
  enterMaster,
  enterMasterApi,
  fluxBackendFolder,
  fluxDebugLog,
  fluxErrorLog,
  fluxInfoLog,
  fluxWarnLog,
  getAPIPort,
  getEnterpriseAppOwners,
  getCurrentBranch,
  getCurrentBranchApi,
  getCurrentCommitId,
  getCurrentCommitIdApi,
  getFluxGeolocation,
  getFluxInfo,
  getFluxIP,
  getFluxPGPidentity,
  getFluxTimezone,
  getFluxVersion,
  getFluxZelID,
  getFluxIds,
  getMarketplaceURL,
  getNodeJsVersions,
  getNodeTier,
  getRouterIP,
  hardUpdateFlux,
  selfUpdateRefusal,
  isStaticIPapi,
  rebuildUi,
  reindexDaemon,
  restartBenchmark,
  restartDaemon,
  adjustLogLevel,
  restartFluxOS,
  softUpdateFlux,
  softUpdateFluxApi,
  softUpdateFluxInstall,
  softUpdateFluxInstallApi,
  startBenchmark,
  startDaemon,
  streamChainPreparation,
  streamChain,
  tailBenchmarkDebug,
  tailDaemonDebug,
  tailFluxDebugLog,
  tailFluxErrorLog,
  tailFluxInfoLog,
  tailFluxWarnLog,
  updateBenchmark,
  updateDaemon,
  updateFlux,
  // Exports for testing purposes
  disableStreaming,
  enableStreaming,
  fluxLog,
  getStreamLock,
  lockStreamLock,
  tailFluxLog,
  unlockStreamLock,
  isArcaneOs,
};
