/**
 * Runs one monograph build in a process of its own, for the MCP server (#880).
 * Started by build-process.ts; progress and the outcome go back over IPC.
 */

import { join } from 'node:path';
import { buildAsync, closeDb, openDb, recordRefreshFailure } from '@monoes/monograph';

const { repoPath, options } = JSON.parse(process.argv[2]);
const dbPath = join(repoPath, '.monomind', 'monograph.db');

// The server went away: nobody is waiting for this build.
process.on('disconnect', () => process.exit(1));

/** An error as plain data, causes included, so the server can explain it. */
function plain(error, depth = 0) {
  if (!(error instanceof Error)) return String(error);
  const { message, stack, code, cause } = error;
  return {
    message,
    stack,
    code,
    cause: cause === undefined || depth > 4 ? undefined : plain(cause, depth + 1),
  };
}

/** Folds the build's WAL back here, so the server is not left to do it when it closes. */
function checkpoint() {
  try {
    const db = openDb(dbPath, { fileMustExist: true });
    db.pragma('wal_checkpoint(TRUNCATE)');
    closeDb(db);
  } catch {
    // The build is committed either way.
  }
}

let outcome;
try {
  const onProgress = (progress) => process.send({ progress }, () => {});
  const result = await buildAsync(repoPath, { ...options, onProgress });
  if (result.status === 'built') checkpoint();
  outcome = { result };
} catch (error) {
  // The build records its own failures, but not one from before it took the lock.
  recordRefreshFailure(dbPath, error);
  outcome = { error: plain(error) };
}
process.send(outcome, () => process.exit(0));
