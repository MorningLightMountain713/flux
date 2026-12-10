import { describe, it } from 'mocha';
import { grantPlaneOverrides } from './grant-record.js';

// Whether this run is a suite's grant plane slot: run-parallel.sh runs a suite marked
// `// mastership: each` a second time with E2E_MASTERSHIP=grant (createTestEnv).
export const UNDER_GRANT_PLANE = process.env.E2E_MASTERSHIP === 'grant';

// A block about a mechanism only each node's own election runs - peer probes, FDM's
// named primary, silence verdicts - which the grant plane decides by its grant
// instead: pending in the grant plane slot.
export const describeOwnElection = UNDER_GRANT_PLANE ? describe.skip : describe;

// One such test among tests that share a fleet in order: a nested block would run
// after its parent's own tests.
export const itOwnElection = UNDER_GRANT_PLANE ? it.skip : it;

/**
 * How long an app's first primary may take to be seated: what the suite allows
 * each node's own election, and under the grant plane the referees' boot drain,
 * the lock delay and two pursuit passes besides - no grant is given while the
 * referees drain.
 * @param {number} ownElectionMs the suite's bound under each node's own election
 * @param {object} [plane]
 * @param {boolean} [plane.grantPlane] whether the grant plane governs the fleet; the slot's by default
 * @param {object} [plane.fluxapps] the fleet's grant plane settings
 * @returns {number} milliseconds
 */
export function firstSeatMs(ownElectionMs, { grantPlane = UNDER_GRANT_PLANE, fluxapps = grantPlaneOverrides() } = {}) {
  if (!grantPlane) return ownElectionMs;
  return ownElectionMs + fluxapps.quorumGrantDrainMs + fluxapps.quorumGrantLockDelayMs
    + 2 * fluxapps.quorumGrantPursuitIntervalMs;
}
