/**
 * Graph builds run outside the server process (#880): a build is mostly
 * synchronous SQLite and regex work, so in-process it stalls every tool call
 * until it ends.
 */

import { fork } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildOptions, BuildResult } from '@monoes/monograph';
import { monomindDir } from '../../utils/setup-dir.mjs';

const CHILD = fileURLToPath(new URL('./build-child.mjs', import.meta.url));
/** How much of the child's stderr is kept to explain a death without an outcome. */
const STDERR_TAIL = 4_000;

interface PlainError {
  message: string;
  stack?: string;
  code?: string;
  cause?: PlainError | string;
}

interface ChildMessage {
  progress?: Parameters<NonNullable<BuildOptions['onProgress']>>[0];
  result?: BuildResult;
  error?: PlainError | string;
}

function revive(plain: PlainError | string): Error {
  if (typeof plain === 'string') return new Error(plain);
  const { cause, ...fields } = plain;
  const error = new Error(fields.message, cause === undefined ? {} : { cause: revive(cause) });
  return Object.assign(error, fields);
}

/**
 * Holds the index open until the returned function is called. Without this a
 * server read can be the database's last connection while a build runs, and
 * closing that one checkpoints the build's whole WAL on the server's thread,
 * locking the build out meanwhile.
 */
async function holdIndex(dbPath: string): Promise<() => void> {
  try {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    return () => closeDb(db);
  } catch {
    return () => {}; // no index yet, or one the build will report as unreadable
  }
}

/**
 * `buildAsync` in a child process. Resolves with its result and rejects with its
 * error; a child that dies without either is recorded as a failed refresh, which
 * the freshness report of the next tool call shows.
 */
export async function buildInChild(
  repoPath: string,
  options: Omit<BuildOptions, 'onProgress'> = {},
  onProgress?: BuildOptions['onProgress'],
): Promise<BuildResult> {
  const dbPath = resolve(join(monomindDir(repoPath), 'monograph.db'));
  const release = await holdIndex(dbPath);
  try {
    return await runChild(repoPath, dbPath, options, onProgress);
  } finally {
    release();
  }
}

function runChild(
  repoPath: string,
  dbPath: string,
  options: Omit<BuildOptions, 'onProgress'>,
  onProgress: BuildOptions['onProgress'],
): Promise<BuildResult> {
  return new Promise((done, fail) => {
    // stdout is the MCP protocol's, so the child gets none of it.
    const child = fork(CHILD, [JSON.stringify({ repoPath, dbPath, options })], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let outcome: ChildMessage | undefined;
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_TAIL);
    });
    child.on('message', (message: ChildMessage) => {
      if (message.progress) onProgress?.(message.progress);
      else outcome = message;
    });
    child.on('error', fail);
    child.on('close', async (code, signal) => {
      if (outcome?.result) return done(outcome.result);
      if (outcome?.error !== undefined) return fail(revive(outcome.error));
      const how = signal ?? `exit code ${code}`;
      const said = stderr.trim().split('\n').pop();
      const error = new Error(
        `Monograph build process ended (${how}) before finishing${said ? `: ${said}` : ''}`,
      );
      try {
        const { recordRefreshFailure } = await import('@monoes/monograph');
        recordRefreshFailure(dbPath, error);
      } finally {
        fail(error);
      }
    });
  });
}
