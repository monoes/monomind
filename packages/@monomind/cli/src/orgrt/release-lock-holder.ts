// packages/@monomind/cli/src/orgrt/release-lock-holder.ts
/** Judging a release lock's holder from the lock files, for release-guard.ts. */
import { readFileSync, readlinkSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { recordedPidLiveness } from './run-liveness.js';

export const CREATING_MS = 60_000;
const MAX_AGE_MS = 12 * 3600_000;
const HEARTBEAT_MS = 30 * 60_000;

export interface LockInfo {
  run: string;
  pid: number;
  /** The process's start identity (run-liveness.ts): tells a reused pid apart. */
  pidStart?: string;
  host?: string;
  startedAt: string;
  gitCommonDir: string;
  bootId?: string;
  pidNamespace?: string;
  runtimeFile?: string;
  heartbeat?: string;
}

export interface QuietHolder {
  lockDir: string;
  run: string;
  startedAt: string;
  heartbeat: string;
  /** Last change of the heartbeat file (undefined: it is gone), and of the lock
   *  directory (the owner's beat). */
  mtime: number | undefined;
  beat: number | undefined;
}

const readText = (p: string): string | undefined => {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return undefined;
  }
};

export const readJson = <T>(p: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

export const mtimeMs = (p: string): number | undefined => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
};

export const pidNamespace = (): string | undefined => {
  if (process.platform !== 'linux') return `host:${hostname()}`;
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return undefined;
  }
};

export const bootId = (): string | undefined => readText('/proc/sys/kernel/random/boot_id');

/** Whether this pid namespace sees the pid at all, whoever owns it. */
export function pidAlive(pid: number): boolean {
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

/** A dead holder, or a pid now naming another process. Only judged from the
 *  pid namespace it was recorded in. */
function holderGone(info: LockInfo): string | undefined {
  if (!info.pidNamespace || info.pidNamespace !== pidNamespace()) return undefined;
  // Another user's process (EPERM) reads as reused, as everywhere else.
  const live = recordedPidLiveness(info.pid, info.pidStart);
  if (live === 'alive') return undefined;
  return live === 'dead'
    ? `pid ${info.pid} is not running`
    : `pid ${info.pid} now belongs to another process`;
}

/** Positive evidence that the holder is gone: enough to take the lock over at once. */
export function goneReason(info: LockInfo | undefined, lockDir: string): string | undefined {
  const now = Date.now();
  if (!info) {
    const m = mtimeMs(lockDir);
    return m !== undefined && now - m > CREATING_MS ? 'no info.json' : undefined;
  }
  if (now - Date.parse(info.startedAt) > MAX_AGE_MS) return 'older than 12h';
  if (info.bootId && bootId() && info.bootId !== bootId()) return 'the machine rebooted since';
  const gone = holderGone(info);
  if (gone) return gone;
  if (info.runtimeFile) {
    const rt = readJson<{ run?: string; status?: string }>(info.runtimeFile);
    if (rt && rt.run === info.run && rt.status !== 'running') return `its run ended: ${rt.status}`;
  }
  if (info.heartbeat && endedInBus(info.heartbeat, Date.parse(info.startedAt)))
    return 'its run ended: org-stopped';
  return undefined;
}

/** The holder's log is gone or has been quiet past the limit. After a sleep
 *  every log is, so this alone never breaks a lock. */
export function quietHolder(info: LockInfo | undefined, lockDir: string): QuietHolder | undefined {
  if (!info?.heartbeat) return undefined;
  const m = mtimeMs(info.heartbeat);
  if (m !== undefined && Date.now() - m < HEARTBEAT_MS) return undefined;
  const { run, startedAt, heartbeat } = info;
  return { lockDir, run, startedAt, heartbeat, mtime: m, beat: mtimeMs(lockDir) };
}

/** True when the holder is the watched one and has not beaten since. */
export const unbeaten = (now: QuietHolder | undefined, watched: QuietHolder | undefined): boolean =>
  !!now &&
  !!watched &&
  now.run === watched.run &&
  now.mtime === watched.mtime &&
  now.beat === watched.beat;
