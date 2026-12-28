/**
 * Semantic side of monograph search, as seen by the MCP tools: the local
 * embedding model, the background job that fills the vector index, and the
 * decision of when a query may use it. Everything degrades to lexical search —
 * no model, no vectors yet, or `MONOGRAPH_EMBED=0` — never to an error.
 */

import type { Embedder, EmbeddingStatus } from '@monoes/monograph';
import { loadTransformers } from '../../utils/transformers-loader.js';
import type { EmbedJobOptions } from './embed-job.js';
import * as embedJob from './embed-job.js';

let embedderPromise: Promise<Embedder | null> | null = null;

function backgroundEmbedDisabled(): boolean {
  return process.env.MONOGRAPH_EMBED === '0' || process.env.MONOMIND_NO_LOCAL_EMBEDDINGS === '1';
}

/** The local sentence-embedding model, loaded once per process; null if unavailable. */
export function getEmbedder(): Promise<Embedder | null> {
  embedderPromise ??= import('@monoes/monograph').then(({ createTransformersEmbedder }) =>
    createTransformersEmbedder(() => loadTransformers({ install: false })),
  );
  return embedderPromise;
}

/** Why semantic search is off, for messages: no model on disk (or switched off) vs. just not built yet. */
export async function semanticModelAvailable(): Promise<boolean> {
  return (await getEmbedder()) !== null;
}

export const MAX_EMBED_MS = 30 * 60 * 1000;
/** Minimum fraction of summaries embedded before first-build semantic search is enabled. */
export const MIN_EMBED_COVERAGE = 0.9;
/** Growing pause between retries when a background embed job ends without finishing. */
export const EMBED_RETRY_BACKOFF_MS: readonly number[] = [30_000, 2 * 60_000, 10 * 60_000];

interface RetryState {
  failures: number;
  nextTryAt: number;
  lastEmbedded: number;
  lastBuilt: string | undefined;
}

export interface EmbedTestOptions {
  childPath?: string;
  retryBackoffMs?: readonly number[];
}

let testOptions: EmbedTestOptions | null = null;
/** Override child script or backoff intervals in tests; pass null to restore defaults. */
export function setEmbedTestOptions(opts: EmbedTestOptions | null): void {
  testOptions = opts;
}

let embedInFlight = false;
/** Per-DB retry/backoff state so ended jobs retry with a growing pause, never a tight loop. */
const retryStates = new Map<string, RetryState>();
/** Databases known to have completed at least one full embedding pass in this process. */
const completedDbs = new Set<string>();
/**
 * Databases seen 100% embedded, with the build they were seen in. Within one
 * build the count of vectors only grows, so a query need not count it again.
 */
const vectorsSeen = new Map<string, string>();

function hasEnoughVectors(status: EmbeddingStatus): boolean {
  return status.total > 0 && status.embedded * 10 >= status.total * 9;
}

function isJobRunning(dbPath: string): boolean {
  try {
    return typeof embedJob.isEmbedJobRunning === 'function' && embedJob.isEmbedJobRunning(dbPath);
  } catch {
    return false;
  }
}

function shouldStartEmbed(dbPath: string, built: string | undefined): boolean {
  if (embedInFlight || backgroundEmbedDisabled()) return false;
  if (isJobRunning(dbPath)) return false;
  const prev = retryStates.get(dbPath);
  if (!prev) return true;
  if (built && prev.lastBuilt && built !== prev.lastBuilt) return true;
  return Date.now() >= prev.nextTryAt;
}

function recordEmbedAttempt(dbPath: string, embedded: number, built: string | undefined): void {
  const backoff = testOptions?.retryBackoffMs ?? EMBED_RETRY_BACKOFF_MS;
  const prev = retryStates.get(dbPath);
  const newBuild = Boolean(built && prev?.lastBuilt && built !== prev.lastBuilt);
  const progressed = prev ? embedded > prev.lastEmbedded : false;
  const failures = !prev || newBuild || progressed ? 0 : prev.failures + 1;
  const delay = backoff[Math.min(failures, backoff.length - 1)] ?? 30_000;
  retryStates.set(dbPath, {
    failures,
    nextTryAt: Date.now() + delay,
    lastEmbedded: embedded,
    lastBuilt: built,
  });
}

/** Embeds whatever summaries in the index at `dbPath` lack a current vector. */
export async function embedIndex(dbPath: string, options?: { maxMs?: number }): Promise<void> {
  const embedder = await getEmbedder();
  if (!embedder) return;
  const { openDb, closeDb, embedPending } = await import('@monoes/monograph');
  const db = openDb(dbPath, { fileMustExist: true });
  try {
    // A build in another process holds the write lock for its whole run: give
    // up at once rather than wait inside SQLite (#880). A later query retries.
    db.pragma('busy_timeout = 0');
    await embedPending(db, embedder, { maxMs: options?.maxMs ?? MAX_EMBED_MS });
  } finally {
    closeDb(db);
  }
}

/**
 * Fire-and-forget: run {@link embedIndex} in a detached process of its own,
 * behind a guard so repeated tool calls and builds don't stack jobs; resumable,
 * so an interrupted run loses at most one batch.
 */
export function triggerBackgroundEmbed(dbPath: string, options?: EmbedJobOptions): boolean {
  if (embedInFlight || backgroundEmbedDisabled()) return false;
  if (isJobRunning(dbPath)) return false;
  embedInFlight = true;
  const jobOpts: EmbedJobOptions | undefined =
    options ?? (testOptions?.childPath ? { childPath: testOptions.childPath } : undefined);
  // Loaded here for query vectors anyway; with no model there is no job to run.
  void getEmbedder()
    .then((embedder) => (embedder ? embedJob.runEmbedJob(dbPath, jobOpts) : undefined))
    .catch((e) => {
      if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
        console.error('[triggerBackgroundEmbed] embedding failed:', e);
    })
    .finally(() => {
      embedInFlight = false;
    });
  return true;
}

/** The vector-index facts `semanticEmbedder` needs, from wherever the index is read. */
export interface EmbeddingReads {
  indexedAt(): Promise<string | undefined>;
  status(): Promise<EmbeddingStatus>;
  complete?(): Promise<boolean>;
}

type IndexDb = Parameters<typeof import('@monoes/monograph').embeddingStatus>[0];

async function persistEmbeddingComplete(
  source: IndexDb | EmbeddingReads,
  dbPath: string,
): Promise<void> {
  if (!('status' in source) && !(source as { readonly?: boolean }).readonly) {
    try {
      const stmt = source.prepare(
        "INSERT OR REPLACE INTO index_meta VALUES ('embedding_complete', '1')",
      ) as { run?: () => unknown };
      if (typeof stmt?.run === 'function') {
        stmt.run();
        return;
      }
    } catch {
      /* read-only or non-writable handle: fall through to writer path */
    }
  }
  try {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(dbPath, { fileMustExist: true });
    try {
      db.pragma('busy_timeout = 0');
      const stmt = db.prepare?.(
        "INSERT OR REPLACE INTO index_meta VALUES ('embedding_complete', '1')",
      ) as { run?: () => unknown } | undefined;
      stmt?.run?.();
    } finally {
      closeDb(db);
    }
  } catch {
    /* locked or synthetic test path — next query can mark it */
  }
}

/**
 * The embedder to search with, or null when semantic search can't help yet:
 * first build still below 90% coverage (the job is started and retried with
 * backoff while lexical search answers) or no model on this machine. Once an
 * index has completed embedding, existing vectors stay active during catch-up
 * after new code is added. `source` is an open index or the read worker's view
 * of one (#880).
 */
export async function semanticEmbedder(
  source: IndexDb | EmbeddingReads,
  dbPath: string,
): Promise<Embedder | null> {
  // Counting the vectors reads the whole summary index, which takes seconds
  // while a build writes (#880): skip it when the answer cannot depend on it.
  if (await noModel()) return null;
  const reads = 'status' in source ? source : await readsOf(source);
  const built = await reads.indexedAt();
  if (built && vectorsSeen.get(dbPath) === built) return getEmbedder();
  const status = await reads.status();
  if (status.total === 0) return null;

  if (status.embedded >= status.total) {
    if ((await reads.complete?.()) !== true) {
      await persistEmbeddingComplete(source, dbPath);
    }
    completedDbs.add(dbPath);
    retryStates.delete(dbPath);
    if (built) vectorsSeen.set(dbPath, built);
    return getEmbedder();
  }

  if (shouldStartEmbed(dbPath, built)) {
    recordEmbedAttempt(dbPath, status.embedded, built);
    triggerBackgroundEmbed(dbPath);
  }

  const wasComplete = completedDbs.has(dbPath) || (await reads.complete?.()) === true;
  if (wasComplete) completedDbs.add(dbPath);
  const ready = status.embedded > 0 && (wasComplete || hasEnoughVectors(status));
  return ready ? getEmbedder() : null;
}

async function readsOf(db: IndexDb): Promise<EmbeddingReads> {
  const { embeddingStatus } = await import('@monoes/monograph');
  const readMeta = (key: string): string | undefined => {
    try {
      const row = db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key) as
        | { value?: string }
        | undefined;
      return row?.value;
    } catch {
      return undefined;
    }
  };
  return {
    indexedAt: async () => readMeta('indexed_at'),
    status: async () => embeddingStatus(db),
    complete: async () => readMeta('embedding_complete') === '1',
  };
}

/** Whether this process has no model, so search is lexical whatever the database holds. */
async function noModel(): Promise<boolean> {
  if (embedderPromise) return (await embedderPromise) === null;
  // What `getEmbedder` would resolve to now, without loading anything.
  return process.env.MONOGRAPH_EMBED === '0';
}
