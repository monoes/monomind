/**
 * The read worker (#880): a thread that owns the server's read connections to
 * monograph indexes and runs the reads of read-ops.ts, so a slow SQLite read
 * while a build writes never blocks the server's event loop. Started by
 * read-client.ts; one request and one answer per message.
 */

import { statSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import type { MonographDb } from '@monoes/monograph';
import { type ReadOp, readOps } from './read-ops.js';

export interface ReadRequest {
  id: number;
  op: ReadOp;
  dbPath: string;
  args: unknown;
}

export interface ReadReply {
  id: number;
  value?: unknown;
  error?: { message: string; stack?: string };
}

// The server's stdout is the MCP protocol's: whatever a read prints goes to
// stderr. (Piping the worker's stdout instead would keep the process alive.)
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

/**
 * One open connection per index, with the inode it was opened on: while the
 * connection holds the file open, no other file can get that inode.
 */
const connections = new Map<string, { db: MonographDb; inode: number | undefined }>();

/** The connection to `dbPath`, reopened when a build replaced or removed the file. */
async function connection(dbPath: string): Promise<MonographDb> {
  let inode: number | undefined;
  try {
    inode = statSync(dbPath).ino;
  } catch {
    // gone: opening below reports it as the server process would
  }
  const held = connections.get(dbPath);
  if (held && inode !== undefined && held.inode === inode) return held.db;
  const { openDb, closeDb } = await import('@monoes/monograph');
  if (held) {
    connections.delete(dbPath);
    closeDb(held.db);
  }
  const db = openDb(dbPath, { fileMustExist: true });
  connections.set(dbPath, { db, inode });
  return db;
}

async function answer({ id, op, dbPath, args }: ReadRequest): Promise<ReadReply> {
  try {
    const db = await connection(dbPath);
    const run = readOps[op] as (db: MonographDb, args: unknown) => Promise<unknown>;
    return { id, value: await run(db, args) };
  } catch (error) {
    const { message, stack } = error instanceof Error ? error : new Error(String(error));
    return { id, error: { message, stack } };
  }
}

parentPort?.on('message', (request: ReadRequest | { close: true }) => {
  if ('close' in request) {
    void import('@monoes/monograph').then(({ closeDb }) => {
      for (const { db } of connections.values()) closeDb(db);
      connections.clear();
      parentPort?.close();
    });
    return;
  }
  void answer(request).then((reply) => parentPort?.postMessage(reply));
});
