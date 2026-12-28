/**
 * The search side of source citations (#907): read the chunks the graph's facts
 * cite from the stores the search covers, then fuse them with the search's
 * own results (see memory/graph-source-fusion.ts).
 *
 * @module v1/cli/knowledge/graph-sources
 */

import {
  fuseWithLinks,
  SOURCE_FUSION,
  type SourceFusionOptions,
} from '../memory/graph-source-fusion.js';
import type { KgSearchResult } from '../memory/memory-kg-search.js';
import type { FusableResult, RetrievalSurface, RouteDecision } from '../memory/query-router.js';
import { searchKnowledge } from './document-search.js';
import type { KnowledgeExcerpt } from './document-types.js';

/** Sources read per fact, its newest first. */
const CHUNKS_PER_FACT = 3;

export interface SourceSearch {
  scope?: string;
  store?: 'project' | 'global' | 'all';
  rootDir?: string;
  /** A caller's score floor: a cited chunk has no score, so none joins. */
  minScore?: number;
  /** A caller's own document filter, applied to the chunks that would join. */
  keep?: (excerpt: KnowledgeExcerpt) => boolean;
}

const sourcesOf = ({ chunkIds }: { [field: string]: unknown }): string[] =>
  Array.isArray(chunkIds) ? (chunkIds as string[]).slice(0, CHUNKS_PER_FACT) : [];

/** `fuseSurfaces` for a knowledge search, following the facts' citations and
 *  those of the facts one step beyond them (`graph.neighbours`).
 *  `added` are the excerpts on the page that the search itself did not return. */
export async function fuseWithGraphSources(
  query: string,
  lists: Array<{ surface: RetrievalSurface; items: FusableResult[]; fallback?: boolean }>,
  route: RouteDecision,
  limit: number,
  search: SourceSearch,
  graph?: Pick<KgSearchResult, 'neighbours'> | null,
  options: SourceFusionOptions = SOURCE_FUSION,
) {
  const itemsOf = (surface: RetrievalSurface) =>
    lists.flatMap((list) => (list.surface === surface ? list.items : []));
  const facts = itemsOf('kg');
  const cited = facts.map((fact) => ({ id: fact.id, keys: sourcesOf(fact) }));
  // A neighbour hangs on the result item of the edge it was reached from.
  const nearby = (graph?.neighbours ?? []).flatMap((next) => {
    const parent = facts.find((f) => f.key === next.from);
    const fact = { ...next, id: `kg-next:${next.key}` };
    return parent ? [{ parent: parent.id, fact, keys: sourcesOf(fact) }] : [];
  });
  const keys = [...new Set([...cited, ...nearby].flatMap((c) => c.keys))];
  // Only where to look is the caller's: its other options belong to its search.
  const { keep, minScore, scope, store, rootDir } = search;
  // A source that cannot be read costs its boost, never the search.
  const read = keys.length
    ? await searchKnowledge(query, { scope, store, rootDir, keys }).catch(() => [])
    : [];
  // Both stores can hold one chunk: the search's own row stands for it.
  const identity = (excerpt: object): string => {
    const { anchor, text } = excerpt as { anchor?: unknown; text?: unknown };
    return String(anchor ?? text);
  };
  const found = new Map(itemsOf('chunks').map((item) => [identity(item), item.id]));
  const idOf = new Map(read.map((e) => [e.key, found.get(identity(e)) ?? e.id]));
  const idsOf = (list: string[]) => list.flatMap((key) => idOf.get(key) ?? []);
  const links = new Map(cited.map((c) => [c.id, idsOf(c.keys)]));
  const neighbours = nearby.map(({ parent, fact, keys }) => ({
    parent,
    fact,
    targets: idsOf(keys),
  }));

  // Chunks join only beside documents the search itself found: a question it
  // answers with no document stays answered with none.
  const joining = new Map<string, KnowledgeExcerpt>();
  if (minScore === undefined && found.size)
    for (const { key: _key, method: _method, ...excerpt } of read) {
      if (found.has(identity(excerpt)) || (keep && !keep(excerpt as KnowledgeExcerpt))) continue;
      joining.set(excerpt.id, { ...excerpt, similarity: 0 });
    }
  const added = [...joining.values()].map((excerpt) => ({
    ...excerpt,
    kind: 'excerpt' as const,
    via: 'knowledge-graph' as const,
  }));

  const fused = fuseWithLinks(lists, route, limit, { links, added, neighbours }, options);
  const shown = new Set(fused.results.map((r) => r.id));
  return { ...fused, added: [...joining.values()].filter((e) => shown.has(e.id)) };
}
