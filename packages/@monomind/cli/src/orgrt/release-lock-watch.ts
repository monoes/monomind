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
import { acquireReleaseLock, heldReleaseLock, RELEASED_MARKER } from './release-guard.js';
import { mtimeMs, type QuietHolder, readJson } from './release-lock-holder.js';

export const LOCK_BEAT_MS = 10_000;
/** Longer than two beats. */
export const LOCK_GRACE_MS = 25_000;
const STEP_MS = 1_000;
/** A step this much longer than asked means the watcher itself was suspended. */
const SLEPT_MS = 5_000;

/** True when no heartbeat came during a whole grace that this process was awake
 *  for. It counts steps, not clock time, and starts over after a sleep. */
async function stayedQuiet(holder: QuietHolder): Promise<boolean> {
  const beats = () => `${mtimeMs(holder.heartbeat)} ${mtimeMs(holder.lockDir)}`;
  const seen = beats();
  for (let step = 0; step < LOCK_GRACE_MS / STEP_MS; ) {
    const before = Date.now();
    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
    if (beats() !== seen) return false;
    step = Date.now() - before > STEP_MS + SLEPT_MS ? 0 : step + 1;
  }
  return true;
}

/** acquireReleaseLock, taking over a quiet holder only after watching it. */
export async function claimReleaseLock(
  ...[repoRoot, orgName, run, opts]: Parameters<typeof acquireReleaseLock>
): Promise<ReturnType<typeof acquireReleaseLock>> {
  const first = acquireReleaseLock(repoRoot, orgName, run, opts);
  if (first.ok || !first.quiet || !(await stayedQuiet(first.quiet))) return first;
  return acquireReleaseLock(repoRoot, orgName, run, { ...opts, watched: first.quiet });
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
    const holder = readJson<{ run?: string }>(join(held.lockDir, 'info.json'))?.run;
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
    clearInterval(timer);
    const msg = `stopping release org "${name}": run ${holder} took over its release lock`;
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
