// fleet: 3
// Policy, suite 7: the grant lives on the chain, not in the node.
//
// A soft-fork message is in force SOFT_FORK_EFFECTIVE_DEPTH blocks after the
// block that carries it, and fluxd refuses a reorganisation of that many
// blocks or more: a grant in force is final, and a reorganisation can take a
// grant only before it is. One that replaces the grant's block takes it off
// every node (the rewind removes the policy rows above the fork), so the
// grant never comes into force, and a grant re-minted on the new branch does.
// What a node believes about policy is what the chain it follows says at the
// height it is at.
import {
  describe, it, before, } from 'mocha';
import {
  bootPolicyFleet, register, expectAccepted, expectRefused,
} from '../framework/policy-suite.js';
import { mintDefinition, policyProcessed } from '../framework/policy-chain.js';
import {
  advanceBlock, advanceBlocks, reorgChain, getState,
} from '../framework/daemon-control.js';
import { waitForBlockProcessed, waitForReorganised } from '../framework/wait.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('Policy: a grant a reorg takes off the chain before it is in force never comes into force', function () {
  let env;
  let grantHeight;

  before(async function () {
    this.timeout(600000);
    env = await bootPolicyFleet(this, { seedPolicyGrant: false });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('minted, the grant is not yet in force: mesh is refused', async function () {
    this.timeout(300000);
    ({ height: grantHeight } = await mintDefinition({ features: ['mesh'] }));
    await advanceBlocks(3);
    const { currentHeight } = await getState();
    await Promise.all(env.clients.map((c) => waitForBlockProcessed(c, (d) => d.height >= currentHeight, 120000)));
    expectRefused(await register(env.clients[0], { mesh: true }), 'mesh', 'before the grant is in force');
  });

  it('a reorg replaces the grant\'s block: past the height it would have been in force, every node refuses mesh', async function () {
    this.timeout(300000);
    const before = await getState();
    const beforeReorg = env.clients.map((c) => c.getLastEventId());
    // the new branch forks under the grant's block and reaches the same tip height;
    // the block at the grant's height on it carries no policy message
    await reorgChain({ forkHeight: grantHeight - 1, newHeight: before.currentHeight });
    // the next block is the first a node can see the new branch from
    await advanceBlock();
    await Promise.all(env.clients.map((c, i) => waitForReorganised(
      c, (d) => d.restoredTo === grantHeight - 1 && d.forkFound, 120000, { afterId: beforeReorg[i] },
    )));
    await policyProcessed(env.clients, grantHeight);
    // A reorg rewinds the chain state and takes the registry down with it; a
    // route refuses while it is inconsistent, which is not the policy's answer.
    await Promise.all(env.clients.map((c, i) => c.waitForEvent(
      'capability:changed',
      (d) => d.name === 'appRegistryConsistent' && d.to === 'up',
      120000,
      { afterId: beforeReorg[i] },
    )));
    for (const [i, client] of env.clients.entries()) {
      // eslint-disable-next-line no-await-in-loop
      expectRefused(await register(client, { mesh: true }), 'mesh', `node ${i} past the replaced grant's height`);
    }
  });

  it('re-minted on the new branch, the grant comes into force: mesh is accepted', async function () {
    this.timeout(300000);
    const { height } = await mintDefinition({ features: ['mesh'] });
    await policyProcessed(env.clients, height);
    expectAccepted(await register(env.clients[1], { mesh: true }), 'after the re-mint');
  });
});
