/**
 * The server's side of the read worker (#880). `readIndex` sends a read to the
 * worker and waits for its answer. A worker that dies fails its pending reads
 * over to the server process, each answer saying so in one line, and the next
 * read starts a new worker; after {@link MAX_FAILURES} deaths in a row the
 * server stops starting one. The worker never keeps the process alive when no
 * read is pending.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import type { ReadArgs, ReadOp, ReadResult } from './read-ops.js';
import type { ReadReply, ReadRequest } from './read-worker.js';

/** Deaths in a row, without an answer in between, after which reads stay in this process. */
const MAX_FAILURES = 3;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** A read the worker could not answer because it is gone. */
class WorkerGone extends Error {}

let worker: Worker | null = null;
let failures = 0;
let nextId = 1;
const pending = new Map<number, Pending>();

/** The worker entry: compiled next to this file, or the TypeScript source under tsx in tests. */
function startWorker(): Worker {
  const fromSource = import.meta.url.endsWith('.ts');
  const entry = new URL(`./read-worker.${fromSource ? 'ts' : 'js'}`, import.meta.url);
  const tsx = fromSource
    ? pathToFileURL(
        join(createRequire(import.meta.url).resolve('tsx/package.json'), '..', 'dist/loader.mjs'),
      ).href
    : null;
  const started = new Worker(entry, {
    env: SHARE_ENV, // the git a read runs is found on the server's PATH as it is now
    execArgv: tsx ? ['--import', tsx] : [],
  });
  started.unref();
  started.on('message', (reply: ReadReply) => {
    const waiting = pending.get(reply.id);
    if (!waiting) return;
    pending.delete(reply.id);
    if (pending.size === 0) started.unref();
    failures = 0;
    if (reply.error) {
      waiting.reject(Object.assign(new Error(reply.error.message), { stack: reply.error.stack }));
    } else waiting.resolve(reply.value);
  });
  const gone = (why: string) => {
    if (worker !== started) return;
    worker = null;
    failures++;
    const waiting = [...pending.values()];
    pending.clear();
    for (const { reject } of waiting) reject(new WorkerGone(why));
  };
  started.on('error', (error: Error) => gone(error.message));
  started.on('exit', (code) => gone(`it exited with code ${code}`));
  return started;
}

function send<K extends ReadOp>(op: K, dbPath: string, args: ReadArgs<K>): Promise<ReadResult<K>> {
  if (failures >= MAX_FAILURES) {
    return Promise.reject(new WorkerGone(`it stopped ${failures} times`));
  }
  try {
    worker ??= startWorker();
  } catch (error) {
    failures++;
    return Promise.reject(new WorkerGone(`it could not start: ${(error as Error).message}`));
  }
  const id = nextId++;
  const request: ReadRequest = { id, op, dbPath, args };
  const promise = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
  worker.ref();
  worker.postMessage(request);
  return promise as Promise<ReadResult<K>>;
}

/** The same read in this process, on a connection of its own. */
async function readHere<K extends ReadOp>(
  op: K,
  dbPath: string,
  args: ReadArgs<K>,
): Promise<ReadResult<K>> {
  const [{ openDb, closeDb }, { readOps }] = await Promise.all([
    import('@monoes/monograph'),
    import('./read-ops.js'),
  ]);
  const db = openDb(dbPath, { fileMustExist: true });
  try {
    const run = readOps[op] as (db: unknown, args: unknown) => Promise<ReadResult<K>>;
    return await run(db, args);
  } finally {
    closeDb(db);
  }
}

/**
 * Runs `op` on the index at `dbPath` in the read worker. `note` is empty, or
 * one line to append to the answer when the worker was gone and the read ran
 * in this process instead.
 */
export async function readIndex<K extends ReadOp>(
  op: K,
  { dbPath, ...args }: { dbPath: string } & ReadArgs<K>,
): Promise<{ value: ReadResult<K>; note: string }> {
  const rest = args as ReadArgs<K>;
  try {
    return { value: await send(op, dbPath, rest), note: '' };
  } catch (error) {
    if (!(error instanceof WorkerGone)) throw error;
    const value = await readHere(op, dbPath, rest);
    return {
      value,
      note: `\n\n(Read in the server process: the read worker is gone, ${error.message}.)`,
    };
  }
}

/** The vector-index facts `semanticEmbedder` needs, read by the worker. */
export function workerEmbeddingReads(dbPath: string) {
  return {
    indexedAt: async () => (await readIndex('indexedAt', { dbPath })).value,
    status: async () => (await readIndex('embeddingStatus', { dbPath })).value,
    complete: async () => (await readIndex('embeddingComplete', { dbPath })).value,
  };
}

/**
 * Closes the worker's connections and ends it; reads still waiting run in this
 * process. The next read starts a new worker.
 */
export async function closeReadWorker(): Promise<void> {
  const closing = worker;
  if (!closing) return;
  worker = null;
  const waiting = [...pending.values()];
  pending.clear();
  for (const { reject } of waiting) reject(new WorkerGone('it was closed'));
  const exited = new Promise((done) => closing.once('exit', done));
  closing.postMessage({ close: true });
  await exited;
}

/** The running worker, for tests that stop it. */
export function _readWorker(): Worker | null {
  return worker;
}
