/**
 * Detached background embedding job, started by embed-job.ts. Runs at low
 * priority, outlives a one-shot caller, enforces a wall-clock time limit, and
 * releases its PID lockfile on exit.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { claimEmbedLock, embedLockPath, releaseEmbedLock } from './embed-job.js';
import { embedIndex, MAX_EMBED_MS } from './semantic.js';

try {
  setPriority(10);
} catch {
  // Not allowed here: the job still runs, only not as politely.
}

const dbPath = process.argv[2];
if (!dbPath) process.exit(1);

const parsedMax = process.argv[3] ? Number.parseInt(process.argv[3], 10) : NaN;
const maxMs = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : MAX_EMBED_MS;

function adoptOrClaimLock(): boolean {
  const lockPath = embedLockPath(dbPath);
  try {
    const pid = Number.parseInt(readFileSync(lockPath, 'utf8').split('\n')[0] ?? '', 10);
    if (pid === process.pid) return true;
    if (pid === process.ppid) {
      writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n`);
      return true;
    }
  } catch {
    /* missing or unreadable — fall through to claim */
  }
  return claimEmbedLock(dbPath, process.pid);
}

if (!adoptOrClaimLock()) process.exit(0);

const cleanup = () => releaseEmbedLock(dbPath, process.pid);
process.on('exit', cleanup);

// Hard wall-clock cap so a stalled model call cannot leave a detached job alive.
const hardTimeout = setTimeout(() => {
  cleanup();
  process.exit(0);
}, maxMs + Math.min(30_000, maxMs));
hardTimeout.unref();

embedIndex(dbPath, { maxMs }).then(
  () => {
    clearTimeout(hardTimeout);
    cleanup();
    process.exit(0);
  },
  (error) => {
    clearTimeout(hardTimeout);
    cleanup();
    process.stderr.write(String(error), () => process.exit(1));
  },
);
