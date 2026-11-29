/**
 * Usage records for the user-facing searches (#909): each search is counted per
 * surface in the project store, and each entry it returned is counted in the
 * store that holds it. Shown by `memory stats`. No query text is stored.
 */

import type { SearchUsage } from '@monoes/memory';

export type SearchSurface = 'knowledge_search' | 'doc_search' | 'memory_search';

export interface SearchHitRef {
  /** Entry id; a made-up id (a graph triplet's) matches no entry. */
  id?: string;
  /** Document scope of the hit: it names the store. Absent means the project's. */
  scope?: unknown;
}

async function storeOf(scope: unknown): Promise<string | undefined> {
  if (scope === 'global') return '@global';
  if (typeof scope !== 'string' || !scope.startsWith('profile:')) return undefined;
  const { profileStoreDir } = await import('../knowledge/profile-store.js');
  return profileStoreDir(scope) ?? undefined;
}

/** Never throws: a search must not fail because it could not be counted. */
export async function recordSearchUsage(
  surface: SearchSurface,
  method: string | undefined,
  hits: readonly SearchHitRef[],
): Promise<void> {
  try {
    const bridge = await import('./memory-bridge.js');
    await bridge.bridgeRecordSearch({
      surface,
      method: method ?? 'unknown',
      zeroHit: hits.length === 0,
    });
    const byStore = new Map<string | undefined, string[]>();
    for (const hit of hits) {
      if (!hit.id) continue;
      const dbPath = await storeOf(hit.scope);
      byStore.set(dbPath, [...(byStore.get(dbPath) ?? []), hit.id]);
    }
    for (const [dbPath, entryIds] of byStore) {
      await bridge.bridgeRecordAccess({ entryIds, dbPath });
    }
  } catch (error) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[search-usage] could not record a search:', error);
  }
}

export interface SearchUsageSummary {
  searches: number;
  zeroHits: number;
  /** Share of searches that returned nothing, 0-1. */
  zeroHitRate: number;
  byMethod: Record<string, number>;
  bySurface: Record<string, number>;
  accessedEntries: number;
}

/** The project store's totals, or null when they cannot be read: `memory stats`
 *  shows the other statistics all the same. */
export async function searchUsageSummary(): Promise<SearchUsageSummary | null> {
  let usage: SearchUsage | null = null;
  try {
    const { bridgeSearchUsage } = await import('./memory-bridge.js');
    usage = await bridgeSearchUsage();
  } catch (error) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[search-usage] could not read the counters:', error);
  }
  if (!usage) return null;
  const summary: SearchUsageSummary = {
    searches: 0,
    zeroHits: 0,
    zeroHitRate: 0,
    byMethod: {},
    bySurface: {},
    accessedEntries: usage.accessedEntries,
  };
  for (const c of usage.counters) {
    summary.searches += c.searches;
    summary.zeroHits += c.zeroHits;
    summary.byMethod[c.method] = (summary.byMethod[c.method] ?? 0) + c.searches;
    summary.bySurface[c.surface] = (summary.bySurface[c.surface] ?? 0) + c.searches;
  }
  if (summary.searches) summary.zeroHitRate = summary.zeroHits / summary.searches;
  return summary;
}
