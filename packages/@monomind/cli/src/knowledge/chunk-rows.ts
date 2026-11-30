/**
 * Document chunks read by key, as search rows (#907). Only what a search of the
 * same store could return: no superseded or removed version, no expired row,
 * cited as a document that is still indexed.
 *
 * @module v1/cli/knowledge/chunk-rows
 */

import { hasKnowledgeMetadata, isSupersededKey, liveContentHashes } from './document-index.js';
import { citeLiveSources } from './document-sources.js';
import type { getBridge } from './document-store.js';

/** A search row that no search method scored. */
interface ChunkRow {
  id: string;
  key: string;
  content: string;
  tags: string[];
  score: number;
  rankScore: number;
  method: undefined;
}

export async function chunkRows(
  bridge: NonNullable<Awaited<ReturnType<typeof getBridge>>>,
  target: { ns: string; dbPath?: string; root: string },
  keys: string[],
) {
  const scope = target.ns.slice('knowledge:'.length);
  const live = liveContentHashes(target.root, scope);
  const hasMeta = hasKnowledgeMetadata(target.root);
  const rows: ChunkRow[] = [];
  for (const key of keys) {
    if (isSupersededKey(key, live, hasMeta)) continue;
    const read = await bridge.bridgeGetEntry({ key, namespace: target.ns, dbPath: target.dbPath });
    const entry = read?.found ? read.entry : undefined;
    if (!entry || (entry.expiresAt && entry.expiresAt <= Date.now())) continue;
    const { id, content, tags } = entry;
    rows.push({ id, key, content, tags, score: 0, rankScore: 0, method: undefined });
  }
  // No search ran, so there is no method to report.
  const results = citeLiveSources(rows, target.root, scope);
  return { success: true as const, searchMethod: undefined, results };
}
