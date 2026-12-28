/**
 * Starts one detached embedding job (embed-child.ts) per database, guarded by
 * a PID lockfile so repeated or cross-process callers never stack jobs and the
 * job can outlive a one-shot caller.
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOffline, OFFLINE_ENV } from '../../utils/offline.mjs';

const CHILD = fileURLToPath(new URL('./embed-child.js', import.meta.url));
const EMBED_LOCK_STALE_MS = 35 * 60 * 1000;
const RECLAIM_GUARD_STALE_MS = 10_000;
const RECLAIM_GUARD_MAX_AGE_MS = 2 * 60 * 1000;

export const embedLockPath = (dbPath: string): string => `${dbPath}.embed-lock`;

interface LockInfo {
  raw: string;
  pid: number;
  startedAt: number;
  mtimeMs: number;
}

function readLock(lockPath: string): LockInfo | null {
  try {
    const { mtimeMs } = statSync(lockPath);
    const raw = readFileSync(lockPath, 'utf8');
    const [pidLine = '', startedLine = ''] = raw.split('\n');
    const pid = Number.parseInt(pidLine, 10);
    const parsedTime = Number.parseInt(startedLine, 10);
    const startedAt = Number.isFinite(parsedTime) ? parsedTime : mtimeMs;
    return { raw, pid, startedAt, mtimeMs };
  } catch {
    return null;
  }
}

let tempSeq = 0;

let linkImpl: typeof linkSync = linkSync;
/** Override `linkSync` in tests (e.g. to simulate ENOTSUP/EISDIR); pass null to restore. */
export function setEmbedLinkImplForTest(fn: typeof linkSync | null): void {
  linkImpl = fn ?? linkSync;
}

/**
 * Atomically create `targetPath` with `content` already written (never visible
 * as 0 bytes). Only EEXIST means the lock is held; on any other link error
 * (e.g. ENOTSUP on exFAT or EISDIR on Windows FAT/exFAT), fall back to
 * exclusive create (`wx`).
 */
function atomicCreateExclusive(targetPath: string, content: string): boolean {
  const tmp = `${targetPath}.tmp.${process.pid}.${++tempSeq}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, content);
  try {
    linkImpl(tmp, targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    try {
      writeFileSync(targetPath, content, { flag: 'wx' });
      return true;
    } catch (wxErr) {
      if ((wxErr as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
      throw wxErr;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/** Atomically replace `targetPath` with `content` via renameSync. */
function atomicReplace(targetPath: string, content: string): void {
  const tmp = `${targetPath}.tmp.${process.pid}.${++tempSeq}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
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
  // Empty lock file younger than 10s belongs to a writer between open(wx) and write().
  if (lock.raw.trim() === '' && Date.now() - lock.mtimeMs < RECLAIM_GUARD_STALE_MS) return false;
  if (!isPidAlive(lock.pid)) return true;
  return Date.now() - lock.startedAt > EMBED_LOCK_STALE_MS;
}

function isStaleReclaimGuard(guard: LockInfo): boolean {
  const age = Date.now() - guard.mtimeMs;
  if (guard.raw.trim() === '' && age < RECLAIM_GUARD_STALE_MS) return false;
  if (age > RECLAIM_GUARD_MAX_AGE_MS) return true;
  return age > RECLAIM_GUARD_STALE_MS && !isPidAlive(guard.pid);
}

function acquireReclaimGuard(reclaimPath: string, reclaimContent: string): boolean {
  if (atomicCreateExclusive(reclaimPath, reclaimContent)) return true;
  const guard = readLock(reclaimPath);
  if (!guard || !isStaleReclaimGuard(guard)) return false;

  // Serialize stale-guard replacement so racing claimers cannot unlink each other's fresh guard.
  const cleanPath = `${reclaimPath}.clean`;
  const cleanContent = `${process.pid}\n${Date.now()}\n`;
  if (!atomicCreateExclusive(cleanPath, cleanContent)) {
    const cleaner = readLock(cleanPath);
    if (!cleaner || !isStaleReclaimGuard(cleaner)) return false;
    try {
      unlinkSync(cleanPath);
    } catch {
      /* raced with another cleaner */
    }
    if (!atomicCreateExclusive(cleanPath, cleanContent)) return false;
  }
  try {
    const again = readLock(reclaimPath);
    if (!again) return atomicCreateExclusive(reclaimPath, reclaimContent);
    if (!isStaleReclaimGuard(again)) return false;
    atomicReplace(reclaimPath, reclaimContent);
    return true;
  } finally {
    if (readLock(cleanPath)?.raw === cleanContent) {
      try {
        unlinkSync(cleanPath);
      } catch {
        /* already removed */
      }
    }
  }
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
  if (atomicCreateExclusive(lockPath, content)) return true;

  const current = readLock(lockPath);
  if (!current) return atomicCreateExclusive(lockPath, content);
  if (!isStaleLock(current)) return false;

  // Serialize stale-lock reclamation with an exclusive linkSync guard file,
  // then replace lockPath atomically via renameSync so no concurrent reclaimer
  // can unlink a winner's lock or see a half-written 0-byte file.
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimContent = `${process.pid}\n${Date.now()}\n`;
  if (!acquireReclaimGuard(reclaimPath, reclaimContent)) return false;

  try {
    const again = readLock(lockPath);
    if (!again) return atomicCreateExclusive(lockPath, content);
    if (!isStaleLock(again)) return false;
    atomicReplace(lockPath, content);
    return true;
  } finally {
    if (readLock(reclaimPath)?.raw === reclaimContent) {
      try {
        unlinkSync(reclaimPath);
      } catch {
        /* already removed */
      }
    }
  }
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

function projectRootOf(dbPath: string): string {
  const dbDir = dirname(resolve(dbPath));
  if (basename(dbDir) === '.monomind') {
    const setupDir = process.env.MONOMIND_SETUP_DIR;
    const setupProject = process.env.MONOMIND_SETUP_PROJECT;
    if (setupDir && setupProject && resolve(dirname(dbDir)) === resolve(setupDir)) {
      return resolve(setupProject);
    }
    return dirname(dbDir);
  }
  return dbDir;
}

export function runEmbedJob(dbPath: string, options: EmbedJobOptions = {}): Promise<void> {
  if (!claimEmbedLock(dbPath, process.pid)) return Promise.resolve();
  const lockPath = embedLockPath(dbPath);
  const projectRoot = projectRootOf(dbPath);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (isOffline({ cwd: projectRoot })) env[OFFLINE_ENV] = '1';
  const script = options.childPath ?? CHILD;
  const args =
    options.maxMs !== undefined ? [script, dbPath, String(options.maxMs)] : [script, dbPath];

  try {
    // Detached with ignored stdio, cwd at the project root so the child never
    // holds a caller's folder and still sees project config, and MONOMIND_OFFLINE
    // decided by the parent in that project root.
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (!child.pid) {
      releaseEmbedLock(dbPath, process.pid);
      return Promise.reject(new Error('failed to spawn embedding process'));
    }
    const childPid = child.pid;
    atomicReplace(lockPath, `${childPid}\n${Date.now()}\n`);
    child.on('error', () => releaseEmbedLock(dbPath, childPid));
    child.unref();
    return Promise.resolve();
  } catch (err) {
    releaseEmbedLock(dbPath, process.pid);
    return Promise.reject(err);
  }
}
