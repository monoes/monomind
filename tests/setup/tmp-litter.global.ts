/**
 * Vitest globalSetup: report the temp entries the run left behind, opt-in via
 * MONOMIND_TEST_TMP_GUARD=report (print one line) or =strict (also fail the run
 * past TMP_LITTER_LIMIT). Off by default.
 *
 * In the threads pool the per-file leak guard (isolated-home.setup.ts) never
 * runs, so the run's shared temp root would be removed without counting. List
 * this file after isolated-home.global.ts: its setup then sees that root as
 * TMPDIR, and vitest runs teardowns in reverse order, so this one runs before
 * the root is removed. It only reads the directory; it deletes nothing.
 */
import { tmpdir } from 'node:os';
import { checkTmpLitter } from './tmp-leak-guard.js';

export default function setup(): () => void {
  const tmp = tmpdir();
  return () => {
    try {
      checkTmpLitter(tmp);
    } catch (e) {
      // Not rethrown: a throw here would skip isolated-home.global.ts's teardown.
      process.stderr.write(`${(e as Error).message}\n`);
      process.exitCode = 1;
    }
  };
}
