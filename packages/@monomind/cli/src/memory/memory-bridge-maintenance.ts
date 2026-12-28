/**
 * Memory Bridge — store maintenance: listing and deleting key families and
 * reclaiming what nothing can reach, used by document ingest and `doc gc`
 * (#896); vector coverage and backfill (#897). Re-exported by
 * memory-bridge.ts.
 */

import type { EmbeddingCoverage, KeyGroup, OrphanRows, UnembeddedEntry } from '@monoes/memory';
import { _embedder, embedDocument, flushBackend, getBackend } from './memory-bridge-backend.js';
import { activeBridgeEmbeddingSpec, logBridgeError } from './memory-bridge-core.js';

/** Rows made durable per step, so an interrupted backfill keeps what it did. */
const BACKFILL_BATCH = 100;
/** Failures in a row after which the model, not an entry, is the problem. */
const BACKFILL_GIVE_UP = 5;

async function requireBackend(dbPath?: string, options?: { loadEmbedder?: boolean }): Promise<any> {
  const backend = await getBackend(dbPath, options);
  if (!backend) throw new Error('memory store unavailable');
  return backend;
}

/** The `<prefix><group>:…` key families of one namespace. Throws when the store
 *  is unavailable, so an empty answer always means an empty namespace. */
export async function bridgeListKeyGroups(options: {
  namespace: string;
  prefix: string;
  dbPath?: string;
}): Promise<KeyGroup[]> {
  const backend = await requireBackend(options.dbPath, { loadEmbedder: false });
  return backend.listKeyGroups(options.namespace, options.prefix);
}

/** Delete one key family. Returns the rows removed. */
export async function bridgeDeleteByKeyPrefix(options: {
  namespace: string;
  prefix: string;
  dbPath?: string;
}): Promise<number> {
  const backend = await requireBackend(options.dbPath, { loadEmbedder: false });
  const deleted = await backend.deleteByKeyPrefix(options.namespace, options.prefix);
  if (deleted > 0) await flushBackend(backend);
  return deleted;
}

export async function bridgeEmbeddingCoverage(options: {
  namespace: string;
  liveDocHashes?: readonly string[];
  dbPath?: string;
}): Promise<EmbeddingCoverage> {
  const backend = await requireBackend(options.dbPath, { loadEmbedder: false });
  return backend.embeddingCoverage(
    options.namespace,
    options.liveDocHashes,
    activeBridgeEmbeddingSpec().id,
  );
}

export interface BackfillResult {
  /** False when no embedding model could be used; nothing was attempted. */
  available: boolean;
  embedded: number;
  failed: number;
  /** Why the first failed entry failed. */
  error?: string;
  /** Entries still without a vector after the run; only set with `countRemaining`. */
  remaining?: number;
}

async function countUnembedded(
  backend: Awaited<ReturnType<typeof getBackend>>,
  query: {
    namespace: string;
    keyPrefix?: string;
    liveDocHashes?: readonly string[];
    model?: string;
  },
): Promise<number> {
  let count = 0;
  let afterId: string | undefined;
  for (;;) {
    const batch: UnembeddedEntry[] = await backend.listUnembedded({
      ...query,
      afterId,
      limit: BACKFILL_BATCH,
    });
    count += batch.length;
    if (batch.length < BACKFILL_BATCH) return count;
    afterId = batch[batch.length - 1].id;
  }
}

/** Embed every entry of a namespace that has no vector, or one of another
 *  model than the active one. Idempotent: a second
 *  run finds only what the first one could not do. */
export async function bridgeBackfillEmbeddings(options: {
  namespace: string;
  keyPrefix?: string;
  liveDocHashes?: readonly string[];
  dbPath?: string;
  /** Count what is still unembedded afterwards (a scan: for a narrow `keyPrefix`). */
  countRemaining?: boolean;
}): Promise<BackfillResult> {
  const { dbPath, countRemaining, ...entries } = options;
  const query = { ...entries, model: activeBridgeEmbeddingSpec().id };
  const backend = await requireBackend(dbPath);
  const embed = _embedder;
  const result: BackfillResult = { available: !!embed, embedded: 0, failed: 0 };
  const finish = async (): Promise<BackfillResult> => {
    if (countRemaining) result.remaining = await countUnembedded(backend, query);
    return result;
  };
  if (!embed) return finish();
  let afterId: string | undefined;
  let inARow = 0;
  while (inARow < BACKFILL_GIVE_UP) {
    const batch: UnembeddedEntry[] = await backend.listUnembedded({
      ...query,
      afterId,
      limit: BACKFILL_BATCH,
    });
    if (!batch.length) break;
    for (const entry of batch) {
      afterId = entry.id;
      try {
        const vector = await embedDocument(entry.content);
        if (!vector) throw new Error('embedder unavailable');
        // False when the entry changed meanwhile: its writer embeds it.
        if (
          await backend.setEmbedding(
            entry.id,
            vector,
            activeBridgeEmbeddingSpec().id,
            entry.updatedAt,
          )
        )
          result.embedded++;
        inARow = 0;
      } catch (e) {
        logBridgeError('bridgeBackfillEmbeddings', e);
        result.failed++;
        result.error ??= e instanceof Error ? e.message : String(e);
        if (++inARow >= BACKFILL_GIVE_UP) break;
      }
    }
    await flushBackend(backend);
  }
  return finish();
}

/** After rows were deleted: drop the cached ANN graph, and with `erase` also
 *  rewrite the store's files so the deleted data is gone from them. */
export async function bridgeDiscardDeleted(options: {
  erase: boolean;
  dbPath?: string;
}): Promise<void> {
  const backend = await requireBackend(options.dbPath, { loadEmbedder: false });
  await backend.discardDeleted(options.erase);
}

export interface StoreCompaction {
  orphans: OrphanRows;
  /** Size of an ANN cache search does not use. */
  annCacheBytes: number;
  /** Why the file could not be shrunk, when it could not. */
  reclaimError?: string;
}

/** Orphan rows, the unused ANN cache and free pages. A dry run (`apply: false`)
 *  only measures. */
export async function bridgeCompactStore(options: {
  apply: boolean;
  dbPath?: string;
}): Promise<StoreCompaction> {
  const backend = await requireBackend(options.dbPath, { loadEmbedder: false });
  const result: StoreCompaction = {
    orphans: await backend.purgeOrphans(options.apply),
    annCacheBytes: await backend.removeUnusedAnnCache(options.apply),
  };
  if (options.apply) {
    try {
      await backend.reclaimSpace();
    } catch (e) {
      logBridgeError('bridgeCompactStore.reclaimSpace', e);
      result.reclaimError = e instanceof Error ? e.message : String(e);
    }
  }
  return result;
}
