/**
 * Semantic side of monograph search, as seen by the MCP tools: the local
 * embedding model, the background job that fills the vector index, and the
 * decision of when a query may use it. Everything degrades to lexical search —
 * no model, no vectors yet, or `MONOGRAPH_EMBED=0` — never to an error.
 */

import type { Embedder, EmbeddingStatus } from '@monoes/monograph';
import { loadTransformers } from '../../utils/transformers-loader.js';
import { runEmbedJob } from './embed-job.js';

let embedderPromise: Promise<Embedder | null> | null = null;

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
/** Minimum fraction of summaries embedded before semantic search is used. */
export const MIN_EMBED_COVERAGE = 0.9;
let embedInFlight = false;
/** Databases a query already started the job for. */
const kickedOff = new Set<string>();
/**
 * Databases seen holding enough vectors, with the build they were seen in. Within
 * one build the count of vectors only grows, so a query need not count it again.
 */
const vectorsSeen = new Map<string, string>();

function hasEnoughVectors(status: EmbeddingStatus): boolean {
  return status.total > 0 && status.embedded * 10 >= status.total * 9;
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
 * Fire-and-forget: run {@link embedIndex} in a process of its own, behind a
 * guard so repeated tool calls and builds don't stack jobs; resumable, so an
 * interrupted run loses at most one batch.
 */
export function triggerBackgroundEmbed(dbPath: string): boolean {
  if (embedInFlight || process.env.MONOGRAPH_EMBED === '0') return false;
  embedInFlight = true;
  // Loaded here for query vectors anyway; with no model there is no job to run.
  void getEmbedder()
    .then((embedder) => (embedder ? runEmbedJob(dbPath) : undefined))
    .catch((e) => {
      // Locked out by a build: let a later query start the job again.
      if (/SQLITE_BUSY|database is locked/i.test(String(e))) {
        kickedOff.delete(dbPath);
        vectorsSeen.delete(dbPath); // so the next query counts, and starts it again
      }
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
}

type IndexDb = Parameters<typeof import('@monoes/monograph').embeddingStatus>[0];

/**
 * The embedder to search with, or null when semantic search can't help yet:
 * nothing embedded (the job is started once per process and lexical search
 * answers meanwhile) or no model on this machine. `source` is an open index or
 * the read worker's view of one (#880).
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
  if (status.embedded < status.total && !kickedOff.has(dbPath)) {
    kickedOff.add(dbPath);
    triggerBackgroundEmbed(dbPath);
  }
  const ready = hasEnoughVectors(status);
  if (ready && built) vectorsSeen.set(dbPath, built);
  return ready ? getEmbedder() : null;
}

async function readsOf(db: IndexDb): Promise<EmbeddingReads> {
  const { embeddingStatus } = await import('@monoes/monograph');
  return {
    indexedAt: async () => {
      try {
        const row = db.prepare("SELECT value FROM index_meta WHERE key = 'indexed_at'").get() as
          | { value?: string }
          | undefined;
        return row?.value;
      } catch {
        return undefined;
      }
    },
    status: async () => embeddingStatus(db),
  };
}

/** Whether this process has no model, so search is lexical whatever the database holds. */
async function noModel(): Promise<boolean> {
  if (embedderPromise) return (await embedderPromise) === null;
  // What `getEmbedder` would resolve to now, without loading anything.
  return process.env.MONOGRAPH_EMBED === '0';
}
