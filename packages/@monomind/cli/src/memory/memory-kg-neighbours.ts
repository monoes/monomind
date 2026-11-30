/**
 * Memory Knowledge Graph — the facts one step beyond a search's results (#907),
 * for their sources only. A question about "the database behind checkout" names
 * checkout; the text that answers it is cited by a fact about the database.
 *
 * Only facts that can point at a chunk are followed (see `factChunkIds`), so
 * nothing inferred, disputed or closed is reached.
 */

import { bridgeGetEntry } from './memory-bridge.js';
import { factChunkIds } from './memory-kg-chunks.js';
import { readAdj } from './memory-kg-index.js';
import type { KgNamespaces } from './memory-kg-model.js';
import type { ScannedEntry } from './memory-kg-scan.js';

/** Facts followed from one entity, and in one search. */
export const NEIGHBOURS_PER_ENTITY = 3;
export const MAX_NEIGHBOURS = 12;
/** Citing facts remembered per entity while the edges are read. */
const REMEMBERED_PER_ENTITY = 20;

export interface KgNeighbourFact {
  /** Key of the result edge it was reached from. */
  from: string;
  source: string;
  relation: string;
  target: string;
  fact: string;
  qualifier?: string;
  method: 'asserted';
  chunkIds: string[];
  key: string;
}

const endsOf = (e: ScannedEntry): [string, string] => {
  const md = (e.metadata ?? {}) as Record<string, unknown>;
  return [String(md.src ?? ''), String(md.dst ?? '')];
};

export class Neighbourhood {
  private readonly at = new Map<string, ScannedEntry[]>();
  private readonly seen = new Set<string>();

  /** Remember an edge that cites a chunk, under both of its entities. */
  note(e: ScannedEntry): void {
    if (this.seen.has(e.key) || !factChunkIds(e.metadata ?? {}).length) return;
    this.seen.add(e.key);
    for (const node of new Set(endsOf(e))) {
      const list = this.at.get(node) ?? [];
      if (list.length < REMEMBERED_PER_ENTITY) this.at.set(node, [...list, e]);
    }
  }

  /**
   * The citing facts around the far end of each result: the entity the query
   * matched less. `results` are edge keys, best first. With a ready index the
   * far entities' edges are read through it; a scan has already noted them.
   */
  async beyond(
    results: ScannedEntry[],
    seedScore: Map<string, number>,
    index: { ns: KgNamespaces; dbPath?: string } | null,
  ): Promise<KgNeighbourFact[]> {
    const shown = new Set(results.map((e) => e.key));
    const visited = new Set<string>();
    const found: KgNeighbourFact[] = [];
    for (const result of results) {
      const [src, dst] = endsOf(result);
      const score = (node: string) => seedScore.get(node) ?? 0;
      const far = [src, dst].filter((node) => score(node) <= score(node === src ? dst : src));
      for (const node of far) {
        if (visited.has(node)) continue;
        visited.add(node);
        if (index) await this.read(node, index);
        const other = (e: ScannedEntry) => score(endsOf(e).find((n) => n !== node) ?? node);
        const next = (this.at.get(node) ?? [])
          .filter((e) => !shown.has(e.key))
          .sort((a, b) => other(b) - other(a))
          .slice(0, NEIGHBOURS_PER_ENTITY);
        for (const e of next) {
          if (found.length >= MAX_NEIGHBOURS) return found;
          shown.add(e.key);
          found.push(neighbourFact(result.key, e));
        }
      }
    }
    return found;
  }

  private async read(node: string, index: { ns: KgNamespaces; dbPath?: string }): Promise<void> {
    const adj = await readAdj(index.ns, node, index.dbPath);
    for (const key of adj?.edgeKeys.slice(0, REMEMBERED_PER_ENTITY) ?? []) {
      const res = await bridgeGetEntry({ key, namespace: index.ns.edges, dbPath: index.dbPath });
      if (res?.found && res.entry) this.note(res.entry as ScannedEntry);
    }
  }
}

function neighbourFact(from: string, e: ScannedEntry): KgNeighbourFact {
  const md = (e.metadata ?? {}) as Record<string, unknown>;
  return {
    from,
    source: String(md.source_name ?? md.src),
    relation: String(md.relation ?? 'related_to'),
    target: String(md.target_name ?? md.dst),
    fact: e.content,
    ...(typeof md.qualifier === 'string' ? { qualifier: md.qualifier } : {}),
    method: 'asserted',
    chunkIds: factChunkIds(md),
    key: e.key,
  };
}
