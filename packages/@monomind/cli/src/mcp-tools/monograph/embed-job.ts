/**
 * Starts one detached embedding job (embed-child.ts) per database, guarded by
 * a PID lockfile so repeated or cross-process callers never stack jobs and the
 * job can outlive a one-shot caller.
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./embed-child.js', import.meta.url));
const EMBED_LOCK_STALE_MS = 35 * 60 * 1000;

export const embedLockPath = (dbPath: string): string => `${dbPath}.embed-lock`;

interface LockInfo {
  raw: string;
  pid: number;
  startedAt: number;
}

function readLock(lockPath: string): LockInfo | null {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const [pidLine = '', startedLine = ''] = raw.split('\n');
    const pid = Number.parseInt(pidLine, 10);
    const parsedTime = Number.parseInt(startedLine, 10);
    const startedAt = Number.isFinite(parsedTime) ? parsedTime : statSync(lockPath).mtimeMs;
    return { raw, pid, startedAt };
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function isStaleLock(lock: LockInfo): boolean {
  if (!isPidAlive(lock.pid)) return true;
  return Date.now() - lock.startedAt > EMBED_LOCK_STALE_MS;
}

/** True when a live embedding job currently holds the lock for `dbPath`. */
export function isEmbedJobRunning(dbPath: string): boolean {
  const lock = readLock(embedLockPath(dbPath));
  return lock !== null && !isStaleLock(lock);
}

/**
 * Atomically claim the embed lock for `dbPath` (reclaiming stale locks).
 * Returns false if another live process already holds it.
 */
export function claimEmbedLock(dbPath: string, pid = process.pid): boolean {
  const lockPath = embedLockPath(dbPath);
  const dir = dirname(lockPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const content = `${pid}\n${Date.now()}\n`;
  const tryCreate = (): boolean => {
    try {
      writeFileSync(lockPath, content, { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  if (tryCreate()) return true;
  const current = readLock(lockPath);
  if (current && !isStaleLock(current)) return false;
  if (current && readLock(lockPath)?.raw === current.raw) {
    try {
      unlinkSync(lockPath);
    } catch {
      /* raced with another reclaimer */
    }
  }
  return tryCreate();
}

/** Remove the embed lockfile only if `pid` still owns it. */
export function releaseEmbedLock(dbPath: string, pid = process.pid): void {
  const lockPath = embedLockPath(dbPath);
  const current = readLock(lockPath);
  if (!current || current.pid !== pid) return;
  try {
    unlinkSync(lockPath);
  } catch {
    /* already removed */
  }
}

export interface EmbedJobOptions {
  /** Override child script path (for tests). */
  childPath?: string;
  /** Time limit passed to the child process (ms). */
  maxMs?: number;
}

export function runEmbedJob(dbPath: string, options: EmbedJobOptions = {}): Promise<void> {
  if (!claimEmbedLock(dbPath, process.pid)) return Promise.resolve();
  const lockPath = embedLockPath(dbPath);
  const dbDir = dirname(resolve(dbPath));
  const script = options.childPath ?? CHILD;
  const args =
    options.maxMs !== undefined ? [script, dbPath, String(options.maxMs)] : [script, dbPath];

  try {
    // Detached with ignored stdio and cwd set to the DB directory so the child
    // outlives one-shot callers without holding the caller's working directory.
    const child = spawn(process.execPath, args, {
      cwd: dbDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (!child.pid) {
      releaseEmbedLock(dbPath, process.pid);
      return Promise.reject(new Error('failed to spawn embedding process'));
    }
    const childPid = child.pid;
    const tmp = `${lockPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${childPid}\n${Date.now()}\n`);
    renameSync(tmp, lockPath);
    child.on('error', () => releaseEmbedLock(dbPath, childPid));
    child.unref();
    return Promise.resolve();
  } catch (err) {
    releaseEmbedLock(dbPath, process.pid);
    return Promise.reject(err);
  }
}
