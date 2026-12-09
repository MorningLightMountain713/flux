import { describe } from 'mocha';

// Whether this run is a suite's grant plane slot: run-parallel.sh runs a suite marked
// `// mastership: each` a second time with E2E_MASTERSHIP=grant (createTestEnv).
export const UNDER_GRANT_PLANE = process.env.E2E_MASTERSHIP === 'grant';

// A block about a mechanism only each node's own election runs - peer probes, FDM's
// named primary, silence verdicts - which the grant plane decides by its grant
// instead: pending in the grant plane slot.
export const describeOwnElection = UNDER_GRANT_PLANE ? describe.skip : describe;
