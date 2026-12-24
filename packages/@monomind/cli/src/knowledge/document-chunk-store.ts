/**
 * Writing one document version's chunks to its store, and filling in vectors
 * they were stored without.
 *
 * Split out of document-ingest.ts.
 *
 * @module v1/cli/knowledge/document-chunk-store
 */

import type { MemoryEntry } from '@monoes/memory';
import { storeFailureOf } from '../memory/memory-crud-shared.js';
import { spanTag } from './citation.js';
import type { TextChunk } from './document-chunking.js';
import { type getBridge, namespace, storeDbPath } from './document-store.js';

/** Mirrors `SqlBackend.MAX_TAG_LEN` in @monomind/memory: a longer tag fails the whole store. */
const MAX_TAG_LENGTH = 512;

export interface ChunkStoreRequest {
  chunks: TextChunk[];
  contentHash: string;
  scope: string;
  filePath: string;
  extension: string;
  canonicalUrl?: string;
  /** Called as each chunk is embedded, before the file's rows are written. */
  onChunk?: () => void;
}

export interface ChunkStoreOutcome {
  indexed: number;
  /** Stored without a vector. */
  unembedded: number;
  /** The first reason a store gave for refusing a chunk. Without it a refusal
   *  reached the caller as a bare "all chunk stores failed", and the actual
   *  cause (a rejected tag) was only visible with MONOMIND_DEBUG set. */
  error?: string;
}

/**
 * Whether the store holds every chunk of a version. The metadata log travels
 * with the project and the store does not (a renamed project, a new HOME, a
 * replaced database), so a record alone proves nothing. False when the store
 * cannot answer: storing again then reports why.
 */
export async function versionStored(
  bridge: Awaited<ReturnType<typeof getBridge>>,
  scope: string,
  contentHash: string,
  chunkCount: number,
): Promise<boolean> {
  if (!bridge) return false;
  try {
    const groups = await bridge.bridgeListKeyGroups({
      namespace: namespace(scope),
      prefix: `doc:${contentHash}:`,
      dbPath: storeDbPath(scope),
    });
    return groups.reduce((rows, group) => rows + group.rows, 0) >= chunkCount;
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[ingestDocument] checking stored chunks:', e);
    return false;
  }
}

/**
 * Embed the chunks of a stored version that have no vector, now that a model may
 * be available (#897). Returns how many got one, and how many are still
 * without (all of them without a model: #894). Never fails the ingest:
 * `memory backfill` covers what is left.
 */
export async function embedMissingChunks(
  bridge: Awaited<ReturnType<typeof getBridge>>,
  scope: string,
  contentHash: string,
): Promise<{ embedded: number; remaining: number }> {
  try {
    const result = await bridge?.bridgeBackfillEmbeddings({
      namespace: namespace(scope),
      keyPrefix: `doc:${contentHash}:`,
      dbPath: storeDbPath(scope),
      countRemaining: true,
    });
    return { embedded: result?.embedded ?? 0, remaining: result?.remaining ?? 0 };
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[ingestDocument] embedding unchanged chunks:', e);
    return { embedded: 0, remaining: 0 };
  }
}

export async function storeChunks(
  bridge: Awaited<ReturnType<typeof getBridge>>,
  request: ChunkStoreRequest,
): Promise<ChunkStoreOutcome> {
  const { chunks, contentHash, scope, filePath, extension, canonicalUrl, onChunk } = request;
  const outcome: ChunkStoreOutcome = { indexed: 0, unembedded: 0 };
  // The backend refuses a whole entry over one tag longer than 512 chars, so
  // a very long page URL would fail every chunk. The URL is still recorded in
  // the version's metadata; only the redundant per-chunk tag is dropped.
  const urlTag =
    canonicalUrl && `url:${canonicalUrl}`.length <= MAX_TAG_LENGTH
      ? `url:${canonicalUrl}`
      : undefined;
  if (!bridge) return outcome;

  // The file's rows are written together: one transaction and one flush.
  const batch: MemoryEntry[] = [];
  const unembedded = new Set<string>();
  for (const chunk of chunks) {
    try {
      const storeResult = await bridge.bridgeStoreEntry({
        key: `doc:${contentHash}:${chunk.chunkIndex}`,
        value: chunk.text,
        namespace: namespace(scope),
        generateEmbeddingFlag: true,
        tags: [
          'document',
          extension,
          `src:${filePath}`,
          // RCL-10: the chunk's span against the extracted text, so a search
          // hit can cite a passage without re-reading the document.
          spanTag(chunk.startChar, chunk.endChar),
          ...(urlTag ? [urlTag] : []),
        ],
        upsert: true,
        dbPath: storeDbPath(scope),
        batch,
      });
      if (storeResult?.success) {
        outcome.indexed++;
        if (!storeResult.embedding) unembedded.add(`doc:${contentHash}:${chunk.chunkIndex}`);
      } else
        outcome.error ??=
          storeResult?.error ?? storeFailureOf(bridge, storeDbPath(scope)) ?? undefined;
    } catch (e) {
      outcome.error ??= String(e);
      if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
        console.error(
          `[ingestDocument] failed to store chunk ${chunk.chunkIndex} of ${filePath}:`,
          e,
        );
    }
    onChunk?.();
  }
  if (batch.length) {
    for (const { key, error } of await bridge.bridgeStoreBatch(batch, storeDbPath(scope))) {
      outcome.indexed--;
      unembedded.delete(key);
      outcome.error ??= error;
    }
  }
  outcome.unembedded = unembedded.size;
  return outcome;
}
