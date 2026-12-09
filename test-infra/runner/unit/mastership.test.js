// `npm run test:unit`.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { firstSeatMs } from '../framework/mastership.js';

const PLANE = {
  quorumGrantDrainMs: 90000, quorumGrantLockDelayMs: 15000, quorumGrantPursuitIntervalMs: 10000,
};

describe('the first primary seated', () => {
  it('is the suite\'s own bound under each node\'s own election', () => {
    assert.equal(firstSeatMs(60000, { grantPlane: false, fluxapps: PLANE }), 60000);
  });

  it('waits out the referees\' drain, the lock delay and two pursuit passes under the grant plane', () => {
    assert.equal(firstSeatMs(60000, { grantPlane: true, fluxapps: PLANE }), 60000 + 90000 + 15000 + 2 * 10000);
  });

  it('takes the fleet\'s grant plane settings by default', () => {
    assert.ok(firstSeatMs(0, { grantPlane: true }) >= 90000, 'no first seat inside the default drain');
  });
});
