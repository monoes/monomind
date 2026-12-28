// packages/@monomind/cli/src/orgrt/checkpoint-debounced.ts
// Opportunity 8 (3): debounced atomic OrgCheckpoint writes on every TaskDag
// state transition, so hard kills (SIGKILL/OOM) lose zero completed transitions.

import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { persistState, startPeriodicCheckpoint } from './org-state-file.js';

/** Coalescing window for TaskDag transition checkpoints. */
export const CHECKPOINT_DEBOUNCE_MS = 500;

/**
 * Subscribes to `running.taskDag` state transitions and schedules an atomic
 * `OrgCheckpoint` write (via `persistState` -> `writeJsonFileAtomic`) debounced
 * by `debounceMs` (default 500 ms). No-op if the org has stopped or been
 * replaced before the timer fires. Returns a canceller that unsubscribes and
 * clears any pending timer.
 */
export function startTransitionCheckpoint(
  daemon: OrgDaemon,
  name: string,
  running: RunningOrg,
  debounceMs = CHECKPOINT_DEBOUNCE_MS,
  /** Test seam: the atomic checkpoint writer. */
  write: typeof persistState = persistState,
): () => void {
  const dag = running.taskDag;
  if (!dag) return () => {};

  let timer: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  let cancelled = false;

  const schedule = (): void => {
    // A pending write picks up later transitions; restarting it would let a busy DAG starve it.
    if (cancelled || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (cancelled) return;
      if (daemon.orgs.get(name) !== running || daemon.stopping.has(name)) return;
      try {
        write(daemon, name, 'running', running.run, running);
      } catch (err) {
        if (!warned) {
          console.error(
            `org ${name}: transition checkpoint failed:`,
            err instanceof Error ? err.message : err,
          );
          warned = true;
        }
      }
    }, debounceMs);
    timer.unref();
  };

  const unsubscribe = dag.onTransition(schedule);
  return () => {
    cancelled = true;
    unsubscribe();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/** Both checkpoint writers of a run (periodic and per transition), with one canceller. */
export function startCheckpoints(daemon: OrgDaemon, name: string, running: RunningOrg): () => void {
  const cancelPeriodic = startPeriodicCheckpoint(daemon, name, running);
  const cancelTransition = startTransitionCheckpoint(daemon, name, running);
  return () => {
    cancelPeriodic();
    cancelTransition();
  };
}

export interface DrainCheckpointHandle {
  /** Mark state dirty and coalesce writes across the current burst. */
  markDirty: () => void;
  /** Coalesce concurrent callers and flush dirty state atomically before returning. */
  flushAsync: () => Promise<void>;
  /** Synchronously flush dirty state atomically (for sync task mutations). */
  flushSync: () => void;
  /** Unsubscribe from task transitions and prevent any further mid-drain writes. */
  stop: () => void;
}

/** Persist runtime.json atomically during a completion drain after accepted
 *  messages and task changes, combining concurrent/synchronous bursts so a
 *  kill -9 mid-drain loses nothing already answered as delivered or done. */
export function createDrainCheckpoint(
  daemon: OrgDaemon,
  name: string,
  running: RunningOrg,
  isActive: () => boolean,
): DrainCheckpointHandle {
  let dirty = false;
  let closed = false;
  let warned = false;
  let pending: Promise<void> | null = null;

  const doWrite = (): void => {
    if (closed || !dirty || !isActive() || daemon.orgs.has(name)) {
      dirty = false;
      return;
    }
    dirty = false;
    try {
      daemon.persistState(name, 'running', running.run, running);
    } catch (err) {
      if (!warned) {
        console.error(
          `org ${name}: drain checkpoint failed:`,
          err instanceof Error ? err.message : err,
        );
        warned = true;
      }
    }
  };

  const ensureScheduled = (): Promise<void> => {
    if (!pending) {
      pending = Promise.resolve().then(() => {
        pending = null;
        doWrite();
      });
    }
    return pending;
  };

  const markDirty = (): void => {
    if (closed) return;
    dirty = true;
    void ensureScheduled();
  };

  const flushAsync = (): Promise<void> => {
    if (closed || !dirty) return Promise.resolve();
    return ensureScheduled();
  };

  const flushSync = (): void => {
    doWrite();
  };

  const unsubDag = running.taskDag?.onTransition(() => markDirty());

  const stop = (): void => {
    closed = true;
    dirty = false;
    unsubDag?.();
  };

  return { markDirty, flushAsync, flushSync, stop };
}
