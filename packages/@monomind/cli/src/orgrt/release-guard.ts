// packages/@monomind/cli/src/orgrt/release-guard.ts
// Enforceable release lock (compatible with scripts/release-lock.mjs) and
// mid-run origin drift detection (new v* tags or moved origin/main) for
// release orgs.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { type OrgDef, projectOrgsDir } from './types.js';

const CREATING_MS = 60_000;
const MAX_AGE_MS = 12 * 3600_000;
const HEARTBEAT_MS = 30 * 60_000;
const GIT_TIMEOUT_MS = 15_000;
const DEFAULT_ORIGIN_WATCH_MS = 60_000;

interface LockInfo {
  run: string;
  pid: number;
  host?: string;
  startedAt: string;
  gitCommonDir: string;
  bootId?: string;
  pidNamespace?: string;
  runtimeFile?: string;
  heartbeat?: string;
}

export interface ReleaseLockResult {
  ok: boolean;
  lockDir?: string;
  holder?: string;
}

export interface OriginSnapshot {
  mainSha: string | null;
  versionTags: Set<string>;
}

export interface OriginDrift {
  kind: 'new-tag' | 'main-moved';
  newTags?: string[];
  fromSha?: string;
  toSha?: string;
  message: string;
}

/** Tracks runs whose release lock was acquired by this process so `org-start`
 *  error teardown and `org-stop` always release it cleanly. */
const heldRuns = new Map<string, string>();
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

const readText = (p: string): string | undefined => {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return undefined;
  }
};

const readJson = <T>(p: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

const mtimeMs = (p: string): number | undefined => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
};

const pidNamespace = (): string | undefined => {
  if (process.platform !== 'linux') return `host:${hostname()}`;
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
};

const bootId = (): string | undefined => readText('/proc/sys/kernel/random/boot_id');

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** An org-stopped event older than `since` belongs to the run's life before it
 *  was resumed, so it says nothing about the current holder. */
function endedInBus(file: string, since: number): boolean {
  try {
    const tail = readFileSync(file, 'utf8').slice(-65536);
    return tail
      .split('\n')
      .reverse()
      .some((l) => {
        if (!l.includes('"reason":"org-stopped"')) return false;
        const ts = Number(/"ts":(\d+)/.exec(l)?.[1]);
        return !(ts < since);
      });
  } catch {
    return false;
  }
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

function staleReason(info: LockInfo | undefined, lockDir: string): string | undefined {
  const now = Date.now();
  if (!info) {
    const m = mtimeMs(lockDir);
    return m !== undefined && now - m > CREATING_MS ? 'no info.json' : undefined;
  }
  if (now - Date.parse(info.startedAt) > MAX_AGE_MS) return 'older than 12h';
  if (info.bootId && bootId() && info.bootId !== bootId()) return 'the machine rebooted since';
  if (info.pidNamespace && info.pidNamespace === pidNamespace() && !pidAlive(info.pid)) {
    return `pid ${info.pid} is not running`;
  }
  if (info.runtimeFile) {
    const rt = readJson<{ run?: string; status?: string }>(info.runtimeFile);
    if (rt && rt.run === info.run && rt.status !== 'running') return `its run ended: ${rt.status}`;
  }
  if (info.heartbeat && endedInBus(info.heartbeat, Date.parse(info.startedAt)))
    return 'its run ended: org-stopped';
  if (info.heartbeat) {
    const m = mtimeMs(info.heartbeat);
    if (m !== undefined && now - m >= HEARTBEAT_MS) {
      return `no activity in ${info.heartbeat} for ${Math.floor((now - m) / 60_000)} min`;
    }
  }
  return undefined;
}

const describeLock = (info: LockInfo): string =>
  `run ${info.run} (pid ${info.pid} on ${info.host ?? 'unknown'}, since ${info.startedAt})`;

function breakStale(lockDir: string, seen: LockInfo | undefined): boolean {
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
    if (!same || !staleReason(now, lockDir)) return false;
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
  opts?: { lockRoot?: string; pid?: number },
): ReleaseLockResult {
  if (process.env.MONOMIND_IGNORE_RELEASE_LOCK === '1') return { ok: true };
  const lock = resolveLockPath(repoRoot, opts?.lockRoot);
  if (!lock) return { ok: true }; // not a git repo
  const pid = opts?.pid ?? process.pid;
  const orgDir = join(projectOrgsDir(repoRoot), orgName);
  const info: LockInfo = {
    run,
    pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    gitCommonDir: lock.common,
    bootId: bootId(),
    pidNamespace: pidAlive(pid) ? pidNamespace() : undefined,
    runtimeFile: join(orgDir, 'runtime.json'),
    heartbeat: join(orgDir, run, 'bus.jsonl'),
  };

  const writeInfo = (): void => {
    const tmp = join(lock.dir, `info.json.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`);
    renameSync(tmp, join(lock.dir, 'info.json'));
  };
  // release-lock.mjs reads a missing heartbeat file as a dead run, so the run's
  // bus.jsonl must exist before its first event.
  const held = (): ReleaseLockResult => {
    mkdirSync(join(orgDir, run), { recursive: true });
    appendFileSync(join(orgDir, run, 'bus.jsonl'), '');
    heldRuns.set(heldKey(repoRoot, orgName), run);
    return { ok: true, lockDir: lock.dir };
  };

  mkdirSync(lock.root, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lock.dir);
      writeInfo();
      return held();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const existing = readJson<LockInfo>(join(lock.dir, 'info.json'));
    if (existing?.run === run) {
      // A resumed run has a new process: the old pid would read as a dead holder.
      if (existing.pid !== pid) writeInfo();
      return held();
    }
    if (!staleReason(existing, lock.dir)) {
      return {
        ok: false,
        lockDir: lock.dir,
        holder: existing ? describeLock(existing) : `lock ${lock.dir} (being created)`,
      };
    }
    breakStale(lock.dir, existing);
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

/** Releases any release lock acquired by this process for `(repoRoot, orgName)`. */
export function releaseHeldReleaseLock(repoRoot: string, orgName: string): void {
  const key = heldKey(repoRoot, orgName);
  const run = heldRuns.get(key);
  if (!run) return;
  heldRuns.delete(key);
  releaseReleaseLock(repoRoot, run);
}

/** Parses `git ls-remote origin refs/heads/main refs/tags/v*` output. */
export function parseLsRemoteOutput(stdout: string): OriginSnapshot {
  let mainSha: string | null = null;
  const versionTags = new Set<string>();
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !ref) continue;
    if (ref === 'refs/heads/main') {
      mainSha = sha;
    } else if (ref.startsWith('refs/tags/v')) {
      const tag = ref.slice('refs/tags/'.length).replace(/\^\{\}$/, '');
      versionTags.add(tag);
    }
  }
  return { mainSha, versionTags };
}

/** Queries `origin` for `refs/heads/main` and `refs/tags/v*` in one bounded
 *  call. Async: the daemon must keep serving its sessions meanwhile. */
export async function snapshotOriginState(repoRoot: string): Promise<OriginSnapshot | null> {
  try {
    const { stdout } = await promisify(execFile)(
      'git',
      ['ls-remote', 'origin', 'refs/heads/main', 'refs/tags/v*'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
    return parseLsRemoteOutput(stdout);
  } catch {
    return null;
  }
}

/** Compares two origin snapshots; returns a drift description if a new `v*` tag
 *  appeared or `origin/main` moved. */
export function detectOriginDrift(
  baseline: OriginSnapshot,
  current: OriginSnapshot,
): OriginDrift | null {
  const newTags = [...current.versionTags].filter((t) => !baseline.versionTags.has(t)).sort();
  if (newTags.length > 0) {
    return {
      kind: 'new-tag',
      newTags,
      message: `origin gained new release tag(s) mid-run: ${newTags.join(', ')}`,
    };
  }
  if (baseline.mainSha && current.mainSha && baseline.mainSha !== current.mainSha) {
    return {
      kind: 'main-moved',
      fromSha: baseline.mainSha,
      toSha: current.mainSha,
      message: `origin/main moved mid-run from ${baseline.mainSha.slice(0, 7)} to ${current.mainSha.slice(0, 7)}`,
    };
  }
  return null;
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

  // Once this org's own PUBLISH task has started, origin changes are ours, also
  // when it then failed or blocked after pushing.
  const publishing = (): boolean =>
    (running.taskDag?.all() ?? []).some(
      (t) => /\bPUBLISH\b/i.test(t.title) && !['pending', 'ready', 'cancelled'].includes(t.status),
    );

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
    const msg = `stopping release org "${name}": ${drift.message} — aborting to avoid colliding with a concurrent release`;
    console.error(`[orgrt] ${msg}`);
    running.bus.emit({
      type: 'audit',
      reason: 'origin-drift',
      msg,
      data: { drift },
    });
    daemon
      .stopOrg(name, { closedBy: 'origin-drift' })
      .catch((err) =>
        console.error(
          `org ${name}: origin-drift stop failed:`,
          err instanceof Error ? err.message : err,
        ),
      );
  };
  const timer = setInterval(() => void check(), intervalMs);
  (timer as { unref?: () => void }).unref?.();
  void check(); // baseline

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
