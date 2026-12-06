// fleet: 3
/*
 * A message whose first copy is forged still arrives: the node drops every copy
 * that comes while the forged one is verified, keeps their senders, and asks
 * them once it fails. The node that created the message keeps it, so it answers.
 *
 * The fleet is SUBJECT, CREATOR and a stub both dial. The checkpoint before
 * verification fixes the order: the stub's forged copy is held there while
 * CREATOR's genuine copy arrives, so that copy is dropped and only its sender
 * remains. The message is a team broadcast, whose content the test chooses, so
 * the forgery can come first. It names CREATOR's address under the stub's key,
 * so its copy fails verification.
 */
import {
  describe, it, before,
} from 'mocha';
import { expect } from 'chai';
import objectHash from 'object-hash';
import { createTestEnv } from '../framework/test-env.js';
import { bootAndPeer } from '../framework/reconciler-suite.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { getSubnetConfig } from '../framework/subnet-config.js';
import { nodeKey } from '../framework/keys.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 0;
const CREATOR = 1;
const STUB = 2;
const BEFORE_VERIFY = 'gossip:beforeVerify';

describe('a message whose first copy is forged arrives from a peer that holds it', function () {
  let env;
  let stub;
  dumpLogsOnFailure(() => env);

  const nodeIp = (index) => getSubnetConfig().nodeIp(index + 1);
  const running = (origin) => ({
    type: 'fluxapprunning',
    version: 2,
    apps: [{ name: `e2eforged${origin}${Date.now()}`, hash: 'a'.repeat(64), runningSince: new Date().toISOString() }],
    ip: nodeIp(origin),
    broadcastedAt: Date.now(),
    osUptime: 86400,
  });

  /**
   * The stub's forged copy reaches SUBJECT and is held at verification, the origin
   * creates the message, and SUBJECT keeps the origin as a sender. Released, the
   * forged copy fails.
   * @param {number} origin
   * @param {object} message
   * @returns {Promise<{hops: Array, verified: boolean}>} The path SUBJECT took it by.
   */
  async function forgedFirst(origin, message) {
    const subject = env.clients[SUBJECT];
    const key = objectHash(message);
    const from = subject.getLastEventId();
    await subject.holdCheckpoint(BEFORE_VERIFY, key);
    try {
      expect((await stub.forgeBroadcast(message)).sent).to.equal(2);
      await subject.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_VERIFY && d.key === key, 30000, { afterId: from });

      const answer = await env.clients[origin].broadcastMessage(message, env.clients[origin].zelidauth);
      expect(answer.data.status, `the broadcast from node ${origin}: ${JSON.stringify(answer.data)}`).to.equal('success');
      await waitFor(async () => (await subject.getDecisionCount('gossip:copyWhileVerifying', key, nodeIp(origin))) >= 1, {
        timeout: 30000, interval: 200, label: 'the subject kept the sender of the copy that arrived while the forged one was held',
      });
    } finally {
      await subject.releaseCheckpoint(BEFORE_VERIFY, key);
    }
    let path;
    await waitFor(async () => {
      const paths = await subject.getNetworkPaths(subject.zelidauth);
      path = paths.data.find((p) => p.hash === key);
      return Boolean(path);
    }, { timeout: 60000, interval: 500, label: 'the subject took the message, with its path, from a peer it asked' });
    return path;
  }

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      stubPeers: [STUB],
      stubPeeredWith: { [STUB]: [SUBJECT, CREATOR] },
      configOverrides: { fluxapps: { admissionLinkTarget: 0 } },
    });
    await bootAndPeer(env);
    stub = env.stubPeerClients.get(STUB);
    await waitFor(async () => (await stub.getStats()).connectionsOpen === 2, {
      timeout: 60000, interval: 1000, label: 'the subject and the creator dialled the stub',
    });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('fetches from the node that created the message, which keeps what it creates', async function () {
    this.timeout(180000);
    const path = await forgedFirst(CREATOR, running(CREATOR));

    expect(path.verified).to.equal(true);
    expect(path.hops).to.have.length(1);
    expect(path.hops[0].pubKey).to.equal(nodeKey(CREATOR + 1).pubkey);
  });
});
