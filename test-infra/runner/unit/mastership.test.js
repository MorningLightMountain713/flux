// `npm run test:unit`. The election a slot runs under is read once, at import, from
// E2E_MASTERSHIP, so each case imports the module under the variable it sets.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

async function load(mastership) {
  if (mastership) process.env.E2E_MASTERSHIP = mastership;
  else delete process.env.E2E_MASTERSHIP;
  return import(`../framework/mastership.js?slot=${mastership ?? 'own'}`);
}

const PLANE = {
  quorumGrantDrainMs: 90000, quorumGrantLockDelayMs: 15000, quorumGrantPursuitIntervalMs: 10000,
};

describe('the first primary seated', () => {
  it('is the suite\'s own bound under each node\'s own election', async () => {
    const { firstSeatMs } = await load(null);
    assert.equal(firstSeatMs(60000, PLANE), 60000);
  });

  it('waits out the referees\' drain, the lock delay and two pursuit passes under the grant plane', async () => {
    const { firstSeatMs } = await load('grant');
    assert.equal(firstSeatMs(60000, PLANE), 60000 + 90000 + 15000 + 2 * 10000);
  });

  it('takes the fleet\'s grant plane settings by default', async () => {
    const { firstSeatMs } = await load('grant');
    assert.ok(firstSeatMs(0) >= 90000, 'no first seat inside the default drain');
  });
});
