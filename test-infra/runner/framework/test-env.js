// Node.js v17+ resolves localhost to ::1 (IPv6) but Docker binds ports to 0.0.0.0 (IPv4).
// Without this, testcontainers can't connect to the Ryuk reaper and cleanup never runs.
// See: https://github.com/testcontainers/testcontainers-node/issues/772
process.env.TESTCONTAINERS_HOST_OVERRIDE ??= '127.0.0.1';
process.env.TESTCONTAINERS_RYUK_RECONNECTION_TIMEOUT ??= '5s';

import { Readable } from 'node:stream';
import {
  GenericContainer, Wait, getContainerRuntimeClient, getReaper,
} from 'testcontainers';
import {
  readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync,
} from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { nodeClient } from './node-client.js';
import { execInContainer, releaseFluxos, restartFluxos } from './container.js';
import { thawEveryNode } from './host-stall.js';
import { waitFor, waitForCapabilityUp } from './wait.js';
import { HttpPollWaitStrategy } from './http-wait-strategy.js';
import { TcpPollWaitStrategy } from './tcp-wait-strategy.js';
import {
  getSubnetConfig, setIpGroups, SLOT_WIDTH, REGISTRY_ALIAS, STORAGE_HOST,
} from './subnet-config.js';
import { deriveTiming, validateTiming } from './timing.js';
import { closeDb, dbClient } from './db-client.js';
import { FLUXD_PUBLISHED_PORT, newFluxdLogin, setFluxdLogin } from './fluxd-control.js';
import {
  clearInfraDeath, infraDeathError, reportInfraDeath, sleepUnlessInfraDead,
} from './infra-death.js';
import { acquireBootLock, releaseBootLock, BOOT_LOCK_MAX_WAIT_MS } from './boot-lock.js';
import { BOOT_WINDOW, PEER_WINDOW, startInWindow } from './boot-window.js';
import { stubPeerClient } from './stub-peer-helper.js';
import { harnessClockFor } from './harness-clock.js';
import { fluxDriveEnv } from './fluxdrive-env.js';
import { fluxDriveApiUrl, FLUXDRIVE_GC_PORT } from './fluxdrive-real.js';
import { blobUploadPublicKey } from './daemon-control.js';
import {
  derivePeerThresholds, deriveReadinessThresholds, deriveAdmissionQuorum, carriedPeers, ringArc, dialerCount,
  ringConnections, chooseSyncedNodes,
} from './peer-topology.js';
import { pushImage, mirrorExecutorImage, executorImageReference } from './registry-helper.js';
import { defaultGroupGrantDoc } from './policy-helper.js';
import { createRequire } from 'node:module';

// The product's ordering rule over stored soft-fork rows, host-side: what
// entitlementsState.rebuildPolicyGroupState runs over the seeded grant at boot.
const requireProduct = createRequire(import.meta.url);
function assertSeedInChainOrder(doc) {
  const { inChainOrder } = requireProduct('../../../ZelBack/src/services/utils/softForkRows.js');
  try {
    inChainOrder([doc], 'policygroupmessages');
  } catch (error) {
    throw new Error(`the harness policy seed would be refused by every node at boot — fix policy-helper.defaultGroupGrantDoc: ${error.message}`);
  }
}
import { MongoClient } from 'mongodb';
import { authenticate } from '../auth.js';
import { fluxTeamKey, nodeKey } from './keys.js';
// CommonJS, and deliberately so: the stub requires the same file inside its image, where it
// signs. Importing the public half rather than restating it is what keeps the key the fleet
// pins and the key the stub signs with from drifting apart.
import policySigning from '../../external-http-stub/policy-signing.js';
import chainStart from './chain-start.cjs';
import { statelessRegex } from './log-reader.js';
import {
  HARNESS_BLOCK_MS, assertCoupledRatios, assertListRefreshesEveryBlock, loadSharedConfig,
} from './coupled-knobs.js';
import { startSyncedDataKeeper } from './synced-data-keeper.js';
import { startSyncthingTrace, tracedPackages } from './syncthing-trace.js';
import { assertFluxSpecVendorCurrent, NODE_IMAGE, IMAGE_TAG } from './flux-spec-vendor.js';
import { assertNodeConfigsCurrent } from './node-configs.js';
import {
  bootArtifact, ensureIpLocationSnapshot, snapshotEntrypoint, SNAPSHOT_MOUNT,
} from './mongo-snapshot.js';
import {
  renderFluxdConf, DEFAULT_ZMQ_TOPICS, ZMQ_NODE_PORT_BASE, zmqNodePort,
} from './fluxd-conf.js';

// How long after a re-attach the collector goes on treating an exact repeat as docker
// replaying a line it already has. Docker's `since` is whole-second, so the replay is over
// within a second of the stream opening; this is that bound with room for a loaded box.
const REPLAY_WINDOW_MS = 5000;
// Bounded docker CLI call from the runner host.
function dockerCli(args, timeoutMs = 15000, maxBuffer = 8 * 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

// A node's whole record, never a tail: the journal directory is the node's own, so
// it holds exactly this node's entries since its container was created, and a
// failing test's cause is as often minutes before the failure as at it.
const RECORD_PULL_TIMEOUT_MS = 60000;
const RECORD_PULL_MAX_BUFFER = 128 * 1024 * 1024;

// Read a node's journal from the host copy of it (see the journal mount in the node
// builder). Non-interactive sudo only: a prompt would hang a teardown, and a host
// without it should report that rather than stall.
function hostJournalRead(dir, timeoutMs = RECORD_PULL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const args = ['-n', 'journalctl', '-D', dir, '--no-pager'];
    execFile('sudo', args, { timeout: timeoutMs, maxBuffer: RECORD_PULL_MAX_BUFFER }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

// Hand a node's host journal back to whoever ran the suite. journald writes as root
// inside the container, so the files it leaves under the run's log directory are
// root-owned and 0640 — unreadable by the user who created the directory. Everything
// downstream then needs privilege it has no reason to need, and the failure is
// silent in the worst way: `cp` refuses one file, an && chain abandons the rest, and
// an archive that looks complete is missing exactly the record the mount exists to
// preserve. Fixed at the source rather than in every reader.
//
// Non-interactive sudo only, and best-effort: a box without it should still finish
// its teardown, and journalctl -D still reads the files under sudo either way.
function hostJournalChown(dir, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const args = ['-n', 'chown', '-R', `${process.getuid()}:${process.getgid()}`, dir];
    execFile('sudo', args, { timeout: timeoutMs }, (err, _stdout, stderr) => {
      resolve({ ok: !err, stderr: stderr ?? '' });
    });
  });
}

/**
 * Record a restarted node's container state into the collector when the boot
 * did not answer on its API in time. What the boot printed is already on the
 * host: the node's journal and the collector's own stream.
 *
 * @param {import('testcontainers').StartedTestContainer} container
 * @param {Function} logCollector the node's collector (a stream consumer)
 * @param {Error} error the wait failure
 */
async function describeUnansweredBoot(container, logCollector, error) {
  const lines = [`[RESTART_UNANSWERED] ${error.message}`];
  try {
    const rtClient = await getContainerRuntimeClient();
    const { State, RestartCount } = await rtClient.container.dockerode.getContainer(container.getId()).inspect();
    lines.push(`[RESTART_UNANSWERED] state=${State.Status} running=${State.Running} pid=${State.Pid} `
      + `exitCode=${State.ExitCode} startedAt=${State.StartedAt} finishedAt=${State.FinishedAt} restartCount=${RestartCount}`);
  } catch (inspectError) {
    lines.push(`[RESTART_UNANSWERED] inspect failed: ${inspectError.message}`);
  }
  logCollector(Readable.from([`${lines.join('\n')}\n`]));
}
function createLogCollector() {
  // Each entry is { t, line }: t is the capture wall-clock (ISO), line is the raw
  // log text. The container's own log lines carry no timestamp, so we stamp at
  // capture time (near-realtime off the stream). hasLine/countPattern match the
  // raw text; getLines prepends t so inter-line gaps reveal timing in a dump.
  const entries = [];
  const push = (line) => entries.push({ t: new Date().toISOString(), line });

  /**
   * Attach to a container log stream.
   *
   * @param {import('stream').Readable} stream The container's log stream.
   * @param {Map<string, number>} [suppress] Lines this collector already holds that the
   *   stream is expected to REPLAY, as line -> how many times. Docker's `since` filter is
   *   whole-second, so re-attaching after a restart re-delivers everything written in that
   *   second - which the collector captured the first time round. Each match is dropped
   *   once and decremented, so a line that genuinely repeats later is still recorded.
   *   Only the first REPLAY_WINDOW_MS of the new stream are filtered: after that the
   *   replay is over, and going on matching would silently drop real repeats.
   */
  function consumer(stream, suppress = null) {
    const attachedAt = Date.now();
    const dropReplay = (line) => {
      if (!suppress || !suppress.size) return false;
      if (Date.now() - attachedAt > REPLAY_WINDOW_MS) {
        suppress.clear();
        return false;
      }
      const remaining = suppress.get(line);
      if (!remaining) return false;
      if (remaining === 1) suppress.delete(line); else suppress.set(line, remaining - 1);
      return true;
    };
    stream.on('data', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf-8');
      for (const line of text.split('\n')) {
        const trimmed = line.trimEnd();
        if (trimmed && !dropReplay(trimmed)) push(trimmed);
      }
    });
    stream.on('end', () => push('[LOG_STREAM_ENDED]'));
    stream.on('error', (err) => push(`[LOG_STREAM_ERROR: ${err.message}]`));
    stream.on('close', () => push('[LOG_STREAM_CLOSED]'));
  }

  /**
   * What a re-attach asking for `since` seconds is expected to replay: everything already
   * captured from that second onwards. Widened by one second because an entry is stamped
   * when it was CAPTURED and docker filters on when it was WRITTEN, and the two differ by
   * the length of the pipe.
   * @param {number} sinceSeconds The value about to be passed to container.logs.
   * @returns {Map<string, number>}
   */
  consumer.replayFrom = (sinceSeconds) => {
    const fromMs = (Math.floor(sinceSeconds) - 1) * 1000;
    const pending = new Map();
    for (const entry of entries) {
      if (Date.parse(entry.t) >= fromMs) pending.set(entry.line, (pending.get(entry.line) ?? 0) + 1);
    }
    return pending;
  };

  // Record a line that did not come off the container's stream - the harness saying
  // something about the capture itself, so a gap in the log explains itself in the dump.
  consumer.note = (line) => push(line);

  // Both match line by line, so the regex must not carry state between lines — see
  // statelessRegex.
  consumer.hasLine = (pattern) => {
    const regex = statelessRegex(pattern);
    return entries.some((e) => regex.test(e.line));
  };

  consumer.countPattern = (pattern) => {
    const regex = statelessRegex(pattern);
    return entries.filter((e) => regex.test(e.line)).length;
  };

  consumer.getLines = () => entries.map((e) => `${e.t} ${e.line}`);

  return consumer;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

// The baseline a suite's overrides merge onto - read once, so the ratio check
// sees what the node will actually run rather than only what the suite set.
const sharedFluxapps = loadSharedConfig().fluxapps ?? {};
const sharedNetworkState = loadSharedConfig().networkState ?? {};
const sharedPeers = loadSharedConfig().peers ?? {};
const fixturesDir = join(__dirname, '..', '..', 'fixtures');
const manifest = JSON.parse(readFileSync(join(fixturesDir, 'node-manifest.json'), 'utf-8'));
// Identity for the fake-blockchain node list (collateral/pubkey/tier). Base-independent;
// the per-run IPs are assigned from subnet-config and POSTed to the daemon stub.
const deterministicList = JSON.parse(readFileSync(join(fixturesDir, 'deterministic-list.json'), 'utf-8'));

// All infra/node addresses derive from the per-run subnet base (TEST_SUBNET_BASE,
// default '25.192.0'); see subnet-config.js. The named constants below are kept so
// downstream references are unchanged — only the base varies per run.
const subnet = getSubnetConfig();
const SUBNET = subnet.subnet;
const GATEWAY = subnet.gateway;
const MONGO_IP = subnet.mongo;
const DAEMON_IP = subnet.daemon;
const SYNCTHING_IP = subnet.syncthing;
const REGISTRY_IP = subnet.registry;
const EXTERNAL_STUB_IP = subnet.externalStub;
const FDM_IP = subnet.fdm;
// Default only. A suite that needs to stand before a fork passes its own:
// createTestEnv({ initialHeight }). See chain-start.cjs for why the default is
// where it is.
const { DEFAULT_INITIAL_HEIGHT } = chainStart;
const FLUXDRIVE_IP = subnet.fluxDrive;

// Per-run-all label. run-all.sh exports E2E_RUN_LABEL (unique per invocation) and
// scopes its between-suite cleanup to it, so concurrent run-all invocations only
// ever remove their OWN docker objects — never another live run's fleet. Applied
// to every container, network and volume this run creates. Empty when a suite is
// run standalone (no run-all), in which case the cleanup never fires anyway.
const RUN_LABEL = process.env.E2E_RUN_LABEL || '';
const runLabels = () => (RUN_LABEL ? { 'flux-e2e-run': RUN_LABEL } : {});

// One definition, in flux-spec-vendor: the vendor guard has to inspect the same
// image this boots, and two copies of the expression are two things that can
// disagree about which branch's bake a run is testing.
const image = (name) => `${name}:${IMAGE_TAG}`;

// The node image a node boots: the run's tag, or the tag a suite names for that
// node, so a fleet can mix commits. An image under another tag is built from
// its own tree, which is not here to check it against, so what can be required
// is that it exists and was stamped by build-images.sh.
const nodeImageRef = (tag) => `${NODE_IMAGE}:${tag}`;
// Pinned by digest so a crash can be bisected across image updates.
const MONGO_IMAGE = 'mongo:8@sha256:a706cb4e493bcd0262f345b3b0c78732ca0e54301f0d7bbe2b66f26313ce7ccb';
// FluxOS runs no server-side JavaScript, so a fleet's mongod holds none. The journal
// is 10 MB files, never preallocated: WiredTiger's default preallocates two 100 MB
// files, which on a tmpfs is memory every mongod holds whether it writes or not.
// No diagnostic data capture: it samples serverStatus every second into
// diagnostic.data, more than half an idle mongod's CPU, and nothing reads it.
const MONGO_ARGS = ['--noscripting', '--wiredTigerEngineConfigString', 'log=(file_max=10MB,prealloc=false)', '--wiredTigerCacheSizeGB', '1', '--setParameter', 'maxNumActiveUserIndexBuilds=64', '--setParameter', 'enableTestCommands=1', '--setParameter', 'diagnosticDataCollectionEnabled=false'];

async function assertNodeImageStamped(tag) {
  const ref = nodeImageRef(tag);
  const res = await dockerCli(['image', 'inspect', ref, '--format', '{{index .Config.Labels "flux.e2e.src"}}']);
  if (!res.ok) {
    throw new Error(`node image ${ref} is not built on this host: build it from its commit's clone with FLUX_E2E_TAG=${tag} ./test-infra/build-images.sh fluxos-01`);
  }
  const label = res.stdout.trim();
  if (!label || label === '<no value>') throw new Error(`node image ${ref} carries no source stamp: build it with build-images.sh, never by hand`);
  return label;
}

// The FluxOS code of one built node image, copied into a running node: the
// parts of the tree the process loads, and the vendored spec library beside
// it. Its data, its containers and its database stay.
const UPGRADE_DIRS = ['ZelBack/src', 'helpers', 'lib'];
const UPGRADE_FILES = ['package.json', 'ZelBack/pinEnvironment.js', 'ZelBack/configReconciliation.js', 'ZelBack/config/default.js', 'ZelBack/config/volumeToolsImage.json', 'app.js', 'apiServer.js', 'init.js'];
// The new build's per-node config files and the script that writes the overlay from them.
const UPGRADE_HARNESS = ['test-infra/config', 'test-infra/write-node-config.sh'];

// A digest of the FluxOS code a running node holds: the path and content of every
// file the process loads, so two builds of the same code agree whatever their
// version, tag or file times.
async function fluxosCodeDigest(container) {
  const paths = [...UPGRADE_DIRS, ...UPGRADE_FILES].join(' ');
  const res = await execInContainer(container, `cd /flux && find ${paths} -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum`);
  const digest = res.stdout.trim().split(/\s+/)[0];
  if (res.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`cannot read the FluxOS code of ${container.getId()}: ${res.output}`);
  return digest;
}

// A fleet that names more than one image runs more than one FluxOS: every tag's
// nodes hold code no other tag's nodes hold.
async function assertTagsRunOtherCode(fluxNodes) {
  const byTag = new Map();
  for (const node of fluxNodes) {
    if (node.container && !byTag.has(node.imageTag)) byTag.set(node.imageTag, node.container);
  }
  if (byTag.size < 2) return;
  const tags = [...byTag.keys()];
  const digests = await Promise.all(tags.map((tag) => fluxosCodeDigest(byTag.get(tag))));
  const tagOf = new Map();
  digests.forEach((digest, i) => {
    if (tagOf.has(digest)) throw new Error(`node images ${nodeImageRef(tagOf.get(digest))} and ${nodeImageRef(tags[i])} hold the same FluxOS code, so the fleet is not mixed`);
    tagOf.set(digest, tags[i]);
  });
}

async function dockerCp(from, to) {
  const res = await dockerCli(['cp', from, to], 180000);
  if (!res.ok) throw new Error(`docker cp ${from} ${to}: ${res.stderr.trim()}`);
}

function dependenciesOf(packageJsonPath) {
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  return JSON.stringify({ dependencies: pkg.dependencies ?? {}, optionalDependencies: pkg.optionalDependencies ?? {} });
}

// Where this run's log output lives. run-all.sh exports the resolved value; a
// standalone `npx mocha` has no runner to inherit from and gets the same default
// the runner would have applied, so both paths write to one place.
const runLogDir = () => process.env.E2E_LOG_DIR || '/tmp/e2e-logs';

// journald sizes its store from the free space on the filesystem it lands on, so on
// a test host with hundreds of gigabytes spare a fleet would be handed a budget in
// gigabytes. These nodes live for minutes; a small cap is the whole of what they can
// produce, and it bounds a full gate's systemd fleets to a few hundred megabytes.
// Written once per process (the drop-in is identical for every node) and mounted
// read-only rather than baked, so it needs no image rebuild to change.
const JOURNALD_CAP_CONF = `# Generated by the harness — see test-env.js
[Journal]
Storage=persistent
SystemMaxUse=64M
RuntimeMaxUse=32M
`;
let journaldCapPath = null;
function journaldCapFile() {
  if (!journaldCapPath) {
    const path = join(runLogDir(), 'journald-harness.conf');
    mkdirSync(runLogDir(), { recursive: true });
    writeFileSync(path, JOURNALD_CAP_CONF);
    journaldCapPath = path;
  }
  return journaldCapPath;
}

// The global IPv6 address createTestEnv's `globalIpv6` gives node i: one per node in
// 2001:db8:e2e::/48 (the documentation prefix, RFC 3849), which no stub answers a name with, so
// a connection to an address a stub does answer leaves by no route and fails at once.
export function globalIpv6Address(i) {
  return `2001:db8:e2e:${i + 1}::1`;
}

// A host that confines its own sshd with AppArmor (an Arcane box) has that profile
// attach, by path, to any /usr/sbin/sshd a node starts: the nodes run privileged,
// so unconfined, and an unconfined exec takes the profile its path matches. A
// legacy node never runs under it. On such a host every node runs under
// flux-e2e-node (test-infra/apparmor), loaded into the kernel here once per process.
const HOST_SSHD_PROFILE = '/etc/apparmor.d/usr.sbin.sshd';
let nodeAppArmorProfile;
function nodeAppArmor() {
  if (nodeAppArmorProfile === undefined) {
    nodeAppArmorProfile = null;
    if (existsSync(HOST_SSHD_PROFILE)) {
      const profile = fileURLToPath(new URL('../../apparmor/flux-e2e-node', import.meta.url));
      execFileSync('sudo', ['-n', 'apparmor_parser', '-r', profile], { stdio: 'pipe' });
      nodeAppArmorProfile = 'flux-e2e-node';
    }
  }
  return nodeAppArmorProfile;
}

// Unloads the node profile this process loaded, so it does not outlive the run
// in the host kernel, and resets the cache so a later env in the same process
// reloads it. A no-op where none was loaded.
function unloadNodeAppArmor() {
  if (!nodeAppArmorProfile) return;
  const profile = fileURLToPath(new URL('../../apparmor/flux-e2e-node', import.meta.url));
  try {
    execFileSync('sudo', ['-n', 'apparmor_parser', '-R', profile], { stdio: 'pipe' });
  } catch {
    // leaving a profile loaded does not fail the run; it is unloaded next time
  }
  nodeAppArmorProfile = undefined;
}

// Exported for suite-scoped infra that is not part of the base fleet (see
// haproxy-control.js). Anything joining the test network needs what this adds:
// the static-IP assignment, because the runner reaches services by subnet IP and
// never by a mapped host port, and the run labels, because run-all.sh's
// between-suite cleanup scopes removal by them.
export class StaticIpContainer extends GenericContainer {
  #staticIp;
  #networkName;
  #aliases = [];
  #dnsServer;
  #stopSignal;
  #appArmorProfile;
  #privateNetwork;

  withStaticIp(networkName, ip, aliases = []) {
    this.#staticIp = ip;
    this.#networkName = networkName;
    this.#aliases = aliases;
    return this;
  }

  withDnsServer(ip) {
    this.#dnsServer = ip;
    return this;
  }

  // A second network the container joins once created and before it starts,
  // beside its static address: where a service's own backends live, out of the
  // fleet's reach (createPrivateNetwork).
  withPrivateNetwork(networkName) {
    this.#privateNetwork = networkName;
    return this;
  }

  // Per-container stop signal. A node needs SIGRTMIN+3: systemd as PID 1 treats
  // SIGTERM as a reexec request, so a plain docker stop would sit out the full kill
  // timeout on every teardown.
  withStopSignal(signal) {
    this.#stopSignal = signal;
    return this;
  }

  withAppArmorProfile(profile) {
    this.#appArmorProfile = profile;
    return this;
  }

  async beforeContainerCreated() {
    // Tag with this run's label so run-all.sh's between-suite cleanup can scope
    // removal to its own fleet (see runLabels()).
    this.createOpts.Labels = { ...(this.createOpts.Labels || {}), ...runLabels() };
    if (this.#dnsServer) {
      // hostConfig, NOT createOpts.HostConfig: testcontainers creates the container
      // with `{ ...createOpts, HostConfig: this.hostConfig }`, so anything written to
      // createOpts.HostConfig here is overwritten wholesale before it is ever sent.
      // It is the property testcontainers mutates itself (withTmpFs, withCapAdd) and
      // it is still being written after this hook, so writing it here holds.
      //
      // Docker keeps 127.0.0.11 as the container's nameserver either way; this is the
      // upstream its embedded resolver forwards to, which is where a name the fleet
      // does not serve ends up.
      this.hostConfig.Dns = [this.#dnsServer];
    }
    if (this.#stopSignal) this.createOpts.StopSignal = this.#stopSignal;
    if (this.#appArmorProfile) {
      this.hostConfig.SecurityOpt = [...(this.hostConfig.SecurityOpt || []), `apparmor=${this.#appArmorProfile}`];
    }
    if (this.#staticIp && this.#networkName) {
      this.createOpts.NetworkingConfig = {
        EndpointsConfig: {
          [this.#networkName]: {
            IPAMConfig: { IPv4Address: this.#staticIp },
            // Network aliases are served by Docker's embedded DNS (127.0.0.11),
            // so they're resolvable via c-ares (dns.resolve) — unlike /etc/hosts
            // extra_hosts, which only getaddrinfo (dns.lookup) consults.
            ...(this.#aliases.length ? { Aliases: this.#aliases } : {}),
          },
        },
      };
    }
  }

  async containerCreated(containerId) {
    if (!this.#privateNetwork) return;
    const client = await getContainerRuntimeClient();
    await client.container.dockerode.getNetwork(this.#privateNetwork).connect({ Container: containerId });
  }
}

async function createNetwork() {
  const client = await getContainerRuntimeClient();
  const reaper = await getReaper(client);
  const networkName = `flux-test-${Date.now()}`;
  await client.container.dockerode.createNetwork({
    Name: networkName,
    Driver: 'bridge',
    // No route off the fleet. Every endpoint a node reaches is served on this
    // network, so anything still leaving it is a hardcoded address nobody has
    // found yet - and the point of Phase 3 is that it is found by a test rather
    // than by a packet capture months later.
    //
    // The runner addresses nodes by static IP on this subnet and uses no
    // published ports anywhere, so its own reach into the fleet is unaffected.
    Internal: true,
    Labels: { 'org.testcontainers.session-id': reaper.sessionId, ...runLabels() },
    IPAM: {
      Driver: 'default',
      Config: [{ Subnet: SUBNET, Gateway: GATEWAY }],
    },
  });
  return networkName;
}

// A network for one service's own backends, joined by the service and nothing
// else in the fleet. Internal, like the fleet's, and labelled the same way, so
// the run's cleanup finds it; its containers reach each other by name.
async function createPrivateNetwork(fleetNetworkName, service) {
  const client = await getContainerRuntimeClient();
  const reaper = await getReaper(client);
  const networkName = `${fleetNetworkName}-${service}`;
  await client.container.dockerode.createNetwork({
    Name: networkName,
    Driver: 'bridge',
    Internal: true,
    Labels: { 'org.testcontainers.session-id': reaper.sessionId, ...runLabels() },
  });
  return networkName;
}

// The real FluxDrive: its mongo and kubo on a network of its own, reached by
// name; the API at the stub's address and the GC runner at its own, both on the
// fleet's network and FluxDrive's. The API and the runner keep the suite's clock
// when it has one; mongo keeps real time, which its TTL indexes expire by.
async function startRealFluxDrive(env, { nodeUrls, onClock, clockMounts }) {
  const { networkName, containers, started } = env;
  const backends = await createPrivateNetwork(networkName, 'fluxdrive');
  env.privateNetworks.push(backends);
  const mongoName = `${backends}-mongo`;
  const ipfsName = `${backends}-ipfs`;

  const mongo = await new StaticIpContainer(MONGO_IMAGE)
    .withName(mongoName)
    .withNetworkMode(backends)
    .withCommand(['--wiredTigerCacheSizeGB', '0.25'])
    .withLogConsumer(infraLog(env, 'fluxDriveMongo'))
    .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
    .start();
  started.push(mongo);
  containers.fluxDriveMongo = mongo;
  watchInfra(env, 'fluxDriveMongo', mongo);

  const ipfs = await new StaticIpContainer(image('flux-e2e-fluxdrive-ipfs'))
    .withName(ipfsName)
    .withNetworkMode(backends)
    .withLogConsumer(infraLog(env, 'fluxDriveIpfs'))
    .withWaitStrategy(Wait.forLogMessage(/Daemon is ready/))
    .start();
  started.push(ipfs);
  containers.fluxDriveIpfs = ipfs;
  watchInfra(env, 'fluxDriveIpfs', ipfs);

  const environment = onClock(fluxDriveEnv({
    mongoUrl: `mongodb://${mongoName}:27017`,
    ipfsHost: ipfsName,
    nodeUrls,
    arcanePublicKey: await blobUploadPublicKey(),
  }));

  const api = await new StaticIpContainer(image('flux-e2e-fluxdrive'))
    .withStaticIp(networkName, FLUXDRIVE_IP)
    .withPrivateNetwork(backends)
    .withEnvironment(environment)
    .withBindMounts(clockMounts)
    .withLogConsumer(infraLog(env, 'fluxDriveApi'))
    .withWaitStrategy(new HttpPollWaitStrategy(`${fluxDriveApiUrl()}/api/v1/config`))
    .start();
  started.push(api);
  containers.fluxDriveApi = api;
  watchInfra(env, 'fluxDriveApi', api);

  const gc = await new StaticIpContainer(image('flux-e2e-fluxdrive'))
    .withStaticIp(networkName, subnet.fluxDriveGc)
    .withPrivateNetwork(backends)
    .withCommand(['node', '/harness/control.mjs'])
    .withEnvironment({ ...environment, CONTROL_PORT: String(FLUXDRIVE_GC_PORT) })
    .withBindMounts(clockMounts)
    .withLogConsumer(infraLog(env, 'fluxDriveGc'))
    .withWaitStrategy(new HttpPollWaitStrategy(`http://${subnet.fluxDriveGc}:${FLUXDRIVE_GC_PORT}/health`))
    .start();
  started.push(gc);
  containers.fluxDriveGc = gc;
  watchInfra(env, 'fluxDriveGc', gc);
}

async function removeNetwork(networkName) {
  const client = await getContainerRuntimeClient();
  const network = client.container.dockerode.getNetwork(networkName);
  await network.remove().catch(() => {});
}

// Register a container the whole run depends on with the death watch below.
// A suite that stops one on purpose - suite 33 stops the registry so a recreate's
// image pull fails for real - marks it through testcontainers' own pre-stop hook,
// which StartedGenericContainer.stop() awaits before it stops the container, so
// the `die` that follows is never read as a death.
function infraLog(env, name) {
  const collector = createLogCollector();
  env.infraCollectors.set(name, collector);
  return collector;
}

function watchInfra(env, name, container) {
  const entry = { name, container, expected: false };
  container.containerIsStopping = async () => { entry.expected = true; };
  env.infraContainers.push(entry);
}

function handleContainerDie(env, line) {
  // Teardown stops these containers deliberately (exit 0/137/143); every exit
  // from that point on is ours. Exit code is NOT the guard - an OOM-killed mongo
  // exits 137 exactly like a stopped one, and that voids the run just as surely.
  if (env.stopping) return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return; // garbled frame - the next line is authoritative
  }
  const id = event.Actor?.ID ?? event.id;
  const entry = env.infraContainers.find((c) => c.container.getId() === id);
  if (!entry || entry.expected) return;
  // The daemon reports exitCode as a string attribute; timeNano is the death's own
  // clock, which is what a reader correlates against the node logs.
  const exitCode = event.Actor?.Attributes?.exitCode ?? 'unknown';
  const ms = event.timeNano
    ? Number(event.timeNano) / 1e6
    : ((event.time && event.time * 1000) || Date.now());
  reportInfraDeath({ name: entry.name, exitCode, at: new Date(ms).toISOString() });
}

// Docker emits a `die` event for every container exit. An infra container dying
// while the env is meant to be alive voids the run, so trip the shared
// kill-switch on the first one: every wait in flight then fails AT the death
// naming it, instead of half a minute later as a generic timeout (see
// infra-death.js). Event-driven off the daemon's own stream - the deaths this
// catches happen 38-91s into a fleet boot, so a poll would either miss the window
// or cost more than the watch.
//
// The stream is host-wide (other runs' fleets, every node, every app container),
// so deaths are matched by id against THIS env's registered infra containers.
async function startInfraDeathWatch(env) {
  const client = await getContainerRuntimeClient();
  const stream = await client.container.dockerode.getEvents({
    filters: { type: ['container'], event: ['die'] },
  });
  stream.setEncoding('utf-8');
  let partial = '';
  stream.on('data', (chunk) => {
    // newline-delimited JSON; a chunk boundary can split a line
    const lines = (partial + chunk).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (line.trim()) handleContainerDie(env, line);
    }
  });
  // A socket that goes away with the stream is not an error worth surfacing, and
  // the watch must never be the reason a mocha process stays alive.
  stream.on('error', () => {});
  stream.socket?.unref?.();
  env.infraWatch = {
    stop() {
      stream.removeAllListeners('data');
      stream.destroy();
    },
  };
}

// Docker's log endpoint frames stdout and stderr into 8-byte-headed chunks for
// any container without a TTY, which is every container here. Undo the framing so
// what lands on disk is the plain text a reader expects; a header that is not a
// valid stream type means the output was never framed, so the rest passes through
// as-is. follow:false makes the read self-terminating — the daemon closes the
// response at the end of the log, so this needs no timer to know when it is done.
function demuxDockerLogs(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  const parts = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const streamType = buf.readUInt8(i);
    const length = buf.readUInt32BE(i + 4);
    if (streamType > 2 || i + 8 + length > buf.length) break;
    parts.push(buf.subarray(i + 8, i + 8 + length).toString('utf-8'));
    i += 8 + length;
  }
  if (i < buf.length) parts.push(buf.subarray(i).toString('utf-8'));
  return parts.join('');
}

// stdout/stderr of every infra container, read from the daemon on demand: nothing
// streams these during the run the way the nodes' log collectors do, and until
// now they were never captured at all - which is why the mongo SIGSEGV that
// voided three suites has no explanation on disk. Best-effort per container: a
// container the suite stopped on purpose is already removed, and a log fetch that
// fails must never mask the failure being dumped.
async function readInfraLogs(infraContainers) {
  if (!infraContainers.length) return [];
  const client = await getContainerRuntimeClient();
  return Promise.all(infraContainers.map(async ({ name, container }) => {
    try {
      const raw = await client.container.dockerode
        .getContainer(container.getId())
        .logs({ stdout: true, stderr: true, follow: false, timestamps: true });
      return { name, text: demuxDockerLogs(raw) };
    } catch (err) {
      return { name, text: '', error: err.message };
    }
  }));
}

// Every env this process ever booted, including partially-built ones whose boot
// threw. log-on-failure's root hooks read this registry — envs carry an
// `ownerSuite` tag (from hookCtx) so a failure dumps only the envs attributed to
// the failing describe's chain, untagged envs included as unattributable.
// Envs stay registered after teardown on purpose: the failure dump runs in an
// after-all hook, i.e. potentially after teardown, and reads in-memory log lines
// and event snapshots that outlive the containers. A module singleton is safe
// because run-all gives each suite file its own mocha process.
const activeEnvs = new Set();
/**
 * Node-list entries as the harness itself builds them: identity from the committed
 * fixture, addresses from subnet-config. A suite that seeds its own list needs these
 * rather than bare addresses, because the delta wire format identifies a node by its
 * outpoint — a list of `{ ip }` collapses to one entry under the diff and publishes
 * nothing at all when one is removed.
 * @param {number} count How many entries, up to the fixture's size.
 * @returns {Array<object>} Entries carrying txhash, outidx, pubkeys and this run's IPs.
 */
export function deterministicNodes(count) {
  if (count > deterministicList.length) {
    throw new Error(`only ${deterministicList.length} fixture nodes exist, asked for ${count}`);
  }
  return deterministicList.slice(0, count).map((n, idx) => ({ ...n, ip: subnet.nodeIp(idx + 1) }));
}

export function activeTestEnvs() {
  return [...activeEnvs];
}

// The env is a handle that exists from the moment boot starts, not a reward for
// a successful boot: _buildEnv registers resources onto it as they come up, so
// any boot-phase failure can still reach them — for the evidence dump AND for
// teardown (one idempotent path shared by the boot-failure catch and the suite's
// own after-hook). Previously the env object was only assembled on successful
// return: a boot-gate failure left the suite's `env` undefined, the after-all
// dump empty-handed, and the SSE clients connected — open EventSource handles
// that kept the mocha process alive forever (the 2026-06-12 gate wedge).
function makeEnvShell(networkName) {
  const started = []; // every started container, boot order (teardown stops in reverse)
  const clients = []; // node SSE clients, index-aligned with fluxNodes (null gaps)
  const nodeConfigs = []; // per real node: { index, ip, num, logCollector, bootIdDir, ... }
  const volumeNames = [];
  const eventSnapshots = new Map(); // node index -> SSE events captured at teardown
  const infraContainers = []; // { name, container, expected } - infra only, never nodes
  // One log collector per infra container, attached before it starts: a container
  // whose start wait fails is never registered above, and its log is the only
  // account of why it did not answer.
  const infraCollectors = new Map();
  let infraLogSnapshot = null; // infra logs captured at teardown when the run is void
  let tornDown = false;

  // The containers whose output the failure dump keeps: the infra, and every stub
  // peer, whose log records each link handshake and what it sealed.
  const diagnosedContainers = () => [
    ...infraContainers,
    // eslint-disable-next-line no-use-before-define
    ...[...env.stubContainers].map(([index, container]) => ({ name: `stubPeer-${index}`, container })),
  ];

  const env = {
    networkName,
    privateNetworks: [], // createPrivateNetwork's, removed after the fleet's network
    containers: {},
    started,
    clients,
    nodeConfigs,
    volumeNames,
    infraContainers,
    infraCollectors,
    stubPeerClients: new Map(),
    stubContainers: new Map(),
    // Node index -> the listed indices cutOff has cut it off from.
    peerCuts: new Map(),
    // The death watch (armed by createTestEnv) reads both: `stopping` tells it
    // the exits from here on are ours, `infraWatch` is its docker event stream.
    stopping: false,
    infraWatch: null,
    get nodeCount() { return clients.length; },
    get lastNodeIndex() { return clients.length - 1; },

    // Everything captured for each node so far: log lines (streaming since
    // container create) and SSE events (live buffer, or the snapshot teardown
    // takes before disconnect wipes it). Defined on the shell — unlike the
    // post-boot accessors — because the failure dump needs it at ANY boot phase.
    nodeDiagnostics() {
      const byIndex = new Map();
      for (const cfg of nodeConfigs) {
        byIndex.set(cfg.index, {
          index: cfg.index,
          ip: cfg.ip,
          lines: cfg.logCollector?.getLines() ?? [],
          events: [],
        });
      }
      clients.forEach((client, i) => {
        if (!client) return;
        const d = byIndex.get(i) ?? { index: i, ip: client.ip, lines: [], events: [] };
        const live = client.getEventBuffer();
        d.events = live.length ? live : (eventSnapshots.get(i) ?? []);
        byIndex.set(i, d);
      });
      return [...byIndex.values()].sort((a, b) => a.index - b.index);
    },

    // Each node's journal, read from the host copy, so a node whose container is
    // already gone - one that never finished booting - still has its record.
    async nodeJournals() {
      return Promise.all(nodeConfigs
        .filter((cfg) => cfg.journalDir && existsSync(cfg.journalDir))
        .map(async (cfg) => {
          const read = await hostJournalRead(cfg.journalDir);
          return {
            index: cfg.index,
            text: read.stdout.trim() ? read.stdout : `journal ${cfg.journalDir} unreadable: ${read.stderr || 'no output'}\n`,
          };
        }));
    },

    // Per-infra-container stdout/stderr for the failure dump. Live off the daemon
    // while the containers exist; the teardown snapshot afterwards. Never rejects:
    // the caller is already reporting a failure and must not lose it to this.
    async infraDiagnostics() {
      const read = infraLogSnapshot ?? await readInfraLogs(diagnosedContainers())
        .catch((err) => [{ name: 'infra', text: '', error: err.message }]);
      // The daemon's log of a running container, else the stream captured since
      // its creation: a container that never started, or one already removed.
      const byName = new Map(read.map((entry) => [entry.name, entry]));
      for (const [name, collector] of infraCollectors) {
        const have = byName.get(name);
        if (have && !have.error && have.text) continue;
        const lines = collector.getLines();
        if (lines.length) byName.set(name, { name, text: lines.join('\n') });
      }
      return [...byName.values()];
    },

    async teardown() {
      if (tornDown) return;
      tornDown = true;
      // the next fleet in this process places its own nodes
      setIpGroups({});
      env.stopSyncthingTrace?.();
      const warn = (label, err) => console.warn(`teardown [${networkName}] ${label}: ${err.message}`);
      // Every step below is a docker round trip with no timeout of its own, and until
      // now they printed only on THROW - and being slow is not throwing. The `after`
      // hook that calls this fails the suite on its own budget: on the bc5d86154 gate
      // seven suites (36, 45, 46, 47, 48, 51, 53) died on "after all hook: Timeout of
      // 30000ms exceeded" with every one of their tests green, and nothing anywhere
      // recorded which step had spent the 30 seconds. So each step reports as it
      // COMPLETES: the step whose line is missing is the one that ran out of budget.
      const tStart = Date.now();
      let tPrev = tStart;
      const step = (name) => {
        const now = Date.now();
        console.log(`# teardown [${networkName}] ${name} ${now - tPrev}ms`);
        tPrev = now;
      };
      // Everything stopped below exits on purpose. Silence the death watch BEFORE
      // the first stop so a deliberate exit can never be reported as INFRA-DEAD:
      // the flag covers events already queued on the stream, closing it covers
      // the rest.
      env.stopping = true;
      await env.syncedDataKeeper?.stop().catch((err) => warn('synced-data keeper', err));
      try {
        env.infraWatch?.stop();
      } catch (err) {
        warn('infra death watch', err);
      }
      // When the run is already void, the dump that wants the crash log runs
      // AFTER this teardown (it is an after-all hook) and stopping a container
      // removes it, taking its logs with it. Snapshot them first - exactly why
      // the SSE buffers are snapshotted below.
      if (infraDeathError()) {
        infraLogSnapshot = await readInfraLogs(diagnosedContainers()).catch(() => null);
      }
      step('infra-snapshot');
      // disconnectEventStream wipes the client's event buffer — snapshot first so
      // a failure dump running after teardown still has the events
      clients.forEach((client, i) => {
        if (client) eventSnapshots.set(i, client.getEventBuffer());
      });
      for (const client of clients) {
        if (client) client.disconnectEventStream();
      }
      step('streams');
      // FluxOS sets app mountpoints immutable (chattr +i) so an unmounted app
      // dir rejects writes. The flag lives on the BARE dir under the loop mount
      // and survives into the node's named volume - Docker then cannot delete
      // the volume (EPERM) and every run leaks its node volumes. Unmount to
      // expose the bare dirs and strip the flag while the node is still
      // running; containers going down makes this the last chance to exec.
      await thawEveryNode(clients);
      step('thaw');
      await Promise.all(clients.map(async (client) => {
        if (!client?.container) return;
        await execInContainer(
          client.container,
          'for d in /mnt/appdata/flux-apps/*/; do umount -l "$d" 2>/dev/null; done; chattr -R -i /mnt/appdata/flux-apps 2>/dev/null; true',
        ).catch((e) => warn('immutable-flag sweep', e));
      }));
      step(`immutable-sweep(${clients.filter(Boolean).length} nodes)`);
      // STOPPED CONCURRENTLY, because this is the step the budget is spent on.
      // The per-step timing above put 3.6-13.9s of a 3.8-14.4s teardown in here
      // on a quiet box, with every other step in milliseconds: sixteen
      // containers at ~200-870ms each, one after another. That is work that
      // scales with the fleet under an `after` hook budget that is a flat 30s in
      // 123 of 137 suites, which is how seven suites lost a gate to it with
      // every one of their tests green. The serial loop bought no politeness
      // either - the docker daemon serialises stops across every concurrent
      // suite regardless - only latency.
      //
      // The one ordering that means anything is kept: every node goes down
      // before any infra does, so a node is never left running against a
      // stopped mongo, writing errors into the dump that read as product
      // faults. Within each group nothing depends on order - they are all about
      // to be deleted.
      const infraIds = new Set(infraContainers.map(({ container }) => container.getId()));
      const nodeStarted = started.filter((c) => !infraIds.has(c.getId()));
      const infraStarted = started.filter((c) => infraIds.has(c.getId()));
      const stopAll = (list) => Promise.all(
        list.map((c) => c.stop().catch((e) => warn('container stop', e))),
      );
      await stopAll(nodeStarted);
      step(`stops(${nodeStarted.length} nodes)`);
      // The harness's own mongo client is closed while mongo is STILL UP, and the
      // cost of getting this backwards is 30 seconds that nothing logs. mongodb
      // 7.5.0's _close() ends its pooled sessions with `endSessions`, a w:0 write
      // that needs a connection but never a reply, and it skips that call ONLY
      // when server selection over its CACHED topology description comes back
      // empty. Stop mongo first and that cache is a coin flip: usually the monitor
      // has already marked the server Unknown and the call is skipped, but when it
      // has not, close() commits to an operation whose server goes Unknown
      // mid-flight, and waits out the full 30s serverSelectionTimeoutMS before
      // squashError swallows the error. An `after all` budget that is a flat 30s
      // cannot absorb that, so the suite fails with every one of its tests green -
      // which is how suite 02 lost the f8fe3db1b gate: `db 32831ms`, against the
      // other 145 teardowns in that same gate at 0-2ms.
      //
      // Measured on chud, six suite-02 runs at a time so the stops land together:
      // closing after the stop was slow in 27 of 30 runs at ~33s, the in-flight
      // snapshot showing Standalone on entry and Unknown two seconds later;
      // closing before it, 0 of 30, slowest 3ms. The nodes are already down by
      // here, so nothing is still writing.
      await closeDb();
      step('db');
      await stopAll(infraStarted);
      step(`stops(${infraStarted.length} infra)`);
      const cleanupClient = await getContainerRuntimeClient();
      // The EPERM fallback below boots a whole container per volume, so how many times
      // it fired is the difference between a two-second volume phase and a long one.
      let helperRuns = 0;
      for (const volName of volumeNames) {
        const volume = cleanupClient.container.dockerode.getVolume(volName);
        try {
          await volume.remove();
        } catch (firstErr) {
          // The in-container sweep above misses nodes that crashed or never got
          // a client (boot failure), and their immutable app dirs EPERM the
          // volume delete. Strip the flags from the volume side with a
          // throwaway container and retry, so even a wedged fleet cleans up.
          try {
            helperRuns += 1;
            const helper = await cleanupClient.container.dockerode.createContainer({
              Image: image(NODE_IMAGE),
              Entrypoint: ['bash', '-c', 'chattr -R -i /v/flux-apps 2>/dev/null; true'],
              HostConfig: { Binds: [`${volName}:/v`], CapAdd: ['LINUX_IMMUTABLE'] },
            });
            await helper.start();
            await helper.wait();
            await helper.remove({ force: true }).catch(() => {});
            await volume.remove();
          } catch (retryErr) {
            warn(`volume ${volName}`, firstErr);
          }
        }
      }
      step(`volumes(${volumeNames.length}, ${helperRuns} needed the flag-strip helper)`);
      await removeNetwork(networkName);
      for (const name of env.privateNetworks) await removeNetwork(name);
      step(`network(+${env.privateNetworks.length} private)`);
      // Once the containers are gone nothing is writing to the journals, so this is
      // the moment to hand them back — see hostJournalChown. Kept off the failure
      // path deliberately: a green run's journals are archived and read too.
      await Promise.all(nodeConfigs
        .filter((cfg) => cfg.journalDir && existsSync(cfg.journalDir))
        .map(async (cfg) => {
          const res = await hostJournalChown(cfg.journalDir);
          if (!res.ok) warn(`journal chown ${cfg.journalDir}`, new Error(res.stderr || 'sudo -n chown failed'));
        }));
      step('journal-chown');
      for (const cfg of nodeConfigs) {
        if (cfg.bootIdDir) rmSync(cfg.bootIdDir, { recursive: true, force: true });
        if (cfg.fluxdConfDir) rmSync(cfg.fluxdConfDir, { recursive: true, force: true });
      }
      // The nodes are down, so the profile they ran under is no longer needed;
      // unload it rather than leave it in the host kernel after the run.
      unloadNodeAppArmor();
      step('apparmor-unload');
      http.globalAgent.destroy();
      console.log(`# teardown [${networkName}] complete ${Date.now() - tStart}ms`);
    },
  };
  return env;
}

function getBootId(nodeNum) {
  return `test-boot-id-node-${String(nodeNum).padStart(2, '0')}`;
}

// The daemon's address index, given to the stub before any node boots: the deltas
// getaddressdeltas answers and the transactions getrawtransaction answers verbosely.
async function seedAddressIndex({ deltas = [], transactions = [] }) {
  const post = async (path, body) => {
    const res = await fetch(`http://${DAEMON_IP}:18232${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`daemon stub ${path}: ${res.status} ${await res.text()}`);
  };
  for (let i = 0; i < deltas.length; i += 200) {
    // eslint-disable-next-line no-await-in-loop
    await post('/seed-address-deltas', { deltas: deltas.slice(i, i + 200) });
  }
  for (let i = 0; i < transactions.length; i += 100) {
    // eslint-disable-next-line no-await-in-loop
    await post('/seed-transactions', { transactions: transactions.slice(i, i + 100) });
  }
}

async function seedMongo(mongoIp, nodeCount, bootContext = 'running', { dataCenter = true, staticIp = true, initialHeight = DEFAULT_INITIAL_HEIGHT, policySeeds = null, arcane = false, seedPolicyGrant = true, unscanned = false,
} = {}) {
  const client = new MongoClient(`mongodb://${mongoIp}:27017`);
  try {
    await client.connect();
    // v9 content/encrypted features are gated behind policy entitlements, and a fresh
    // harness chain grants none. Seed a default-group grant so every owner is entitled —
    // the precondition the submission gate checks (see policy-helper). Arcane only: the
    // legacy-verdict suites never submit v9 specs, so they don't need it.
    // seedPolicyGrant:false leaves the chain as a fresh one is — granting
    // nothing — for the suites that put the policy on chain themselves (14xx).
    const policyGrant = arcane && seedPolicyGrant ? defaultGroupGrantDoc() : null;
    // The product's own rule over the row, before a node reads it: a seed the
    // node would refuse at boot (2026-09-03..07: no txIndex) denied every gated
    // feature on every node and read as 33 red suites. Now it is one line, here.
    if (policyGrant) assertSeedInChainOrder(policyGrant);
    for (let i = 1; i <= nodeCount; i++) {
      const num = String(i).padStart(2, '0');
      if (policyGrant) {
        await client.db(`node${num}_chainparams`).collection('policygroupmessages')
          .insertOne(structuredClone(policyGrant));
      }
      const startsUnscanned = unscanned === true || (Array.isArray(unscanned) && unscanned.includes(i - 1));
      if (!startsUnscanned) {
        const explorerDb = client.db(`node${num}_zelcashdata`);
        await explorerDb.collection('scannedheight').updateOne(
          {},
          { $set: { generalScannedHeight: initialHeight } },
          { upsert: true },
        );
      }
      const localDb = client.db(`node${num}_zelfluxlocal`);
      await localDb.collection('geolocation').updateOne(
        { _id: 'nodeGeolocation' },
        {
          $set: {
            geolocation: {
              ip: subnet.nodeIp(i),
              continent: 'Europe', continentCode: 'EU',
              country: 'Germany', countryCode: 'DE',
              region: 'HE', regionName: 'Hesse',
              lat: 50.1109, lon: 8.6821,
              org: 'Test Network', static: staticIp, dataCenter,
            },
            // The value the node answers with during boot, before its first
            // lookup completes and setNodeGeolocation recomputes both from the
            // device its traffic leaves by and the classifier. Driven by the
            // same declaration as the route below, so the seed and the
            // recompute agree unless a network shape moves that traffic. The
            // seed carries no staticIpState: one on this record was written by
            // the node.
            staticIp, dataCenter,
            lastIpChangeDate: null, updatedAt: Date.now(),
          },
        },
        { upsert: true },
      );
      // A policy bundle already on this node's disk when it boots.
      //
      // The state a node is IN is seeded, never manufactured by driving a running fleet
      // into it. "This node kept its bundle, its neighbours did not" is a starting
      // condition, and restarting containers to approximate one produces a different
      // thing that merely resembles it - with the restart's own boot ordering mixed in.
      //
      // Signed with the harness's pinned key, so the node verifies it exactly as it
      // would a real one; written to the row policyArtifactRepository reads at boot.
      if (policySeeds && policySeeds[i - 1] !== undefined) {
        const seq = policySeeds[i - 1];
        const raw = policySigning.signBundle({
          seq,
          issued_at: new Date().toISOString(),
          documents: {
            blockedrepositories: [], vettedrepositories: [], tamperingblockednodes: [], enterprisenodes: {},
          },
          artifacts: {},
        });
        await localDb.collection('policydocuments').updateOne(
          { _id: 'networkPolicy' },
          { $set: { raw, seq, verifiedAt: Date.now() } },
          { upsert: true },
        );
      }
      if (bootContext === 'running') {
        await localDb.collection('nodestartuptracker').updateOne(
          { _id: 'heartbeat' },
          { $set: { lastAlive: Date.now(), machineBootId: getBootId(i), shutdownReason: null } },
          { upsert: true },
        );
      } else if (bootContext === 'rebooted') {
        await localDb.collection('nodestartuptracker').updateOne(
          { _id: 'heartbeat' },
          { $set: { lastAlive: Date.now(), machineBootId: 'old-boot-id', shutdownReason: 'sigterm' } },
          { upsert: true },
        );
      } else if (typeof bootContext === 'object') {
        // Pin the downtime the node will MEASURE rather than a wall clock: an
        // absolute lastAlive computed in a before-hook rots for the whole boot-lock
        // queue (minutes under a parallel gate) while this seed runs after the lock
        // with only the node's own boot ahead.
        //
        // Boot latency after this point still counts, and it only ever makes the observed
        // downtime LONGER - so a fixture targeting a window must anchor near that window's
        // lower bound, never its middle.
        const downtimeAgoMs = bootContext.downtimeMs;
        const lastAlive = downtimeAgoMs != null
          ? Date.now() - downtimeAgoMs
          : (bootContext.lastAlive ?? Date.now());
        await localDb.collection('nodestartuptracker').updateOne(
          { _id: 'heartbeat' },
          { $set: {
            lastAlive,
            machineBootId: bootContext.machineBootId ?? 'old-boot-id',
            shutdownReason: bootContext.shutdownReason ?? null,
          } },
          { upsert: true },
        );
      }
      // bootContext === 'firstBoot': no heartbeat seeded
    }
  } finally {
    await client.close();
  }
}

// The node whose key node `num` signs with. `sharedKeys` maps a node number to
// another's, both 1-based: distinct nodes, with their own collateral and
// address, on one key - as one operator's nodes often are.
function keyNumber(sharedKeys, num) {
  return Number(sharedKeys[num] ?? num);
}

// A node is ready when it is up: FluxOS answers and its database does, which
// express answering /flux/version alone does not prove. /flux/health reports its
// database check whether or not the node is fit to serve, so a node meant to be
// out of service is ready too; whether a node is fit is the suite's to assert,
// and one that is not fails the first authentication with its reason. Each poll
// asks afresh: the route is cached for 30s.
function nodeReadyWaitStrategy(nodeIp) {
  const validate = async (res) => {
    if (!res.ok) return false;
    const health = await res.json().catch(() => null);
    // a fit node answers its checks as `data`; an unfit one under `data.checks`
    const checks = health?.status === 'success' ? health.data : health?.data?.checks;
    return checks?.db === 'ok';
  };
  return new HttpPollWaitStrategy(() => `http://${nodeIp}:16127/flux/health?ready=${Date.now()}`, { validate });
}

// What can be wrong with a node's own syncthing, for createTestEnv's syncthingFaults.
export const SYNCTHING_FAULT = Object.freeze({ PORT_TAKEN: 'portTaken', NOT_STARTED: 'notStarted' });

/**
 * The per-node config that decides how each node of a fleet reaches state-sync
 * readiness: a fallback of 0 blocks for a node that cannot carry its peer
 * threshold, and for the nodes that start synced. Pure: createTestEnv applies it,
 * and anything checking a fleet's shape reads the same answer.
 * @param {object} fleet createTestEnv's options, and its stubs' peerings.
 * @returns {{peerlessOverrides: object, syncedOverrides: object, establishedNodes: number[]}}
 *   establishedNodes: the nodes that start synced, the seed the rest sync from.
 */
export function fleetSyncOverrides({
  nodes, deferredNodes = 0, stubPeers = [], syncedNodes = null, configOverrides = null, nodeConfigOverrides = {},
  collateralOf = {}, answeringSyncPeers = [], stubPeerings,
}) {
  // A FLEET TOO SMALL TO PEER CANNOT USE THE PEER-GATED FALLBACK.
  //
  // The block fallback only advances while the peer count is above
  // appSyncPeerThreshold and resets when it falls below appSyncDegradedThreshold
  // (appSyncOrchestrator), which is the whole of "a peerless node must not
  // spawn". A one-node fleet has no peers at all and a two-node ring gives each
  // node one, so neither can ever cross the threshold - and in such a fleet the
  // fallback is not slow, it is unreachable, so nothing ever leaves SYNCING.
  //
  // Zero is the honest value there rather than a workaround. The fallback asks
  // "have you had long enough to hear from everyone", and a node with nobody to
  // hear from cannot answer it - which is the same reason the synced nodes below
  // exist and the same value they use.
  //
  // Counted against EVERY other fleet member, stubs included, so the guard errs
  // towards not firing: a stub that does carry a connection is counted as one.
  // A suite that declares its own appSyncFallbackMinutes is testing this budget
  // and keeps what it asked for.
  const reachablePeers = carriedPeers(nodes, stubPeers.length + deferredNodes);
  // What the fleet runs when no suite sets them - see deriveReadinessThresholds.
  const readiness = deriveReadinessThresholds(nodes, stubPeers.length + deferredNodes, sharedFluxapps);
  const peerlessOverrides = {};
  for (let index = 0; index < nodes; index += 1) {
    const declaredFallback = nodeConfigOverrides[index]?.fluxapps?.appSyncFallbackMinutes
      ?? configOverrides?.fluxapps?.appSyncFallbackMinutes;
    if (declaredFallback !== undefined) continue;
    const threshold = nodeConfigOverrides[index]?.fluxapps?.appSyncPeerThreshold
      ?? configOverrides?.fluxapps?.appSyncPeerThreshold
      ?? readiness.appSyncPeerThreshold;
    if (reachablePeers >= threshold) continue;
    // A node with nobody to carry its messages meets a threshold of none, or it
    // could never be heard. A suite that declares a threshold keeps what it asked for.
    const declaredThreshold = nodeConfigOverrides[index]?.fluxapps?.appSyncPeerThreshold
      ?? configOverrides?.fluxapps?.appSyncPeerThreshold;
    peerlessOverrides[index] = mergeConfigs(
      { fluxapps: { appSyncFallbackMinutes: 0, ...(declaredThreshold === undefined ? { appSyncPeerThreshold: 0, appSyncDegradedThreshold: 0 } : {}) } },
      nodeConfigOverrides[index] ?? null,
    );
  }

  // THE SYNCED NODES, unless the suite names them. A node completes its sync only
  // from peers it is connected to, so they are chosen from the ring discovery
  // builds: enough that every joining node has as many synced neighbours as it
  // needs answers, and never node 0, which is by convention the node under test,
  // and a subject that is authoritative before it starts is a subject whose sync
  // cannot be observed. Stubs answer a state sync only when declared answering,
  // and deferred nodes have not booted.
  //
  // A node with a fallback of 0 blocks - peerless above, or so declared - is
  // authoritative from the start and answers like a synced one. A node whose
  // suite declares its fallback is testing that budget: it is neither required
  // to complete by sync nor made synced.
  const fallbackOf = (index) => nodeConfigOverrides[index]?.fluxapps?.appSyncFallbackMinutes
    ?? configOverrides?.fluxapps?.appSyncFallbackMinutes
    ?? (peerlessOverrides[index] ? 0 : undefined);
  const firstDeferredIndex = nodes - deferredNodes;
  const unlisted = Object.keys(collateralOf).map((nodeNumber) => Number(nodeNumber) - 1);
  const booted = Array.from({ length: nodes }, (_unused, i) => i)
    .filter((i) => i < firstDeferredIndex && !stubPeers.includes(i));
  const syncedFromStart = booted.filter((i) => fallbackOf(i) === 0);
  const joining = booted.filter((i) => fallbackOf(i) === undefined && !unlisted.includes(i));
  let establishedNodes = syncedNodes;
  if (!establishedNodes) {
    const arc = derivePeerThresholds(nodes, stubPeers.length + deferredNodes).minOutgoing;
    const connections = ringConnections(
      Array.from({ length: nodes }, (_unused, i) => i).filter((i) => !unlisted.includes(i)),
      {
        arcOf: (i) => nodeConfigOverrides[i]?.fluxapps?.minOutgoing ?? configOverrides?.fluxapps?.minOutgoing ?? arc,
        dialers: booted,
        stubs: stubPeers,
        extra: [...stubPeerings].flatMap(([stubIdx, indices]) => indices.map((i) => [stubIdx, i])),
      },
    );
    establishedNodes = chooseSyncedNodes(joining, {
      candidates: joining.filter((i) => i !== 0),
      connections,
      needOf: (i) => nodeConfigOverrides[i]?.fluxapps?.appSyncMinCompletions
        ?? configOverrides?.fluxapps?.appSyncMinCompletions
        ?? sharedFluxapps.appSyncMinCompletions ?? 3,
      answering: [...syncedFromStart, ...answeringSyncPeers],
    });
  }
  const syncedOverrides = {};
  for (const index of establishedNodes) {
    syncedOverrides[index] = mergeConfigs(
      { fluxapps: { appSyncFallbackMinutes: 0 } },
      nodeConfigOverrides[index] ?? null,
    );
  }
  return { peerlessOverrides, syncedOverrides, establishedNodes };
}

// Each dependency the harness can stand in for is one option named after it,
// saying what the nodes talk to: 'none', 'stub' or 'real', each taking only the
// states that dependency has.
//
// `syncthing`: 'stub' (the default) is the shared control-plane stub: it serves
// every node, moves no files, and is what the gate runs on. 'real' gives each
// node its own real daemon from the image - the only way to observe data
// actually moving between nodes, and correspondingly slower. A suite that
// asserts on transfers has to ask for it; nothing else should.
//
// An option createTestEnv does not know is refused: it would otherwise be
// dropped without a word and the suite would run on a fleet it did not ask for.
export async function createTestEnv({
  hookCtx = null, nodes = 1, deferredNodes = 0, legacyNodes = [], unprivilegedNodes = [], stubPeers = [], syncedNodes = null, silentSyncPeers = [],
  unverifiableSyncPeers = [], answeringSyncPeers = [], policyUnawarePeers = [], arcaneStubPeers = [], stubCapabilities = {}, stubPeeredWith = null,
  configOverrides = null, nodeConfigOverrides = {}, nodeTiers = null, dataCenter = true,
  timing = null,
  tickerAutostart = false, discoveryAutostart = false, nodeStatusOverrides = {},
  // How many blocks after its last confirmation each node confirms again: 1, or
  // fluxd's 500-640 for a fleet whose suite needs production's cadence. One
  // node's own schedule is set during a run with daemon-control.setConfirmationSchedule.
  confirmationIntervalBlocks = 1,
  rpcFailures = [], bootContext = 'running', initialHeight = DEFAULT_INITIAL_HEIGHT, syncthing = 'stub', aptSeeded = true, aptBadSource = false,
  geolocation = {}, locationTable = null, staticIp = true, policy = null, policySeeds = null,
  awaitPolicy = true, pm2Nodes = {}, pausedSyncthingNodes = [], syncthingFaults = {}, sharedKeys = {}, collateralOf = {}, configuredIp = {}, nodeImageTags = {}, freezableDockerRoot = [], symlinkedAppsFolder = [], rejoinOnRestart = true, networkShapes = {}, globalIpv6 = [], dnsRecords = [],
  // Arcane nodes whose unit passes the node key as a credential, by node index:
  // no flux.conf, and fluxd reached with the cookie and port in fluxd's run files
  // (framework/fluxd-control.js).
  credentialNodes = [],
  // Nodes created with FluxOS not started, by node index: the container boots and
  // FluxOS starts at env.releaseNode(index).
  fluxosHeldNodes = [],
  // Firewalled nodes boot with ufw active as their install leaves it - the legacy
  // installer's rules on a legacy node, the ISO's on an Arcane one - and FluxOS
  // adds its own on top. true for every node, or a list of node indices. Off
  // unless E2E_FIREWALL=1 turns it on for the whole run.
  firewall = process.env.E2E_FIREWALL === '1',
  // Nodes placed in another /16 of the run's slot, by node index: { index: group },
  // group 1..SLOT_WIDTH-1. A node not named sits in the slot's first /16 with the
  // infra. FluxOS never dials a peer in its own /16 or a second in one it already
  // has a peer in, so this is how a fleet holds peers a node may dial at will.
  ipGroups = {},
  // Arcane is the fleet default (audit 2026-07-15): most suites are flavour-agnostic,
  // and arcane-without-daemon is the unreal state, so it pairs with the in-container
  // shutdownd stub. A suite testing legacy behaviour pins arcane: false, or opts out
  // per node via legacyNodes.
  arcane = true,
  // The fleet's mongo starts from a snapshot whose node databases already hold the IP
  // location table the stub serves at boot, so each node adopts it instead of loading
  // 1.5 million rows into the shared mongod. false boots onto an empty mongo and every
  // node fetches and loads the table itself - for a suite whose subject is that load.
  ipLocationSeeded = true,
  // flux-shutdownd: 'stub' (the default) is the in-container stub; 'real' is the
  // real daemon from test-infra/flux-shutdownd/dist, in the stub's place (the
  // flux-shutdownd-real unit).
  shutdownd = 'stub',
  // flux-telemetryd: the stub is the CLIENT of FluxOS's identity socket, so a suite
  // that asserts on OTLP identity asks for it explicitly; 'none' by default, as it
  // is a consumer, not part of a node's normal shape. 'real' (with arcaneHost) is
  // the vendored cargo build and its production hardened unit, bind-mounted from
  // the runner host.
  telemetryd = 'none',
  // FluxOS's output connected to the journal, as a production unit's is, so it logs
  // through the journal (JOURNAL_STREAM set) instead of a rolling file. Uniform
  // across the fleet; the journald logging suite asks for it.
  fluxosJournal = false,
  // The node laid out as an Arcane host is: docker's data-root on an xfs+prjquota
  // filesystem, the host-swap fence, flux-apps.slice and the app swap pool, so
  // FluxOS's managed-storage capability passes on real state and app containers
  // land in /sys/fs/cgroup/flux.slice/flux-apps.slice. Uniform across the fleet.
  arcaneHost = false,
  // flux-dnsd: 'real' is test-infra/flux-dnsd/dist, delivered to systemd-mode
  // nodes as its production unit.
  dnsd = 'none',
  // The default-group grant seeded into every node's chainparams before boot.
  // false leaves the chain as a fresh one is - granting nothing - for the
  // suites that put the policy on chain themselves (14xx).
  seedPolicyGrant = true,
  // Which ZMQ topics the daemon stub publishes: fleet-wide, and per node index for a
  // mixed push/poll fleet. Defaulted, not bare - nodeZmqTopics[i] is indexed at the
  // conf render below, so an absent option would throw rather than fall back.
  zmqTopics = DEFAULT_ZMQ_TOPICS,
  nodeZmqTopics = {},
  // Own-status is about the RECEIVER, so a fleet that wants it reads from its own
  // socket rather than the shared one every node hears.
  perNodeZmq = false,
  // One clock for the chain, the nodes and the runner's signer, which a suite
  // moves forward with advanceHarnessClock (harness-clock.js).
  harnessClock = false,
  // FluxDrive: 'stub' is test-infra/fluxdrive-stub, driven by fluxdrive-control.js;
  // 'real' is FluxDrive's API at test-infra/fluxdrive/pin with its own mongo and
  // kubo, and a GC runner a suite drives through fluxdrive-real.js. On the
  // harness clock when the suite is.
  fluxDrive = 'stub',
  // Nodes that start with no scanned height, as a fresh node does, so each records
  // the chain's app payments from the daemon's address index before it scans on
  // from the tip: true for every node, or a list of node indices.
  unscanned = false,
  // The daemon's address index, given to the stub before any node boots:
  // { deltas: [getaddressdeltas records], transactions: [verbose transactions] }.
  addressIndex = null,
  ...unknownOptions
} = {}) {
  for (const [index, group] of Object.entries(ipGroups)) {
    if (!Number.isInteger(Number(index)) || Number(index) < 0 || Number(index) >= nodes) {
      throw new Error(`createTestEnv: ipGroups names node ${index}, outside a fleet of ${nodes}`);
    }
    if (!Number.isInteger(group) || group < 1 || group >= SLOT_WIDTH) {
      throw new Error(`createTestEnv: ipGroups places node ${index} in group ${group}; a slot has groups 1..${SLOT_WIDTH - 1} besides the first`);
    }
  }
  setIpGroups(Object.fromEntries(Object.entries(ipGroups).map(([index, group]) => [Number(index) + 1, group])));
  const unknown = Object.keys(unknownOptions);
  if (unknown.length) throw new Error(`createTestEnv: unknown option(s) ${unknown.join(', ')}`);
  const oneOf = (name, value, allowed) => {
    if (!allowed.includes(value)) throw new Error(`createTestEnv: ${name} must be ${allowed.map((a) => `'${a}'`).join(' or ')}, got '${value}'`);
  };
  oneOf('syncthing', syncthing, ['stub', 'real']);
  oneOf('shutdownd', shutdownd, ['none', 'stub', 'real']);
  oneOf('telemetryd', telemetryd, ['none', 'stub', 'real']);
  oneOf('dnsd', dnsd, ['none', 'real']);
  oneOf('harnessClock', harnessClock, [false, true]);
  oneOf('fluxDrive', fluxDrive, ['stub', 'real']);
  // Before the boot lock, the network, or a single container: a flux-spec
  // vendor lagging the branch surfaces as a product mystery minutes later,
  // and only in suites that install something.
  assertFluxSpecVendorCurrent();
  // Same reasoning for the fleet's own configs: a collection production
  // declares and a node config lacks fails as a product mystery, or as a
  // startup that never finishes.
  assertNodeConfigsCurrent();
  // Arcane nodes whose OS starts syncthing paused, as a syncthing.service with
  // --paused does. A legacy node's syncthing is FluxOS's to start, always paused.
  // Nodes whose docker keeps its data on a filesystem a suite can freeze
  // (framework/host-stall.js), by node index.
  for (const index of freezableDockerRoot) {
    if (!Number.isInteger(index) || index < 0 || index >= nodes) throw new Error(`createTestEnv: freezableDockerRoot names node ${index}, outside a fleet of ${nodes}`);
  }
  for (const index of credentialNodes) {
    if (!Number.isInteger(index) || index < 0 || index >= nodes) throw new Error(`createTestEnv: credentialNodes names node ${index}, outside a fleet of ${nodes}`);
    if (legacyNodes.includes(index) || pm2Nodes[index] !== undefined) throw new Error(`createTestEnv: credentialNodes names node ${index}, which is not an Arcane node`);
  }
  // Legacy nodes whose apps folder is reached through a symlink, as an operator's
  // is after moving the flux directory to another disk, by node index.
  for (const index of symlinkedAppsFolder) {
    if (!legacyNodes.includes(index)) throw new Error(`createTestEnv: symlinkedAppsFolder names node ${index}, which is not a legacy node`);
  }
  for (const index of pausedSyncthingNodes) {
    if (syncthing !== 'real') throw new Error('createTestEnv: pausedSyncthingNodes needs syncthing: \'real\'');
    if (legacyNodes.includes(index)) throw new Error(`createTestEnv: paused syncthing node ${index} is legacy, whose syncthing FluxOS starts`);
  }
  // What is wrong with an Arcane node's own syncthing, by node index: 'portTaken',
  // something else holds its port on loopback so it cannot bind it and nothing
  // answers there from outside; 'notStarted', the OS never starts it.
  for (const [key, fault] of Object.entries(syncthingFaults)) {
    if (!Object.values(SYNCTHING_FAULT).includes(fault)) throw new Error(`createTestEnv: unknown syncthing fault '${fault}' for node ${key}`);
    if (syncthing !== 'real') throw new Error('createTestEnv: syncthingFaults needs syncthing: \'real\'');
    if (legacyNodes.includes(Number(key))) throw new Error(`createTestEnv: node ${key} is legacy, whose syncthing FluxOS starts`);
  }
  // Nodes whose FluxOS pm2 runs, the way the multitool installs a legacy node:
  // index -> the kill timeout it is started with in ms, or null for pm2's own
  // default. Only a legacy node is started by pm2, and it runs FluxOS as root.
  for (const key of Object.keys(pm2Nodes)) {
    const index = Number(key);
    if (!legacyNodes.includes(index)) throw new Error(`createTestEnv: pm2 node ${index} is not a legacy node`);
    if (unprivilegedNodes.includes(index)) throw new Error(`createTestEnv: pm2 node ${index} cannot also be unprivileged`);
  }
  for (const index of fluxosHeldNodes) {
    if (!Number.isInteger(index) || index < 0 || index >= nodes - deferredNodes) throw new Error(`createTestEnv: fluxosHeldNodes names node ${index}, which is not a node started at creation`);
    if (pm2Nodes[index] !== undefined) throw new Error(`createTestEnv: fluxosHeldNodes names node ${index}, whose FluxOS pm2 starts`);
  }
  for (const [nodeNumber, keyOf] of Object.entries(sharedKeys)) {
    if (sharedKeys[keyOf] !== undefined) throw new Error(`createTestEnv: node ${nodeNumber} shares the key of node ${keyOf}, which itself shares another's`);
  }
  // A node on another's collateral runs as that node: unlisted itself, answered by
  // the daemon as the listed node, and signing with its key.
  for (const [nodeNumber, of] of Object.entries(collateralOf)) {
    if (Number(nodeNumber) === Number(of)) throw new Error(`createTestEnv: node ${nodeNumber} cannot run on its own collateral`);
    if (collateralOf[of] !== undefined) throw new Error(`createTestEnv: node ${nodeNumber} runs on the collateral of node ${of}, which itself runs on another's`);
    if (sharedKeys[nodeNumber] !== undefined) throw new Error(`createTestEnv: node ${nodeNumber} runs on node ${of}'s collateral and so signs with its key - give it no sharedKeys entry`);
  }
  // The IP a node's userconfig.js names, where it is not the node's own: a
  // configuration copied from another machine, or one left from an earlier
  // address. Keyed by 1-based node number.
  for (const [nodeNumber, ip] of Object.entries(configuredIp)) {
    if (!Number.isInteger(Number(nodeNumber)) || Number(nodeNumber) < 1 || Number(nodeNumber) > nodes) {
      throw new Error(`createTestEnv: configuredIp names node ${nodeNumber}, which is not a node in a fleet of ${nodes}`);
    }
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip))) throw new Error(`createTestEnv: configuredIp for node ${nodeNumber} is ${ip}, not an IPv4 address`);
  }
  // A shape rebuilds a static node's routes (test-infra/network-shapes.sh), so
  // it needs the gateway a static node is given.
  if (Object.keys(networkShapes).length && !staticIp) {
    throw new Error('createTestEnv: networkShapes needs staticIp: true');
  }
  // WHICH NODES ARE ALREADY PART OF THE NETWORK, rather than joining it.
  //
  // A node here waits no blocks for its own state sync, so it is authoritative
  // from the moment it starts and answers a peer that asks it for app state.
  // A node still catching up declines instead - correctly, it has nothing worth
  // surveying - so a fleet whose nodes all boot together has nobody who can
  // answer anybody, and every one of them reaches readiness only by waiting out
  // the block fallback: 10 blocks at the stub's 5s tick, 50 seconds per boot.
  //
  // That is a network-wide cold start, and it is not what a booting node meets.
  // Production joins a network that has been up for hours. So the default is an
  // established fleet, chosen by fleetSyncOverrides, and the cold start is asked
  // for by name with [].
  //
  // Refused rather than clamped: an index outside the fleet is a suite asking
  // for a synced peer and silently not getting one, which reads as covered.
  for (const index of syncedNodes ?? []) {
    if (!Number.isInteger(index) || index < 0 || index >= nodes) {
      throw new Error(`createTestEnv: syncedNodes index ${index} is not a node in a fleet of ${nodes}`);
    }
  }
  // WHICH NODES EACH STUB IS A PEER OF, declared rather than left to luck.
  //
  // A stub is a websocket SERVER with no client, so it cannot dial anyone and
  // it cannot honour /flux/addoutgoingpeer either - it 404s that route. Which
  // nodes ended up peered with a stub was therefore whichever ones happened to
  // reach it, and it differed run to run. Seven of the eight suites using a
  // stub never checked at all, and the eighth waited only for SOME node to be
  // connected while asserting on a specific one - which is how a node that
  // physically could not hear the stub was read as the fleet not seeing it.
  //
  // So the stub asks the nodes it should be peered with to dial IT, over the
  // same HTTP route a node uses. The NODE does the dialling, which is the
  // point: that exercises the product's own outbound peer code. A stub with a
  // client half would connect using a second, hand-written implementation of
  // the peer protocol and prove nothing about the node.
  //
  // Default every real node. A suite that needs a node blind to the stub - 79
  // measures the gap between probe arrivals and a second asker collapses it -
  // narrows this by name, so the requirement is visible instead of accidental.
  const stubPeerSetEarly = new Set(stubPeers);
  const realNodeIndices = Array.from({ length: nodes }, (_unused, i) => i)
    .filter((i) => !stubPeerSetEarly.has(i));
  const stubPeerings = new Map();
  for (const stubIdx of stubPeers) {
    const declared = stubPeeredWith?.[stubIdx];
    if (declared === undefined) {
      stubPeerings.set(stubIdx, realNodeIndices);
      continue;
    }
    if (!Array.isArray(declared)) {
      throw new Error(`createTestEnv: stubPeeredWith[${stubIdx}] must be an array of node indices`);
    }
    for (const index of declared) {
      if (!realNodeIndices.includes(index)) {
        throw new Error(`createTestEnv: stubPeeredWith[${stubIdx}] names ${index}, which is not a real node in a fleet of ${nodes}`);
      }
    }
    stubPeerings.set(stubIdx, declared);
  }
  for (const stubIdx of Object.keys(stubPeeredWith ?? {})) {
    if (!stubPeers.includes(Number(stubIdx))) {
      throw new Error(`createTestEnv: stubPeeredWith names ${stubIdx}, which is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
  }

  // A stub that offers to answer state syncs and then never does. Only a stub
  // can be one: a real node either answers or declines, and both of those are
  // already covered. Refused rather than ignored, for the same reason as above.
  for (const index of silentSyncPeers) {
    if (!stubPeers.includes(index)) {
      throw new Error(`createTestEnv: silentSyncPeers index ${index} is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
  }
  // A stub that answers with an envelope nobody can attribute to it. Only a
  // stub can be one for the same reason: every real responder signs correctly
  // with its own key, so a fleet of them can never reach the path a node takes
  // when a peer's answer does not verify.
  for (const index of unverifiableSyncPeers) {
    if (!stubPeers.includes(index)) {
      throw new Error(`createTestEnv: unverifiableSyncPeers index ${index} is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
    if (silentSyncPeers.includes(index)) {
      throw new Error(`createTestEnv: stub ${index} cannot be both silent and unverifiable`);
    }
  }
  // A stub that answers a state sync with the events a suite gives it
  // (stubPeerClient.answerSyncWith), signed as a real responder signs.
  for (const index of answeringSyncPeers) {
    if (!stubPeers.includes(index)) {
      throw new Error(`createTestEnv: answeringSyncPeers index ${index} is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
    if (silentSyncPeers.includes(index) || unverifiableSyncPeers.includes(index)) {
      throw new Error(`createTestEnv: stub ${index} cannot both answer and be silent or unverifiable`);
    }
  }
  // A stub from before the policy protocol: it advertises no policyBundle capability, so a
  // node neither asks it for policy nor announces an adoption to it. Only a stub can be one -
  // the fleet runs a single image, so every real node advertises what that image speaks.
  for (const index of policyUnawarePeers) {
    if (!stubPeers.includes(index)) {
      throw new Error(`createTestEnv: policyUnawarePeers index ${index} is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
  }
  // A stub that speaks as an Arcane node: it advertises arcaneLink, authenticates
  // its links and MACs what it sends, so what it relays is taken as from any
  // Arcane peer. Every other stub stays unauthenticated, as a legacy node is.
  for (const index of arcaneStubPeers) {
    if (!stubPeers.includes(index)) {
      throw new Error(`createTestEnv: arcaneStubPeers index ${index} is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
  }
  // A stub whose advertised capability set is the test input. The fleet runs one
  // image, so every node in it claims the same set and a pairing where the two
  // ends differ - what a rollout is made of - exists nowhere else.
  for (const index of Object.keys(stubCapabilities)) {
    if (!stubPeers.includes(Number(index))) {
      throw new Error(`createTestEnv: stubCapabilities names ${index}, which is not one of stubPeers [${stubPeers.join(', ')}]`);
    }
  }
  // What the fleet runs when no suite sets them - see deriveReadinessThresholds.
  const readiness = deriveReadinessThresholds(nodes, stubPeers.length + deferredNodes, sharedFluxapps);
  const { peerlessOverrides, syncedOverrides, establishedNodes } = fleetSyncOverrides({
    nodes, deferredNodes, stubPeers, syncedNodes, configOverrides, nodeConfigOverrides, collateralOf, answeringSyncPeers, stubPeerings,
  });

  // WHETHER ANYTHING MAY WAIT FOR THIS FLEET TO HOLD POLICY, which is two questions of
  // different kinds and the framework may only answer one of them.
  //
  // CAN IT PEER is arithmetic, and derived here. A node reaches the published source only
  // once its peer set is up and every peer it asked has answered without a bundle, so a
  // fleet that cannot cross appSyncPeerThreshold never asks. That follows from the node
  // count and the ring's derived arc, as the peerless override's reachablePeers above
  // does, and it cannot be wrong. Twenty-seven fleets in this suite set are one or two
  // nodes and have no opinion about policy at all; their authors should not have to know
  // this wait exists.
  //
  // DOES IT WANT TO is intent, and only the fixture knows. A source can answer perfectly
  // and serve a bundle the node is right to refuse - a signer the fleet does not pin, a
  // sequence going backwards, bytes that are not a bundle - and such a fleet never holds
  // policy BY DESIGN. Inferring that from the policy options cannot work: enumerating
  // `available: false` missed `signer: 'rogue'` and cost a gate, and the next control added
  // to the stub would break it again. Those fixtures say so with `awaitPolicy: false`,
  // beside the option that creates the condition, where the two cannot drift apart.
  //
  // The wait runs when the fleet starts, before any deferred node does, so it counts
  // only the peers a node has among the nodes that start with it.
  const peersAtStart = nodes - deferredNodes <= 1
    ? 0
    : Math.min(nodes - deferredNodes - 1, 2 * ringArc(dialerCount(nodes, stubPeers.length + deferredNodes)));
  const policyReachable = awaitPolicy && peersAtStart >= (
    configOverrides?.fluxapps?.appSyncPeerThreshold ?? readiness.appSyncPeerThreshold
  );

  const mergedNodeOverrides = { ...nodeConfigOverrides, ...peerlessOverrides, ...syncedOverrides };
  // Only a legacy node ever installs its own packages, so unseeding a fleet without
  // one strips nothing and tests nothing. Refused rather than ignored: a flag that
  // silently does nothing reads as covered.
  if (!aptSeeded && legacyNodes.length === 0) {
    throw new Error('createTestEnv: aptSeeded: false needs legacyNodes - no other node type installs packages');
  }
  if (aptBadSource && legacyNodes.length === 0) {
    throw new Error('createTestEnv: aptBadSource needs legacyNodes - no other node type runs apt');
  }
  // And the suite's own declared physics, for the third time the same reasoning:
  // a wire whose liveness budget cannot hold a healthy link, or a confirmation
  // window the node list is already past, is an authoring error and belongs here —
  // before the boot lock, the network and the containers — not as a dead socket or
  // an unreachable premise discovered a fleet boot later. The derived layer goes
  // UNDER the suite's own overrides so an explicit value still wins; the check runs
  // on what the merge actually produced.
  const { overrides: timingOverrides, wire: declaredWire } = deriveTiming(timing, { initialHeight });
  const mergedOverrides = mergeConfigs(timingOverrides, configOverrides);
  validateTiming(timing, mergedOverrides, { initialHeight });
  // The boot-lock queue wait must not count against the suite's hook budget.
  // Mocha enforces a hook's timeout twice: the watchdog timer (which would fire
  // MID-QUEUE whenever the queue alone outlasts the budget), and a completion-time
  // duration check that fails any hook whose TOTAL elapsed time exceeds the
  // timeout VALUE — so merely re-setting the same value re-arms the watchdog but
  // still fails the hook once it completes. Widen it to cover the longest wait the
  // lock itself will tolerate, then set declared + queued once through: that value
  // passes the duration check with exactly the declared budget left for the boot,
  // and setting it re-arms the watchdog.
  //
  // Widened, never DISABLED. A hook with no timeout has no failure mode, only a
  // silence: with the timeout off, a waiter that never reached the front of the
  // queue hung until the runner's 1800s SIGKILL, which reports as rc=125 and
  // discards every test the suite had already passed. The slack below keeps the
  // lock's own deadline the one that fires, so the error names the queue instead
  // of being an anonymous mocha timeout.
  // Hooks that disabled their timeout (0) are left disabled.
  const declaredMs = (hookCtx && typeof hookCtx.timeout === 'function') ? hookCtx.timeout() : 0;
  if (declaredMs > 0) hookCtx.timeout(declaredMs + BOOT_LOCK_MAX_WAIT_MS + 30000);
  const queuedFrom = process.hrtime.bigint();
  await acquireBootLock({
    nodes, deferred: deferredNodes, legacy: legacyNodes.length, syncthing,
  });
  if (declaredMs > 0) {
    const queuedMs = Number((process.hrtime.bigint() - queuedFrom) / 1000000n);
    hookCtx.timeout(declaredMs + queuedMs);
  }
  const networkName = await createNetwork();
  const env = makeEnvShell(networkName);
  env.rejoinOnRestart = rejoinOnRestart;
  env.arcaneStubPeers = arcaneStubPeers;
  // Indices of the nodes and stubs on another's collateral: not listed at their
  // own address, so no link of theirs authenticates.
  env.unlistedNodes = Object.keys(collateralOf).map((nodeNumber) => Number(nodeNumber) - 1);
  env.releaseImageNodes = releaseImageNodes(nodeImageTags);
  env.answeringSyncPeers = answeringSyncPeers;
  // Attribute the env to the describe whose hook is booting it — log-on-failure
  // uses this to dump only the envs that belong to a failing suite's chain.
  env.ownerSuite = (hookCtx && typeof hookCtx.runnable === 'function')
    ? (hookCtx.runnable()?.parent ?? null)
    : null;
  // The wire the suite declared, so setLatency applies it without the delay spec
  // being written down a second time — the duplication that let 0ba3b0e10 raise
  // one copy and leave every number derived from it behind.
  env.wire = declaredWire;
  // The nodes that boot authoritative, on a zero readiness budget: the seed the
  // rest sync from. A suite proving a readiness gate keeps its subject off them.
  env.establishedNodes = [...establishedNodes];
  activeEnvs.add(env);
  // A previous env's death must not fail this one's waits.
  clearInfraDeath();

  try {
    // Armed before anything starts: the deaths this catches land 38-91s after
    // mongo starts, i.e. inside the fleet boot, where the waits at risk are the
    // boot's own.
    await startInfraDeathWatch(env);
    const tracePackages = syncthing === 'real' ? tracedPackages() : [];
    await _buildEnv(env, nodes, deferredNodes, legacyNodes, unprivilegedNodes, stubPeers, silentSyncPeers, unverifiableSyncPeers, policyUnawarePeers, stubPeerings, mergedOverrides, mergedNodeOverrides, nodeTiers, dataCenter, tickerAutostart, discoveryAutostart, nodeStatusOverrides, rpcFailures, bootContext, initialHeight, syncthing, aptSeeded, aptBadSource, geolocation, locationTable, staticIp, policy, policySeeds, policyReachable, pm2Nodes, pausedSyncthingNodes, { ...sharedKeys, ...collateralOf }, networkShapes, globalIpv6, dnsRecords, firewall, collateralOf, syncthingFaults, configuredIp, nodeImageTags, freezableDockerRoot, symlinkedAppsFolder, arcaneStubPeers, confirmationIntervalBlocks, credentialNodes, fluxosHeldNodes, arcane, shutdownd, telemetryd, fluxosJournal, arcaneHost, dnsd, zmqTopics, nodeZmqTopics, {
      perNodeZmq, seedPolicyGrant, ipLocationSeeded, harnessClock, fluxDrive, unscanned, addressIndex,
    }, stubCapabilities);
    env.stopSyncthingTrace = startSyncthingTrace(env.clients, tracePackages);
    if (env.ipLocationSnapshot) await assertIpLocationSnapshotAdopted(env);
    return env;
  } catch (err) {
    // Boot failed: the env owns everything started so far. The shared teardown
    // disconnects the SSE clients (so mocha can exit) and stops the containers;
    // the log collectors and event snapshots stay reachable via activeTestEnvs()
    // for the after-all failure dump. The boot error is what matters — teardown
    // problems are warned, never allowed to mask it.
    await env.teardown().catch((e) => console.warn(`boot-failure teardown [${networkName}]: ${e.message}`));
    throw err;
  } finally {
    releaseBootLock();
  }
}

function mergeConfigs(base, override) {
  if (!override) return base;
  if (!base) return override;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && result[key] && typeof result[key] === 'object') {
      result[key] = { ...result[key], ...value };
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * @param {Object<string, string>} nodeImageTags Image tag by node index.
 * @returns {number[]} The indices of the nodes on another image than this build's.
 */
function releaseImageNodes(nodeImageTags) {
  return Object.entries(nodeImageTags).filter(([, tag]) => tag !== IMAGE_TAG).map(([index]) => Number(index));
}

/**
 * Every started node on the main image adopted the IP location table its database holds
 * and loaded none. A node that loads it anyway pays the cost the snapshot removes, and
 * nothing else would say so. Stub peers run no FluxOS, and a deferred node has not booted.
 * @param {object} env
 */
async function assertIpLocationSnapshotAdopted(env) {
  const booted = env.containers.fluxNodes
    .map((node, index) => ({ node, index, client: env.clients[index] }))
    .filter(({ node, client }) => node.container && client && node.imageTag === IMAGE_TAG);
  const published = (client, name) => client.getEventBuffer().some((e) => e.event === name);
  try {
    await waitFor(() => booted.every(({ client }) => published(client, 'ipLocation:baselineAdopted')), {
      timeout: 60000, interval: 1000, label: 'every node adopted the IP location table from the mongo snapshot',
    });
  } catch (error) {
    const missing = booted.filter(({ client }) => !published(client, 'ipLocation:baselineAdopted')).map(({ index }) => index);
    throw new Error(`${error.message}: node(s) ${missing.join(', ')}`);
  }
  const loaded = booted.filter(({ client }) => published(client, 'ipLocation:baselineInstalled')).map(({ index }) => index);
  if (loaded.length) {
    throw new Error(`createTestEnv: node(s) ${loaded.join(', ')} loaded the IP location table although the mongo snapshot holds it`);
  }
}

async function _buildEnv(env, nodes, deferredNodes, legacyNodes, unprivilegedNodes, stubPeers, silentSyncPeers, unverifiableSyncPeers, policyUnawarePeers, stubPeerings, configOverrides, nodeConfigOverrides, nodeTiers, dataCenter, tickerAutostart, discoveryAutostart, nodeStatusOverrides, rpcFailures, bootContext, initialHeight, syncthing = 'stub', aptSeeded = true, aptBadSource = false, geolocation, locationTable, staticIp = true, policy = null, policySeeds = null, policyReachable = false, pm2Nodes = {}, pausedSyncthingNodes = [], sharedKeys = {}, networkShapes = {}, globalIpv6 = [], dnsRecords = [], firewall = false, collateralOf = {}, syncthingFaults = {}, configuredIp = {}, nodeImageTags = {}, freezableDockerRoot = [], symlinkedAppsFolder = [], arcaneStubPeers = [], confirmationIntervalBlocks = 1, credentialNodes = [], fluxosHeldNodes = [], arcane = false, shutdownd = 'none', telemetryd = 'none', fluxosJournal = false, arcaneHost = false, dnsd = 'none', zmqTopics, nodeZmqTopics, zmqOptions = {}, stubCapabilities = {}) {
  // The dialing nodes no link authenticates with: legacy nodes, nodes not listed
  // at their own address because they run on another's collateral, and nodes on
  // a release that has no links.
  const unlinkableNodeCount = new Set([
    ...legacyNodes,
    ...Object.keys(collateralOf).map((nodeNumber) => Number(nodeNumber) - 1).filter((i) => !stubPeers.includes(i)),
    ...releaseImageNodes(nodeImageTags),
  ]).size;
  const {
    perNodeZmq = false, seedPolicyGrant = true, ipLocationSeeded = true, harnessClock = false,
    fluxDrive = 'stub', unscanned = false, addressIndex = null,
  } = zmqOptions;
  // the bind mount and environment that put a container on the suite's clock, or null
  const clock = harnessClockFor(env.networkName, harnessClock);
  const onClock = (environment) => (clock ? { ...environment, ...clock.environment } : environment);
  const onNodeClock = (index, environment) => (clock ? { ...environment, ...clock.nodeEnvironment(index) } : environment);
  const clockMounts = clock ? [clock.bindMount] : [];
  // Everything built here registers onto the env shell as it comes up, so a
  // boot-phase throw leaves the partial state reachable (see makeEnvShell).
  const {
    networkName, containers, started, clients, volumeNames, nodeConfigs,
    stubPeerClients: stubPeerClientsMap, stubContainers: stubContainersMap,
  } = env;
  const stubPeerSet = new Set(stubPeers);

  // NO docker health checks on infra containers, deliberately. Readiness is the
  // wait strategy right below each one, host-side, polling the very endpoint a
  // health check would have polled; death is a `die` event (watchInfra). Nothing
  // reads Docker's health status here - the poll strategies exist BECAUSE
  // Wait.forHealthCheck() destroys a fleet on one transient "unhealthy" under
  // boot contention (see http-wait-strategy.js).
  //
  // It was not free to keep: every check spawned a process inside the container
  // every 3 seconds - a full mongosh for mongo, measured at ~750ms of CPU each,
  // and a node boot for every stub. Around 37% of a core per fleet, ~2 cores at
  // six fleets in flight, spent producing a signal with no consumer.
  //
  // nofile: Docker's default soft limit is 1024, and a whole fleet's connection
  // pools plus WiredTiger's file-per-collection cross it during concurrent node
  // boot — EMFILE panics WT (directory-sync fails) and mongod dies with what
  // presents as a SIGSEGV. The compose envs already run mongo at 65536; this
  // path was the only one still on the Docker default.
  // Data on tmpfs: every node of a fleet creates its collections and indexes on
  // this one mongod at boot, and on disk each creation waits on a sync, which
  // makes a ten-node fleet's setup take about a minute; on tmpfs, a few seconds.
  // The data lives as long as the container, which is the fleet's lifetime.
  const mongoContainer = new StaticIpContainer(MONGO_IMAGE)
    .withLogConsumer(infraLog(env, 'mongo'))
    .withCommand(MONGO_ARGS)
    .withUlimits({ nofile: { soft: 65536, hard: 65536 } })
    .withTmpFs({ '/data/db': 'rw,size=4g' })
    .withStaticIp(networkName, MONGO_IP)
    .withWaitStrategy(new TcpPollWaitStrategy(MONGO_IP, 27017));
  // Built by the main node image's code; a node booted on another image is not
  // asked to adopt it (see the adoption check in createTestEnv). A fleet of no
  // nodes has nothing to adopt it.
  const seededArtifact = ipLocationSeeded && nodes > 0 ? bootArtifact(locationTable) : null;
  if (seededArtifact) {
    const tarPath = await ensureIpLocationSnapshot({
      nodes, artifact: seededArtifact, nodeImage: nodeImageRef(IMAGE_TAG), mongoImage: MONGO_IMAGE, mongoArgs: MONGO_ARGS,
    });
    mongoContainer
      .withEntrypoint(snapshotEntrypoint())
      .withBindMounts([{ source: tarPath, target: SNAPSHOT_MOUNT, mode: 'ro' }]);
    env.ipLocationSnapshot = { sha256: seededArtifact.sha256, nodes };
  }
  const mongo = await mongoContainer.start();
  started.push(mongo);
  containers.mongo = mongo;
  watchInfra(env, 'mongo', mongo);

  await seedMongo(MONGO_IP, nodes, bootContext, {
    dataCenter, staticIp, initialHeight, policySeeds, arcane, seedPolicyGrant, unscanned,
  });

  const daemonStub = await new StaticIpContainer(image('flux-e2e-daemon-stub'))
    .withLogConsumer(infraLog(env, 'daemonStub'))
    .withStaticIp(networkName, DAEMON_IP)
    .withEnvironment(onClock({
      FLUX_TEST_HARNESS: 'true',
      FLUXD_PORT: '16124',
      FLUXD_PUBLISHED_PORT: String(FLUXD_PUBLISHED_PORT),
      BENCHD_PORT: '16224',
      CONTROL_PORT: '18232',
      // The publisher's port, which is what config.daemon.zmqport defaults to.
      ZMQ_PORT: '16123',
      ZMQ_NODE_PORT_BASE: String(ZMQ_NODE_PORT_BASE),
      TICKER_AUTOSTART: tickerAutostart ? 'true' : 'false',
      BLOCK_INTERVAL_MS: String(HARNESS_BLOCK_MS),
      NODE_COUNT: String(nodes),
      INITIAL_HEIGHT: String(initialHeight),
      CONFIRMATION_INTERVAL_BLOCKS: String(confirmationIntervalBlocks),
    }))
    .withBindMounts([{
      source: fixturesDir,
      target: '/fixtures',
      mode: 'ro',
    }, ...clockMounts])
    .withWaitStrategy(new HttpPollWaitStrategy(`http://${DAEMON_IP}:18232/state`))
    .start();
  started.push(daemonStub);
  containers.daemonStub = daemonStub;
  watchInfra(env, 'daemonStub', daemonStub);

  // Render the deterministic node list for this run: identity from the committed
  // fixture, addresses from subnet-config (the single source of truth for node IPs).
  // POST before any node boots; /set-node-list also resets the stub's restore/reset
  // baseline.
  const runNodeList = deterministicNodes(nodes).map((n, idx) => ({
    ...n, pubkey: nodeKey(keyNumber(sharedKeys, idx + 1)).pubkey,
  })).filter((n, idx) => collateralOf[idx + 1] === undefined);
  env.nodeKeyOf = (num) => nodeKey(keyNumber(sharedKeys, num));
  await fetch(`http://${DAEMON_IP}:18232/set-node-list`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodes: runNodeList }),
  });
  if (addressIndex) await seedAddressIndex(addressIndex);
  await fetch(`http://${DAEMON_IP}:18232/collateral-aliases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      aliases: Object.fromEntries(Object.entries(collateralOf).map(([num, of]) => [subnet.nodeIp(Number(num)), subnet.nodeIp(Number(of))])),
    }),
  });

  // The cookie fluxd accepts from each node whose unit passes the node key as a
  // credential, registered before the node boots and written into its run files.
  const fluxdLogins = Object.fromEntries(credentialNodes.map((i) => [i, newFluxdLogin()]));
  for (const [i, login] of Object.entries(fluxdLogins)) {
    await setFluxdLogin(subnet.nodeIp(Number(i) + 1), login);
  }
  env.credentialNodes = [...credentialNodes];

  for (const [ip, status] of Object.entries(nodeStatusOverrides)) {
    await fetch(`http://${DAEMON_IP}:18232/node-status/${ip}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
  }

  for (const ip of rpcFailures) {
    await fetch(`http://${DAEMON_IP}:18232/rpc-fail/${ip}`, { method: 'POST' });
  }

  // A node without FLUXOS_PATH is never attested.
  for (const i of legacyNodes) {
    const marked = await fetch(`http://${DAEMON_IP}:18232/system-secure/${subnet.nodeIp(i + 1)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secure: false }),
    });
    if (!marked.ok) throw new Error(`createTestEnv: the daemon stub refused to mark legacy node ${i} unattested (${marked.status})`);
  }

  if (nodeTiers) {
    // Keyed by NODE NUMBER, 1-based: `{ 1: … }` is node 1, the same as the
    // geolocation map below and the same as the named constants suites declare
    // (`const TARGET = 1`). It was 0-based-plus-one while the geolocation map
    // fifty lines down was not, so the two idioms sat side by side meaning
    // different things by their key - and a suite copying the nearer one
    // classifies the wrong node, which here is the input to a DOS decision.
    // Converted rather than commented because nothing in the repository passes
    // nodeTiers, so there was no caller to break.
    for (const [nodeNumber, tier] of Object.entries(nodeTiers)) {
      const ip = subnet.nodeIp(Number(nodeNumber));
      await fetch(`http://${DAEMON_IP}:18232/node-tier/${ip}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier }),
      });
    }
  }

  const syncthingStub = await new StaticIpContainer(image('flux-e2e-syncthing-stub'))
    .withLogConsumer(infraLog(env, 'syncthingStub'))
    .withStaticIp(networkName, SYNCTHING_IP)
    .withEnvironment({ SYNCTHING_PORT: '8384', CONTROL_PORT: '8385' })
    .withWaitStrategy(new HttpPollWaitStrategy(`http://${SYNCTHING_IP}:8384/rest/noauth/health`))
    .start();
  started.push(syncthingStub);
  containers.syncthingStub = syncthingStub;
  watchInfra(env, 'syncthingStub', syncthingStub);

  const externalStub = await new StaticIpContainer(image('flux-e2e-external-http-stub'))
    .withLogConsumer(infraLog(env, 'externalStub'))
    // Also answers as Flux storage: the alias resolves through Docker's embedded
    // DNS, and the cert under /certs is signed by the CA the nodes trust.
    .withStaticIp(networkName, EXTERNAL_STUB_IP, [STORAGE_HOST])
    .withBindMounts([{ source: join(fixturesDir, 'registry-tls'), target: '/certs', mode: 'ro' }])
    .withEnvironment({ STUB_PORT: '3000', CONTROL_PORT: '3001' })
    .withWaitStrategy(new HttpPollWaitStrategy(`http://${EXTERNAL_STUB_IP}:3001/health`))
    .start();
  started.push(externalStub);
  containers.externalStub = externalStub;
  watchInfra(env, 'externalStub', externalStub);

  // A node on a released image asks FDM by the hosts its code names,
  // fdm-<region>-1-<index>.runonflux.io: they resolve to this stub, as the fleet's
  // own FDM address does for this tree's nodes.
  const releasedFdmHosts = ['fn', 'usa', 'sg'].flatMap((region) => [1, 2, 3, 4].map((index) => `fdm-${region}-1-${index}.runonflux.io`));
  const fdmStub = await new StaticIpContainer(image('flux-e2e-fdm-stub'))
    .withLogConsumer(infraLog(env, 'fdmStub'))
    .withStaticIp(networkName, FDM_IP, releasedFdmHosts)
    .withEnvironment({ FDM_PORT: '16130', CONTROL_PORT: '16131' })
    .withWaitStrategy(new HttpPollWaitStrategy(`http://${FDM_IP}:16131/health`))
    .start();
  started.push(fdmStub);
  containers.fdmStub = fdmStub;
  watchInfra(env, 'fdmStub', fdmStub);

  const nodeUrls = Array.from({ length: nodes }, (_, i) => `http://${subnet.nodeIp(i + 1)}:16127`);
  if (fluxDrive === 'real') {
    await startRealFluxDrive(env, { nodeUrls, onClock, clockMounts });
  } else {
    // The stub holds a write that names a spec message until the nodes answer
    // what became of the message, asking the fleet's decision route as the real
    // service does.
    const fluxDriveStub = await new StaticIpContainer(image('flux-e2e-fluxdrive-stub'))
      .withLogConsumer(infraLog(env, 'fluxDriveStub'))
      .withStaticIp(networkName, FLUXDRIVE_IP)
      .withEnvironment(onClock({ FLUXDRIVE_PORT: '16140', CONTROL_PORT: '16141', FLUX_NODE_URLS: nodeUrls.join(',') }))
      .withBindMounts(clockMounts)
      .withWaitStrategy(new HttpPollWaitStrategy(`http://${FLUXDRIVE_IP}:16141/health`))
      .withHealthCheck({
        test: ['CMD', 'node', '-e', "require('http').get('http://localhost:16141/health', r => { r.on('data', () => {}); r.statusCode === 200 ? process.exit(0) : process.exit(1) })"],
        interval: 3000,
        timeout: 2000,
        retries: 10,
      })
      .start();
    started.push(fluxDriveStub);
    containers.fluxDriveStub = fluxDriveStub;
  }

  if (!dataCenter) {
    for (let i = 1; i <= nodes; i++) {
      await fetch(`http://${EXTERNAL_STUB_IP}:3001/geolocation/${subnet.nodeIp(i)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hosting: false }),
      });
    }
  }

  // Per-node geolocation, seeded HERE because a node looks its address up once
  // during boot and then not again for three days. A suite POSTing an override
  // after createTestEnv returns is already too late, and the node reads the
  // stub's default instead - which is a data centre, so the override silently
  // does nothing.
  // Keyed by NODE NUMBER, 1-based, as nodeTiers above now is.
  for (const [nodeNumber, override] of Object.entries(geolocation ?? {})) {
    await fetch(`http://${EXTERNAL_STUB_IP}:3001/geolocation/${subnet.nodeIp(Number(nodeNumber))}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(override),
    });
  }

  // The location table, published before the fleet boots - and it has to be here rather
  // than after createTestEnv returns, for two reasons that compound.
  //
  // The bundle a node adopts at boot NAMES THE TABLE BY CONTENT HASH, so a publication
  // afterwards re-signs the bundle and leaves every node asking the stub for a digest it
  // has already replaced: a 404, and no table at all. (The mutable name nodes used to
  // fetch always served whatever was current, which is why publishing late worked until
  // the artifact was pinned to a signed digest.)
  //
  // And a node fetches the artifact once at startup, so a late publication also races that
  // fetch - losing it leaves the fleet on the default table, which carries no organisation
  // classes at all.
  //
  // The publisher's answer is kept on the env: it carries the region assignment and row
  // counts a suite cannot compute for itself, and handing the publication to the env would
  // otherwise take that away from the suite that needs it.
  let locationTablePublication = null;
  if (locationTable) {
    const published = await fetch(`http://${EXTERNAL_STUB_IP}:3001/iplocation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(locationTable),
    });
    if (!published.ok) {
      throw new Error(`createTestEnv: the stub refused the location table (${published.status})`);
    }
    locationTablePublication = await published.json();
  }

  // The snapshot holds the bytes the stub was expected to serve. Any other digest leaves
  // every node fetching and loading the table at boot - the cost the snapshot exists to
  // remove - with every suite still green, so a mismatch fails the env here.
  if (env.ipLocationSnapshot) {
    const served = await (await fetch(`http://${EXTERNAL_STUB_IP}:3001/state`)).json();
    if (served.ipLocationSha256 !== env.ipLocationSnapshot.sha256) {
      throw new Error(`createTestEnv: the stub serves IP location table ${served.ipLocationSha256} but the fleet's mongo snapshot holds ${env.ipLocationSnapshot.sha256}`);
    }
  }

  // The policy bundle the fleet will boot onto, published before any node starts, for the
  // same reason the location table is: a node resolves policy once at boot and then not
  // again for a day, so a suite that configures it afterwards is racing that resolution.
  // Losing the race leaves the fleet holding the DEFAULT bundle - which verifies, so
  // nothing looks wrong; the suite simply proves something about a policy it did not set.
  //
  // Takes the stub's own /policy control body: { documents }, { signer: 'rogue' },
  // { seq }, { available: false } to boot a fleet whose source never answers.
  if (policy) {
    const published = await fetch(`http://${EXTERNAL_STUB_IP}:3001/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(policy),
    });
    if (!published.ok) {
      throw new Error(`createTestEnv: the stub refused the policy (${published.status}): ${await published.text()}`);
    }
  }

  // Names the fleet's resolver answers itself, set before any node starts so the first
  // lookup a node makes already meets them. Each entry is the stub's own /dns-records
  // body: { name, records: { A: '<ipv4>' | 'SERVFAIL', AAAA: 'SERVFAIL' }, routes }.
  for (const entry of dnsRecords) {
    const set = await fetch(`http://${EXTERNAL_STUB_IP}:3001/dns-records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    });
    if (!set.ok) {
      throw new Error(`createTestEnv: the stub refused the DNS records for ${entry.name} (${set.status})`);
    }
  }

  const registryTlsDir = join(fixturesDir, 'registry-tls');
  // The registry is reached by a stable network alias (fluxregistry.test), not its IP:
  // node dockerd pulls fluxregistry.test:5000/... and TLS verifies DNS:fluxregistry.test, so
  // the registry works under any subnet base without regenerating the cert.
  const registry = await new StaticIpContainer('registry:2')
    .withLogConsumer(infraLog(env, 'registry'))
    .withStaticIp(networkName, REGISTRY_IP, [REGISTRY_ALIAS])
    .withBindMounts([{
      source: registryTlsDir,
      target: '/certs',
      mode: 'ro',
    }])
    .withEnvironment({
      REGISTRY_HTTP_ADDR: '0.0.0.0:5000',
      REGISTRY_HTTP_TLS_CERTIFICATE: '/certs/server-cert.pem',
      REGISTRY_HTTP_TLS_KEY: '/certs/server-key.pem',
    })
    .withWaitStrategy(Wait.forLogMessage(/listening on/))
    .start();
  started.push(registry);
  containers.registry = registry;
  watchInfra(env, 'registry', registry);

  // Seed the default spec image so every env's registry can satisfy
  // registration verification and installs for buildAppSpec/buildSeedableApp
  // defaults BY CONSTRUCTION - no per-suite push incantation. The image is
  // synthesized in memory (static pause binary + marker; see registry-helper),
  // so this costs milliseconds and never contacts Docker Hub.
  await pushImage('e2e-pause', 'v1');

  // The file operation image, which every node fetches at boot and production
  // nodes get from a registry or a peer. Unset, a node asks the public registry,
  // which a fleet cannot reach, and keeps retrying a pull that can only fail for
  // the whole of the suite. Copied before any node boots, from the box's cache.
  await mirrorExecutorImage();

  const rtClient = await getContainerRuntimeClient();
  const reaper = await getReaper(rtClient);
  for (let i = 0; i < nodes; i++) {
    const volName = `${networkName}-node${i}`;
    await rtClient.container.dockerode.createVolume({
      Name: volName,
      Labels: { 'org.testcontainers.session-id': reaper.sessionId, ...runLabels() },
    });
    volumeNames.push(volName);
  }

  const deferredBuilders = new Map();
  const firstDeferred = nodes - deferredNodes;
  // A node booting another commit's image needs that image here, stamped.
  await Promise.all([...new Set(Object.values(nodeImageTags))].filter((t) => t !== IMAGE_TAG).map(assertNodeImageStamped));

  for (let i = 0; i < nodes; i++) {
    if (stubPeerSet.has(i)) continue;

    const num = String(i + 1).padStart(2, '0');
    const nodeIp = subnet.nodeIp(i + 1);
    const nodeManifest = manifest.nodes[i];

    const logCollector = createLogCollector();
    const bootIdDir = join(tmpdir(), `flux-bootid-${networkName}-${num}`);
    mkdirSync(bootIdDir, { recursive: true });
    writeFileSync(join(bootIdDir, 'boot-id'), getBootId(i + 1));
    const fluxdConfDir = join(tmpdir(), `flux-fluxd-conf-${networkName}-${num}`);
    mkdirSync(fluxdConfDir, { recursive: true });
    // Own-status is about the receiver, so a fleet that wants it reads from its own
    // socket rather than the shared one every node hears.
    const nodeZmqPort = perNodeZmq ? zmqNodePort(i + 1) : 16123;
    const fluxdConf = renderFluxdConf(num, nodeZmqTopics[i] ?? zmqTopics, fluxdConfDir, nodeZmqPort);
    const bindMounts = [
      { source: volumeNames[i], target: '/mnt/appdata' },
      { source: join(fixturesDir, 'registry-tls', 'ca.pem'), target: '/usr/local/share/ca-certificates/test-registry.crt', mode: 'ro' },
      { source: bootIdDir, target: '/tmp/flux-boot-config' },
      // Over the fixture baked into the image, so FLUXD_CONFIG_PATH is unchanged.
      { source: fluxdConf, target: `/flux/test-infra/fixtures/conf/flux-${num}.conf` },
    ];
    // A systemd node logs to its journal, which lives inside the container and dies
    // with it — so a node that fails during boot takes its own diagnosis with it
    // (its stdout carries nothing: systemd's console is not the container's stdout).
    // journald writes to disk instead of memory as soon as /var/log/journal exists,
    // so mounting that path from the host turns the journal into a record that
    // outlives the container and is readable with `journalctl -D <dir>`.
    // Under the run's log directory: the journal IS log output, so it belongs with
    // the rest of the run's record.
    // Kept for passing suites too: a green suite is exactly where a node that died
    // and was never noticed would hide, and this record cannot be reconstructed later.
    const journalDir = join(runLogDir(), `journal-${networkName}-${num}`);
    if (journalDir) {
      mkdirSync(journalDir, { recursive: true });
      bindMounts.push(
        { source: journalDir, target: '/var/log/journal' },
        { source: journaldCapFile(), target: '/etc/systemd/journald.conf.d/99-harness.conf', mode: 'ro' },
      );
    }
    // Real flux-telemetryd: the pinned daemon build from
    // test-infra/flux-telemetryd/dist (binary + its REAL packaging: service,
    // both socket units, the ACL oneshot and its tmpfiles drop-in),
    // bind-mounted; the entrypoint installs and enables them as the image does. A dist that is missing, or built from anything but the
    // pin, fails here rather than letting a skewed daemon produce runtime
    // mysteries — see the pin check below for why stale is the dangerous case.
    if (telemetryd === 'real') {
      const distDir = join(__dirname, '..', '..', 'flux-telemetryd', 'dist');
      const overridden = Boolean(process.env.TELEMETRYD_BINARY);
      const distBinary = process.env.TELEMETRYD_BINARY ?? join(distDir, 'flux-telemetryd');
      const distUnit = process.env.TELEMETRYD_UNIT ?? join(distDir, 'flux-telemetryd.service');
      const packaging = ['flux-telemetryd.socket', 'flux-telemetryd-identity.socket',
        'flux-telemetryd-acl.service', 'flux-telemetryd.conf'];
      const buildCmd = 'run: bash test-infra/flux-telemetryd/build.sh';
      const missing = [distBinary, distUnit, ...packaging.map((f) => join(distDir, f))].filter((f) => !existsSync(f));
      if (missing.length) {
        throw new Error(`telemetryd 'real': ${missing.join(', ')} missing — ${buildCmd}`);
      }
      // A stale dist is worse than a missing one: the suite runs, the daemon
      // behaves like whatever it was built from, and a test written for a fix the
      // binary does not carry passes anyway — proving nothing while reading green.
      // Skipped when TELEMETRYD_BINARY names a binary explicitly: .built-ref
      // describes the dist build, not an override, so comparing it there would
      // block the deliberate case (running a chosen build to check a test can
      // actually fail).
      if (!overridden) {
        const pin = readFileSync(join(__dirname, '..', '..', 'flux-telemetryd', 'pin'), 'utf-8').trim();
        const builtRef = existsSync(join(distDir, '.built-ref'))
          ? readFileSync(join(distDir, '.built-ref'), 'utf-8').trim()
          : '(none)';
        if (builtRef !== pin) {
          throw new Error(`telemetryd 'real': dist built from ${builtRef}, pin is ${pin} — ${buildCmd}`);
        }
      }
      bindMounts.push(
        { source: distBinary, target: '/opt/telemetryd-dist/flux-telemetryd', mode: 'ro' },
        { source: distUnit, target: '/opt/telemetryd-dist/flux-telemetryd.service', mode: 'ro' },
        ...packaging.map((f) => ({ source: join(distDir, f), target: `/opt/telemetryd-dist/${f}`, mode: 'ro' })),
      );
    }
    // Real flux-dnsd (systemd mode only): the pinned resolver build from
    // test-infra/flux-dnsd/dist (binary + its REAL hardened unit),
    // bind-mounted; the entrypoint installs them and — matching the OS —
    // enables the unit at boot. Same pin discipline as the real telemetryd.
    if (dnsd === 'real') {
      const distDir = join(__dirname, '..', '..', 'flux-dnsd', 'dist');
      const overridden = Boolean(process.env.DNSD_BINARY);
      const distBinary = process.env.DNSD_BINARY ?? join(distDir, 'flux-dnsd');
      const distUnit = process.env.DNSD_UNIT ?? join(distDir, 'flux-dnsd.service');
      const buildCmd = 'run: bash test-infra/flux-dnsd/build.sh';
      if (!existsSync(distBinary) || !existsSync(distUnit)) {
        throw new Error(`dnsd 'real': ${distBinary} missing — ${buildCmd}`);
      }
      if (!overridden) {
        const pin = readFileSync(join(__dirname, '..', '..', 'flux-dnsd', 'pin'), 'utf-8').trim();
        const builtRef = existsSync(join(distDir, '.built-ref'))
          ? readFileSync(join(distDir, '.built-ref'), 'utf-8').trim()
          : '(none)';
        if (builtRef !== pin) {
          throw new Error(`dnsd 'real': dist built from ${builtRef}, pin is ${pin} — ${buildCmd}`);
        }
      }
      bindMounts.push(
        { source: distBinary, target: '/opt/dnsd-dist/flux-dnsd', mode: 'ro' },
        { source: distUnit, target: '/opt/dnsd-dist/flux-dnsd.service', mode: 'ro' },
      );
    }
    // Real flux-shutdownd: the pinned build from test-infra/flux-shutdownd/dist
    // replaces the mock in-container, as the flux-shutdownd-real unit. It lives in
    // the node container since each node is DinD and the app containers it drains
    // are inside.
    // A dist that does not match the pin fails here, not as a runtime mystery.
    if (shutdownd === 'real') {
      const distDir = join(__dirname, '..', '..', 'flux-shutdownd', 'dist');
      const distBinary = process.env.SHUTDOWND_BINARY ?? join(distDir, 'flux-shutdownd');
      const distCtl = process.env.SHUTDOWNCTL_BINARY ?? join(distDir, 'shutdownctl');
      const distDbus = join(distDir, 'io.runonflux.Shutdownd.conf');
      const buildCmd = 'run: bash test-infra/flux-shutdownd/build.sh';
      if (!existsSync(distBinary) || !existsSync(distCtl) || !existsSync(distDbus)) {
        throw new Error(`shutdownd 'real': ${distDir} incomplete — ${buildCmd}`);
      }
      const pinPath = join(__dirname, '..', '..', 'flux-shutdownd', 'pin');
      const pin = readFileSync(pinPath, 'utf-8').trim();
      const builtRef = existsSync(join(distDir, '.built-ref'))
        ? readFileSync(join(distDir, '.built-ref'), 'utf-8').trim()
        : '(none)';
      if (builtRef !== pin) {
        throw new Error(`shutdownd 'real': dist built from ${builtRef}, pin is ${pin} — ${buildCmd}`);
      }
      bindMounts.push(
        { source: distBinary, target: '/opt/shutdownd-dist/flux-shutdownd', mode: 'ro' },
        { source: distCtl, target: '/opt/shutdownd-dist/shutdownctl', mode: 'ro' },
        { source: distDbus, target: '/opt/shutdownd-dist/io.runonflux.Shutdownd.conf', mode: 'ro' },
      );
    }
    const isLegacy = legacyNodes.includes(i);
    const nodeEnv = {
      NODE_CONFIG_DIR: `/flux/test-infra/config/node-${num}`,
      FLUXD_PATH: '/dat/var/lib/fluxd',
      FLUXD_CONFIG_PATH: `/flux/test-infra/fixtures/conf/flux-${String(keyNumber(sharedKeys, i + 1)).padStart(2, '0')}.conf`,
      SYNCTHING_PATH: '/dat/usr/lib/syncthing',
      FLUXBENCH_PATH: '/dat/usr/lib/fluxbenchd',
      FLUX_WATCHDOG_PATH: '/dat/usr/lib/fluxwatchdog',
      FLUX_APPS_FOLDER: '/mnt/appdata/flux-apps',
      FLUX_NODE_IP: nodeIp,
      FLUX_CONFIGURED_IP: configuredIp[i + 1] ?? nodeIp,
      FLUX_ADMIN_ZELID: nodeManifest.zelid,
      FLUX_API_PORT: '16127',
      FLUX_SYNCTHING_HOST: SYNCTHING_IP,
      FLUX_SYNCTHING_PORT: '8384',
      NODE_EXTRA_CA_CERTS: '/usr/local/share/ca-certificates/test-registry.crt',
      // Present for a node declared static, absent for one behind NAT. The
      // entrypoint installs it before FluxOS starts; see the note there.
      ...(staticIp ? { FLUX_E2E_DEFAULT_ROUTE: subnet.gateway } : {}),
      // Built by the entrypoint after the default route, before FluxOS starts.
      ...(networkShapes[i] ? { FLUX_E2E_NETWORK_SHAPE: networkShapes[i], FLUX_E2E_RESOLVER: EXTERNAL_STUB_IP } : {}),
      // A global IPv6 address with no IPv6 route, added by the entrypoint before FluxOS starts.
      ...(globalIpv6.includes(i) ? { FLUX_E2E_GLOBAL_IPV6: globalIpv6Address(i) } : {}),
    };
    if (syncthing === 'real') {
      // the node runs its own daemon and binds apiport+2 itself, so there is
      // nothing to forward and nothing shared to point at
      nodeEnv.FLUX_SYNCTHING_MODE = 'binary';
      delete nodeEnv.FLUX_SYNCTHING_HOST;
      delete nodeEnv.FLUX_SYNCTHING_PORT;
      if (isLegacy) {
        // SYNCTHING_PATH says where syncthing's config and identity live, and
        // the image sets it for the Arcane case: there the OS supervises the
        // daemon out of that tree and the entrypoint stands in for the OS.
        //
        // A legacy node in the fleet has no such variable - its syncthing is
        // wherever syncthing puts it - and FluxOS spawns and supervises the
        // daemon itself. Leaving it set here would have the node supervise a
        // relocated install, which is a shape no node in the fleet runs.
        delete nodeEnv.SYNCTHING_PATH;
      }
    }
    if (!isLegacy) nodeEnv.FLUXOS_PATH = '/flux';
    if (fluxosHeldNodes.includes(i)) nodeEnv.FLUX_FLUXOS_HELD = '1';
    if (pausedSyncthingNodes.includes(i)) nodeEnv.FLUX_SYNCTHING_PAUSED = '1';
    if (freezableDockerRoot.includes(i)) nodeEnv.FLUX_FREEZABLE_DOCKER_ROOT = 'true';
    if (fluxdLogins[i]) {
      // The key's fixture is where the entrypoint takes the credential from;
      // FLUXD_CONFIG_PATH names a file the node does not have.
      nodeEnv.FLUX_E2E_NODE_KEY_FROM = nodeEnv.FLUXD_CONFIG_PATH;
      nodeEnv.FLUXD_CONFIG_PATH = '/dat/var/lib/fluxd/flux.conf';
      nodeEnv.FLUX_E2E_FLUXD_LOGIN = fluxdLogins[i];
      nodeEnv.FLUX_E2E_FLUXD_RPCPORT = String(FLUXD_PUBLISHED_PORT);
    }
    // FluxOS is given the link; the entrypoint points it at the real folder.
    if (symlinkedAppsFolder.includes(i)) {
      nodeEnv.FLUX_APPS_FOLDER = '/mnt/appdata/flux-apps-link';
      nodeEnv.FLUX_E2E_APPS_FOLDER_TARGET = '/mnt/appdata/flux-apps';
    }
    if (syncthingFaults[i]) nodeEnv.FLUX_SYNCTHING_FAULT = syncthingFaults[i];
    // WHETHER THIS NODE'S FLUXOS IS ROOT. Declared per node rather than derived from
    // legacy, because the field carries both: Arcane runs FluxOS as root, and an
    // operator's own install runs it as whatever account they installed it under,
    // which is usually not root but may be. What it decides is what the node process
    // can READ - syncthing is spawned with sudo whichever account FluxOS holds, so on
    // an unprivileged node the index can describe files the node itself is refused.
    if (unprivilegedNodes.includes(i)) nodeEnv.FLUX_FLUXOS_USER = 'fluxuser';
    // pm2 runs as the account the multitool installed under, and FluxOS as pm2 does.
    if (Object.prototype.hasOwnProperty.call(pm2Nodes, i)) {
      nodeEnv.FLUX_PM2 = '1';
      nodeEnv.FLUX_FLUXOS_USER = 'fluxuser';
      if (pm2Nodes[i] != null) nodeEnv.FLUX_PM2_KILL_TIMEOUT_MS = String(pm2Nodes[i]);
    }
    // Legacy only, because it is the only node type that installs anything:
    // monitorSystem() returns on sight of FLUXOS_PATH, so an Arcane node purged
    // of syncthing would simply never get it back.
    if (!aptSeeded && isLegacy) nodeEnv.FLUX_APT_SEEDED = 'false';
    if (aptBadSource && isLegacy) nodeEnv.FLUX_APT_BAD_SOURCE = 'true';
    if (firewall === true || (Array.isArray(firewall) && firewall.includes(i))) nodeEnv.FLUX_FIREWALL = 'true';
    // Arcane is the harness default: resolveNodeCapability gates the verdict on
    // FLUX_ARCANE_NODE + an 'arcane' getnodetype (the daemon stub answers arcane).
    // A suite that tests legacy behavior opts out with arcane:false, or per-node
    // via legacyNodes.
    if (arcane && !isLegacy) nodeEnv.FLUX_ARCANE_NODE = 'true';
    // The mock flux-shutdownd pairs with the arcane default: a real arcane node
    // always has the daemon, so arcane-without-socket is the unreal state (stops
    // would degrade through the unreachable fallback instead of draining). The
    // mock runs in-container and its begin_app_stop performs the actual docker
    // stop, mirroring the daemon's production role.
    // The real daemon takes the mock's place rather than joining it: both bind
    // the same socket, so running the pair would race for it.
    if (shutdownd === 'stub' && !isLegacy) nodeEnv.FLUX_SHUTDOWND_MOCK = 'true';
    if (shutdownd === 'real' && !isLegacy) nodeEnv.FLUX_SHUTDOWND_REAL = 'true';
    // The mock flux-telemetryd LISTENS on the identity socket FluxOS connects
    // to, as the real daemon does. Opt-in: only the telemetry suites pay for
    // the stub; the entrypoint starts it before FluxOS, whose identity client
    // feeds a daemon only if the socket exists when it starts.
    if (telemetryd === 'stub' && !isLegacy) nodeEnv.FLUX_TELEMETRYD_MOCK = 'true';
    // FluxOS's stdout journal-connected (JOURNAL_STREAM set, the Arcane sink mode),
    // so journalctl serves the admin log endpoints; the entrypoint routes it.
    if (fluxosJournal) nodeEnv.FLUX_FLUXOS_JOURNAL = 'true';
    if (arcaneHost) nodeEnv.FLUX_ARCANE_HOST = 'true';
    if (telemetryd === 'real') nodeEnv.FLUX_TELEMETRYD_REAL = 'true';
    if (dnsd === 'real') nodeEnv.FLUX_DNSD_REAL = 'true';
    if (discoveryAutostart) nodeEnv.FLUX_DISCOVERY_AUTOSTART = 'true';
    // Point the node's config at the base-derived infra IPs. The mounted config
    // files carry the default slot's addresses; this is written into the node's
    // config directory as local.js, which node-config loads after them, so under
    // another slot these overrides take effect. Explicit test overrides still win
    // (merged on top of this).
    const infraOverride = {
      database: { url: MONGO_IP },
      daemon: perNodeZmq ? { host: DAEMON_IP, zmqport: nodeZmqPort } : { host: DAEMON_IP },
      benchmark: { host: DAEMON_IP },
      // FluxOS builds its syncthing API base from config at module load, so in
      // binary mode the node has to be pointed at its own daemon. local.js is
      // loaded after the mounted files, so this is the only place that wins.
      syncthing: {
        ip: syncthing === 'real' ? '127.0.0.1' : SYNCTHING_IP,
        // The apt repository and its signing key, served by the external stub out of
        // the node image. A legacy node writes this source and fetches this key itself
        // on first boot; pointed here it does both without leaving the fleet network.
        aptSourceUrl: `http://${EXTERNAL_STUB_IP}:3000/apt/`,
        releaseKeyUrl: `http://${EXTERNAL_STUB_IP}:3000/apt/keyring.gpg`,
      },
      github: { apiBaseUrl: `http://${EXTERNAL_STUB_IP}:3000` },
      geolocation: { ipApiBaseUrl: `http://${EXTERNAL_STUB_IP}:3000` },
      stats: { baseUrl: `http://${EXTERNAL_STUB_IP}:3000` },
      pricing: {
        fluxRatesBaseUrl: `http://${EXTERNAL_STUB_IP}:3000`,
        coingeckoBaseUrl: `http://${EXTERNAL_STUB_IP}:3000`,
      },
      // One stub serves every region/index (a %i-free template leaves the URL as-is).
      fdm: { regions: [{ name: 'STUB', baseUrlTemplate: `http://${FDM_IP}:16130` }] },
      mongodb: { signingKeyBaseUrl: `http://${EXTERNAL_STUB_IP}:3000` },
      marketplace: { apiBaseUrl: `http://${EXTERNAL_STUB_IP}:3000` },
      upnp: { gatewayUrl: `http://${EXTERNAL_STUB_IP}:3000/upnp/device.xml` },
      // A node measures its link's MTU by pinging these; the fleet network has
      // no route beyond it, and its gateway answers at the size the node's own
      // link carries.
      uplink: { probeTargets: [GATEWAY] },
      // Every base URL a node fetches from belongs here, not just in
      // config/shared.js: a run claims its own /24, so an address baked into the
      // shared config is only correct for the run that happens to claim the
      // first one. A policy URL left pointing at another run's subnet is
      // unreachable, and the fetch stalls the spawn attempt rather than failing
      // it - the app is simply never installed, with nothing logged.
      // baseUrl is the plain documents and the iplocation artifact; signedBaseUrl is the
      // bundle, and the only policy a current node reads. A fleet pointed at neither has no
      // policy at all - which is not a policy suite failing but every app suite failing,
      // because acquisition waits on the policyCurrent capability and it never comes up.
      policy: {
        baseUrl: `http://${EXTERNAL_STUB_IP}:3000`,
        signedBaseUrl: `http://${EXTERNAL_STUB_IP}:3000`,
        // TWO keys, as production has: signing can move to the second without a release,
        // and that is the only thing a second key buys. Pinned but unused is worth
        // nothing - a suite rotates onto it and the fleet has to take the bundle.
        // The rogue key is deliberately absent, or the untrusted-signer case could not
        // be told from any other refusal.
        publicKeys: [policySigning.PINNED_PUBLIC_HEX, policySigning.SECONDARY_PUBLIC_HEX],
      },
      // Peer thresholds follow the fleet, so a suite declares a shape and never a
      // constant. The production values assume a network large enough to carry
      // them; a smaller fleet cannot, and asking it to is what leaves a node short
      // of a door it can never open. Derived here rather than in the suites so
      // there is nothing to remember and nothing to keep in step - see
      // peer-topology.js. A suite TESTING a threshold sets its own in
      // configOverrides, which merges over this and wins.
      fluxapps: {
        // Install-trial timings scaled to harness cadence: prod proves a probe-less
        // first run at 60s and retries at 10s, which would drag every suite's install
        // converge. Thresholds only - the trial's shape is unchanged.
        firstRunProofMs: 5000,
        convergeRetryMs: 2000,
        // Deferred nodes are subtracted alongside stubs, because the ring cannot
        // tell them apart: both hold an index that nothing answers on. 9fcabdc02
        // taught bootAndPeer exactly this and stopped one function short - until
        // startNode creates it, a deferred node neither dials nor answers an
        // addoutgoingpeer request, so deriving thresholds that count it asks the
        // fleet for a door that cannot open.
        //
        // No suite moves today, which is why it went unnoticed: the arc is a step
        // function and every current fleet with a deferred node sits away from a
        // step. 10/1, 11/1 and 12/2 stay at 4, 6/1 stays at 2, 3/1 stays at 1.
        // 6/2 or 7/1 is the first shape that changes, so this was a trap set for
        // the next suite written rather than a fault in any existing one.
        ...derivePeerThresholds(nodes, stubPeers.length + deferredNodes),
        // The readiness thresholds keep production's share of the peers a node
        // carries, for the same reason - see peer-topology.js.
        ...deriveReadinessThresholds(nodes, stubPeers.length + deferredNodes, sharedFluxapps),
        // And the admission quorum, for the same reason - see peer-topology.js.
        admissionQuorum: deriveAdmissionQuorum(nodes, stubPeers.length + deferredNodes, unlinkableNodeCount, Math.min(
          ...[configOverrides, ...Object.values(nodeConfigOverrides)]
            .map((o) => o?.fluxapps?.minOutgoing).filter((n) => Number.isInteger(n)),
        )),
        // Travels as configuration, like every other override. It used to be an
        // env var the entrypoint sed into shared.js - but the merged config is
        // written by REQUIRING the per-node file, which spreads shared.js at
        // that moment and freezes the result, so a patch applied to shared.js
        // afterwards landed on a file nothing read again. Discovery then never
        // started for the suites that asked for it.
        discoveryAutostart,
      },
      fluxDrive: { blobApiUrl: fluxDrive === 'real' ? fluxDriveApiUrl() : `http://${FLUXDRIVE_IP}:16140` },
    };
    const nodeConfig = mergeConfigs(infraOverride, mergeConfigs(configOverrides, nodeConfigOverrides[i]));
    // The fleet's own registry serves the file operation image unless the suite
    // names another source; any other volumeOperations setting it makes stands.
    nodeConfig.fluxapps = {
      ...nodeConfig.fluxapps,
      volumeOperations: { image: executorImageReference(), ...nodeConfig.fluxapps?.volumeOperations },
    };
    // Checked on the EFFECTIVE config, per node, before anything boots. A
    // compressed harness is a set of ratios and this is where a suite's
    // override lands on top of them - which is exactly where the queue step
    // stopped tracking the give-up pass. Throws rather than warns: a fleet
    // whose ratio has inverted still runs and still goes green, having quietly
    // stopped testing the thing the suite is named after.
    assertCoupledRatios(
      { ...sharedFluxapps, ...(nodeConfig.fluxapps ?? {}) },
      { ...sharedPeers, ...(nodeConfig.peers ?? {}) },
    );
    assertListRefreshesEveryBlock({ ...sharedNetworkState, ...(nodeConfig.networkState ?? {}) });
    // Handed over as a file rather than as NODE_CONFIG. The config package merges
    // that variable over every file, which is a redirect no hash can see, so the
    // entry points delete it - production has no environment path into config at
    // all now. The entrypoint writes this JSON into the pinned config directory
    // instead, where node-config picks it up as local.js and the same override
    // arrives through a file like every other one.
    nodeEnv.FLUX_TEST_CONFIG = JSON.stringify(nodeConfig);

    // Wait on an HTTP poll of the node's own API, not Docker's health state
    // machine: under a contended 10-node fleet boot, Wait.forHealthCheck() tears
    // the fleet down on a transient "unhealthy" even when FluxOS is up. See
    // http-wait-strategy.js for the full rationale.
    const imageTag = nodeImageTags[i] ?? IMAGE_TAG;
    const builder = new StaticIpContainer(nodeImageRef(imageTag))
      .withPrivilegedMode()
      .withStaticIp(networkName, nodeIp)
      // Nodes resolve through the stub, which answers fleet names by relaying to
      // Docker's own resolver and refuses everything else at once - so a name
      // nothing on this fleet serves fails immediately, named and attributed,
      // instead of stalling whatever asked for it until its own deadline.
      // Only the nodes: the stub resolves normally, or it would relay to itself.
      .withDnsServer(EXTERNAL_STUB_IP)
      .withBindMounts([...bindMounts, ...clockMounts])
      .withLogConsumer(logCollector)
      .withEnvironment(onNodeClock(i, nodeEnv))
      // A bound, not a pace. The wait is an event-driven HTTP poll, so a healthy node
      // costs exactly its boot time whatever this says; the number exists only so a
      // node that will never serve cannot hold a suite open indefinitely. It must sit
      // clear of the real boot distribution under a full parallel gate, where fleets
      // boot far slower than solo — sizing it against a quiet box is what makes it fire
      // on healthy nodes. It is NOT a regression detector for boot time: the runner's
      // BOOTS distribution is, and it warns as the tail approaches this bound. A node
      // that DIES is failed immediately by the wait's own liveness check and never
      // reaches this deadline (see http-wait-strategy.js).
      .withWaitStrategy((fluxosHeldNodes.includes(i)
        ? Wait.forLogMessage('[entrypoint] setup complete, handing off to systemd as pid 1')
        : nodeReadyWaitStrategy(nodeIp)).withStartupTimeout(300000));
    builder.withStopSignal('SIGRTMIN+3');
    if (nodeAppArmor()) builder.withAppArmorProfile(nodeAppArmor());

    nodeConfigs.push({
      index: i,
      builder,
      ip: nodeIp,
      num: i + 1,
      logCollector,
      bootIdDir,
      journalDir,
      imageTag,
      fluxdConfDir,
      // Only an Arcane node authenticates links, and admits once it holds this many.
      arcane: !isLegacy,
      admissionQuorum: nodeConfig.fluxapps.admissionQuorum,
      minOutgoing: nodeConfig.fluxapps.minOutgoing,
      minIncoming: nodeConfig.fluxapps.minIncoming,
    });
  }

  const startedNodes = await startInWindow(
    nodeConfigs.filter((n) => n.index < firstDeferred),
    BOOT_WINDOW,
    async (n) => {
      const container = await n.builder.start();
      started.push(container);
      if (fluxosHeldNodes.includes(n.index)) {
        const booted = await execInContainer(container, 'systemctl is-system-running --wait');
        if (booted.stdout.trim() === 'starting') throw new Error(`createTestEnv: held node ${n.index} never finished booting`);
      }
      return { ...n, container };
    },
  );
  const startedByIndex = new Map(startedNodes.map((n) => [n.index, n]));

  for (const stubIdx of stubPeers) {
    const nodeIp = subnet.nodeIp(stubIdx + 1);
    const key = nodeKey(keyNumber(sharedKeys, stubIdx + 1));

    const stub = await new StaticIpContainer(image('flux-e2e-peer-stub'))
      .withStaticIp(networkName, nodeIp)
      .withBindMounts(clockMounts)
      .withEnvironment(onClock({
        FLUX_TEST_HARNESS: 'true',
        WS_PORT: '16127',
        CONTROL_PORT: '16128',
        PRIVATE_KEY: key.privkey,
        PUBLIC_KEY: key.pubkey,
        NODE_IP: nodeIp,
        SILENT_APP_STATE_SYNC: String(silentSyncPeers.includes(stubIdx)),
        UNVERIFIABLE_APP_STATE_SYNC: String(unverifiableSyncPeers.includes(stubIdx)),
        ANSWERING_APP_STATE_SYNC: String(env.answeringSyncPeers.includes(stubIdx)),
        POLICY_UNAWARE: String(policyUnawarePeers.includes(stubIdx)),
        ARCANE_LINK: String(arcaneStubPeers.includes(stubIdx)),
        // Where the stub asks for the node-auth encryption, as FluxOS asks.
        BENCH_URL: `http://${DAEMON_IP}:16224/`,
        PEER_CAPABILITIES: (stubCapabilities[stubIdx] ?? []).join(','),
        // Every stub asks, for the nodes it is declared a peer of. It repeats
        // on an interval, so a node held back at boot is asked once it starts.
        DIAL_TARGETS: (stubPeerings.get(stubIdx) ?? [])
          .map((i) => subnet.nodeIp(i + 1))
          .join(','),
      }))
      .withWaitStrategy(new HttpPollWaitStrategy(`http://${nodeIp}:16128/health`))
      .start();
    started.push(stub);
    stubPeerClientsMap.set(stubIdx, stubPeerClient(nodeIp));
    stubContainersMap.set(stubIdx, stub);
  }

  const fluxNodesByIndex = new Map(nodeConfigs.map((n) => [n.index, n]));
  const fluxNodes = [];
  for (let i = 0; i < nodes; i++) {
    const cfg = fluxNodesByIndex.get(i);
    if (!cfg) {
      fluxNodes.push({
        container: null, ip: subnet.nodeIp(i + 1), num: i + 1, logCollector: null, bootIdDir: null, imageTag: IMAGE_TAG,
      });
      continue;
    }
    const s = startedByIndex.get(i);
    if (s) {
      fluxNodes.push({
        container: s.container, ip: cfg.ip, num: cfg.num, logCollector: cfg.logCollector, bootIdDir: cfg.bootIdDir, imageTag: cfg.imageTag,
      });
    } else {
      deferredBuilders.set(i, cfg.builder);
      fluxNodes.push({
        container: null, ip: cfg.ip, num: cfg.num, logCollector: cfg.logCollector, bootIdDir: cfg.bootIdDir, imageTag: cfg.imageTag,
      });
    }
  }
  containers.fluxNodes = fluxNodes;
  await assertTagsRunOtherCode(fluxNodes);

  for (const n of fluxNodes) {
    if (!n.container) {
      clients.push(null);
      continue;
    }
    const client = nodeClient(n.num);
    client.container = n.container;
    clients.push(client);
  }

  for (const [i, client] of clients.entries()) {
    if (client && !fluxosHeldNodes.includes(i)) await client.connectEventStream();
  }
  // The stub moves no data, so the harness puts on each node's disk the bytes the
  // stub reports that node holds in sync - see synced-data-keeper.js.
  if (syncthing !== 'real') env.syncedDataKeeper = startSyncedDataKeeper(env);

  // Boot is NOT complete when the nodes answer HTTP: FluxOS still runs its
  // internal boot (mongo collection prep → daemon poll loop), and that is the
  // phase that actually crawls under fleet contention (both observed
  // daemon:polled gate failures — suites 22 and 01 — died there, post-HTTP).
  // Wait for each node's first daemon:polled here so the boot semaphore in
  // createTestEnv covers the whole boot, releasing only when the fleet is
  // operational. Exempt only nodes whose daemon RPC is deliberately broken at
  // creation (rpcFailures — they can never reach polling; their suites assert
  // the timeout path). Legacy nodes are NOT exempt: they run the same image
  // and emit daemon:polled (suite 21's waitForDaemonReady has always passed on
  // them) — an earlier exemption left all-legacy fleets booting outside the
  // lock and suite 21 failed on exactly the contention this wait prevents.
  const rpcFailSet = new Set(rpcFailures);
  // The bound, not a pace (see the startup allowance above). Under a full
  // gate the DB-prep phase alone measures ~90s on EVERY node of a healthy
  // fleet - one per-fleet mongod prepares ten nodes' collections, 5-17s per
  // collection under contention (gate-5 1214, record pull) - so the old 90s
  // budget sat inside the healthy distribution and the first node checked
  // reported "never". The BOOTS distribution the gate now prints is the
  // regression detector for this whole end-to-end duration.
  await Promise.all(clients
    .filter((c, i) => c && !rpcFailSet.has(c.ip) && !fluxosHeldNodes.includes(i))
    .map((c) => c.waitForEvent('daemon:polled', () => true, 240000)));

  // THE DECLARED STUB PEERINGS ARE MADE TRUE BEFORE THE FLEET IS HANDED OVER.
  //
  // Read from the NODE, not the stub. The stub can only report that a socket
  // arrived, and a socket arriving is not the same event as the node deciding
  // to keep it - that gap is the whole subject of this branch. A node that has
  // the stub in its own peer list is a node that will process what the stub
  // announces, which is what every suite using a stub actually depends on.
  //
  // Deferred nodes are exempt: they have not booted. The stub goes on asking on
  // its interval, so they acquire the peering when they start.
  const declaredPeerings = [];
  for (const [stubIdx, nodeIndices] of stubPeerings) {
    for (const nodeIdx of nodeIndices) {
      if (nodeIdx >= firstDeferred || fluxosHeldNodes.includes(nodeIdx)) continue;
      declaredPeerings.push({ stubIdx, nodeIdx, stubIp: subnet.nodeIp(stubIdx + 1) });
    }
  }
  if (declaredPeerings.length) {
    const outstanding = new Set(declaredPeerings.map((p) => `${p.nodeIdx}->${p.stubIdx}`));
    const deadline = Date.now() + 120000;
    while (outstanding.size && Date.now() < deadline) {
      for (const link of declaredPeerings) {
        const key = `${link.nodeIdx}->${link.stubIdx}`;
        if (!outstanding.has(key)) continue;
        const client = clients[link.nodeIdx];
        if (!client) { outstanding.delete(key); continue; }
        // eslint-disable-next-line no-await-in-loop
        const peers = await client.getPeers().catch(() => null);
        if (JSON.stringify(peers?.data ?? []).includes(link.stubIp)) outstanding.delete(key);
      }
      // eslint-disable-next-line no-await-in-loop
      if (outstanding.size) await new Promise((resolve) => { setTimeout(resolve, 2000); });
    }
    if (outstanding.size) {
      // Named, because "the fleet ignored a holder" and "that node never had the
      // holder to ignore" are different faults with one symptom, and a suite
      // that reads the wrong node cannot tell them apart minutes later.
      throw new Error(`createTestEnv: stub peerings never formed: ${[...outstanding].join(', ')} `
        + '(node->stub). The stub asks each node to dial it; a node that never did will not '
        + 'hear anything that stub announces.');
    }
  }

  // Nodes this fixture has cut off from the fleet. They reach nobody and nobody reaches
  // them, so they peer with nobody and obtain no policy - by the fixture's own doing.
  const heldOut = new Set();

  // Post-boot methods join the shell here (they close over _buildEnv locals like
  // deferredBuilders/fluxNodes); identity, registries and teardown live on the
  // shell itself so they exist from boot start.
  Object.assign(env, {
    // The height this run's chain started at. Suites wait on "a block ABOVE the
    // start has been processed" to know the node has caught up with the block they
    // just advanced to, and that only means anything against the height this env
    // actually used - a literal goes stale the moment the default moves, and goes
    // stale silently, because a predicate that is already true still passes.
    initialHeight,
    daemonControl: `http://${DAEMON_IP}:18232`,
    stubControl: `http://${EXTERNAL_STUB_IP}:3001`,
    // Whether this fleet is one that can obtain policy - see policyReachable above.
    // bootAndPeer reads it to decide whether waiting for policy is meaningful.
    policyReachable,
    // What the publisher said about the `locationTable` it was asked to publish - the
    // region assignment, the row count, the sequence the bundle moved to. null when the
    // suite asked for no table.
    locationTablePublication,
    // What the FLEET reads, as opposed to what the suite drives. A suite needs it when
    // the bytes a node would fetch are the subject rather than the fetching - reading the
    // signed policy bundle to hand to a peer, say.
    stubBaseUrl: `http://${EXTERNAL_STUB_IP}:3000`,
    fdmControl: `http://${FDM_IP}:16131`,
    syncthingControl: `http://${SYNCTHING_IP}:8385`,
    registryUrl: `https://${REGISTRY_IP}:5000`,
    mongoUrl: `mongodb://${MONGO_IP}:27017`,

    async startNode(index) {
      const builder = deferredBuilders.get(index);
      if (!builder) throw new Error(`No deferred builder for node index ${index}`);
      const container = await builder.start();
      started.push(container);
      fluxNodes[index].container = container;
      const client = nodeClient(fluxNodes[index].num);
      client.container = container;
      await client.connectEventStream();
      clients[index] = client;
      env.syncedDataKeeper?.watch(client);
      deferredBuilders.delete(index);
      return client;
    },

    // Makes deferred node `to`, not yet started, a machine started from a copy of
    // node `from`'s disk: its databases, and its volume, which holds its apps'
    // data, their volume images and docker's data root with the apps' containers
    // and images. The volume is copied with `from` paused, so the copy is one
    // moment of it, as a disk snapshot is.
    async cloneNodeDisk(from, to) {
      if (!deferredBuilders.has(to)) throw new Error(`cloneNodeDisk: node ${to} is not a deferred node yet to start`);
      await dbClient(to + 1).cloneFrom(from + 1, clients[from]);
      const { dockerode } = (await getContainerRuntimeClient()).container;
      const source = dockerode.getContainer(clients[from].container.getId());
      const copy = await dockerode.createContainer({
        Image: image('flux-e2e-fluxos-01'),
        Entrypoint: ['bash', '-c', 'set -o pipefail; tar --xattrs --xattrs-include="*" --acls -S -C /from -cpf - . | tar --xattrs --xattrs-include="*" --acls -C /to -xpf -'],
        HostConfig: { Binds: [`${volumeNames[from]}:/from:ro`, `${volumeNames[to]}:/to`] },
        Labels: runLabels(),
      });
      await source.pause();
      try {
        await copy.start();
        const { StatusCode } = await copy.wait();
        if (StatusCode !== 0) {
          const output = (await copy.logs({ stdout: true, stderr: true })).toString();
          throw new Error(`cloneNodeDisk: copying node ${from}'s volume exited ${StatusCode}: ${output.slice(-2000)}`);
        }
      } finally {
        await source.unpause();
        await copy.remove({ force: true }).catch(() => {});
      }
    },

    // Starts the FluxOS of a node created held (fluxosHeldNodes).
    async releaseNode(index) {
      if (!fluxosHeldNodes.includes(index)) throw new Error(`releaseNode: node ${index} was not created held`);
      const client = clients[index];
      await releaseFluxos(client.container);
      await client.connectEventStream();
      await client.waitForEvent('daemon:polled', () => true, 90000);
      return client;
    },

    // The image tag a node's FluxOS code came from: the one it booted, or the
    // one it was last upgraded to.
    nodeImageTag(index) {
      return fluxNodes[index]?.imageTag ?? IMAGE_TAG;
    },

    // Make a running node run the FluxOS of another built image and restart
    // FluxOS on it, as a node's own update does: its data, containers and database
    // stay; its code, its installed packages when the build declares others, and
    // its config overlay become the new build's - the overlay written from that
    // build's per-node file and this run's overrides, by the script the entrypoint
    // runs at boot. Every migration runs at the first start of the new code.
    // Upgrade or downgrade alike.
    async upgradeNode(index, { tag, readyTimeoutMs = 180000 } = {}) {
      const node = fluxNodes[index];
      if (!node?.container) throw new Error(`upgradeNode: node ${index} is not running`);
      if (!tag) throw new Error('upgradeNode: the image tag to run is required');
      await assertNodeImageStamped(tag);
      const nodeId = node.container.getId();
      const codeBefore = await fluxosCodeDigest(node.container);
      const created = await dockerCli(['create', nodeImageRef(tag)], 60000);
      if (!created.ok) throw new Error(`upgradeNode: cannot read ${nodeImageRef(tag)}: ${created.stderr.trim()}`);
      const sourceId = created.stdout.trim();
      const host = mkdtempSync(join(tmpdir(), 'flux-e2e-upgrade-'));
      try {
        await dockerCp(`${sourceId}:/flux/package.json`, `${host}/source-package.json`);
        await dockerCp(`${nodeId}:/flux/package.json`, `${host}/node-package.json`);
        const packagesChange = dependenciesOf(`${host}/source-package.json`) !== dependenciesOf(`${host}/node-package.json`);
        const replaced = [...UPGRADE_DIRS, ...(packagesChange ? ['node_modules'] : [])];
        mkdirSync(`${host}/flux/ZelBack/config`, { recursive: true });
        mkdirSync(`${host}/flux/test-infra`, { recursive: true });
        for (const part of [...replaced, ...UPGRADE_FILES, ...UPGRADE_HARNESS]) {
          // eslint-disable-next-line no-await-in-loop
          await dockerCp(`${sourceId}:/flux/${part}`, `${host}/flux/${part}`);
        }
        await dockerCp(`${sourceId}:/flux-spec`, `${host}/flux-spec`);
        const clear = [...[...replaced, ...UPGRADE_HARNESS].map((d) => `/flux/${d}`), '/flux-spec'].map((d) => `rm -rf ${d}`).join(' && ');
        const cleared = await execInContainer(node.container, clear);
        if (cleared.exitCode !== 0) throw new Error(`upgradeNode: cannot clear node ${index}'s code: ${cleared.output}`);
        for (const part of [...replaced, ...UPGRADE_HARNESS]) {
          // eslint-disable-next-line no-await-in-loop
          await dockerCp(`${host}/flux/${part}`, `${nodeId}:/flux/${dirname(part)}/`);
        }
        for (const file of UPGRADE_FILES) {
          // eslint-disable-next-line no-await-in-loop
          await dockerCp(`${host}/flux/${file}`, `${nodeId}:/flux/${file}`);
        }
        await dockerCp(`${host}/flux-spec`, `${nodeId}:/`);
        const owned = [...replaced, ...UPGRADE_FILES].map((p) => `/flux/${p}`).join(' ');
        const configured = await execInContainer(node.container, `/flux/test-infra/write-node-config.sh && chown -R fluxuser:fluxuser ${owned} /flux/ZelBack/config && (chown fluxuser:fluxuser /flux/ZelBack/shared.js 2>/dev/null || true)`);
        if (configured.exitCode !== 0) throw new Error(`upgradeNode: cannot write node ${index}'s config: ${configured.output}`);
      } finally {
        await dockerCli(['rm', '-f', sourceId], 60000);
        rmSync(host, { recursive: true, force: true });
      }
      if (await fluxosCodeDigest(node.container) === codeBefore) {
        throw new Error(`upgradeNode: ${nodeImageRef(tag)} holds the FluxOS code node ${index} already ran, so nothing was upgraded`);
      }
      const client = clients[index];
      const afterId = client?.getLastEventId();
      await restartFluxos(node.container, { readyTimeoutMs });
      node.imageTag = tag;
      // A production node starts discovery at boot (discoveryAutostart); this fleet
      // starts it by API, and a node restarted on code that never started it here
      // holds no record that it did. Left to its peers, it dials once one of their
      // ring sweeps asks it to, up to a sweep interval after it is back, which can
      // outlast its boot sync bound and remove its apps. The API logs in, which
      // needs the node's database.
      if (client) {
        await waitForCapabilityUp(client, 'localDbPrepared', readyTimeoutMs, { afterId });
        await env.startDiscovery([index]);
      }
    },


    // Wait on an HTTP poll of /flux/version rather than Docker's health state
    // machine: on restart Docker transiently reports "unhealthy" during monitor
    // teardown (moby/daemon/container/health.go CloseMonitorChannel), which a
    // health-coupled wait strategy would mistake for a dead container. This is
    // the same serve-auth readiness the initial fleet build uses.
    async restartNode(index, { timeout = 15000 } = {}) {
      if (clients[index]) clients[index].disconnectEventStream();
      const { container, logCollector } = fluxNodes[index];
      // Taken before the container goes down: everything the restarted node writes from
      // here on is what the re-attached stream has to carry.
      const sinceSeconds = Math.floor(Date.now() / 1000);
      const saved = container.waitStrategy;
      container.waitStrategy = nodeReadyWaitStrategy(fluxNodes[index].ip);
      // The build-time log consumer dies with the stopped process and never
      // re-attaches, so a restart's second boot is captured by re-attaching the
      // SAME collector through the container's own logs API (demuxed by the
      // library) - whether or not the boot answered on its API in time.
      const cfg = nodeConfigs.find((n) => n.index === index);
      const since = Math.floor(Date.now() / 1000);
      try {
        await container.restart({ timeout });
      } catch (error) {
        // A boot that never answered is the evidence, and the container may not
        // outlive the test: what it is doing goes into the capture before the
        // error leaves.
        if (cfg?.logCollector) await describeUnansweredBoot(container, cfg.logCollector, error);
        throw error;
      } finally {
        container.waitStrategy = saved;
        if (cfg?.logCollector) {
          await container.logs({ since }).then(cfg.logCollector, () => {});
        }
      }
      // RE-ATTACH THE LOG COLLECTOR. withLogConsumer's stream is a following read of the
      // container's log, and a restart ENDS it - the collector records [LOG_STREAM_ENDED]
      // and then hears nothing ever again. Until this existed, every log assertion placed
      // after a restart could only time out, and it timed out looking like the product had
      // stopped doing the thing rather than like the harness had stopped listening. That
      // cost most of a session on suite 99.
      //
      // `since` rather than `tail: 0`, taken BEFORE the restart: restart() does not return
      // until the wait strategy passes, by which time FluxOS has already printed its whole
      // boot. Asking for no history would lose exactly the lines a restart suite wants.
      // The cost of `since` is that docker's filter is whole-second and re-delivers what
      // was written in that second, which the collector already has - so it is told what
      // to expect and drops each replayed line once. A failure here is recorded in the log
      // rather than thrown: the restart itself succeeded, and a suite should fail on its
      // own assertion with the reason sitting in the dump, not on a throw from the
      // instrument that was only watching.
      if (logCollector) {
        await container.logs({ since: sinceSeconds })
          .then((stream) => logCollector(stream, logCollector.replayFrom(sinceSeconds)))
          .catch((err) => logCollector.note(`[LOG_STREAM_REATTACH_FAILED: ${err.message}]`));
      }
      if (clients[index]) await clients[index].connectEventStream();
      return clients[index];
    },

    setBootId(index, bootId) {
      writeFileSync(join(fluxNodes[index].bootIdDir, 'boot-id'), bootId);
    },

    async disconnectNode(index) {
      const rtClient = await getContainerRuntimeClient();
      const network = rtClient.container.dockerode.getNetwork(networkName);
      const containerId = fluxNodes[index].container.getId();
      await network.disconnect({ Container: containerId });
      if (clients[index]) clients[index].disconnectEventStream();
    },

    // A STUB'S CONNECTIONS DIE WHERE A NODE'S DO. Taken off the network rather
    // than stopped, so the socket dies at once and the container is still there
    // for the teardown - the same thing disconnectNode does, for a container
    // that has no flux node in it and so no entry in fluxNodes.
    async disconnectStub(index) {
      const container = env.stubContainers.get(index);
      if (!container) throw new Error(`disconnectStub: index ${index} is not a stub peer`);
      const rtClient = await getContainerRuntimeClient();
      const network = rtClient.container.dockerode.getNetwork(networkName);
      await network.disconnect({ Container: container.getId() });
    },

    async reconnectNode(index) {
      const rtClient = await getContainerRuntimeClient();
      const network = rtClient.container.dockerode.getNetwork(networkName);
      const containerId = fluxNodes[index].container.getId();
      const nodeIp = fluxNodes[index].ip;
      await network.connect({
        Container: containerId,
        EndpointConfig: { IPAMConfig: { IPv4Address: nodeIp } },
      });
      if (clients[index]) await clients[index].connectEventStream();
    },

    // Refuse a node that has NOT STARTED YET, from the side that already exists.
    //
    // partitionGroups needs both groups' containers, because it puts a rule inside each.
    // A node that is about to be started has no container, so the earliest it can be cut
    // off is just after start() returns - by which point it may already have peered, and
    // a suite that needed it deaf has no way to know it was not.
    //
    // One direction is enough: a connection needs both. The pending node dials out and
    // its packets are dropped before they are read; the running nodes dial in and the
    // reply is dropped on the way back. Nothing is established either way.
    //
    // The address is known before the node exists - the subnet assigns it, nothing
    // discovers it - so the refusal can be in place before it draws breath. Undo with
    // healPartition, whose deletes are best-effort and so tolerate the side that was
    // never given a rule.
    //
    // For a suite that seeds time-stamped fixtures and then boots something to read
    // them: hold the reader out, boot it, seed once the boot is behind you, then heal.
    // The acceptance window then spans a sync rather than a boot, and stops depending on
    // how loaded the box was.
    async holdOutPendingNode(pendingIndex, runningIndices) {
      // Remembered, so anything waiting on the fleet knows this node is not coming. It is
      // cut off from every other node, so it peers with nobody and obtains no policy - and
      // a wait that required it would be waiting for the condition this call creates.
      heldOut.add(pendingIndex);
      const pendingIp = fluxNodes[pendingIndex].ip;
      await Promise.all(runningIndices.map(async (node) => {
        const res = await fluxNodes[node].container.exec(
          ['sh', '-c', `iptables -I INPUT -s ${pendingIp} -j DROP`],
        );
        if (res.exitCode !== 0) {
          throw new Error(`holdOutPendingNode: drop on node ${node} for ${pendingIp} failed (exit ${res.exitCode}): ${res.output}`);
        }
      }));
    },

    // Undo holdOutPendingNode. Per-rule best-effort, like healPartition: a rule
    // already gone is not an error. The caller re-runs discovery, since the held
    // node was refused for the whole time the others were dialling.
    async releasePendingNode(pendingIndex, runningIndices) {
      heldOut.delete(pendingIndex);
      const pendingIp = fluxNodes[pendingIndex].ip;
      await Promise.all(runningIndices.map((node) => fluxNodes[node].container.exec(
        ['sh', '-c', `iptables -D INPUT -s ${pendingIp} -j DROP || true`],
      )));
    },

    // Cuts `nodes` off from the listed peer at index `peer`, both ways, and records
    // it in peerCuts: bootAndPeer counts no such slot in a node's peer floors. Any
    // cut made before the fleet peers goes through here.
    async cutOff(nodes, peer) {
      const peerIp = getSubnetConfig().nodeIp(peer + 1);
      await Promise.all(nodes.map(async (node) => {
        const res = await fluxNodes[node].container.exec(['sh', '-c',
          `iptables -I INPUT -s ${peerIp} -j DROP && iptables -I OUTPUT -d ${peerIp} -j DROP`]);
        if (res.exitCode !== 0) {
          throw new Error(`cutOff: node ${node} from ${peerIp} failed (exit ${res.exitCode}): ${res.output}`);
        }
        env.peerCuts.set(node, [...(env.peerCuts.get(node) ?? []), peer]);
      }));
    },

    // Split the fleet into two groups that stay internally connected but cannot reach
    // each other, by dropping cross-group node-to-node packets inside each container
    // (iptables; the image ships it and the nodes run privileged). Every node keeps its
    // path to the daemon and to its same-group peers. A node held in the minority
    // therefore stays daemon-confirmed (message capability intact) and above the peer
    // floor, so it never degrades or resyncs: the "partial partition, stays above the
    // floor, misses the fire-once gossip" case the steady-state backstop exists for. The
    // host runner reaches nodes over the gateway, not a node IP, so its REST/SSE access
    // to BOTH sides is unaffected — the minority is observable throughout.
    //
    // Returns only once the partition is REAL, which is a stronger guarantee than the
    // rules alone give. iptables stops packets, but TCP retransmits across a DROP: the
    // cross-group sockets stay up until ping/pong liveness gives up, and until then a
    // message sent to the other group is QUEUED, not lost — healPartition then delivers
    // the whole backlog. A suite whose premise is "this node missed the gossip" gets the
    // opposite of what it asked for, and finds out much later as an unrelated-looking
    // timeout (suite 511, 2026-07-30: the isolated node received the update it was
    // supposed to have missed, seconds after the heal, and the assertion that waited for
    // it to converge by reconcile could never fire because it had nothing left to fetch).
    //
    // So wait for both sides to actually drop the other group from their peer lists, and
    // fail HERE, naming who is still connected. How long that takes is peer liveness —
    // peers.wsPingIntervalMs x peers.wsMaxMissedPongs, 45s on production defaults — so a
    // suite that partitions should compress the interval in its configOverrides the same
    // way it compresses every other cadence. Pass { awaitSever: false } for a caller that
    // only wants packets dropped and is not asserting message loss.
    async partitionGroups(groupA, groupB, { awaitSever = true, severTimeoutMs = 60000 } = {}) {
      const ops = [];
      for (const a of groupA) {
        for (const b of groupB) {
          ops.push([a, fluxNodes[b].ip]);
          ops.push([b, fluxNodes[a].ip]);
        }
      }
      await Promise.all(ops.map(async ([node, otherIp]) => {
        const res = await fluxNodes[node].container.exec(['sh', '-c', `iptables -I INPUT -s ${otherIp} -j DROP`]);
        if (res.exitCode !== 0) {
          throw new Error(`partitionGroups: drop on node ${node} for ${otherIp} failed (exit ${res.exitCode}): ${res.output}`);
        }
      }));
      if (!awaitSever) return;

      // Each node paired with the cross-group IPs that must disappear from its peers.
      const crossGroup = [
        ...groupA.map((a) => [a, groupB.map((b) => fluxNodes[b].ip)]),
        ...groupB.map((b) => [b, groupA.map((a) => fluxNodes[a].ip)]),
      ];
      const stillConnected = async () => {
        const held = await Promise.all(crossGroup.map(async ([node, ips]) => {
          const client = clients[node];
          if (!client) return [];
          const [outbound, inbound] = await Promise.all([client.getPeers(), client.getIncomingPeers()]);
          const peers = new Set([...(outbound.data || []), ...(inbound.data || [])]);
          return ips.filter((ip) => peers.has(ip)).map((ip) => `node ${node} -> ${ip}`);
        }));
        return held.flat();
      };

      let remaining = await stillConnected();
      const deadline = Date.now() + severTimeoutMs;
      while (remaining.length > 0 && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 1000); });
        // eslint-disable-next-line no-await-in-loop
        remaining = await stillConnected();
      }
      if (remaining.length > 0) {
        throw new Error(
          `partitionGroups: sockets survived the partition after ${severTimeoutMs}ms (${remaining.join(', ')}). `
          + 'Messages sent now would be queued and delivered on heal, not lost. Compress '
          + 'peers.wsPingIntervalMs in the suite configOverrides, or raise severTimeoutMs.',
        );
      }
    },

    // Remove the cross-group drops added by partitionGroups(groupA, groupB). Per-rule
    // best-effort (a rule already gone is not an error); the caller re-runs discovery so
    // the dead cross-group sockets get re-dialed.
    async healPartition(groupA, groupB) {
      const ops = [];
      for (const a of groupA) {
        for (const b of groupB) {
          ops.push([a, fluxNodes[b].ip]);
          ops.push([b, fluxNodes[a].ip]);
        }
      }
      await Promise.all(ops.map(([node, otherIp]) => fluxNodes[node].container.exec(
        ['sh', '-c', `iptables -D INPUT -s ${otherIp} -j DROP || true`],
      )));
    },

    async startDiscovery(indices = null) {
      const teamKey = fluxTeamKey();
      const targets = indices
        ? indices.map((i) => clients[i]).filter(Boolean)
        : clients.filter(Boolean);
      const discover = async (client) => {
        // Authenticating here races the node's own availability check. A fleet
        // boots together, so a node can ask a peer that is not answering yet,
        // and it refuses logins until its recheck (availabilityRecheckMs) finds
        // it reachable - a refusal that is transient by construction. Wait it
        // out here, bounded; authenticate() itself stays one-shot so a suite
        // asserting a node is genuinely unavailable still sees the refusal.
        //
        // Keyed on the error NAME: the node words this refusal differently depending on
        // which reachability check set it, and the name is the part that identifies the
        // condition rather than one of its phrasings.
        const deadline = Date.now() + 120000;
        let auth;
        for (;;) {
          try {
            // eslint-disable-next-line no-await-in-loop
            auth = await authenticate(client.url, teamKey);
            break;
          } catch (error) {
            if (!error.message.includes('CONNERROR') || Date.now() >= deadline) throw error;
            // eslint-disable-next-line no-await-in-loop
            await sleepUnlessInfraDead(2000);
          }
        }
        // kept on the client: endpoints that answer a paying user's question
        // ask for a Flux ID, and every suite that reaches one has already come
        // through here
        client.zelidauth = auth.zelidauth;
        await client.getAuthed('/flux/startdiscovery', auth.zelidauth);
        // From here on the node starts discovery itself whenever FluxOS starts,
        // unless the suite brings restarted nodes back into the mesh itself.
        if (env.rejoinOnRestart) {
          const marked = await execInContainer(client.container, 'node /flux/test-infra/rejoin-discovery.cjs mark');
          if (marked.exitCode !== 0) throw new Error(`startDiscovery: could not mark ${client.url} to rejoin on restart: ${marked.output}`);
        }
      };

      // A whole fleet larger than the window starts discovery PEER_WINDOW nodes at
      // a time, and a node leaves the window once it holds the outbound floor
      // bootAndPeer waits for. A node accepts inbound before its own discovery
      // starts, so the nodes already started can always give it that floor - and
      // may have given it already, which is why the wait reads the whole buffer.
      if (!indices && targets.length > PEER_WINDOW) {
        const floor = Math.min(4, Math.max(dialerCount(clients.length, clients.length - targets.length) - 1, 1));
        await startInWindow(targets, PEER_WINDOW, async (client) => {
          await discover(client);
          await client.waitForEvent('peers:added', (d) => d.total >= floor, 120000);
        });
      } else {
        await Promise.all(targets.map(discover));
      }

      // AND THEN POLICY, because a peered fleet is not yet one that can serve.
      //
      // A node reaches the published source only once its peer set is up and every peer
      // it asked has answered without a bundle, so policy lands AFTER peering rather than
      // during boot. The blocklist lives in that bundle, so until it arrives image
      // compliance cannot be checked and a registration is refused outright - "Unable to
      // communicate with Flux Services! Try again later." Measured on a ten-node fleet:
      // last peer at 09:08:30.982, registration refused at 09:08:31.178, 196ms later,
      // with all ten nodes holding eight peers and no policy.
      //
      // HERE RATHER THAN IN bootAndPeer, which is where this was first put and which
      // covers only 82 of the 106 suites: four register apps without it and would have
      // kept the race. Every fleet that peers at all comes through this call, including
      // bootAndPeer itself, so this is the one place that means "the fleet is now up".
      //
      // Only for a whole-fleet start, and only where policy is reachable. A call naming
      // indices is a node rejoining - a restart, a healed partition - and the fleet it is
      // rejoining may deliberately have no policy to give it; a fleet too small to cross
      // the peer threshold, or one whose source is not answering, was built not to satisfy
      // this at all. Derived by the env rather than declared per suite, so a two-node
      // fleet written later is covered without anybody remembering to opt out.

      if (!indices && policyReachable) {
        await waitFor(
          () => clients.every((client, i) => !client || heldOut.has(i) || client.getEventBuffer()
            .some((e) => e.event === 'policy:bundleChanged')),
          { timeout: 120000, interval: 1000, label: 'policy on every node the fleet can reach' },
        );
      }
    },

    nodeHasLog(index, pattern) {
      return fluxNodes[index].logCollector.hasLine(pattern);
    },

    nodeLogCount(index, pattern) {
      return fluxNodes[index].logCollector.countPattern(pattern);
    },

    nodeLogLines(index) {
      return fluxNodes[index].logCollector.getLines();
    },
  });
}
