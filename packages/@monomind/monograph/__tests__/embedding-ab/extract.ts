/** The repository at the commit the accuracy gate pins, unpacked into a directory. */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AUDIT_COMMIT } from '../accuracy-gate/repo.js';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));

export function extract(root: string): void {
  const git = { cwd: PACKAGE, maxBuffer: 1 << 30 };
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], git).toString().trim();
  const archive = execFileSync('git', ['archive', AUDIT_COMMIT], { ...git, cwd: top });
  execFileSync('tar', ['-x', '-C', root], { input: archive });
}
