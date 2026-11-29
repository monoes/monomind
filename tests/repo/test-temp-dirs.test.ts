/**
 * #909: tests make their temp directories under the OS temp dir. One made in the
 * working directory stays in the repository when a run is killed.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TEST_FILE = /(^tests\/|\/__tests__\/|^packages\/.+\/tests\/|\.test\.)[^\n]*\.[cm]?[jt]sx?$/;
/** `mkdtempSync(join(process.cwd(), '<prefix>'))`, or the same with a local
 *  `cwd`. A path that leaves the directory (`'..'`) is a deliberate choice. */
const IN_CWD =
  /mkdtemp(Sync)?\(\s*(path\.)?(join|resolve)\(\s*(process\.cwd\(\)|cwd),\s*['"`](?!\.\.['"`])/;
/** Files that first change into a temp directory of their own. */
const IN_TEMP_CWD = new Set(['packages/@monomind/cli/src/__tests__/detect-secrets.test.ts']);

describe('test temp directories', () => {
  it('are never created in the working directory', () => {
    const files = execFileSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 << 20,
    })
      .split('\0')
      .filter((f) => TEST_FILE.test(f));
    const offenders = files.filter((f) => {
      if (IN_TEMP_CWD.has(f)) return false;
      try {
        return IN_CWD.test(readFileSync(join(ROOT, f), 'utf8'));
      } catch {
        return false; // listed by git but absent from the working tree
      }
    });

    expect(files.length).toBeGreaterThan(100);
    expect(offenders).toEqual([]);
  });
});
