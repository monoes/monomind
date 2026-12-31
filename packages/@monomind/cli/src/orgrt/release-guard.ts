// packages/@monomind/cli/src/orgrt/release-guard.ts
// Enforceable release lock (compatible with scripts/release-lock.mjs) and
// mid-run origin drift detection (new v* tags or moved origin/main) for
// release orgs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import {
  cleanupReleaseWorktrees,
  detectOriginDrift,
  type OriginDrift,
  type OriginSnapshot,
  parseLsRemoteOutput,
  type ReleaseWorktreeCleanup,
  snapshotOriginState,
} from './release-guard-cleanup.js';
import {
  bootId,
  CREATING_MS,
  goneReason,
  type LockInfo,
  mtimeMs,
  pidAlive,
  pidNamespace,
  type QuietHolder,
  quietHolder,
  readJson,
  unbeaten,
} from './release-lock-holder.js';
import { processStartId } from './run-liveness.js';
import { type OrgDef, projectOrgsDir } from './types.js';

export {
  cleanupReleaseWorktrees,
  detectOriginDrift,
  type OriginDrift,
  type OriginSnapshot,
  parseLsRemoteOutput,
  type ReleaseWorktreeCleanup,
  snapshotOriginState,
};

const GIT_TIMEOUT_MS = 15_000;
/** In the run directory: the run released its own lock (scripts/release-lock.mjs). */
export const RELEASED_MARKER = 'release-lock-released';
/** In the run directory: `release --force` took the lock away from this run. */
export const FORCED_MARKER = 'release-lock-forced';
const DEFAULT_ORIGIN_WATCH_MS = 60_000;

export interface ReleaseLockResult {
  ok: boolean;
  lockDir?: string;
  holder?: string;
  /** Refused only for now: the holder's log is quiet and its owner is not proven
   *  gone. claimReleaseLock (release-lock-watch.ts) watches it for a heartbeat. */
  quiet?: QuietHolder;
}

interface HeldReleaseLock {
  run: string;
  lockRoot?: string;
  lockDir: string;
  heartbeat: string;
  onRollback?: () => void;
}

/** Tracks runs whose release lock was acquired by this process so `org-start`
 *  error teardown and `org-stop` always release it cleanly. */
const heldRuns = new Map<string, HeldReleaseLock>();
const heldKey = (root: string, name: string): string => `${root}\0${name}`;

export function isReleaseLockEnabled(name: string, def: OrgDef): boolean {
  const rc = (def.run_config ?? {}) as Record<string, unknown>;
  if (rc.release_lock === false) return false;
  return rc.release_lock === true || name === 'release';
}

export function isOriginWatchEnabled(name: string, def: OrgDef): boolean {
  const rc = (def.run_config ?? {}) as Record<string, unknown>;
  if (rc.origin_watch === false) return false;
  return rc.origin_watch === true || name === 'release';
}

function resolveLockPath(
  repoRoot: string,
  lockRootOverride?: string,
): { common: string; root: string; dir: string } | null {
  try {
    const common = realpathSync(
      execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
    const root =
      lockRootOverride ??
      process.env.MONOMIND_RELEASE_LOCK_ROOT ??
      join(homedir(), '.monomind', 'release-locks');
    const hash = createHash('sha256').update(common).digest('hex').slice(0, 16);
    return { common, root, dir: join(root, `${basename(dirname(common))}-${hash}.lock`) };
  } catch {
    return null;
  }
}

const describeLock = (info: LockInfo): string =>
  `run ${info.run} (pid ${info.pid} on ${info.host ?? 'unknown'}, since ${info.startedAt})`;

function breakStale(lockDir: string, seen: LockInfo | undefined, watched?: QuietHolder): boolean {
  const brk = `${lockDir}.break`;
  try {
    mkdirSync(brk);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const m = mtimeMs(brk);
    if (m !== undefined && Date.now() - m > CREATING_MS) {
      rmSync(brk, { recursive: true, force: true });
    }
    return false;
  }
  try {
    const now = readJson<LockInfo>(join(lockDir, 'info.json'));
    const same = now?.run === seen?.run && now?.startedAt === seen?.startedAt;
    const quiet = unbeaten(quietHolder(now, lockDir), watched);
    if (!same || !(quiet || goneReason(now, lockDir))) return false;
    const grave = `${lockDir}.stale-${Date.now()}-${process.pid}`;
    renameSync(lockDir, grave);
    rmSync(grave, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(brk, { recursive: true, force: true });
  }
}

/** Acquires the clone-wide release lock (same path and info.json schema as
 *  scripts/release-lock.mjs). Idempotent for the same run id. */
export function acquireReleaseLock(
  repoRoot: string,
  orgName: string,
  run: string,
  opts?: {
    lockRoot?: string;
    pid?: number;
    /** Runs after the lock dir is claimed and before info.json is published
     *  (used on resume to flip runtime.json out of 'stopped' with zero window). */
    beforePublish?: () => void;
    /** Runs if startOrg fails before the org registers (restores pre-resume runtime.json). */
    onRollback?: () => void;
    /** A quiet holder that gave no heartbeat while this process watched it. */
    watched?: QuietHolder;
  },
): ReleaseLockResult {
  if (process.env.MONOMIND_IGNORE_RELEASE_LOCK === '1') return { ok: true };
  const lock = resolveLockPath(repoRoot, opts?.lockRoot);
  if (!lock) return { ok: true }; // not a git repo
  const pid = opts?.pid ?? process.pid;
  const orgDir = join(projectOrgsDir(repoRoot), orgName);
  const heartbeat = join(orgDir, run, 'bus.jsonl');
  const info: LockInfo = {
    run,
    pid,
    pidStart: processStartId(pid),
    host: hostname(),
    startedAt: new Date().toISOString(),
    gitCommonDir: lock.common,
    bootId: bootId(),
    pidNamespace: pidAlive(pid) ? pidNamespace() : undefined,
    runtimeFile: join(orgDir, 'runtime.json'),
    heartbeat,
  };

  // Touch the heartbeat file and run beforePublish BEFORE info.json is visible:
  // release-lock.mjs reads a missing/stale heartbeat or 'stopped' runtime.json
  // as a dead run, so both must be fresh before another process can see info.json.
  const prepareFiles = (): void => {
    mkdirSync(join(orgDir, run), { recursive: true });
    appendFileSync(heartbeat, '');
    const now = new Date();
    utimesSync(heartbeat, now, now);
    rmSync(join(orgDir, run, RELEASED_MARKER), { force: true });
    rmSync(join(orgDir, run, FORCED_MARKER), { force: true });
    opts?.beforePublish?.();
  };
  const writeInfo = (): void => {
    const tmp = join(lock.dir, `info.json.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`);
    renameSync(tmp, join(lock.dir, 'info.json'));
  };
  const held = (): ReleaseLockResult => {
    heldRuns.set(heldKey(repoRoot, orgName), {
      run,
      lockRoot: opts?.lockRoot,
      lockDir: lock.dir,
      heartbeat,
      onRollback: opts?.onRollback,
    });
    return { ok: true, lockDir: lock.dir };
  };

  mkdirSync(lock.root, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    let created = false;
    try {
      mkdirSync(lock.dir);
      created = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (created) {
      try {
        prepareFiles();
        writeInfo();
      } catch (err) {
        try {
          opts?.onRollback?.();
        } finally {
          rmSync(lock.dir, { recursive: true, force: true });
        }
        throw err;
      }
      return held();
    }
    const existing = readJson<LockInfo>(join(lock.dir, 'info.json'));
    if (existing?.run === run) {
      prepareFiles();
      // A resumed run has a new process/timestamp: refresh info.json so the old
      // pid or older startedAt cannot read as a dead/ended holder.
      if (existing.pid !== pid || opts?.beforePublish) writeInfo();
      return held();
    }
    const quiet = quietHolder(existing, lock.dir);
    const { watched } = opts ?? {};
    if (!goneReason(existing, lock.dir) && !unbeaten(quiet, watched)) {
      return {
        ok: false,
        lockDir: lock.dir,
        holder: existing ? describeLock(existing) : `lock ${lock.dir} (being created)`,
        ...(quiet ? { quiet } : {}),
      };
    }
    breakStale(lock.dir, existing, watched);
  }
  return { ok: false, lockDir: lock.dir, holder: `lock ${lock.dir} (contended)` };
}

/** Releases the clone-wide release lock if it is held by `run`. */
export function releaseReleaseLock(
  repoRoot: string,
  run: string,
  opts?: { lockRoot?: string },
): void {
  const lock = resolveLockPath(repoRoot, opts?.lockRoot);
  if (!lock || mtimeMs(lock.dir) === undefined) return;
  const info = readJson<LockInfo>(join(lock.dir, 'info.json'));
  if (info?.run !== run) return;
  try {
    const grave = `${lock.dir}.released-${Date.now()}-${process.pid}`;
    renameSync(lock.dir, grave);
    rmSync(grave, { recursive: true, force: true });
  } catch {
    /* already released concurrently */
  }
}

/** Releases any release lock acquired by this process for `(repoRoot, orgName)`.
 *  When `opts.rollback` is set (failed start before org registration), restores
 *  any pre-resume runtime.json before dropping the lock. */
export function releaseHeldReleaseLock(
  repoRoot: string,
  orgName: string,
  opts?: { rollback?: boolean },
): void {
  const key = heldKey(repoRoot, orgName);
  const entry = heldRuns.get(key);
  if (!entry) return;
  heldRuns.delete(key);
  if (opts?.rollback) {
    try {
      entry.onRollback?.();
    } catch {
      /* best-effort rollback */
    }
  }
  releaseReleaseLock(repoRoot, entry.run, { lockRoot: entry.lockRoot });
}

/** The lock this process acquired for `(repoRoot, orgName)`, if any. */
export function heldReleaseLock(repoRoot: string, orgName: string): HeldReleaseLock | undefined {
  return heldRuns.get(heldKey(repoRoot, orgName));
}

/** Periodically checks `origin` during a release org run. If a new `v*` tag
 *  appears or `origin/main` moves before the org's own PUBLISH phase, stops
 *  the run immediately with a clear audit event and stderr message. */
export function startOriginDriftWatch(
  daemon: OrgDaemon,
  name: string,
  running: RunningOrg,
  opts?: {
    intervalMs?: number;
    lockRoot?: string;
    probe?: () => OriginSnapshot | null | Promise<OriginSnapshot | null>;
  },
): (() => void) | undefined {
  if (!isOriginWatchEnabled(name, running.def)) return undefined;
  const probe = opts?.probe ?? (() => snapshotOriginState(daemon.root));
  const rc = (running.def.run_config ?? {}) as Record<string, unknown>;
  const intervalMs =
    opts?.intervalMs ??
    (typeof rc.origin_watch_interval_ms === 'number' && rc.origin_watch_interval_ms > 0
      ? rc.origin_watch_interval_ms
      : DEFAULT_ORIGIN_WATCH_MS);

  let baseline: OriginSnapshot | null = null;
  let stopped = false;
  let busy = false;
  let publishStarted = false;

  const isPublishTask = (t: { title: string }): boolean => /\bPUBLISH\b/i.test(t.title);
  const unsubDag =
    typeof running.taskDag?.onTransition === 'function'
      ? running.taskDag.onTransition((evt) => {
          if (evt.op === 'markRunning' && evt.taskId) {
            const task = running.taskDag?.get(evt.taskId);
            if (task && isPublishTask(task)) publishStarted = true;
          }
        })
      : undefined;

  // Once this org's own PUBLISH task has started, origin changes are ours for
  // the rest of the run — also when it later failed, blocked, or was cancelled
  // after starting. A PUBLISH task cancelled before it ever started (no
  // startedAt) must not switch the guard off.
  const publishing = (): boolean => {
    if (publishStarted) return true;
    const active = (running.taskDag?.all() ?? []).some(
      (t) =>
        isPublishTask(t) &&
        (t.status === 'cancelled'
          ? t.startedAt !== undefined
          : !['pending', 'ready'].includes(t.status)),
    );
    if (active) publishStarted = true;
    return active;
  };

  const check = async (): Promise<void> => {
    if (stopped || busy || publishing()) return;
    busy = true;
    const current = await probe();
    busy = false;
    // Re-checked: the run may have stopped or begun publishing during the probe.
    if (stopped || publishing() || !current) return;
    if (!baseline) {
      baseline = current;
      return;
    }
    const drift = detectOriginDrift(baseline, current);
    if (!drift) return;

    stopped = true;
    clearInterval(timer);
    unsubDag?.();
    const msg = `stopping release org "${name}": ${drift.message} — aborting to avoid colliding with a concurrent release`;
    console.error(`[orgrt] ${msg}`);
    running.bus.emit({
      type: 'audit',
      reason: 'origin-drift',
      msg,
      data: { drift },
    });
    // stopOrg cleans up and records the outcome once the roles have ended.
    running.originDrift = drift;
    daemon
      .stopOrg(name, { closedBy: 'origin-drift' })
      .catch((err) =>
        console.error(
          `org ${name}: origin-drift stop failed:`,
          err instanceof Error ? err.message : err,
        ),
      )
      .finally(() => {
        releaseHeldReleaseLock(daemon.root, name);
        releaseReleaseLock(daemon.root, running.run, { lockRoot: opts?.lockRoot });
      });
  };
  const timer = setInterval(() => void check(), intervalMs);
  (timer as { unref?: () => void }).unref?.();
  void check(); // baseline

  return () => {
    stopped = true;
    clearInterval(timer);
    unsubDag?.();
  };
}
