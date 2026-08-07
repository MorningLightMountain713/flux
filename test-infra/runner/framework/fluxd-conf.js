/*
 * A node's flux.conf: the file its FluxOS reads fluxd's settings from at start
 * (FLUXD_CONFIG_PATH). It is rendered per node from the committed fixture and
 * bind-mounted over that path, and env.restartNode keeps it, so an edit is that
 * node's alone and takes effect at its next start.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execInContainer } from './container.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const confFixturesDir = join(__dirname, '..', '..', 'fixtures', 'conf');

// A node decides PER TOPIC whether to take the daemon's push stream or to poll for
// itself, and it decides it from these keys in fluxd's own config file
// (daemonSubscriptionService.isTopicAvailable). The topic set is therefore per node and
// per suite, which one committed fixture cannot express: the conf is rendered from the
// fixture at boot and bind-mounted over it, leaving FLUXD_CONFIG_PATH untouched.
//
// hashblock is not a topic anything subscribes to. It is the key that answers "does
// this daemon do zmq at all" for the node's own reporting, and it is written alongside
// the rest on a real node, so the default set carries it too.
export const ZMQ_CONF_TOPICS = ['hashblock', 'hashblockheight', 'chainreorg', 'fluxnodelistdelta', 'fluxnodestatus'];

// Every topic the stub can publish, and what a suite asks for to put a fleet on push.
// fluxnodestatus is deliberately absent: it carries ONE node's own deterministic-list
// state, and the harness runs a single daemon stub for the whole fleet, so publishing it
// would tell every node it is the same node. A suite that wants that path names it
// explicitly — in practice on a one-node fleet — and drives it with publishZmq.
export const ALL_ZMQ_TOPICS = ['hashblock', 'hashblockheight', 'chainreorg', 'fluxnodelistdelta'];

// What a fleet publishes unless a suite asks otherwise: nothing. Every suite written
// before the stub could publish was validated against the polling path, and turning the
// whole gate over to push as a side effect of adding a publisher would mean any failure
// could be the suite or could be the switch. Suites that exercise the subscriptions ask
// for ALL_ZMQ_TOPICS; the fleet default moves once the gate has run green with it.
export const DEFAULT_ZMQ_TOPICS = [];

/**
 * Writes one node's fluxd.conf: the committed fixture, with its zmqpub keys replaced by
 * the topic set asked for.
 * @param {string} num Node number, zero-padded ('01').
 * @param {Array<string>} topics Topics this node's daemon publishes; empty for a daemon
 *   that publishes nothing, which puts every consumer on its polling path.
 * @param {string} dir Directory to render into.
 * @returns {string} Path to the rendered file.
 */
export function renderFluxdConf(num, topics, dir) {
  const unknown = topics.filter((topic) => !ZMQ_CONF_TOPICS.includes(topic));
  if (unknown.length) {
    throw new Error(`Unknown zmq topic(s) ${unknown.join(', ')} — expected from ${ZMQ_CONF_TOPICS.join(', ')}`);
  }

  const fixture = readFileSync(join(confFixturesDir, `flux-${num}.conf`), 'utf-8');
  const base = fixture
    .split('\n')
    .filter((line) => !line.trim().startsWith('zmqpub'))
    .join('\n')
    .trimEnd();
  // The address is where the publisher binds, which is every interface of the daemon
  // stub's container. The address a node dials comes from its own config
  // (daemon.host + daemon.zmqport), not from here — this file only says which topics
  // exist.
  const published = topics.map((topic) => `zmqpub${topic}=tcp://0.0.0.0:16123`).join('\n');

  const rendered = join(dir, `flux-${num}.conf`);
  writeFileSync(rendered, `${base}\n${published}${published ? '\n' : ''}`);
  return rendered;
}

/**
 * Remove a key from a node's flux.conf, and check it is gone. The file is rewritten
 * in place: it is bind-mounted over its path, which a rename (sed -i) cannot replace.
 * @param {object} container The node's container.
 * @param {string} key A flux.conf key, such as `insightexplorer`.
 */
export async function removeFluxdConfKey(container, key) {
  if (!/^[a-z]+$/.test(key)) throw new Error(`removeFluxdConfKey: ${key} is not a flux.conf key`);
  const r = await execInContainer(container, `test -f "$FLUXD_CONFIG_PATH" && kept=$(grep -v '^${key}=' "$FLUXD_CONFIG_PATH"; true) && printf '%s\\n' "$kept" > "$FLUXD_CONFIG_PATH" && ! grep -q '^${key}=' "$FLUXD_CONFIG_PATH"`);
  if (r.exitCode !== 0) throw new Error(`removeFluxdConfKey: ${key} could not be removed from the node's flux.conf: ${r.output}`);
}
