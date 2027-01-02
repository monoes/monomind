/**
 * A drop-in `mkdtempSync` for test files: the directories it makes are removed
 * when the file is done, so a test needs no cleanup of its own for them. Import
 * it instead of `mkdtempSync` from node:fs; the leak guard (isolated-home.setup.ts,
 * tests/setup/tmp-leak-guard.ts) counts whatever a file still leaves in TMPDIR after that.
 * monograph keeps its own copy of this file: its tsconfig cannot reach into another package.
 */
import { chmodSync, lstatSync, mkdtempSync as makeTempDir, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const made: string[] = [];
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 } as const;

function makeWritable(target: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(target);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) {
    // POSIX unlink needs only parent-directory write+exec permission; on Windows
    // a read-only attribute blocks unlink, but never chmod a hardlinked inode
    // whose other link may live outside the temp directory.
    if (process.platform === 'win32' && st.nlink === 1) {
      try {
        chmodSync(target, st.mode | 0o200);
      } catch {
        /* gone or not ours */
      }
    }
    return;
  }
  if (!st.isDirectory()) return;
  try {
    chmodSync(target, st.mode | 0o700);
    for (const name of readdirSync(target)) makeWritable(join(target, name));
  } catch {
    /* gone or not ours */
  }
}

export function cleanupTrackedDirs(): void {
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, REMOVE);
    } catch {
      makeWritable(dir);
      try {
        rmSync(dir, REMOVE);
      } catch {
        /* a directory still held by another process: teardown retries it */
      }
    }
  }
}

afterAll(() => {
  cleanupTrackedDirs();
});

export function mkdtempSync(prefix: string): string {
  const dir = makeTempDir(prefix);
  made.push(dir);
  return dir;
}
