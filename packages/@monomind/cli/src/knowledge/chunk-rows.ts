/**
 * Document chunks read by key, as search rows (#907). Only what a search of the
 * same store could return: no superseded or removed version, no expired row,
 * none past its namespace's opt-in age cut, cited as a document that is still
 * indexed.
 *
 * @module v1/cli/knowledge/chunk-rows
 */

import { dropPastCutoff, lastUsedAt } from '../memory/memory-bridge-age.js';
import { getAutomemConfig } from '../memory/memory-bridge-core.js';
import { hasKnowledgeMetadata, isSupersededKey, liveContentHashes } from './document-index.js';
import { citeLiveSources } from './document-sources.js';
import type { getBridge } from './document-store.js';
import type { DocumentMeta } from './document-types.js';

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
  predicate?: (meta: DocumentMeta) => boolean,
) {
  const scope = target.ns.slice('knowledge:'.length);
  const live = liveContentHashes(target.root, scope, predicate);
  const hasMeta = hasKnowledgeMetadata(target.root);
  if (predicate && (!hasMeta || live.size === 0)) {
    return { success: true as const, searchMethod: undefined, results: [] };
  }
  const { staleDays } = getAutomemConfig();
  const rows: ChunkRow[] = [];
  for (const key of keys) {
    if (isSupersededKey(key, live, hasMeta || Boolean(predicate))) continue;
    const read = await bridge.bridgeGetEntry({ key, namespace: target.ns, dbPath: target.dbPath });
    const entry = read?.found ? read.entry : undefined;
    if (!entry || (entry.expiresAt && entry.expiresAt <= Date.now())) continue;
    // The stored entry reports its times as ISO strings; the age policy reads numbers.
    const at = (iso?: string) => (iso ? Date.parse(iso) || 0 : 0);
    const _lastUsed = lastUsedAt({
      createdAt: at(entry.createdAt),
      updatedAt: at(entry.updatedAt),
    });
    const aged = { score: 0, namespace: target.ns, _lastUsed };
    if (!dropPastCutoff([aged], staleDays).length) continue;
    const { id, content, tags } = entry;
    rows.push({ id, key, content, tags, score: 0, rankScore: 0, method: undefined });
  }
  // No search ran, so there is no method to report.
  const results = citeLiveSources(rows, target.root, scope, predicate ? { predicate } : undefined);
  return { success: true as const, searchMethod: undefined, results };
}
