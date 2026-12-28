// packages/@monomind/cli/src/orgrt/org-state-file.ts
// Extracted from daemon.ts — the daemon's on-disk state: runtime.json
// (persistState, persistCrashStateAll) and the serve heartbeat.

import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLockSync } from '../knowledge/document-lock.js';
import { writeJsonFileAtomic } from '../shared/json-file.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { captureCheckpoint, generateChecksum, type OrgCheckpoint } from './checkpoint.js';
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { ownStartId, recordedPidLiveness } from './run-liveness.js';
import { projectOrgsDir } from './types.js';

function pidStartField(): { pidStart?: string } {
  const pidStart = ownStartId();
  return pidStart ? { pidStart } : {};
}

export function persistState(
  daemon: OrgDaemon,
  name: string,
  status: string,
  run: string,
  org?: RunningOrg,
  checkpointOverride?: OrgCheckpoint | null,
  closedBy?: string,
  error?: string,
): void {
  const p = join(projectOrgsDir(daemon.root), name, 'runtime.json');
  const missing = [...(daemon.abandoned.get(name) ?? [])];
  const memoryError = daemon.memoryErrors.get(name);
  const running = org ?? daemon.orgs.get(name);
  const validStatus = status === 'stopped' || status === 'crashed' ? status : 'running';
  // Pattern 3: Capture full checkpoint state for resume. On stop, finishStop
  // passes a snapshot captured BEFORE mailboxes close and sessions drain —
  // otherwise the queue is always empty by persist time.
  let checkpoint: OrgCheckpoint | null = checkpointOverride ?? null;
  if (!checkpoint && running) {
    // Best-effort, like the snapshot in finishStop: persisting the run's
    // state matters more than the resume checkpoint inside it, and a stop
    // must not fail because a checkpoint could not be built.
    try {
      checkpoint = captureCheckpoint(running, validStatus as 'running' | 'stopped' | 'crashed');
    } catch (err) {
      console.error(
        `org ${name}: could not capture the ${validStatus} checkpoint:`,
        err instanceof Error ? err.message : err,
      );
      checkpoint = null;
    }
  } else if (checkpoint && checkpoint.status !== validStatus) {
    const { checksum: _, ...state } = checkpoint;
    checkpoint = {
      ...state,
      status: validStatus as 'running' | 'stopped' | 'crashed',
      checksum: generateChecksum({
        ...state,
        status: validStatus as 'running' | 'stopped' | 'crashed',
      }),
    };
  }
  // C4: writeJsonFileAtomic (tmp + rename) — a direct writeFileSync here
  // could leave runtime.json truncated on Ctrl-C during `org stop`, which
  // would brick every subsequent `org status` / isOrgRunning / scheduler
  // call. The state files in 6 other daemon paths already use this helper.
  writeJsonFileAtomic(p, {
    status,
    run,
    pid: process.pid,
    // #573: the pid's start identity, so a reader can tell this process from
    // an unrelated one that later got the same pid.
    ...pidStartField(),
    updated: new Date().toISOString(),
    ...(missing.length ? { abandonedRoles: missing } : {}),
    ...(memoryError ? { memoryError } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    ...(closedBy ? { closedBy } : {}),
    ...(error ? { error } : {}),
  });
}

/** How often a running org's checkpoint is rewritten. */
export const CHECKPOINT_INTERVAL_MS = 60_000;

/** Rewrites `running`'s checkpoint into runtime.json every interval, so a hard
 *  kill (SIGKILL, OOM, power loss) loses at most that much task progress — the
 *  checkpoint used to be written only at start, respawn, stop and in the crash
 *  handler. A tick after the org was stopped or replaced writes nothing: a
 *  late 'running' record would outlive the stop. Returns the canceller. */
export function startPeriodicCheckpoint(
  daemon: OrgDaemon,
  name: string,
  running: RunningOrg,
  intervalMs = CHECKPOINT_INTERVAL_MS,
  /** Test seam: the write. */
  write: typeof persistState = persistState,
): () => void {
  let warned = false;
  const timer = setInterval(() => {
    if (daemon.orgs.get(name) !== running || daemon.stopping.has(name)) return;
    try {
      write(daemon, name, 'running', running.run, running);
    } catch (err) {
      if (!warned)
        console.error(
          `org ${name}: periodic checkpoint failed (retried every ${intervalMs / 1000}s):`,
          err instanceof Error ? err.message : err,
        );
      warned = true;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function persistCrashStateAll(daemon: OrgDaemon, error?: string): void {
  for (const [name, org] of daemon.orgs) {
    try {
      const p = join(projectOrgsDir(daemon.root), name, 'runtime.json');
      // Capture separately from the write below: a throw here (e.g. a
      // cyclic structure in roleState reaching generateChecksum) must not
      // suppress the base crash record, which is the actually-important
      // best-effort write this method exists for.
      let checkpoint: ReturnType<typeof captureCheckpoint> | undefined;
      try {
        checkpoint = captureCheckpoint(org, 'crashed');
      } catch {
        /* best effort — proceed without a checkpoint */
      }
      // C4: atomic write — crash handler is the most likely place to hit
      // a partial write since the process is mid-teardown.
      writeJsonFileAtomic(p, {
        status: 'crashed',
        run: org.run,
        pid: process.pid,
        ...pidStartField(),
        updated: new Date().toISOString(),
        closedBy: 'crash-handler',
        ...(checkpoint ? { checkpoint } : {}),
        ...(error ? { error } : {}),
      });
    } catch {
      /* best effort — filesystem may be unavailable */
    }
  }
}

// serve-heartbeat.json: what `org serve` writes, and its lock on the project.
export interface ServeHeartbeat {
  pid: number;
  pidStart?: string;
  updatedAt?: string;
}

export const serveHeartbeatPath = (root: string): string =>
  join(monomindDir(root), 'serve-heartbeat.json');

/** The heartbeat of another process that is still running, if the file holds one. */
export function otherServeHeartbeat(root: string): ServeHeartbeat | undefined {
  try {
    const hb = JSON.parse(readFileSync(serveHeartbeatPath(root), 'utf8')) as ServeHeartbeat;
    if (hb.pid === process.pid) return undefined;
    return recordedPidLiveness(hb.pid, hb.pidStart) === 'alive' ? hb : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `fn` as the only process reading or writing the heartbeat. */
export function withServeLock<T>(root: string, fn: () => T): T {
  ownStartId(); // read once, outside the guard
  return withFileLockSync(join(monomindDir(root), 'serve-heartbeat.lock'), fn);
}

/** The write itself. Call it under withServeLock, after checking for another owner. */
export function putHeartbeat(root: string, running: string[]): void {
  // C4: atomic write — heartbeat corruption is how `org status` reports
  // a phantom daemon after a crash.
  writeJsonFileAtomic(serveHeartbeatPath(root), {
    pid: process.pid,
    pidStart: ownStartId(),
    updatedAt: new Date().toISOString(),
    running,
  });
}

/** Writes the heartbeat, unless another live daemon holds it: then returns its pid. */
export function writeHeartbeat(daemon: OrgDaemon): number | undefined {
  try {
    mkdirSync(monomindDir(daemon.root), { recursive: true });
    return withServeLock(daemon.root, () => {
      const taker = otherServeHeartbeat(daemon.root)?.pid;
      if (taker === undefined) putHeartbeat(daemon.root, daemon.listRunning());
      return taker;
    });
  } catch {
    return otherServeHeartbeat(daemon.root)?.pid; // best effort
  }
}

export function clearHeartbeat(daemon: OrgDaemon): void {
  try {
    withServeLock(daemon.root, () => {
      // A daemon that lost the lock leaves the new owner's file.
      if (!otherServeHeartbeat(daemon.root)) unlinkSync(serveHeartbeatPath(daemon.root));
    });
  } catch {
    /* already gone or never written */
  }
}
