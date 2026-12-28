/**
 * Knowledge-graph facts that cite document chunks (#907) point at the evidence
 * instead of competing with it: a cited excerpt ranks higher, or joins the
 * page, and carries the fact as a relation line.
 *
 * Only a stated, undisputed fact that holds is followed. Every other result is
 * shown only if the plain fusion showed it, and not above its place there while
 * documents are left to fill the page.
 */

import {
  type FusableResult,
  fuseSurfaces,
  type RetrievalSurface,
  type RouteDecision,
  rrfContribution,
  rrfFuse,
  weightByRoute,
} from './query-router.js';

export interface SourceFusionOptions {
  /** Share of a fact's rank contribution added to a retrieved excerpt it cites. */
  boost: number;
  /** The same for a cited excerpt the search did not return. */
  addWeight: number;
  /** What a neighbouring fact is worth beside the fact it was reached from. */
  neighbourWeight: number;
  /** Excerpts the search did not return that may join one page. */
  maxAdded: number;
  /** The share of the page whose places the search's own first documents
   *  keep: no citation moves or passes them. */
  keepShare: number;
  relationsPerExcerpt: number;
  /** Relation lines in one answer. */
  maxRelations: number;
  /** Longest relation line. */
  relationChars: number;
}

/** Chosen on development questions only (#907): the multi-hop set
 *  (retrieval-ab/multihop.ab.ts) for the weights, and the golden set over a
 *  populated graph (golden-graph.ab.ts) for `keepShare`, under which cited
 *  chunks cost the search its own first results. Change them only with both. */
export const SOURCE_FUSION: SourceFusionOptions = {
  boost: 0.5,
  addWeight: 1.2,
  neighbourWeight: 1,
  maxAdded: 3,
  keepShare: 0.5,
  relationsPerExcerpt: 3,
  maxRelations: 8,
  relationChars: 200,
};

/** What the graph's answer cites. */
export interface SourceLinks {
  /** Fact result id → ids of the excerpts it cites, best source first. */
  links: Map<string, string[]>;
  /** Cited excerpts the document search did not return. */
  added: FusableResult[];
  /** Facts one step beyond a result (`parent` is its id), with the excerpts
   *  they cite. They are shown on those excerpts only. */
  neighbours?: Array<{ parent: string; fact: FusableResult; targets: string[] }>;
}

export interface GraphSourceReport {
  /** Relation lines shown on excerpts, and their size (4 characters a token). */
  relations: number;
  relationTokens: number;
  /** Excerpts on the page that only the graph brought. */
  addedExcerpts: number;
}

type Fused = FusableResult & { rrf: number };

interface Excerpt {
  item: FusableResult;
  score: number;
}

/** A fact that may be followed to its source. */
interface Citing {
  id: string;
  line: string;
  targets: string[];
}

const followable = (item: FusableResult): boolean =>
  item.method === 'asserted' && !item.conflict && item.validTo === undefined;

function relationLine(item: FusableResult, max: number): string {
  const plain = `${item.source} ${item.relation} ${item.target}`;
  const head = `${item.source} —${item.relation}${item.qualifier ? `[${item.qualifier}]` : ''}→ ${item.target}`;
  const line = item.fact && item.fact !== plain ? `${head} (${item.fact})` : head;
  const flat = line.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The documents in score order, the other results among them: none above its
 *  old place while a document is left. */
function assemble(documents: Excerpt[], others: { result: Fused; place: number }[]): Fused[] {
  const page: Fused[] = [];
  let d = 0;
  let o = 0;
  while (d < documents.length || o < others.length) {
    const other = others[o];
    const document = documents[d];
    if (other && (!document || (page.length >= other.place && other.result.rrf > document.score))) {
      page.push(other.result);
      o++;
    } else {
      page.push({ ...document.item, rrf: document.score });
      d++;
    }
  }
  return page;
}

/** Put each fact on the best excerpt of the page it cites, within the caps. */
function attach(
  page: Fused[],
  facts: Citing[],
  options: SourceFusionOptions,
): { lines: Map<string, string[]>; shown: Set<string> } {
  const lines = new Map<string, string[]>();
  const shown = new Set<string>();
  for (const fact of facts) {
    if (shown.size >= options.maxRelations) break;
    const host = page.find(
      (r) =>
        fact.targets.includes(r.id) && (lines.get(r.id)?.length ?? 0) < options.relationsPerExcerpt,
    );
    if (!host) continue;
    lines.set(host.id, [...(lines.get(host.id) ?? []), fact.line]);
    shown.add(fact.id);
  }
  return { lines, shown };
}

/** `fuseSurfaces`, with cited excerpts lifted or added below the search's own
 *  first documents, and their facts shown on them. Without a citation to follow
 *  it answers exactly as `fuseSurfaces`. */
export function fuseWithLinks(
  lists: Array<{ surface: RetrievalSurface; items: FusableResult[]; fallback?: boolean }>,
  route: RouteDecision,
  limit: number,
  sources: SourceLinks,
  options: SourceFusionOptions = SOURCE_FUSION,
): { results: Fused[]; graphSources?: GraphSourceReport } {
  const mainLists = lists.filter((l) => !l.fallback);
  const fallbackLists = lists.filter((l) => l.fallback);
  const fillFallback = (primary: Fused[]): Fused[] => {
    if (!fallbackLists.length || primary.length >= limit) return primary;
    const seen = new Set(primary.map((item) => item.id));
    const extras = rrfFuse(
      fallbackLists.map((l) => l.items),
      limit,
      limit,
    )
      .filter((item) => !seen.has(item.id))
      .slice(0, limit - primary.length);
    return [...primary, ...extras];
  };

  const plain = fuseSurfaces(mainLists, route, limit);
  const weighted = weightByRoute(mainLists, route);
  const excerpts = new Map<string, Excerpt>();
  mainLists.forEach(({ surface }, i) => {
    if (surface !== 'chunks') return;
    weighted[i].forEach((item, rank) => {
      excerpts.set(item.id, { item, score: rrfContribution(item, rank, limit) });
    });
  });
  const added = new Map(sources.added.filter((a) => !excerpts.has(a.id)).map((a) => [a.id, a]));

  const facts: Citing[] = [];
  const nearby: Citing[] = [];
  const gain = new Map<string, number>();
  const cite = (to: Citing[], item: FusableResult, cited: string[], worth: number) => {
    const targets = [...new Set(cited)].filter((id) => excerpts.has(id) || added.has(id));
    if (!targets.length || !(worth > 0)) return;
    for (const id of targets) {
      const weight = excerpts.has(id) ? options.boost : options.addWeight;
      gain.set(id, (gain.get(id) ?? 0) + weight * worth);
    }
    to.push({ id: item.id, line: relationLine(item, options.relationChars), targets });
  };
  mainLists.forEach(({ surface }, i) => {
    if (surface !== 'kg') return;
    weighted[i].forEach((item, rank) => {
      if (!followable(item)) return;
      const worth = rrfContribution(item, rank, limit);
      cite(facts, item, sources.links.get(item.id) ?? [], worth);
      for (const next of sources.neighbours ?? [])
        if (next.parent === item.id && followable(next.fact))
          cite(nearby, next.fact, next.targets, worth * options.neighbourWeight);
    });
  });
  if (!facts.length && !nearby.length) return { results: fillFallback(plain) };

  for (const [id, excerpt] of excerpts) excerpt.score += gain.get(id) ?? 0;
  const joining = [...added]
    .map(([id, item]) => ({ item, score: gain.get(id) ?? 0 }))
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, options.maxAdded);
  const retrieved = [...excerpts.values()];
  const kept = Math.ceil(limit * options.keepShare);
  const ranked = [
    ...retrieved.slice(0, kept),
    ...[...retrieved.slice(kept), ...joining].sort((a, b) => b.score - a.score),
  ];
  const others = plain
    .map((result, place) => ({ result, place }))
    .filter(({ result }) => !excerpts.has(result.id) && !added.has(result.id));

  // A fact leaves its own place only once it is on an excerpt of the page, and
  // keeping it takes a document's place: settle until both agree.
  let folded = new Set(facts.map((f) => f.id));
  for (;;) {
    const side = others.filter(({ result }) => !folded.has(result.id));
    const page = assemble(ranked.slice(0, Math.max(0, limit - side.length)), side);
    const direct = facts.filter((f) => folded.has(f.id));
    const { lines, shown } = attach(page, [...direct, ...nearby], options);
    if (direct.every((f) => shown.has(f.id))) {
      const results = fillFallback(
        page.map((r) => {
          const relations = lines.get(r.id);
          return relations ? { ...r, relations } : r;
        }),
      );
      const text = [...lines.values()].flat();
      return {
        results,
        graphSources: {
          relations: text.length,
          relationTokens: Math.ceil(text.reduce((n, line) => n + line.length, 0) / 4),
          addedExcerpts: results.filter((r) => added.has(r.id)).length,
        },
      };
    }
    folded = new Set(direct.filter((f) => shown.has(f.id)).map((f) => f.id));
  }
}
