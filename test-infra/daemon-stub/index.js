import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as zmq from 'zeromq';
import * as benchCrypto from './benchCrypto.js';
import * as benchCertificates from './benchCertificates.js';
import * as zmqEncoders from './zmqEncoders.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json());

if (process.env.FLUX_TEST_HARNESS !== 'true') {
  console.error('FLUX_TEST_HARNESS=true is required. This stub must only run inside the test harness.');
  process.exit(1);
}

const FLUXD_PORT = Number(process.env.FLUXD_PORT) || 16124;
// The port fluxd publishes in fluxd.json to a node whose unit passes the node key
// as a credential. It differs from FLUXD_PORT, fluxd's default, so a node that
// reaches fluxd here can only have read the published port.
const FLUXD_PUBLISHED_PORT = Number(process.env.FLUXD_PUBLISHED_PORT) || 16125;
const BENCHD_PORT = Number(process.env.BENCHD_PORT) || 16224;
const CONTROL_PORT = Number(process.env.CONTROL_PORT) || 18232;
// The publisher's port. FluxOS dials tcp://<config.daemon.host>:<config.daemon.zmqport>,
// which defaults to 16123 — the same default fluxd publishes on.
const ZMQ_PORT = Number(process.env.ZMQ_PORT) || 16123;
// Base for the per-node publishers; node N binds BASE+N. Clear of the RPC ports above
// and of the control port, and matched by framework/fluxd-conf.js.
const ZMQ_NODE_PORT_BASE = Number(process.env.ZMQ_NODE_PORT_BASE) || 17123;

// Reported software versions — single source of truth so every RPC stays consistent
// and a version bump is a one-line change. BENCH_VERSION must satisfy FluxOS's
// config.minimumFluxBenchAllowedVersion (currently 6.2.0) or the node DOS-flags itself.
const DAEMON_VERSION = 6010050;
const DAEMON_PROTOCOL_VERSION = 170019;
const DAEMON_WALLET_VERSION = 60000;
const DAEMON_SUBVERSION = '/Flux:6.1.0/';
const BENCH_VERSION = '6.3.1';
const FLUX_VERSION = '8.0.0';

// No fallback on purpose. This was a third copy of the chain start and it was
// the stale one, so any path that started the stub without the variable put the
// whole chain below the v8 fork and ran every suite on the pre-fork branch of
// every rule keyed on it - silently, and looking exactly like a product bug.
// The chain start has one home (runner/framework/chain-start.cjs) and test-env
// always passes it; a stub started without it is misconfigured, not defaulted.
if (!process.env.INITIAL_HEIGHT) {
  throw new Error('daemon-stub: INITIAL_HEIGHT is required - the chain start comes from runner/framework/chain-start.cjs, never from a default here');
}
let currentHeight = Number(process.env.INITIAL_HEIGHT);

// -- Block times --
// A block's time is fixed when the block is made, as a real chain's is, so it reads
// the same however often it is asked. A height the stub never made - below its
// start, or skipped by /set-height - reads the time of the block made below it. The
// stub's wall clock is the suite's harness clock when it shares one, so its blocks
// move with the nodes' time.
const startedAt = Math.floor(Date.now() / 1000);
const blockTimes = new Map(); // height -> seconds, for each block the stub made

function blockTime(height) {
  if (blockTimes.has(height)) return blockTimes.get(height);
  let below = startedAt;
  let belowHeight = -Infinity;
  for (const [stamped, time] of blockTimes) {
    if (stamped < height && stamped > belowHeight) {
      belowHeight = stamped;
      below = time;
    }
  }
  return below;
}

/** Stamp the tip as it is made: now, and never before the block below it. */
function stampTip() {
  if (blockTimes.has(currentHeight)) return;
  blockTimes.set(currentHeight, Math.max(Math.floor(Date.now() / 1000), blockTime(currentHeight - 1)));
}
let deterministicNodeList = [];
let originalNodeList = [];
let pendingBlocks = [];
// Headers of the blocks a fork left behind, hash -> { height, previousblockhash }:
// fluxd keeps a stale branch's headers and answers getblockheader for them.
const staleHeaders = new Map();
let forkCount = 0;
let mempool = [];
// fluxd refuses a reorganisation that disconnects this many blocks or more
// (MAX_REORG_LENGTH, main.h).
const MAX_REORG_BLOCKS = 40;

// The active chain's hash at a height (blockHash: its era's salt and the height).
function hashAt(height) {
  // eslint-disable-next-line no-use-before-define
  return blockHash(height);
}

// The height of a hash on the active chain, or null for any other hash.
function activeHeightOf(hash) {
  // eslint-disable-next-line no-use-before-define
  if (!isHash256(hash)) return null;
  // eslint-disable-next-line no-use-before-define
  const height = heightFromHash(hash);
  return hashAt(height) === hash ? height : null;
}

// An error a handler throws to answer with fluxd's RPC error code; any other
// throw answers -1.
function rpcError(code, message) {
  return Object.assign(new Error(message), { rpcCode: code });
}
// Serial behind the node keys, so every createzelnodekey differs from the last.
let nodeKeySerial = 0;

const nodeStatusOverrides = new Map();
const rpcFailures = new Map();
// ip -> Map(method -> Set(resolve)). A held method does not answer until the suite
// releases it. Failing an RPC ends the operation waiting on it; holding one keeps
// that operation open, which is how a suite decides when it is in flight.
const rpcHolds = new Map();
// One method failing for one node: ip -> method -> how many more calls fail.
const rpcMethodFailures = new Map();
// ip -> false. Absent means ArcaneOS, which is what 85% of the real fleet runs
// and what every suite that does not care about this should see: a node reading
// systemsecure=true is never a residential-DOS target.
const nonArcaneNodes = new Map();
// What stands in for the key behind fluxbench's encryptmessage on every Arcane node.
const STUB_NODE_AUTH_KEY = 'harness-node-auth';
const requestJournal = [];
// real ip -> the login (`user:password`) fluxd accepts from that node, as fluxd's
// cookie: a node with one is answered 401 without it. Other nodes are not asked
// for a login.
const fluxdLogins = new Map();
// real ip -> refusals held unanswered until released (DELETE /fluxd-refusals/hold).
const refusalHolds = new Map();
const MAX_JOURNAL_SIZE = 10000;

const seededAddressDeltas = [];
const seededAddressTxids = [];
const seededTransactions = new Map();

const fixturesDir = process.env.FIXTURES_DIR || path.join(__dirname, '..', 'fixtures');

const NODE_COUNT = Number(process.env.NODE_COUNT) || 16;

// Default-base baseline from the committed fixture. The harness assigns per-run
// addresses and POSTs the rendered list to /set-node-list (which also resets this
// baseline), so the IP convention lives only in runner/framework/subnet-config.js.
try {
  const listPath = path.join(fixturesDir, 'deterministic-list.json');
  if (fs.existsSync(listPath)) {
    const fullList = JSON.parse(fs.readFileSync(listPath, 'utf-8'));
    originalNodeList = fullList.slice(0, NODE_COUNT);
    deterministicNodeList = [...originalNodeList];
  }
} catch (e) {
  console.error('Failed to load deterministic list:', e.message);
}

// -- Block identity --
//
// A block's hash is a pure function of its height and of the fork it belongs to. The
// fork salt is what gives a chain identity: a reorg opens a new era above the fork
// point, so the block that replaces height H hashes differently from the one it
// replaced, while the common ancestor below the fork keeps the hash both chains agree
// on. Without it a rewind produced the same hashes and no client could tell a reorg
// from a repeat.
//
// The hash is 64 hex characters like a real one: leading zeros where proof of work
// puts them, then the era's salt, then the height. A hash read from a log or off the
// wire therefore names the block it belongs to.

const chainEras = [{ firstHeight: 0, salt: 0 }];
let nextForkSalt = 0;
// Tips this chain abandoned, newest first — what getchaintips reports beside the
// active one.
const abandonedTips = [];

function saltForHeight(height) {
  let salt = 0;
  for (const era of chainEras) {
    if (era.firstHeight > height) break;
    ({ salt } = era);
  }
  return salt;
}

function blockHash(height) {
  const value = Math.max(0, Number(height));
  const salt = saltForHeight(value).toString(16).padStart(8, '0');
  return `${'0'.repeat(48)}${salt}${value.toString(16).padStart(8, '0')}`;
}

function isHash256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

function heightFromHash(hash) {
  return parseInt(hash.slice(56), 16);
}

function currentTip() {
  return { height: currentHeight, hash: blockHash(currentHeight) };
}

function nodeBySourceIp(sourceIp) {
  const clean = sourceIp.replace('::ffff:', '');
  const listed = deterministicNodeList.find((n) => n.ip.split(':')[0] === clean);
  if (listed) return listed;
  const moved = movedNodes.get(clean);
  if (moved) {
    return deterministicNodeList.find((n) => n.ip.split(':')[0] === moved)
      || originalNodeList.find((n) => n.ip.split(':')[0] === moved) || null;
  }
  // A node that has really moved arrives from its NEW address while its list entry
  // still says where it was - which is exactly the state an address change puts it
  // in, before the chain catches up. It is the same node, and failing to recognise
  // it here costs it its own identity: every answer about it falls back to the
  // not-found defaults, so it reads its own address as 127.0.0.1, decides it is not
  // in the confirmed list, and skips the availability check that would have told it
  // what happened.
  for (const [realIp, override] of reportedAddresses) {
    if (override.scope !== 'list' && String(override.reported).split(':')[0] === clean) {
      return deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp) || null;
    }
  }
  // A node fluxd has decided a new address for calls from it.
  for (const [realIp, decided] of decidedAddresses) {
    if (decided.address === clean) return deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp) || null;
  }
  // Nor is it anyone else once it is told a further move: until its container
  // moves again it still arrives from the address it was moved to before.
  for (const [realIp, former] of formerReportedAddresses) {
    if (former.has(clean)) return deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp) || null;
  }
  // A machine running on another node's collateral is answered as that node: its
  // collateral, its status and its list entry are the ones the chain holds.
  const alias = collateralAliases.get(clean);
  if (alias) return deterministicNodeList.find((n) => n.ip.split(':')[0] === alias) || null;
  // A node the list no longer holds is still the machine it was: its own daemon
  // and benchmark answer with its collateral, key and address. Only the list,
  // and what a mined confirmation changes, leave it out.
  return originalNodeList.find((n) => n.ip.split(':')[0] === clean) || null;
}

// Nodes whose container a suite moved: the address it now holds -> the address
// its list entry carries. Its requests from there are that node's, whatever its
// answers are moved to.
const movedNodes = new Map();

// Machines that run on another node's collateral: real ip -> the real ip of the
// listed node they run as. Each is a machine of its own all the same, so what its
// benchmark measures, and what its confirmation carries, is its own address.
const collateralAliases = new Map();

// The address benchmark measures for the machine a request comes from, or null
// when it is not one running on another node's collateral.
function aliasedOwnAddress(sourceIp, node) {
  const clean = sourceIp.replace('::ffff:', '');
  if (!collateralAliases.has(clean) || !node) return null;
  const [, port] = node.ip.split(':');
  return port ? `${clean}:${port}` : clean;
}

// Where a node really is, versus where the network is told it is.
//
// A node's list entry carries ONE address and the stub uses it for two different
// jobs: matching the address a request ARRIVES from, to work out whose request it
// is, and answering every chain-facing question about where that node lives.
// Moving the second by editing the entry breaks the first - the node stops being
// findable by its own requests - so the override sits beside the list, keyed by
// where the node really is, and only the ANSWERS move. The container keeps its
// address and nothing is renumbered underneath it.
//
// Every answer that names a node's address reads through here: getbenchmarks
// (which is what a node's own getLocalSocketAddress reads, and so what it believes
// about itself), getpublicip, its status, and the deterministic list the network is
// served. One dial rather than one per RPC - a suite that moves an address means
// all of them, and a per-RPC dial is how a suite comes to move an answer the
// product never reads.
const reportedAddresses = new Map(); // real ip -> { reported, scope }
// real ip -> the decided_address fluxd reports for the node: { address, peers, changed }.
// Only a node given one is beside a fluxd that decides addresses.
const decidedAddresses = new Map();
// The addresses each node was reported at before the one it is reported at now:
// real ip -> Set of ips.
const formerReportedAddresses = new Map();

// Reports the node at real ip `key` at `override`, keeping the address it was
// reported at before as one of its own.
function reportAddress(key, override) {
  const before = reportedAddresses.get(key);
  if (before && before.reported !== override.reported) {
    if (!formerReportedAddresses.has(key)) formerReportedAddresses.set(key, new Set());
    formerReportedAddresses.get(key).add(String(before.reported).split(':')[0]);
  }
  reportedAddresses.set(key, override);
}

// Two facts, and a real address change separates them for as long as it takes the
// chain to catch up: where the network says the node lives, and what benchmark's
// public-IP probe reads right now. `all` moves both. `publicip` moves only the
// probe - benchmark still reports the old address as the node's own, the node is
// still listed there, and only getpublicip has noticed. That is the state a node
// is actually in when its address moves, and it is what lets it detect the move at
// all: the two answers disagreeing IS the detection. `benchmark` is the state after
// it: benchmark reports the new address as the node's own, and the network still
// lists it at the old one.
function overrideFor(node) {
  if (!node) return null;
  return reportedAddresses.get(node.ip.split(':')[0]) || null;
}

// Where the chain lists the node at real ip `key`, or null where it lists it at
// its own address: an `all` or `list` override's address, or the one a mined confirmation
// listed it at while benchmark reports another. What benchmark reports never
// moves it; only a mined confirmation does.
function listedAddressFor(key) {
  const o = reportedAddresses.get(key);
  if (!o) return null;
  return o.scope === 'all' || o.scope === 'list' ? o.reported : (o.listed ?? null);
}

// The address the network believes this node has.
function reportedAddressOf(node) {
  if (!node) return null;
  return listedAddressFor(node.ip.split(':')[0]) ?? node.ip;
}

// The address benchmark tells the node it has. Moves under `benchmark` and `all`.
function benchmarkAddressOf(node) {
  if (!node) return null;
  const o = overrideFor(node);
  return o && (o.scope === 'all' || o.scope === 'benchmark') ? o.reported : node.ip;
}

// What benchmark's public-IP probe answers, which moves under every scope but `list`.
function publicIpAnswerFor(node) {
  if (!node) return null;
  const o = overrideFor(node);
  return (o && o.scope !== 'list' ? o.reported : node.ip).split(':')[0];
}

// Nodes hidden from their PEERS' view of the network, but never from their own.
//
// This is what makes a node unreachable to the fleet deterministically. Asked
// whether it can reach a node, a peer consults its node list FIRST and answers
// "not available" outright when the address is not in it - no probe, no timeout,
// no dependence on how fast anything answers. Blocking packets instead only makes
// the probe slow, and a slow probe is a different answer from an absent one: the
// asker times out on the PEER and never learns it is unreachable.
//
// The node still sees ITSELF, because it has its own confirmed-list gate to pass
// before it will run the availability check at all. Hiding it from everyone,
// itself included, stops the check ever running.
const hiddenFromPeers = new Set(); // real ip -> hidden from other nodes' lists
// Nodes benchmark has no address for, as fluxbench has none when no public-IP
// service answers it: getbenchmarks reports none and getpublicip fails.
const unresolvedNodes = new Set(); // real ip

// The list as a given requester sees it: every entry at its reported address,
// minus any node hidden from that requester. A run with nothing hidden and nothing
// moved serves the very same objects it always did.
function publishedNodeList(sourceIp) {
  const asker = sourceIp ? sourceIp.replace('::ffff:', '') : null;
  const visible = hiddenFromPeers.size
    ? deterministicNodeList.filter((n) => {
      const ip = n.ip.split(':')[0];
      return !hiddenFromPeers.has(ip) || ip === asker;
    })
    : deterministicNodeList;
  return publishReported(visible);
}

function publishReported(list) {
  return list.map((n) => {
    const listedAt = listedAddressFor(n.ip.split(':')[0]);
    const entry = withLastConfirmed(n);
    return listedAt ? { ...entry, ip: listedAt } : entry;
  });
}

/**
 * The address-index deltas of the blocks this stub has built: one per output
 * paying a requested address, with the transaction's position in its block as
 * `blockindex`, as fluxd reports them.
 * @param {{addresses?: string[], start?: number, end?: number}} query
 * @returns {object[]}
 */
// The seeded deltas a query for these addresses over this height range answers,
// as fluxd's address index filters them.
function seededDeltasFor({ addresses = [], start = 0, end = Infinity }) {
  const wanted = new Set(addresses);
  return seededAddressDeltas.filter((delta) => wanted.has(delta.address) && delta.height >= start && delta.height <= end);
}

function blockAddressDeltas({ addresses = [], start = 0, end = Infinity }) {
  const wanted = new Set(addresses);
  const deltas = [];
  pendingBlocks
    .filter((block) => block.height >= start && block.height <= end)
    .sort((a, b) => a.height - b.height)
    .forEach((block) => {
      (block.tx || []).forEach((tx, blockindex) => {
        (tx.vout || []).forEach((vout, index) => {
          const address = vout.scriptPubKey?.addresses?.[0];
          if (!wanted.has(address)) return;
          deltas.push({
            satoshis: vout.valueSat, txid: tx.txid, index, blockindex, height: block.height, address,
          });
        });
      });
    });
  return deltas;
}

// Nodes whose daemon is behind the chain's tip, as one catching up or
// re-syncing is: real ip -> the height it holds as its own.
const daemonsBehind = new Map();

// The height the daemon serving `sourceIp` holds: its own while it is behind,
// the chain's tip otherwise.
function localHeightFor(sourceIp) {
  const node = sourceIp ? nodeBySourceIp(sourceIp) : null;
  const behind = node ? daemonsBehind.get(node.ip.split(':')[0]) : undefined;
  return behind === undefined ? currentHeight : Math.min(behind, currentHeight);
}

// Takes the list to filter rather than reading deterministicNodeList, so a caller
// that has already resolved the requester's view (publishedNodeList) keeps it.
function filterNodeList(filter, list = deterministicNodeList) {
  if (!filter) return list;
  const needle = String(filter).toLowerCase();
  return list.filter((node) => [node.txhash, node.ip, node.pubkey, node.payment_address, node.collateral]
    .some((field) => String(field ?? '').toLowerCase().includes(needle)));
}

const rpcHandlers = {
  // headers is the chain's tip whatever the daemon holds: a daemon behind it
  // knows the headers before it has the blocks.
  getblockchaininfo: (params, sourceIp) => ({
    chain: 'harness',
    blocks: localHeightFor(sourceIp),
    headers: currentHeight,
    bestblockhash: hashAt(localHeightFor(sourceIp)),
    difficulty: 1000,
    verificationprogress: 1,
    chainwork: '0000000000000000000000000000000000000000000000000000000000000001',
  }),

  getblockcount: (params, sourceIp) => localHeightFor(sourceIp),

  getindexinfo: () => ({
    addressindex: { synced: true, best_block_height: currentHeight },
    spentindex: { synced: true, best_block_height: currentHeight },
    timestampindex: { synced: true, best_block_height: currentHeight },
  }),

  getzmqnotifications: () => [],

  getinfo: () => ({
    version: DAEMON_VERSION,
    protocolversion: DAEMON_PROTOCOL_VERSION,
    walletversion: DAEMON_WALLET_VERSION,
    balance: 0,
    blocks: currentHeight,
    timeoffset: 0,
    connections: deterministicNodeList.length,
    proxy: '',
    difficulty: 1000,
    testnet: false,
    errors: '',
  }),

  getnetworkinfo: (params, sourceIp) => {
    const node = sourceIp ? nodeBySourceIp(sourceIp) : null;
    const decided = node ? decidedAddresses.get(node.ip.split(':')[0]) : undefined;
    return {
      version: DAEMON_VERSION,
      subversion: DAEMON_SUBVERSION,
      protocolversion: DAEMON_PROTOCOL_VERSION,
      localservices: '0000000000000005',
      timeoffset: 0,
      connections: deterministicNodeList.length,
      networks: [],
      relayfee: 0.000001,
      localaddresses: [],
      // A fluxd that decides addresses (9.2.0) reports the one its peers see the
      // node at; one that does not reports no such field.
      ...(decided ? { decided_address: decided } : {}),
    };
  },

  getpeerinfo: () => [],

  // The active tip plus every tip this chain has abandoned, so a suite that reorgs
  // sees the same fork from the RPC that it was pushed on chainreorg.
  getchaintips: () => [
    { height: currentHeight, hash: hashAt(currentHeight), branchlen: 0, status: 'active' },
  ],

  getbestblockhash: (params, sourceIp) => hashAt(localHeightFor(sourceIp)),

  getblockhash: (params) => {
    const height = params[0];
    const pending = pendingBlocks.find((b) => b.height === height);
    return pending?.hash ?? hashAt(height);
  },

  // A height above the asking node's chain is refused as fluxd refuses it.
  getblock: (params, sourceIp) => {
    const hashOrHeight = params[0];
    const verbosity = params[1] || 1;
    const asked = isHash256(hashOrHeight)
      ? heightFromHash(hashOrHeight)
      : (hashOrHeight === '' ? NaN : Number(hashOrHeight));
    const byHeight = typeof hashOrHeight === 'number' || /^\d{1,12}$/.test(String(hashOrHeight));
    if (byHeight && asked > localHeightFor(sourceIp)) throw rpcError(-8, 'Block height out of range');

    const pending = pendingBlocks.find((b) => b.height === asked || b.height === hashOrHeight || b.hash === hashOrHeight);
    if (pending) {
      const fluxnodeTxs = verbosity === 2 ? fluxnodeTxsAt(pending.height) : [];
      return {
        ...pending,
        // Read live: the chain moves on after a block is pushed.
        confirmations: currentHeight - pending.height + 1,
        ...(fluxnodeTxs.length ? { tx: [...(pending.tx || []), ...fluxnodeTxs] } : {}),
      };
    }

    // A hash on the active chain carries its height; a bare number is a height.
    // Anything else is not a block of the active chain.
    const height = isHash256(hashOrHeight) ? activeHeightOf(hashOrHeight) : (Number.isNaN(asked) ? null : asked);
    if (height === null || height < 0 || height > currentHeight) {
      throw new Error('Block not found');
    }
    const block = {
      hash: hashAt(height),
      confirmations: currentHeight - height + 1,
      size: 1000,
      height,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: [],
      time: blockTime(height),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: height > 0 ? hashAt(height - 1) : undefined,
      nextblockhash: height < currentHeight ? hashAt(height + 1) : undefined,
    };

    if (verbosity === 2) {
      block.tx = fluxnodeTxsAt(height);
    }

    return block;
  },

  getblockheader: (params) => {
    const hash = params[0];
    const stale = staleHeaders.get(hash);
    if (stale) {
      return {
        hash, confirmations: -1, height: stale.height, version: 4, previousblockhash: stale.previousblockhash, time: blockTime(stale.height),
      };
    }
    const pending = pendingBlocks.find((b) => b.hash === hash);
    const height = pending?.height ?? activeHeightOf(hash) ?? currentHeight;
    return {
      hash,
      confirmations: currentHeight - height + 1,
      height,
      version: 4,
      previousblockhash: pending?.previousblockhash ?? hashAt(height - 1),
      time: blockTime(height),
    };
  },

  getmempoolinfo: () => ({ size: 0, bytes: 0, usage: 0 }),
  getrawmempool: () => mempool,

  // The filter is fluxd's: a substring match over the identifying fields, which is how
  // a delta's added nodes are resolved to full records one at a time. Applied to the
  // list AS THIS REQUESTER SEES IT, not to the raw one: a node hidden from its peers
  // stays hidden through the filter, and a node that has moved keeps its reported
  // address. Filtering deterministicNodeList directly would have dropped both.
  viewdeterministiczelnodelist: (params, sourceIp) => filterNodeList(params[0], publishedNodeList(sourceIp)),
  viewdeterministicfluxnodelist: (params, sourceIp) => filterNodeList(params[0], publishedNodeList(sourceIp)),

  // The atomic snapshot the delta stream anchors on: height, tip hash and the list
  // that belongs to it, answered together so the anchor can never name a block the
  // node set did not match. Deliberately the RAW list, unlike the two handlers above:
  // a ZMQ publish is a broadcast with no requester, so the anchor must match what the
  // stream actually carries (snapshotForDiff of it).
  getfluxnodesnapshot: () => ({
    height: currentHeight,
    blockhash: blockHash(currentHeight),
    nodes: publishReported(deterministicNodeList),
  }),

  getzelnodesnapshot: function f(params) { return this.getfluxnodesnapshot(params); },

  getzelnodestatus: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    const clean = sourceIp.replace('::ffff:', '');
    const override = nodeStatusOverrides.get(clean);
    return {
      status: override?.status ?? 'CONFIRMED',
      collateral: node ? node.collateral : 'COutPoint(0000000000000000000000000000000000000000000000000000000000000000, 0)',
      txhash: node ? node.txhash : '0000000000000000000000000000000000000000000000000000000000000000',
      outidx: node ? node.outidx : '0',
      ip: node ? reportedAddressOf(node) : '127.0.0.1',
      network: '',
      added_height: node ? node.added_height : currentHeight - 1000,
      confirmed_height: node ? node.confirmed_height : currentHeight - 500,
      last_confirmed_height: node ? withLastConfirmed(node).last_confirmed_height : currentHeight - 10,
      last_paid_height: node ? node.last_paid_height : currentHeight - 100,
      tier: node ? node.tier : 'CUMULUS',
      payment_address: node ? node.payment_address : 'stub-payment-address',
      pubkey: node ? node.pubkey : 'stub-pubkey',
      activesince: node ? String(node.activesince) : String(Math.floor(Date.now() / 1000) - 86400),
      lastpaid: node ? String(node.lastpaid) : String(Math.floor(Date.now() / 1000) - 3600),
      amount: '1000.00',
      rank: node ? node.rank : 1,
    };
  },

  getfluxnodestatus: function f(params, sourceIp) { return this.getzelnodestatus(params, sourceIp); },

  getzelnodecount: () => ({
    total: deterministicNodeList.length,
    stable: deterministicNodeList.length,
    enabled: deterministicNodeList.length,
    'inqueue-total': 0,
    'ipv4-total': deterministicNodeList.length,
    'ipv6-total': 0,
    'onion-total': 0,
  }),

  getfluxnodecount: function f(params) { return this.getzelnodecount(params); },

  getdoslist: () => [],
  getstartlist: () => [],

  listfluxnodes: (params, sourceIp) => publishedNodeList(sourceIp),
  listzelnodes: (params, sourceIp) => publishedNodeList(sourceIp),

  getrawtransaction: (params) => {
    const txid = params[0];
    const verbose = params[1] || 0;
    if (verbose && seededTransactions.has(txid)) {
      return seededTransactions.get(txid);
    }
    if (verbose) {
      const collateralAmounts = { CUMULUS: 1000, NIMBUS: 12500, STRATUS: 40000 };
      const node = deterministicNodeList.find((n) => n.txhash === txid);
      const outidx = node ? Number(node.outidx) : 0;
      const amount = node ? (collateralAmounts[node.tier] || 1000) : 0;
      const vout = [];
      for (let i = 0; i <= outidx; i++) {
        vout.push({
          value: i === outidx ? amount : 0,
          n: i,
          scriptPubKey: { addresses: [node ? node.payment_address : 'stub-address'] },
        });
      }
      return {
        txid,
        version: 1,
        locktime: 0,
        vin: [],
        vout,
        blockhash: hashAt(currentHeight),
        confirmations: 1,
        time: blockTime(currentHeight),
        blocktime: blockTime(currentHeight),
      };
    }
    return '0100000000000000000000';
  },

  // A confirmation carries the address fluxbench measured for the node, and the
  // next block mines it: the node's list entry and status move there then.
  createconfirmationtransaction: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    if (node) {
      const o = overrideFor(node);
      const realIp = node.ip.split(':')[0];
      const aliased = aliasedOwnAddress(sourceIp, node);
      pendingConfirmations.set(realIp, aliased ?? (o ? o.reported : node.ip));
      if (aliased) confirmationsFromAliases.add(realIp);
      else confirmationsFromAliases.delete(realIp);
    }
    return { hex: 'stub-confirmation-tx-hex' };
  },

  // A call that acts as well as answers: each one yields a key the daemon has not
  // handed out before, so a caller given the same key twice has been served a cached
  // answer rather than a second call.
  createzelnodekey: () => {
    nodeKeySerial += 1;
    return `5stubnodekey${String(nodeKeySerial).padStart(39, '0')}`;
  },

  getaddressbalance: () => ({ balance: 0, received: 0 }),
  getaddressutxos: () => [],
  getaddresstxids: () => (seededAddressTxids.length > 0 ? seededAddressTxids : []),
  getaddressdeltas: (params) => [...seededDeltasFor(params[0] || {}), ...blockAddressDeltas(params[0] || {})],

  listunspent: () => [],
  validateaddress: (params) => ({
    isvalid: true,
    address: params[0],
    ismine: false,
    iswatchonly: false,
    isscript: false,
  }),

  signmessage: (params) => `stub-signature-for-${params[1]}`,

  getconnectioncount: () => deterministicNodeList.length,
  getdifficulty: () => 1000,
  getmininginfo: () => ({ blocks: currentHeight, difficulty: 1000, networkhashps: 0 }),
  getblocksubsidy: () => ({ miner: 37.5, founders: 0 }),

  getspentinfo: () => null,
  gettxout: () => null,

  help: () => 'Flux daemon stub - all methods stubbed for E2E testing',
  stop: () => 'Flux daemon stopping (stub)',
};

const benchHandlers = {
  getbenchmarks: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    const tier = node ? node.tier.toLowerCase() : 'cumulus';
    const specs = {
      cumulus: { cores: 4, ram: 7.5, ssd: 240, hdd: 0, ddwrite: 200, eps: 500, ping: 5, download_speed: 200, upload_speed: 100 },
      nimbus: { cores: 8, ram: 31, ssd: 480, hdd: 0, ddwrite: 300, eps: 1000, ping: 3, download_speed: 500, upload_speed: 250 },
      stratus: { cores: 16, ram: 62, ssd: 960, hdd: 0, ddwrite: 400, eps: 2000, ping: 2, download_speed: 1000, upload_speed: 500 },
    };
    const s = specs[tier] || specs.cumulus;
    const unresolved = node && unresolvedNodes.has(node.ip.split(':')[0]);
    return {
      ipaddress: unresolved ? '' : (node ? (aliasedOwnAddress(sourceIp, node) ?? benchmarkAddressOf(node)) : '127.0.0.1'),
      cores: s.cores,
      ram: s.ram,
      ssd: s.ssd,
      hdd: s.hdd,
      ddwrite: s.ddwrite,
      totalstorage: s.ssd + s.hdd,
      disksinfo: [],
      eps: s.eps,
      ping: s.ping,
      download_speed: s.download_speed,
      upload_speed: s.upload_speed,
      bench_version: BENCH_VERSION,
      flux_version: FLUX_VERSION,
      architecture: 'amd64',
      // The ArcaneOS attestation residentialNodeDosService reads. A node absent
      // from the override map is attested.
      systemsecure: !nonArcaneNodes.has(node ? node.ip.split(':')[0] : ''),
      thunder: false,
      real_cores: s.cores,
      speed: 3000,
    };
  },

  getstatus: () => ({
    status: 'online',
    benchmarking: 'complete',
    flux: true,
  }),

  getpublicip: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    if (node && unresolvedNodes.has(node.ip.split(':')[0])) throw new Error('Ipaddress gathered is not valid: ');
    const own = aliasedOwnAddress(sourceIp, node);
    if (own) return own.split(':')[0];
    // fluxbench keeps the address getpublicip measures as its own: getbenchmarks
    // reports it from then on.
    const o = overrideFor(node);
    if (o && o.scope === 'publicip') o.scope = 'benchmark';
    return node ? publicIpAnswerFor(node) : '127.0.0.1';
  },

  getpublickey: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    return node ? node.pubkey : 'stub-pubkey';
  },

  getinfo: () => ({
    version: BENCH_VERSION,
    rpcport: BENCHD_PORT,
  }),

  decryptrsamessage: () => JSON.stringify({
    status: 'ok',
    message: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
  }),

  // As fluxbench answers on an Arcane node: the same ciphertext for the same
  // identity and message on every node, and none on a node marked not secure.
  encryptmessage: (params, sourceIp) => {
    const node = nodeBySourceIp(sourceIp);
    if (nonArcaneNodes.has(node ? node.ip.split(':')[0] : '')) throw new Error('System not Secure');
    const request = JSON.parse(params[0]);
    const message = crypto.createHmac('sha256', STUB_NODE_AUTH_KEY)
      .update(`${request.fluxID}|${request.appName}|${request.message}`)
      .digest('base64');
    return JSON.stringify({ message, status: 'ok' });
  },

  // v9 node-capability verdict — must be 'arcane' (and FLUX_ARCANE_NODE set on the
  // node) or resolveNodeCapability polls forever / latches legacy. Read as
  // response.data.nodetype, so this returns an object, not a JSON string.
  getnodetype: () => ({ nodetype: 'arcane' }),

  // v9 content/transport crypto. The node parses these (string or object); they
  // mirror decryptrsamessage's { status:'ok', <field> } string convention.
  bloblocator: (params) => JSON.stringify({ status: 'ok', locator: benchCrypto.locatorFor(JSON.parse(params[0])) }),
  contentkey: (params) => JSON.stringify({ status: 'ok', key: benchCrypto.contentKeyFor(JSON.parse(params[0])) }),
  signblobupload: (params) => JSON.stringify({ status: 'ok', signature: benchCrypto.signBlobUpload(JSON.parse(params[0])) }),
  blobuploadpublickey: () => JSON.stringify({ status: 'ok', publicKey: benchCrypto.blobUploadPubkeyB64 }),
  attest: (params) => {
    const { message, purpose } = JSON.parse(params[0]);
    // Purpose selects both the key and the domain the signer prepends, exactly
    // as the real backend does. No purpose is the legacy verbatim path.
    let signature;
    if (purpose === 'mesh') signature = benchCrypto.signMeshAttestation(message);
    else if (purpose === 'app') signature = benchCrypto.signAppAttestation(message);
    else signature = benchCrypto.signAttestation(message);
    return JSON.stringify({ status: 'ok', signature });
  },
  appencrypt: (params) => JSON.stringify({ status: 'ok', ...benchCrypto.appEncrypt(JSON.parse(params[0])) }),
  appdecrypt: (params) => JSON.stringify({ status: 'ok', ...benchCrypto.appDecrypt(JSON.parse(params[0])) }),
  transportpublickey: async (params) => {
    const q = new URLSearchParams(params[0]);
    const res = await benchCrypto.transportPublicKey({ appName: q.get('appName'), fluxID: q.get('fluxID') });
    return JSON.stringify({ status: 'ok', ...res });
  },
  transportdecap: async (params) => {
    const res = await benchCrypto.transportDecap(JSON.parse(params[0]));
    return JSON.stringify({ status: 'ok', ...res });
  },

  // Backend TLS. signcertificate takes the request as one JSON string (the POST
  // proxy convention); cacertificate takes a query string (the transportpublickey
  // convention). Both match what benchmarkService sends.
  signcertificate: async (params) => {
    const res = await benchCertificates.signCertificate(JSON.parse(params[0]));
    return JSON.stringify({ status: 'ok', ...res });
  },
  cacertificate: async (params) => {
    const q = new URLSearchParams(params[0]);
    const res = await benchCertificates.caCertificate({ appName: q.get('appName'), identity: q.get('identity') });
    return JSON.stringify({ status: 'ok', ...res });
  },

  help: () => 'Flux benchmark stub',
  stop: () => 'Flux benchmark stopping (stub)',
};

// One JSON-RPC request's response object.
/**
 * Answers one JSON-RPC request.
 * @param {object} handlers The server's method table.
 * @param {object} request The request object.
 * @param {string} sourceIp Who asked.
 * @param {number} port The port it was asked on.
 * @param {string} server Which server answered — 'fluxd' or 'benchd'. Both write to one
 *   journal and both answer getinfo, help and stop, so a journal entry that did not say
 *   which it was could not tell them apart.
 * @returns {Promise<{body: object}>}
 */
async function answerRpc(handlers, request, sourceIp, port, server) {
  const { method, params, id } = request ?? {};
  const cleanIp = sourceIp.replace('::ffff:', '');

  if (!method) {
    return { body: { result: null, error: { code: -32600, message: 'Missing method' }, id } };
  }

  requestJournal.push({
    method, server, sourceIp: cleanIp, port, timestamp: Date.now(),
  });
  if (requestJournal.length > MAX_JOURNAL_SIZE) requestJournal.shift();

  // fluxd loading its block index; fluxbenchd is a separate process and keeps answering.
  if (server === 'fluxd' && rpcFailures.has(cleanIp)) {
    return { body: { result: null, error: { code: -28, message: 'Loading block index...' }, id } };
  }

  const lowerMethod = method.toLowerCase();

  const failing = rpcMethodFailures.get(cleanIp);
  if (failing && failing.get(lowerMethod) > 0) {
    failing.set(lowerMethod, failing.get(lowerMethod) - 1);
    return { body: { result: null, error: { code: -1, message: `${lowerMethod} failed by the harness` }, id } };
  }

  const heldMethods = rpcHolds.get(cleanIp);
  const waiters = heldMethods && heldMethods.get(lowerMethod);
  if (waiters) {
    await new Promise((resolve) => { waiters.add(resolve); });
  }

  const handler = handlers[lowerMethod];

  if (!handler) {
    console.log(`Unhandled RPC method: ${method} from ${sourceIp}`);
    return { body: { result: null, error: { code: -32601, message: 'Method not found' }, id } };
  }

  try {
    const result = await (typeof handler === 'function' ? handler.call(handlers, params || [], sourceIp) : handler);
    return { body: { result, error: null, id } };
  } catch (e) {
    console.error(`RPC error for ${method} from ${sourceIp}:`, e.message);
    return { body: { result: null, error: { code: e.rpcCode ?? -1, message: e.message }, id } };
  }
}

// fluxd's HTTP status for a request sent alone: 200 for a result, 400 for an
// invalid request, 404 for an unknown method, 500 for any other error.
function fluxdStatus({ error }) {
  if (!error) return 200;
  if (error.code === -32600) return 400;
  if (error.code === -32601) return 404;
  return 500;
}

// Answered as fluxd answers. A batch is an array of requests, answered 200 by an
// array of their responses in order, each with its own error; an empty batch by
// an empty array. The bench port answers every request sent alone 200, except one
// without a method (400).
async function handleRpc(handlers, server, req, res, { statusFor } = {}) {
  if (!Array.isArray(req.body)) {
    const { body } = await answerRpc(handlers, req.body, req.ip, req.socket.localPort, server);
    const status = statusFor ? statusFor(body) : (body.error?.code === -32600 ? 400 : 200);
    return res.status(status).json(body);
  }
  const answers = await Promise.all(req.body.map((request) => answerRpc(handlers, request, req.ip, req.socket.localPort, server)));
  return res.json(answers.map(({ body }) => body));
}

// The `user:password` of an HTTP Basic Authorization header, or null.
function basicLogin(header) {
  const match = /^Basic (.+)$/.exec(header || '');
  return match ? Buffer.from(match[1], 'base64').toString('utf8') : null;
}

// fluxd refuses a login other than its cookie with 401 and an empty body.
async function refuseUnlessLoggedIn(req, res) {
  const ip = req.ip.replace('::ffff:', '');
  const login = fluxdLogins.get(ip);
  if (login === undefined || basicLogin(req.headers.authorization) === login) return false;
  const held = refusalHolds.get(ip);
  if (held) await new Promise((resolve) => { held.add(resolve); });
  res.status(401).set('WWW-Authenticate', 'Basic realm="jsonrpc"').end();
  return true;
}

// -- Fluxd RPC server: fluxd's default port and the port it publishes --
const fluxd = express();
fluxd.use(express.json());
fluxd.post('/', async (req, res) => {
  try {
    if (await refuseUnlessLoggedIn(req, res)) return;
    await handleRpc(rpcHandlers, 'fluxd', req, res, { statusFor: fluxdStatus });
  } catch (err) {
    console.error('fluxd rpc:', err);
  }
});
fluxd.listen(FLUXD_PORT, () => console.log(`Fluxd stub listening on port ${FLUXD_PORT}`));
fluxd.listen(FLUXD_PUBLISHED_PORT, () => console.log(`Fluxd stub listening on port ${FLUXD_PUBLISHED_PORT}`));

// -- Fluxbenchd RPC server --
const benchd = express();
benchd.use(express.json());
benchd.post('/', (req, res) => { handleRpc(benchHandlers, 'benchd', req, res).catch((err) => { console.error('benchd rpc:', err); }); });
benchd.listen(BENCHD_PORT, () => console.log(`Fluxbenchd stub listening on port ${BENCHD_PORT}`));

// Confirmations sent since the last block: real ip -> the address each carries.
const pendingConfirmations = new Map();
// Real ips of listed nodes whose pending confirmation another machine on the same
// collateral sent.
const confirmationsFromAliases = new Set();
// The fluxnode confirmations each built block carries, by height, and the block
// each node last confirmed in (real ip -> height).
const fluxnodeTxsByHeight = new Map();
const lastConfirmedHeights = new Map();
const FLUXNODE_TXS_KEPT = 1000;

// HOW OFTEN A NODE CONFIRMS. fluxd has a node confirm 500 to 640 blocks after
// its last confirmation (FLUXNODE_CONFIRM_UPDATE_MIN_HEIGHT_V3 and
// _EXPIRATION_HEIGHT_V4); a confirmation carrying a new address is sent at
// once. Here a node confirms every CONFIRMATION_INTERVAL_BLOCKS (default 1)
// after its last confirmation, at its own offset in the list, and a
// confirmation it sends is mined in the next block. A schedule set for one
// node through /confirmation-schedule replaces the fleet's interval for it.
const CONFIRMATION_INTERVAL_BLOCKS = Number(process.env.CONFIRMATION_INTERVAL_BLOCKS) || 1;
const STARTED_AT_HEIGHT = currentHeight;
// real ip -> interval, for a node given its own schedule
const confirmationIntervals = new Map();
// real ip -> the height its next confirmation is due at
const confirmationDue = new Map();

const realIpOf = (node) => node.ip.split(':')[0];
const intervalOf = (node) => confirmationIntervals.get(realIpOf(node)) ?? CONFIRMATION_INTERVAL_BLOCKS;
// The first height at or above `height` at the node's offset in the fleet's interval.
function scheduledFrom(node, height) {
  const offset = deterministicNodeList.indexOf(node) % CONFIRMATION_INTERVAL_BLOCKS;
  return height + ((((offset - height) % CONFIRMATION_INTERVAL_BLOCKS) + CONFIRMATION_INTERVAL_BLOCKS) % CONFIRMATION_INTERVAL_BLOCKS);
}

function confirmationTx(node, height, ip) {
  return {
    txid: `stubconfirm${height}${node.txhash}`,
    version: 5,
    type: 'Confirming a fluxnode',
    collateral: node.collateral,
    txhash: node.txhash,
    outidx: node.outidx,
    ip,
    update_type: 1,
    vin: [],
    vout: [],
  };
}

// The confirmations a block carries. A block from before this stub started
// carries the fleet schedule's, at each node's listed address, so an explorer
// that starts at the fleet's first block knows every node within one interval;
// at an interval of one block the first block mined confirms every node.
function fluxnodeTxsAt(height) {
  if (fluxnodeTxsByHeight.has(height)) return fluxnodeTxsByHeight.get(height);
  if (CONFIRMATION_INTERVAL_BLOCKS === 1 || height > STARTED_AT_HEIGHT) return [];
  return deterministicNodeList
    .filter((node) => scheduledFrom(node, height) === height)
    .map((node) => confirmationTx(node, height, node.ip));
}

// Mine the confirmations due in this block: every node that sent one since the
// last block, and every node whose interval has run. One carrying an address
// other than the node's own moves its list entry and status there, as a node's
// IP-change confirmation does on chain; one carrying the address it already
// has moves an entry an earlier one moved back.
function mineConfirmations() {
  // eslint-disable-next-line no-restricted-syntax
  for (const [realIp, address] of pendingConfirmations) {
    const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === realIp);
    const current = reportedAddresses.get(realIp);
    // Benchmark reporting another address than the one mined leaves it there:
    // the confirmation moves the list entry alone.
    const benchmarkElsewhere = current && current.scope !== 'all' && current.reported !== address;
    if (!node) {
      // not listed: nothing to move
    } else if (confirmationsFromAliases.has(realIp) && address !== node.ip) {
      // Another machine on the collateral confirmed from where it is: the chain lists
      // the collateral there, and the listed node's own machine still measures its
      // own address.
      const own = current && current.scope !== 'all' ? current.reported : node.ip;
      reportedAddresses.set(realIp, { reported: own, scope: 'benchmark', listed: address });
    } else if (address !== node.ip) {
      if (benchmarkElsewhere) reportedAddresses.set(realIp, { ...current, listed: address });
      else reportAddress(realIp, { reported: address, scope: 'all' });
    } else if (current?.scope === 'all' || current?.reported === node.ip) {
      reportedAddresses.delete(realIp);
      formerReportedAddresses.delete(realIp);
    } else if (current) {
      const { listed, ...benchmarkOnly } = current;
      reportedAddresses.set(realIp, benchmarkOnly);
    }
  }
  const confirming = deterministicNodeList.filter((node) => pendingConfirmations.has(realIpOf(node))
    || currentHeight >= (confirmationDue.get(realIpOf(node)) ?? scheduledFrom(node, currentHeight)));
  pendingConfirmations.clear();
  confirmationsFromAliases.clear();
  fluxnodeTxsByHeight.set(currentHeight, confirming.map((node) => {
    lastConfirmedHeights.set(realIpOf(node), currentHeight);
    confirmationDue.set(realIpOf(node), currentHeight + intervalOf(node));
    return confirmationTx(node, currentHeight, reportedAddressOf(node));
  }));
  fluxnodeTxsByHeight.delete(currentHeight - FLUXNODE_TXS_KEPT);
}

// A list entry as fluxd reports it, last_confirmed_height the block that last
// confirmed the node.
function withLastConfirmed(node) {
  const height = lastConfirmedHeights.get(node.ip.split(':')[0]);
  return height === undefined ? node : { ...node, last_confirmed_height: height };
}

// -- ZMQ publisher --
//
// One PUB socket carrying the four fluxd topics. A message is exactly three frames —
// topic, payload, sequence — with the sequence a little-endian uint32 counted per
// topic, held in memory, and therefore restarted from zero whenever the publisher is
// (which is a daemon restart, not message loss).
//
// fluxnodestatus is never published on its own initiative: it is one node's own state,
// and PUB is a broadcast to a fleet that shares this single daemon. A suite that wants
// it drives it through /zmq/publish.

const ZMQ_TOPICS = zmqEncoders.TOPICS;

let publisher = null;
let publisherBound = false;
// One socket per node, so a topic whose payload is about the RECEIVER can be addressed
// to it. The shared publisher above still carries the fleet-wide topics, and every
// fleet-wide send is fanned out to these too — a node dialling its own port must still
// see the whole chain, or it would be a node with a private and much quieter blockchain.
const nodePublishers = new Map();
// Own-status is addressed, so its per-topic sequence has to be counted per node:
// a shared counter would advance on a message a node never received and read to it as
// a gap, which is the one thing that makes a client throw its state away and resync.
const nodeSequence = new Map();
const nextSequence = new Map();
const lastSequence = new Map();
const silencedTopics = new Set();
// Sends are chained rather than fired concurrently: a delta that overtook the block it
// belongs to would be refused by the client for not chaining on.
let sendChain = Promise.resolve();
// Sequences are taken synchronously but the write is queued, so a stalled chain
// advances the counter while nothing reaches the wire. Counting completions
// separates "the stub never sent it" from "the subscriber ignored it".
const sendsCompleted = new Map();
const sendsFailed = new Map();

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function sequenceFrame(seq) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(seq, 0);
  return buf;
}

function isSilenced(topic) {
  return silencedTopics.has('all') || silencedTopics.has(topic);
}

function takeSequence(topic, explicit) {
  if (explicit !== undefined && explicit !== null) {
    // An explicit sequence also moves the counter, so the stream continues from what
    // the suite chose instead of jumping back on the next ordinary message.
    nextSequence.set(topic, explicit + 1);
    return explicit;
  }
  const seq = nextSequence.get(topic) ?? 0;
  nextSequence.set(topic, seq + 1);
  return seq;
}

/**
 * Sends one message. Returns synchronously — the write itself is queued behind any
 * earlier one, and PUB drops rather than blocks, so nothing here waits on a subscriber.
 * @param {string} topic Topic frame.
 * @param {Buffer} payload Payload frame.
 * @param {number} [explicitSeq] Sequence to stamp instead of the counter's next.
 * @returns {{sent: boolean, seq?: number, bytes?: number, reason?: string}} Outcome.
 */
function publish(topic, payload, explicitSeq, targetNode) {
  if (!publisherBound) return { sent: false, reason: 'publisher is not bound' };
  if (isSilenced(topic)) return { sent: false, reason: 'topic is silenced' };

  // Addressed to one node: its own socket, and its own sequence for this topic.
  if (targetNode !== undefined && targetNode !== null) {
    const num = Number(targetNode);
    const socket = nodePublishers.get(num);
    if (!socket) return { sent: false, reason: `no per-node publisher for node ${targetNode}` };
    const key = `${num}:${topic}`;
    const nodeSeq = explicitSeq ?? (nodeSequence.get(key) ?? 0);
    nodeSequence.set(key, nodeSeq + 1);
    const addressed = [Buffer.from(topic, 'utf8'), payload, sequenceFrame(nodeSeq)];
    sendChain = sendChain
      .then(() => socket.send(addressed))
      .then(() => {
        sendsCompleted.set(topic, (sendsCompleted.get(topic) ?? 0) + 1);
        console.log(`ZMQ sent ${topic} seq ${nodeSeq} to node ${num} (${payload.length}B)`);
      })
      .catch((e) => {
        sendsFailed.set(topic, (sendsFailed.get(topic) ?? 0) + 1);
        console.error(`ZMQ publish of ${topic} to node ${num} failed: ${e.message}`);
      });
    return { sent: true, seq: nodeSeq, bytes: payload.length, node: num };
  }

  const seq = takeSequence(topic, explicitSeq);
  lastSequence.set(topic, seq);

  const frames = [Buffer.from(topic, 'utf8'), payload, sequenceFrame(seq)];
  sendChain = sendChain
    .then(() => publisher.send(frames))
    // Same frames, same sequence, to every node socket: a node on its own port is
    // reading the same chain as the fleet, not a private one.
    .then(() => Promise.all([...nodePublishers.values()].map((socket) => socket.send(frames))))
    .then(() => {
      sendsCompleted.set(topic, (sendsCompleted.get(topic) ?? 0) + 1);
      console.log(`ZMQ sent ${topic} seq ${seq} (${payload.length}B)`);
    })
    .catch((e) => {
      sendsFailed.set(topic, (sendsFailed.get(topic) ?? 0) + 1);
      console.error(`ZMQ publish of ${topic} failed: ${e.message}`);
    });

  return { sent: true, seq, bytes: payload.length };
}

async function bindNodePublishers() {
  for (let num = 1; num <= NODE_COUNT; num += 1) {
    const port = ZMQ_NODE_PORT_BASE + num;
    const socket = new zmq.Publisher();
    try {
      // eslint-disable-next-line no-await-in-loop
      await socket.bind(`tcp://0.0.0.0:${port}`);
      nodePublishers.set(num, socket);
    } catch (e) {
      console.error(`ZMQ per-node publisher for node ${num} failed to bind on ${port}: ${e.message}`);
    }
  }
  if (nodePublishers.size) {
    console.log(`ZMQ per-node publishers bound for ${nodePublishers.size} node(s) from ${ZMQ_NODE_PORT_BASE + 1}`);
  }
}

async function bindPublisher() {
  publisher = new zmq.Publisher();
  // Rebinding straight after a close can find the port still held for a moment, and a
  // publisher that never comes back would read as a dead daemon for the rest of the run.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await publisher.bind(`tcp://0.0.0.0:${ZMQ_PORT}`);
      publisherBound = true;
      console.log(`ZMQ publisher bound on tcp://0.0.0.0:${ZMQ_PORT}`);
      return;
    } catch (e) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(100);
      if (attempt === 19) throw e;
    }
  }
}

/**
 * Closes and rebinds the socket, resetting every counter — a daemon restart as the
 * client sees one: a disconnect, then sequences beginning again at zero.
 * @returns {Promise<void>}
 */
async function restartPublisher() {
  publisherBound = false;
  await sendChain.catch(() => {});
  if (publisher) {
    publisher.close();
    publisher = null;
  }
  nextSequence.clear();
  lastSequence.clear();
  sendChain = Promise.resolve();
  await bindPublisher();
  await bindNodePublishers();
}

// -- What a block connect publishes --

// The node list as it stood at the last published block. A delta is the difference
// between this and the list now, so a change made between blocks is carried by the
// next connect — which is the only moment fluxd publishes one.
let lastPublishedNodes = [];

function outpointKey(node) {
  return `${node.txhash}:${Number(node.outidx)}`;
}

function hexOrEmpty(value, what, ip) {
  const hex = String(value ?? '');
  if (/^([0-9a-fA-F]{2})*$/.test(hex)) return hex;
  console.warn(`Node ${ip} has a non-hex ${what} (${hex}); publishing it empty`);
  return '';
}

// A node the wire cannot represent — anything without a real 32-byte collateral txid —
// is left out of the delta rather than failing the whole publish. It stays in the RPC
// list, so a client that notices resyncs from the snapshot.
function isDeltaRepresentable(node) {
  return isHash256(node.txhash) && Number.isInteger(Number(node.outidx));
}

function deltaRecord(node) {
  return {
    txhash: node.txhash,
    outidx: Number(node.outidx),
    collateralPubkey: hexOrEmpty(node.collateralPubkey ?? node.pubkey, 'collateral pubkey', node.ip),
    pubkey: hexOrEmpty(node.pubkey, 'pubkey', node.ip),
    confirmedHeight: Number(node.confirmed_height ?? 0),
    lastPaidHeight: Number(node.last_paid_height ?? 0),
    tier: node.tier ?? 'CUMULUS',
    status: node.status ?? 'CONFIRMED',
    ip: node.ip ?? '',
  };
}

// Only the fields a delta carries: comparing the whole record would report a node as
// updated for a change the wire cannot express.
function comparableFields(node) {
  return JSON.stringify([node.ip, node.tier, node.confirmed_height, node.last_paid_height, node.pubkey]);
}

function snapshotForDiff(list) {
  return list.filter(isDeltaRepresentable).map((node) => ({ node: { ...node }, fields: comparableFields(node) }));
}

function diffNodeLists(before, after) {
  const beforeByKey = new Map(before.map((entry) => [outpointKey(entry.node), entry]));
  const afterByKey = new Map(after.map((entry) => [outpointKey(entry.node), entry]));

  const added = [];
  const updated = [];
  afterByKey.forEach((entry, key) => {
    const previous = beforeByKey.get(key);
    if (!previous) added.push(deltaRecord(entry.node));
    else if (previous.fields !== entry.fields) updated.push(deltaRecord(entry.node));
  });

  const removed = [];
  beforeByKey.forEach((entry, key) => {
    if (!afterByKey.has(key)) removed.push({ txhash: entry.node.txhash, outidx: Number(entry.node.outidx) });
  });

  return { added, removed, updated };
}

/**
 * Publishes what fluxd publishes when a block is connected: the new tip, then the
 * node-list transition it carries.
 *
 * The delta goes out on every connect, empty or not. It is what moves the client's
 * anchor forward with the chain — a delta published only when the list changed would
 * start from a block the client is no longer sitting on and be refused.
 *
 * @param {{from?: {height: number, hash: string}, isReorg?: boolean}} options `from` is
 *   the tip being left, defaulting to the block before this one.
 * @returns {void}
 */
function publishBlockConnect({ from = null, isReorg = false } = {}) {
  stampTip();
  const to = currentTip();
  const previous = from ?? { height: Math.max(0, currentHeight - 1), hash: blockHash(currentHeight - 1) };

  publish('hashblockheight', zmqEncoders.encode('hashblockheight', to));

  // The list as the chain holds it: a confirmed move changes the entry's address.
  const before = lastPublishedNodes;
  const after = snapshotForDiff(publishReported(deterministicNodeList));
  lastPublishedNodes = after;

  publish('fluxnodelistdelta', zmqEncoders.encode('fluxnodelistdelta', {
    fromHeight: previous.height,
    toHeight: to.height,
    fromHash: previous.hash,
    toHash: to.hash,
    isReorg,
    ...diffNodeLists(before, after),
  }));
}

/**
 * Connects a block carrying a node-list change.
 *
 * The list only ever changes in a block — that is where fluxd applies it — so a control
 * call that mutates it mints one rather than leaving the change unannounced. Callers
 * that are already connecting a block do not use this.
 *
 * A call that changes nothing — removing an address that is not in the list, setting the
 * tier a node already has — connects nothing either, so a suite holding the chain still
 * keeps it still.
 *
 * @param {() => void} mutate Applies the change to deterministicNodeList.
 * @returns {number} The height the change was connected at, or the unchanged tip.
 */
function connectListChange(mutate) {
  mutate();

  const diff = diffNodeLists(lastPublishedNodes, snapshotForDiff(publishReported(deterministicNodeList)));
  if (!diff.added.length && !diff.removed.length && !diff.updated.length) return currentHeight;

  currentHeight += 1;
  publishBlockConnect();
  return currentHeight;
}

// -- Block ticker --
const BLOCK_INTERVAL_MS = Number(process.env.BLOCK_INTERVAL_MS) || 5000;
const TICKER_AUTOSTART = process.env.TICKER_AUTOSTART !== 'false';
// { appHash, valueSat } of each app payment the next block carries
const pendingAppTxQueue = [];
let tickerHandle = null;

function tickBlock() {
  currentHeight += 1;
  stampTip();
  mineConfirmations();
  const txs = [];
  while (pendingAppTxQueue.length > 0) {
    const { appHash, valueSat } = pendingAppTxQueue.shift();
    txs.push(buildAppRegistrationTx(appHash, currentHeight, valueSat));
  }
  if (txs.length > 0) {
    pendingBlocks.push({
      hash: hashAt(currentHeight),
      confirmations: 1,
      size: 1000,
      height: currentHeight,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: txs,
      time: blockTime(currentHeight),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: hashAt(currentHeight - 1),
    });
    console.log(`Block ${currentHeight}: ${txs.length} app tx(s)`);
  }
  publishBlockConnect();
}

function startTicker() {
  if (tickerHandle) return false;
  tickerHandle = setInterval(tickBlock, BLOCK_INTERVAL_MS);
  console.log(`Block ticker started (${BLOCK_INTERVAL_MS}ms interval)`);
  return true;
}

function stopTicker() {
  if (!tickerHandle) return false;
  clearInterval(tickerHandle);
  tickerHandle = null;
  console.log('Block ticker stopped');
  return true;
}

if (TICKER_AUTOSTART) {
  startTicker();
} else {
  console.log('Block ticker paused (TICKER_AUTOSTART=false). POST /ticker/start to begin.');
}

// The list the first delta will be measured against, so a node that boots into a
// quiet chain is not told everything it already has was just added.
lastPublishedNodes = snapshotForDiff(deterministicNodeList);

// A publisher that cannot bind is fatal: the nodes' config says this daemon publishes,
// so they would wait on a socket that never opens rather than fall back to polling.
bindNodePublishers().catch((e) => {
  console.error(`ZMQ per-node publishers failed to bind: ${e.message}`);
});
bindPublisher().catch((e) => {
  console.error(`ZMQ publisher failed to bind on ${ZMQ_PORT}: ${e.message}`);
  process.exit(1);
});

// -- Test harness control API --
const control = express();
control.use(express.json());

control.get('/state', (req, res) => {
  res.json({
    currentHeight,
    bestBlockHash: blockHash(currentHeight),
    // the tip's time, seconds
    tipTime: blockTime(currentHeight),
    nodeCount: deterministicNodeList.length,
    pendingBlocks: pendingBlocks.length,
    pendingAppTxQueue: pendingAppTxQueue.length,
    blockIntervalMs: BLOCK_INTERVAL_MS,
    tickerRunning: tickerHandle !== null,
    statusOverrides: nodeStatusOverrides.size,
    rpcFailures: rpcFailures.size,
    nonArcaneNodes: [...nonArcaneNodes.keys()],
    forks: abandonedTips.length,
  });
});

control.post('/ticker/start', (req, res) => {
  const started = startTicker();
  res.json({ tickerRunning: true, started });
});

control.post('/ticker/stop', (req, res) => {
  const stopped = stopTicker();
  res.json({ tickerRunning: false, stopped });
});

// What an app payment pays when its queue entry names no amount.
const APP_PAYMENT_SAT = 200000000;

function buildAppRegistrationTx(appHash, height, valueSat = APP_PAYMENT_SAT) {
  const opReturnHex = Buffer.from(appHash, 'utf-8').toString('hex');
  return {
    txid: `apptx-${appHash.substring(0, 16)}-${height}`,
    version: 1,
    vin: [{ txid: 'prev-tx-stub', vout: 0, address: 'stub-sender-address' }],
    vout: [
      {
        valueSat,
        scriptPubKey: {
          addresses: ['t3NryfAQLGeFs9jEoeqsxmBN2QLRaRKFLUX'],
          asm: '',
        },
      },
      {
        valueSat: 0,
        scriptPubKey: {
          addresses: [],
          asm: `OP_RETURN ${opReturnHex}`,
        },
      },
    ],
  };
}

control.post('/advance-block', (req, res) => {
  const { block, appHash } = req.body;
  currentHeight += 1;
  // a block a test brings carries its own time
  if (block && Number.isSafeInteger(block.time)) blockTimes.set(currentHeight, block.time);
  stampTip();
  mineConfirmations();
  const txs = [];
  if (appHash) {
    txs.push(buildAppRegistrationTx(appHash, currentHeight));
  }
  while (pendingAppTxQueue.length > 0) {
    const { appHash: queued, valueSat } = pendingAppTxQueue.shift();
    txs.push(buildAppRegistrationTx(queued, currentHeight, valueSat));
  }
  if (block) {
    block.height = block.height || currentHeight;
    block.hash = block.hash || hashAt(currentHeight);
    block.previousblockhash = block.previousblockhash || hashAt(block.height - 1);
    block.time = blockTime(currentHeight);
    block.tx = [...(block.tx || []), ...txs];
    pendingBlocks.push(block);
  } else if (txs.length > 0) {
    pendingBlocks.push({
      hash: hashAt(currentHeight),
      confirmations: 1,
      size: 1000,
      height: currentHeight,
      version: 4,
      merkleroot: '0000000000000000000000000000000000000000000000000000000000000000',
      tx: txs,
      time: blockTime(currentHeight),
      nonce: 0,
      difficulty: 1000,
      previousblockhash: hashAt(currentHeight - 1),
    });
    console.log(`Block ${currentHeight}: ${txs.length} app tx(s) (manual advance)`);
  }
  publishBlockConnect();
  res.json({ currentHeight, bestBlockHash: blockHash(currentHeight) });
});

control.post('/set-height', (req, res) => {
  const from = currentTip();
  currentHeight = req.body.height;
  // A jump, not a reorg: the hashes below the new tip are the ones they always were.
  // A suite that wants a fork to exist uses /reorg.
  publishBlockConnect({ from });
  res.json({ currentHeight, bestBlockHash: blockHash(currentHeight) });
});

// A node's container moved from one address to another: { from, to }, bare
// addresses. Its requests from `to` are the node's from then on; what the stub
// answers about it stays with /node-address.
control.post('/node-moved', (req, res) => {
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from and to are required' });
  const node = movedNodes.get(from) ?? from;
  movedNodes.delete(from);
  movedNodes.set(to, node);
  return res.json({ node, at: to });
});

// Machines that run on another node's collateral, replacing any set before:
// { aliases: { '<real ip>': '<real ip of the listed node it runs as>' } }.
control.post('/collateral-aliases', (req, res) => {
  collateralAliases.clear();
  Object.entries((req.body || {}).aliases || {}).forEach(([ip, as]) => collateralAliases.set(String(ip).split(':')[0], String(as).split(':')[0]));
  res.json({ aliases: Object.fromEntries(collateralAliases) });
});

control.post('/set-node-list', (req, res) => {
  // Update the restore/reset baseline too, so /node-list/restore and /reset stay
  // consistent with the per-run addresses the harness assigns (not the fixture's).
  // This is the run's starting list rather than a transition, so it publishes nothing
  // and connects no block — it re-bases what the next delta is measured against.
  deterministicNodeList = req.body.nodes;
  originalNodeList = [...req.body.nodes];
  lastPublishedNodes = snapshotForDiff(publishReported(deterministicNodeList));
  res.json({ nodeCount: deterministicNodeList.length });
});

// Move where a node is said to be. `:ip` is where it really is - the address its
// requests arrive from, which never changes - and `reported` is the address that
// then answers for it. Sending no `reported` puts it back to the truth.
//
// `scope: 'all'` (default) moves every chain-facing answer together: benchmark's
// reply about the node itself, getpublicip, its status, and its list entry. That is
// an address change already settled everywhere.
//
// `scope: 'benchmark'` moves benchmark's public-IP probe and its reply about the
// node itself, and leaves its status and list entry where they were: a node that
// has noticed the move, before the chain has caught up.
//
// `scope: 'publicip'` moves only benchmark's public-IP probe. Everything else still
// says the node is where it was. That is the state a node is in the moment its
// address moves and before the chain has caught up. As fluxbench does, the first
// getpublicip answer moves benchmark's reply about the node itself too: the scope
// becomes `benchmark`.
// `scope: 'list'` moves only the list entry: the chain lists the node's collateral at
// another address, as a second machine's confirmation there does, while the node,
// its status and benchmark still say it is where it was.
// Hide a node from its PEERS' view of the network, or put it back. The node keeps
// seeing itself, which is what lets it still run the availability check that then
// comes back "unreachable" - deterministically, because a peer answers from its
// list rather than from a probe.
control.post('/node-visibility/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });
  const hidden = (req.body || {}).hidden !== false;
  if (hidden) hiddenFromPeers.add(key);
  else hiddenFromPeers.delete(key);
  return res.json({ node: key, hiddenFromPeers: hidden });
});

control.post('/benchmark-unresolved/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const unresolved = (req.body || {}).unresolved !== false;
  if (unresolved) unresolvedNodes.add(key);
  else unresolvedNodes.delete(key);
  return res.json({ node: key, unresolved });
});

control.post('/node-address/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });

  const { reported, scope = 'all' } = req.body || {};
  if (!reported) {
    // Benchmark is back at once; a move the chain made is undone the way it
    // was made, by a confirmation the next block mines.
    const listed = listedAddressFor(key);
    if (listed) {
      reportAddress(key, { reported: node.ip, scope: 'benchmark', listed });
      pendingConfirmations.set(key, node.ip);
    } else {
      reportedAddresses.delete(key);
      formerReportedAddresses.delete(key);
    }
    return res.json({ node: key, reported: node.ip, scope: null });
  }
  if (!['all', 'benchmark', 'publicip', 'list'].includes(scope)) {
    return res.status(400).json({ error: `scope must be 'all', 'benchmark', 'publicip' or 'list', got '${scope}'` });
  }

  // A bare address keeps the node's own port. The api port is what its peers reach
  // it on, and moving that is a different change from moving the address.
  const value = String(reported);
  const realPort = node.ip.split(':')[1];
  const full = value.includes(':') || !realPort ? value : `${value}:${realPort}`;
  // Under `all` the node notices at once, as benchmark does, and the chain moves
  // its list entry when the next block mines the confirmation it sends there.
  // What benchmark reports never moves the list entry: the address the chain
  // lists the node at stays until a block mines a confirmation elsewhere.
  const listed = listedAddressFor(key);
  const keepListed = listed ? { listed } : {};
  if (scope === 'all') {
    if (reportedAddresses.get(key)?.scope !== 'all') reportAddress(key, { reported: full, scope: 'benchmark', ...keepListed });
    pendingConfirmations.set(key, full);
  } else {
    reportAddress(key, { reported: full, scope, ...keepListed });
  }
  return res.json({ node: key, reported: full, scope });
});

// valueSat is what the tx pays. A pricing test names it to sit either side of a
// fee; everything else omits it and gets the default.
control.post('/queue-app-tx', (req, res) => {
  const { appHash, valueSat = APP_PAYMENT_SAT } = req.body;
  if (!appHash) return res.status(400).json({ error: 'appHash required' });
  if (!Number.isSafeInteger(valueSat) || valueSat <= 0) return res.status(400).json({ error: 'valueSat must be a positive integer' });
  pendingAppTxQueue.push({ appHash, valueSat });
  return res.json({ queued: true, queueLength: pendingAppTxQueue.length, nextBlockHeight: currentHeight + 1 });
});

control.post('/add-block-fixture', (req, res) => {
  pendingBlocks.push(req.body.block);
  res.json({ pendingBlocks: pendingBlocks.length });
});

// Replaces the active chain from fromHeight to the tip with a branch of the same
// length: new hashes, and none of the replaced blocks' transactions. The replaced
// blocks' headers stay answerable, as fluxd's do for a stale branch.
control.post('/mempool', (req, res) => {
  mempool = Array.isArray(req.body?.txids) ? req.body.txids : [];
  res.json({ mempool });
});

control.post('/fork', (req, res) => {
  const fromHeight = Number(req.body?.fromHeight);
  if (!Number.isInteger(fromHeight) || fromHeight < 1 || fromHeight > currentHeight) {
    return res.status(400).json({ error: `fromHeight must be a height from 1 to the tip ${currentHeight}` });
  }
  if (currentHeight - fromHeight + 1 >= MAX_REORG_BLOCKS) {
    return res.status(400).json({ error: `fluxd refuses a reorganisation of ${MAX_REORG_BLOCKS} blocks or more` });
  }
  const replaced = [];
  for (let height = fromHeight; height <= currentHeight; height += 1) {
    const pending = pendingBlocks.find((b) => b.height === height);
    replaced.push({ height, hash: hashAt(height), previousblockhash: pending?.previousblockhash ?? hashAt(height - 1) });
  }
  forkCount += 1;
  replaced.forEach(({ height, hash, previousblockhash }) => {
    staleHeaders.set(hash, { height, previousblockhash });
  });
  // A new era from fromHeight: every hash from there on differs from the branch replaced.
  while (chainEras.length > 1 && chainEras[chainEras.length - 1].firstHeight >= fromHeight) chainEras.pop();
  nextForkSalt += 1;
  chainEras.push({ firstHeight: fromHeight, salt: nextForkSalt });
  pendingBlocks = pendingBlocks.filter((b) => b.height < fromHeight);
  console.log(`Fork ${forkCount}: blocks ${fromHeight}..${currentHeight} replaced`);
  return res.json({ fromHeight, tip: currentHeight, replaced: replaced.map((b) => b.hash) });
});

control.delete('/pending-blocks', (req, res) => {
  pendingBlocks = [];
  res.json({ cleared: true });
});

// -- Per-node status overrides --
//
// THE LITERAL ROUTES COME FIRST, and the parameterised ones refuse the word.
// Express matches in registration order, so with '/:ip' first a DELETE of
// '/node-status/all' reached it with ip='all' and deleted the key 'all' - a
// no-op that answered { cleared: true }. Nothing failed, nothing logged, and
// four suites had been calling a clear that never cleared anything. The guard
// below is the half that makes a future reordering LOUD instead of silent.

control.post('/node-status/all', (req, res) => {
  const { status } = req.body;
  if (!status) return res.status(400).json({ error: 'status required' });
  for (const node of deterministicNodeList) {
    nodeStatusOverrides.set(node.ip.split(':')[0], { status });
  }
  res.json({ status, count: deterministicNodeList.length });
});

control.delete('/node-status/all', (req, res) => {
  nodeStatusOverrides.clear();
  res.json({ cleared: true });
});

control.post('/node-status/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /node-status/all must be registered first' });
  const { status } = req.body;
  if (!status) return res.status(400).json({ error: 'status required' });
  nodeStatusOverrides.set(req.params.ip, { status });
  return res.json({ ip: req.params.ip, status });
});

control.delete('/node-status/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /node-status/all must be registered first' });
  nodeStatusOverrides.delete(req.params.ip);
  return res.json({ ip: req.params.ip, cleared: true });
});

control.get('/node-status', (req, res) => {
  res.json(Object.fromEntries(nodeStatusOverrides));
});

// -- Deterministic list manipulation --
//
// Each of these connects a block: the list only ever changes in one, and that block is
// what carries the delta to the nodes.

control.post('/node-list/remove/:ip', (req, res) => {
  const { ip } = req.params;
  const before = deterministicNodeList.length;
  const height = connectListChange(() => {
    deterministicNodeList = deterministicNodeList.filter((n) => n.ip.split(':')[0] !== ip);
  });
  res.json({
    ip, removed: deterministicNodeList.length < before, nodeCount: deterministicNodeList.length, currentHeight: height,
  });
});

control.post('/node-list/restore/:ip', (req, res) => {
  const { ip } = req.params;
  const original = originalNodeList.find((n) => n.ip.split(':')[0] === ip);
  if (!original) return res.status(404).json({ error: `${ip} not in original list` });
  const exists = deterministicNodeList.some((n) => n.ip.split(':')[0] === ip);
  const height = connectListChange(() => {
    if (!exists) deterministicNodeList.push(original);
  });
  return res.json({
    ip, restored: !exists, nodeCount: deterministicNodeList.length, currentHeight: height,
  });
});

control.post('/node-list/replace', (req, res) => {
  const height = connectListChange(() => {
    deterministicNodeList = req.body.nodes;
  });
  res.json({ nodeCount: deterministicNodeList.length, currentHeight: height });
});

control.post('/node-list/reset', (req, res) => {
  const height = connectListChange(() => {
    deterministicNodeList = [...originalNodeList];
  });
  res.json({ nodeCount: deterministicNodeList.length, currentHeight: height });
});

// -- Per-node tier control --

control.post('/node-tier/:ip', (req, res) => {
  const { ip } = req.params;
  const { tier } = req.body;
  if (!tier || !['CUMULUS', 'NIMBUS', 'STRATUS'].includes(tier)) {
    return res.status(400).json({ error: 'tier must be CUMULUS, NIMBUS, or STRATUS' });
  }
  const node = deterministicNodeList.find((n) => n.ip.split(':')[0] === ip);
  if (!node) return res.status(404).json({ error: `node ${ip} not found` });
  const height = connectListChange(() => { node.tier = tier; });
  const amounts = { CUMULUS: 1000, NIMBUS: 12500, STRATUS: 40000 };
  return res.json({
    ip, tier, collateral: amounts[tier], currentHeight: height,
  });
});

// -- ArcaneOS attestation control --

control.post('/system-secure/:ip', (req, res) => {
  const { secure } = req.body;
  if (typeof secure !== 'boolean') {
    return res.status(400).json({ error: 'secure must be a boolean' });
  }
  if (secure) nonArcaneNodes.delete(req.params.ip);
  else nonArcaneNodes.set(req.params.ip, false);
  return res.json({ ip: req.params.ip, systemsecure: secure });
});

control.delete('/system-secure', (req, res) => {
  nonArcaneNodes.clear();
  res.json({ cleared: true });
});

// -- RPC failure simulation --
//
// Literal before parameterised, and the guard, for the same reason as
// /node-status above: enableAllRpcFailure and disableAllRpcFailure were both
// reaching '/rpc-fail/:ip' with ip='all' and answering success.

control.post('/rpc-fail/all', (req, res) => {
  for (const node of deterministicNodeList) {
    rpcFailures.set(node.ip.split(':')[0], true);
  }
  res.json({ rpcFailing: true, count: deterministicNodeList.length });
});

control.delete('/rpc-fail/all', (req, res) => {
  rpcFailures.clear();
  res.json({ rpcFailing: false, cleared: true });
});

control.post('/rpc-fail/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-fail/all must be registered first' });
  rpcFailures.set(req.params.ip, true);
  return res.json({ ip: req.params.ip, rpcFailing: true });
});

control.delete('/rpc-fail/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-fail/all must be registered first' });
  rpcFailures.delete(req.params.ip);
  return res.json({ ip: req.params.ip, rpcFailing: false });
});

function releaseHolds(ip) {
  const heldMethods = rpcHolds.get(ip);
  if (!heldMethods) return 0;
  let released = 0;
  for (const waiters of heldMethods.values()) {
    for (const resolve of waiters) {
      resolve();
      released += 1;
    }
    waiters.clear();
  }
  rpcHolds.delete(ip);
  return released;
}

control.delete('/rpc-hold/all', (req, res) => {
  let released = 0;
  for (const ip of [...rpcHolds.keys()]) released += releaseHolds(ip);
  res.json({ held: false, released });
});

// Fail `method` for one node `times` times, then answer it as usual.
control.post('/rpc-fail-method/:ip', (req, res) => {
  const { method, times = 1 } = req.body;
  if (!method) return res.status(400).json({ error: 'method is required' });
  if (!Number.isInteger(times) || times < 1) return res.status(400).json({ error: 'times must be a positive integer' });
  const lower = String(method).toLowerCase();
  if (!rpcMethodFailures.has(req.params.ip)) rpcMethodFailures.set(req.params.ip, new Map());
  rpcMethodFailures.get(req.params.ip).set(lower, times);
  return res.json({ ip: req.params.ip, method: lower, times });
});
control.delete('/rpc-fail-method/:ip', (req, res) => {
  rpcMethodFailures.delete(req.params.ip);
  res.json({ ip: req.params.ip, cleared: true });
});

control.post('/rpc-hold/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-hold/all must be registered first' });
  const { method } = req.body;
  if (!method) return res.status(400).json({ error: 'method is required' });
  const lower = String(method).toLowerCase();
  if (!rpcHolds.has(req.params.ip)) rpcHolds.set(req.params.ip, new Map());
  const heldMethods = rpcHolds.get(req.params.ip);
  if (!heldMethods.has(lower)) heldMethods.set(lower, new Set());
  return res.json({ ip: req.params.ip, method: lower, held: true });
});

control.delete('/rpc-hold/:ip', (req, res) => {
  if (req.params.ip === 'all') return res.status(500).json({ error: 'route order regressed: /rpc-hold/all must be registered first' });
  const released = releaseHolds(req.params.ip);
  return res.json({ ip: req.params.ip, held: false, released });
});

// -- Decided addresses --

// The address fluxd decides one node is at, as fluxd 9.2.0 reports it in
// getnetworkinfo's decided_address; `address: null` makes it a fluxd that decides
// none.
control.post('/decided-address/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  if (!deterministicNodeList.some((n) => n.ip.split(':')[0] === key)) return res.status(404).json({ error: `no node in the list at ${key}` });
  const { address } = req.body || {};
  if (address === null || address === undefined) {
    decidedAddresses.delete(key);
    return res.json({ node: key, decided: null });
  }
  const decided = { address: String(address).split(':')[0], peers: 8, changed: Math.floor(Date.now() / 1000) };
  decidedAddresses.set(key, decided);
  return res.json({ node: key, decided });
});

// -- Logins --

// The login fluxd accepts from one node: its cookie, `user:password`.
control.post('/fluxd-login/:ip', (req, res) => {
  const { login } = req.body;
  if (typeof login !== 'string' || !login.includes(':')) return res.status(400).json({ error: 'login must be user:password' });
  fluxdLogins.set(req.params.ip, login);
  return res.json({ ip: req.params.ip, login });
});

control.delete('/fluxd-login/:ip', (req, res) => {
  fluxdLogins.delete(req.params.ip);
  res.json({ ip: req.params.ip, login: null });
});

function releaseRefusals(ip) {
  const held = refusalHolds.get(ip);
  refusalHolds.delete(ip);
  if (!held) return 0;
  for (const resolve of held) resolve();
  return held.size;
}

// Refusals to one node are held unanswered until released, so the calls a fluxd
// restart refuses can be answered together.
control.post('/fluxd-refusals/hold/:ip', (req, res) => {
  if (!refusalHolds.has(req.params.ip)) refusalHolds.set(req.params.ip, new Set());
  res.json({ ip: req.params.ip, held: true });
});

control.get('/fluxd-refusals/hold/:ip', (req, res) => {
  res.json({ ip: req.params.ip, waiting: refusalHolds.get(req.params.ip)?.size ?? 0 });
});

control.delete('/fluxd-refusals/hold/:ip', (req, res) => {
  res.json({ ip: req.params.ip, released: releaseRefusals(req.params.ip) });
});

// -- Seeded RPC data --

control.post('/seed-address-deltas', (req, res) => {
  const { deltas } = req.body;
  if (!Array.isArray(deltas)) return res.status(400).json({ error: 'deltas must be an array' });
  seededAddressDeltas.push(...deltas);
  return res.json({ count: seededAddressDeltas.length });
});

control.post('/seed-address-txids', (req, res) => {
  const { txids } = req.body;
  if (!Array.isArray(txids)) return res.status(400).json({ error: 'txids must be an array' });
  seededAddressTxids.push(...txids);
  return res.json({ count: seededAddressTxids.length });
});

control.post('/seed-transactions', (req, res) => {
  const { transactions } = req.body;
  if (!Array.isArray(transactions)) return res.status(400).json({ error: 'transactions must be an array' });
  transactions.forEach((tx) => seededTransactions.set(tx.txid, tx));
  return res.json({ count: seededTransactions.size });
});

control.post('/seed-transaction', (req, res) => {
  const { txid, tx } = req.body;
  if (!txid || !tx) return res.status(400).json({ error: 'txid and tx required' });
  seededTransactions.set(txid, tx);
  return res.json({ txid, seeded: true, count: seededTransactions.size });
});

control.delete('/seed-data', (req, res) => {
  seededAddressDeltas.length = 0;
  seededAddressTxids.length = 0;
  seededTransactions.clear();
  res.json({ cleared: true });
});

// -- Reset all overrides --

// A node's own confirmation schedule: every `intervalBlocks` after its last
// confirmation, the next one due at `nextHeight` (default: one interval after
// its last). An empty body returns it to the fleet's interval.
control.post('/confirmation-schedule/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const node = deterministicNodeList.find((n) => realIpOf(n) === key);
  if (!node) return res.status(404).json({ error: `no node in the list at ${key}` });
  const { intervalBlocks, nextHeight } = req.body || {};
  if (intervalBlocks === undefined) {
    confirmationIntervals.delete(key);
    confirmationDue.delete(key);
    return res.json({ node: key, intervalBlocks: CONFIRMATION_INTERVAL_BLOCKS });
  }
  if (!Number.isInteger(intervalBlocks) || intervalBlocks < 1) {
    return res.status(400).json({ error: `intervalBlocks must be a positive integer, got ${intervalBlocks}` });
  }
  confirmationIntervals.set(key, intervalBlocks);
  const last = lastConfirmedHeights.get(key) ?? currentHeight;
  confirmationDue.set(key, nextHeight ?? last + intervalBlocks);
  return res.json({ node: key, intervalBlocks, nextHeight: confirmationDue.get(key) });
});

// Have a node's daemon hold `height` as its own, behind the chain's tip, or, with
// no height, follow the tip again. `:ip` is where the node really is.
control.post('/daemon-behind/:ip', (req, res) => {
  const key = String(req.params.ip).split(':')[0];
  const { height } = req.body || {};
  if (height === undefined || height === null) daemonsBehind.delete(key);
  else daemonsBehind.set(key, Number(height));
  res.json({ node: key, height: daemonsBehind.get(key) ?? null, tip: currentHeight });
});

control.post('/reset', (req, res) => {
  nodeStatusOverrides.clear();
  daemonsBehind.clear();
  reportedAddresses.clear();
  formerReportedAddresses.clear();
  pendingConfirmations.clear();
  confirmationsFromAliases.clear();
  confirmationIntervals.clear();
  confirmationDue.clear();
  hiddenFromPeers.clear();
  unresolvedNodes.clear();
  rpcFailures.clear();
  rpcMethodFailures.clear();
  // Answered, not dropped: a call left waiting on a hold outlives the reset and
  // hangs whatever made it.
  for (const ip of [...rpcHolds.keys()]) releaseHolds(ip);
  for (const ip of [...refusalHolds.keys()]) releaseRefusals(ip);
  decidedAddresses.clear();
  deterministicNodeList = [...originalNodeList];
  pendingBlocks = [];
  staleHeaders.clear();
  pendingAppTxQueue.length = 0;
  requestJournal.length = 0;
  seededAddressDeltas.length = 0;
  seededAddressTxids.length = 0;
  seededTransactions.clear();
  silencedTopics.clear();
  // Restoring the list is a list change like any other, so it arrives in a block.
  const height = connectListChange(() => {
    deterministicNodeList = [...originalNodeList];
  });
  res.json({ reset: true, nodeCount: deterministicNodeList.length, currentHeight: height });
});

// -- Request journal --

control.get('/journal', (req, res) => {
  const {
    method, sourceIp, server, limit = 100,
  } = req.query;
  let entries = requestJournal;
  if (method) entries = entries.filter((e) => e.method.toLowerCase() === method.toLowerCase());
  if (sourceIp) entries = entries.filter((e) => e.sourceIp === sourceIp);
  if (server) entries = entries.filter((e) => e.server === server);
  res.json({ total: entries.length, entries: entries.slice(-Number(limit)) });
});

control.delete('/journal', (req, res) => {
  requestJournal.length = 0;
  res.json({ cleared: true });
});

// -- Chain reorganisation --

// Rewinds to a fork point and rebuilds above it on a different chain, then tells both
// channels the same story: chainreorg names the old tip, the new tip and the fork, and
// every block RPC above the fork answers with the new chain's hashes from here on.
// The abandoned blocks' headers stay answerable, as fluxd keeps them.
//
// body: { forkHeight? | depth?, newHeight? }
//   forkHeight  the last block both chains share. Defaults to currentHeight - depth.
//   depth       how far back the fork is, when forkHeight is not given. Default 1.
//   newHeight   the new tip's height. Defaults to the old tip's, i.e. a same-height
//               reorg; a lower value is a backward reorg.
control.post('/reorg', (req, res) => {
  const { forkHeight, depth = 1, newHeight } = req.body || {};

  const oldTip = currentTip();
  const fork = Number.isInteger(forkHeight) ? forkHeight : oldTip.height - depth;

  if (!Number.isInteger(fork) || fork < 0 || fork >= oldTip.height) {
    return res.status(400).json({ error: `fork height must be between 0 and ${oldTip.height - 1}` });
  }
  if (oldTip.height - fork >= MAX_REORG_BLOCKS) {
    return res.status(400).json({ error: `fluxd refuses a reorganisation of ${MAX_REORG_BLOCKS} blocks or more` });
  }

  const tipHeight = Number.isInteger(newHeight) ? newHeight : oldTip.height;
  if (tipHeight <= fork) {
    return res.status(400).json({ error: `new tip height must be above the fork at ${fork}` });
  }

  // The fork block belongs to both chains, so its hash is read before the new era
  // exists — the era starts at the first block that differs.
  const forkPoint = { height: fork, hash: blockHash(fork) };
  for (let height = fork + 1; height <= oldTip.height; height += 1) {
    const pending = pendingBlocks.find((b) => b.height === height);
    staleHeaders.set(pending?.hash ?? hashAt(height), { height, previousblockhash: pending?.previousblockhash ?? hashAt(height - 1) });
  }

  // Everything above the fork belonged to the chain just abandoned, so those eras go
  // with it — otherwise a later, deeper reorg would leave a discarded chain's hashes
  // answering for heights the new one now owns.
  while (chainEras.length > 1 && chainEras[chainEras.length - 1].firstHeight > fork) chainEras.pop();
  // The same for blocks a test added: one above the fork was mined on the chain
  // being abandoned, and the new chain's block at that height carries none of it.
  pendingBlocks = pendingBlocks.filter((block) => Number(block.height) <= fork);
  // and its blocks' times: the new chain's blocks are stamped as they are made
  for (const height of [...blockTimes.keys()]) if (height > fork) blockTimes.delete(height);
  nextForkSalt += 1;
  chainEras.push({ firstHeight: fork + 1, salt: nextForkSalt });
  abandonedTips.unshift({ height: oldTip.height, hash: oldTip.hash, forkHeight: fork });

  currentHeight = tipHeight;
  const newTip = currentTip();

  publish('chainreorg', zmqEncoders.encode('chainreorg', { oldTip, newTip, fork: forkPoint }));
  // The new tip is connected like any other block, and its delta is flagged as a reorg
  // so the client re-anchors onto the chain that won instead of refusing it.
  publishBlockConnect({ from: oldTip, isReorg: true });

  console.log(`Reorg: ${oldTip.height}/${oldTip.hash.slice(-16)} -> ${newTip.height}/${newTip.hash.slice(-16)}, fork at ${fork}`);

  return res.json({ oldTip, newTip, fork: forkPoint });
});

// -- ZMQ publisher control --

function normaliseTopic(topic, { allowUnknown = false } = {}) {
  if (typeof topic !== 'string' || !topic) throw new Error('topic is required');
  if (!allowUnknown && !ZMQ_TOPICS.includes(topic)) {
    throw new Error(`unknown topic ${topic}, expected one of ${ZMQ_TOPICS.join(', ')}`);
  }
  return topic;
}

// The generic primitive: send one message, on any topic, with any payload.
//
// body: { topic, payload?, encoding?, fields?, seq? }
//   payload   a raw payload as a string, for a hand-crafted or deliberately malformed
//             frame. `encoding` is 'hex' (default) or 'base64'.
//   fields    the topic's fields, for the stub to encode. Mutually exclusive with
//             payload; the topic must be a known one.
//   seq       the sequence to stamp. Omit for the counter's next value; the counter
//             continues from whatever is given.
control.post('/zmq/publish', (req, res) => {
  const {
    topic, payload, encoding = 'hex', fields, seq, node,
  } = req.body || {};

  if ((payload === undefined) === (fields === undefined)) {
    return res.status(400).json({ error: 'exactly one of payload or fields is required' });
  }
  if (node !== undefined && !Number.isInteger(Number(node))) {
    return res.status(400).json({ error: 'node must be a node number' });
  }
  if (seq !== undefined && (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff)) {
    return res.status(400).json({ error: 'seq must be a uint32' });
  }

  let frame;
  try {
    normaliseTopic(topic, { allowUnknown: payload !== undefined });
    if (payload !== undefined) {
      if (typeof payload !== 'string') throw new Error('payload must be a hex or base64 string');
      if (!['hex', 'base64'].includes(encoding)) throw new Error("encoding must be 'hex' or 'base64'");
      frame = Buffer.from(payload, encoding);
    } else {
      frame = zmqEncoders.encode(topic, fields);
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const result = publish(topic, frame, seq, node);
  return res.json({ topic, ...result });
});

// Burns sequence numbers without sending anything — the gap a dropped message leaves.
control.post('/zmq/skip', (req, res) => {
  const { topic, count = 1 } = req.body || {};
  if (!Number.isInteger(count) || count < 1) {
    return res.status(400).json({ error: 'count must be a positive integer' });
  }
  try {
    normaliseTopic(topic, { allowUnknown: true });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const from = nextSequence.get(topic) ?? 0;
  nextSequence.set(topic, from + count);
  return res.json({ topic, skipped: count, nextSeq: from + count });
});

// Stops publishing without closing the socket: the client stays connected and simply
// hears nothing, which is what a wedged daemon looks like.
control.post('/zmq/silence', (req, res) => {
  const { topic = 'all' } = req.body || {};
  if (topic !== 'all') {
    try {
      normaliseTopic(topic);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  silencedTopics.add(topic);
  return res.json({ silenced: [...silencedTopics] });
});

control.delete('/zmq/silence', (req, res) => {
  const { topic } = req.query;
  if (topic) silencedTopics.delete(topic);
  else silencedTopics.clear();
  res.json({ silenced: [...silencedTopics] });
});

// A daemon restart: the socket drops and every counter starts again from zero. The
// client must read that as a restart, not as messages it missed.
control.post('/zmq/restart', async (req, res) => {
  try {
    await restartPublisher();
  } catch (e) {
    return res.status(500).json({ error: `rebind failed: ${e.message}` });
  }
  return res.json({ restarted: true, bound: publisherBound, endpoint: `tcp://0.0.0.0:${ZMQ_PORT}` });
});

control.get('/zmq/state', (req, res) => {
  const nextSeq = {};
  const lastSeq = {};
  const sent = {};
  const failed = {};
  const topics = [...new Set([...ZMQ_TOPICS, ...nextSequence.keys()])];
  topics.forEach((topic) => {
    nextSeq[topic] = nextSequence.get(topic) ?? 0;
    lastSeq[topic] = lastSequence.has(topic) ? lastSequence.get(topic) : null;
    sent[topic] = sendsCompleted.get(topic) ?? 0;
    failed[topic] = sendsFailed.get(topic) ?? 0;
  });
  res.json({
    bound: publisherBound,
    endpoint: `tcp://0.0.0.0:${ZMQ_PORT}`,
    topics,
    nextSeq,
    lastSeq,
    sent,
    failed,
    silenced: [...silencedTopics],
  });
});

control.listen(CONTROL_PORT, () => console.log(`Control API listening on port ${CONTROL_PORT}`));
