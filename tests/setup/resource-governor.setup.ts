// Mirror packages/@monomind/cli/__tests__/setup/resource-governor.setup.ts for
// root-project org tests (tests/eval/org/**): they use a fake queryFn and spawn
// no SDK subprocesses, so gating lazy spawns on real host memory or unrelated
// host SDK processes makes role spawns non-deterministic.
import { configureResourceLimits } from '../../packages/@monomind/cli/src/shared/resource-governor.js';

configureResourceLimits({
  minFreeMemBytes: 0,
  maxSdkProcesses: Number.MAX_SAFE_INTEGER,
  spawnStaggerMs: 0,
});
