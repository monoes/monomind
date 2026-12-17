/**
 * Cross-process file locks for the knowledge store (#896).
 *
 * Two are used. The metadata lock covers appends and compaction of the document
 * log; it is held only for synchronous work. A content-hash lock covers writing
 * or deleting one version's chunks, so a cleanup never removes rows an ingest
 * is committing. Order: a hash lock may take the metadata lock, never the
 * reverse, and no caller holds two hash locks.
 *
 * @module v1/cli/knowledge/document-lock
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';

export interface LockOptions {
  /** Give up after this long. */
  waitMs?: number;
  /** A lock this old is abandoned even if its pid looks alive. */
  staleMs?: number;
}

const POLL_MS = 5;
/** A breaker only reads and unlinks one file; one this old died doing it. */
const BREAKER_STALE_MS = 5_000;

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function createExclusive(file: string, content: string): boolean {
  try {
    fs.writeFileSync(file, content, { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

function isStale(file: string, staleMs: number): boolean {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    const pid = Number.parseInt(fs.readFileSync(file, 'utf-8'), 10);
    return age > staleMs || (pid > 0 && !pidAlive(pid));
  } catch {
    return false; // released meanwhile
  }
}

/** One attempt. Removes an abandoned lock under a second lock, so two waiters
 *  cannot both break it and delete each other's fresh one. */
function tryAcquire(file: string, token: string, staleMs: number): boolean {
  if (createExclusive(file, token)) return true;
  if (!isStale(file, staleMs)) return false;
  const breaker = `${file}.break`;
  if (!createExclusive(breaker, token)) {
    if (isStale(breaker, BREAKER_STALE_MS)) fs.rmSync(breaker, { force: true });
    return false;
  }
  try {
    if (isStale(file, staleMs)) fs.rmSync(file, { force: true });
  } finally {
    fs.rmSync(breaker, { force: true });
  }
  return createExclusive(file, token);
}

function release(file: string, token: string): void {
  try {
    if (fs.readFileSync(file, 'utf-8') === token) fs.rmSync(file, { force: true });
  } catch {
    /* already gone */
  }
}

const newToken = () => `${process.pid}:${crypto.randomUUID()}`;
const timeout = (file: string) => new Error(`timed out waiting for the lock ${file}`);

/** Run synchronous `fn` holding `file`. Blocks the thread while waiting. */
export function withFileLockSync<T>(file: string, fn: () => T, opts: LockOptions = {}): T {
  const { waitMs = 10_000, staleMs = 30_000 } = opts;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = newToken();
  const deadline = Date.now() + waitMs;
  while (!tryAcquire(file, token, staleMs)) {
    if (Date.now() > deadline) throw timeout(file);
    Atomics.wait(sleeper, 0, 0, POLL_MS);
  }
  try {
    return fn();
  } finally {
    release(file, token);
  }
}

/** Run async `fn` holding `file`, waiting without blocking the event loop. */
export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const { waitMs = 600_000, staleMs = 3_600_000 } = opts;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = newToken();
  const deadline = Date.now() + waitMs;
  while (!tryAcquire(file, token, staleMs)) {
    if (Date.now() > deadline) throw timeout(file);
    await new Promise((r) => setTimeout(r, POLL_MS * 4));
  }
  try {
    return await fn();
  } finally {
    release(file, token);
  }
}

/** Run `fn` holding the lock of one content version in the store at `rootDir`. */
export function withVersionLock<T>(
  rootDir: string,
  contentHash: string,
  fn: () => Promise<T>,
): Promise<T> {
  // The hash is hex; anything else is hashed so it cannot name another path.
  const name = /^[a-zA-Z0-9_-]{1,128}$/.test(contentHash)
    ? contentHash
    : crypto.createHash('sha256').update(contentHash).digest('hex');
  return withFileLock(path.join(monomindDir(rootDir), 'knowledge', 'locks', `${name}.lock`), fn);
}
