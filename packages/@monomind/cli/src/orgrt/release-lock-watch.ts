// packages/@monomind/cli/src/orgrt/release-lock-watch.ts
/**
 * The release lock across a host sleep. A contender is another process and
 * cannot know that the computer slept, so a quiet log alone never breaks a
 * lock: it watches for a new heartbeat during a grace it spends awake. The
 * owner beats on the lock directory while it holds the lock, and stops its run
 * if another run took the lock meanwhile. scripts/release-lock.mjs does the
 * same watching.
 */
import { existsSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { stayedQuiet } from './quiet-watch.js';
import {
  acquireReleaseLock,
  FORCED_MARKER,
  heldReleaseLock,
  RELEASED_MARKER,
} from './release-guard.js';
import { mtimeMs, readJson } from './release-lock-holder.js';

export const LOCK_BEAT_MS = 10_000;
/** Longer than two beats. */
export const LOCK_GRACE_MS = 25_000;
/** How many watches one claim makes: the lock may change hands during one. */
const WATCH_ROUNDS = 3;
/** acquireReleaseLock, taking over a quiet holder only after watching it. */
export async function claimReleaseLock(
  ...[repoRoot, orgName, run, opts]: Parameters<typeof acquireReleaseLock>
): Promise<ReturnType<typeof acquireReleaseLock>> {
  let result = acquireReleaseLock(repoRoot, orgName, run, opts);
  for (let round = 0; round < WATCH_ROUNDS && !result.ok && result.quiet; round++) {
    const watched = result.quiet;
    const { heartbeat, lockDir } = watched;
    const beats = () => `${mtimeMs(heartbeat)} ${mtimeMs(lockDir)}`;
    const quiet = await stayedQuiet(beats, LOCK_GRACE_MS);
    // Looked at again either way: freed or ended during the watch, it is taken.
    result = acquireReleaseLock(repoRoot, orgName, run, quiet ? { ...opts, watched } : opts);
    const same = result.quiet?.run === watched.run && result.quiet?.startedAt === watched.startedAt;
    if (!quiet && same) break; // the holder beat: it is there
  }
  return result;
}

/** Beats for the release lock this run holds; returns a stop function. */
export function startReleaseLockBeat(
  daemon: OrgDaemon,
  name: string,
  running: RunningOrg,
): (() => void) | undefined {
  const held = heldReleaseLock(daemon.root, name);
  if (!held || held.run !== running.run) return undefined;
  const beat = (): void => {
    // Dropped by this process (stop, failed start): nothing left to watch.
    if (heldReleaseLock(daemon.root, name)?.run !== held.run) {
      clearInterval(timer);
      return;
    }
    const holder = readJson<{ run?: string }>(join(held.lockDir, 'info.json'))?.run;
    const forced = existsSync(join(dirname(held.heartbeat), FORCED_MARKER));
    if (!forced) {
      // Released, or being taken over: the next beat sees who holds it.
      if (!holder) return;
      if (holder === held.run) {
        try {
          const now = new Date();
          utimesSync(held.lockDir, now, now);
        } catch {
          /* gone between the read and the touch */
        }
        return;
      }
      if (existsSync(join(dirname(held.heartbeat), RELEASED_MARKER))) return;
    }
    clearInterval(timer);
    const why = forced ? 'release --force removed' : `run ${holder} took over`;
    const msg = `stopping release org "${name}": ${why} its release lock`;
    console.error(`[orgrt] ${msg}`);
    running.bus.emit({ type: 'audit', reason: 'release-lock-lost', msg, data: { holder } });
    daemon
      .stopOrg(name, { closedBy: 'release-lock-lost' })
      .catch((err) =>
        console.error(
          `org ${name}: stop after losing the release lock failed:`,
          err instanceof Error ? err.message : err,
        ),
      );
  };
  const timer = setInterval(beat, LOCK_BEAT_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
