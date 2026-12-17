/**
 * Whether this process can apply a Seatbelt profile (#932). Inside another
 * Seatbelt sandbox (a sandboxed Claude Code session, the release gate)
 * `sandbox-exec` fails with `sandbox_apply: Operation not permitted`, so a test
 * that runs a command under the authority mask can only fail. Applies a
 * permissive profile to /usr/bin/true and warns on failure so the skip shows in
 * the run output. Real denials elsewhere are not skipped: only this probe failing.
 */
import { spawnSync } from 'node:child_process';

export function seatbeltNests(suite: string): boolean {
  if (process.platform !== 'darwin') return false;
  const r = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', '(version 1)(allow default)', '/usr/bin/true'],
    {
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  if (r.status === 0) return true;
  const why = r.error?.message ?? (r.stderr?.trim() || `exit ${r.status}`);
  console.warn(`${suite}: skipped, sandbox-exec cannot apply a profile here (${why}, #932)`);
  return false;
}
