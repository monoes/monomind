/**
 * A scratch directory the runner input checks accept (#599): outside every
 * temporary root. That is normally the checkout's parent; a checkout that is
 * itself under /tmp or /var/tmp uses /dev/shm instead, which the checks do not
 * treat as a temporary root.
 */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

export function protectedTestDir(prefix: string): string {
  const roots = [tmpdir(), '/tmp', '/var/tmp', '/private/tmp'].map(real);
  const isTemp = (p: string) => roots.some((r) => p === r || p.startsWith(r + sep));
  for (const parent of [dirname(process.cwd()), '/dev/shm']) {
    if (isTemp(real(parent))) continue;
    try {
      return mkdtempSync(join(parent, prefix));
    } catch {
      // not writable here: try the next one
    }
  }
  throw new Error(
    'no writable directory outside the temporary roots: run the tests from a checkout outside /tmp and /var/tmp',
  );
}
