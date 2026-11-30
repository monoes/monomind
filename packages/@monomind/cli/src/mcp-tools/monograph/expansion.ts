// ── One-hop neighbor expansion of monograph_query ───────────────────────────
//
// This is not PageRank: nothing iterates. A direct hit hands part of its score
// to what is one edge away — most to its callers, less to its container, least
// to what it calls — a neighbor with many edges gets less, and the highest
// share a neighbor receives is its score. Guessed calls and every other
// relation (imports, type references, documents) are not followed.
//
// Scores follow monograph's convention: higher is better, never negative.

/** A direct search hit used to seed the expansion. */
export type SeedNode = {
  id: string;
  name: string;
  label: string;
  filePath: string;
  startLine: number | null;
  score: number;
};

/** @deprecated Use {@link SeedNode}. */
export type PprScoredNode = SeedNode;

export type ExpandedNode = SeedNode & {
  /**
   * True when the node was NOT a direct search hit — it is in the result set
   * only because it is next to a direct hit. Supporting context, not a match.
   */
  isSupportingContext: boolean;
  /**
   * True when the displayed score is higher than the node's own direct-match
   * score because a neighbor raised it. A node with this set must not be
   * reported as a plain lexical match — its rank is not purely its own.
   */
  scoreRaisedByNeighbors: boolean;
};

/** Hard caps so expansion stays bounded regardless of graph shape. */
export const MAX_EXPANSION_EDGES = 5_000;
export const MAX_SUPPORTING_NODES = 200;
export const DEFAULT_EXPANSION_DAMPING = 0.5;

/** A neighbor's share of `damping`, by how it relates to the hit (measured in #890). */
const CALLER_WEIGHT = 1;
const CONTAINER_WEIGHT = 0.8;
const CALLEE_WEIGHT = 0.2;
/** Edges a neighbor may have before its share shrinks (by the square root). */
export const HUB_DEGREE = 25;

const CHUNK = 500;

/**
 * Coerce a caller-supplied damping factor into [0, 1].
 * Non-finite input (NaN, Infinity, a non-number from an MCP client) falls back
 * to the default rather than silently poisoning every propagated score.
 */
export function normalizeExpansionDamping(damping: unknown): number {
  if (typeof damping !== 'number' || !Number.isFinite(damping)) return DEFAULT_EXPANSION_DAMPING;
  return Math.min(1, Math.max(0, damping));
}

/** Runs `sql` (with one `IN (?)` list) over `ids` in chunks. */
function inChunks<T>(db: any, sql: (marks: string) => string, ids: readonly string[]): T[] {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    rows.push(...(db.prepare(sql(chunk.map(() => '?').join(','))).all(...chunk) as T[]));
  }
  return rows;
}

/**
 * The share of `damping` each neighbor of each seed gets: `[seed, neighbor,
 * weight]`, for callers and containers (edges into the seed) and callees.
 */
function neighborsOf(db: any, seedIds: readonly string[]): Array<[string, string, number]> {
  const found: Array<[string, string, number]> = [];
  const follow = (inbound: boolean, relations: string): void => {
    const [seedColumn, otherColumn] = inbound
      ? ['target_id', 'source_id']
      : ['source_id', 'target_id'];
    const rows = inChunks<{ seed: string; other: string; relation: string }>(
      db,
      (marks) =>
        `SELECT ${seedColumn} AS seed, ${otherColumn} AS other, relation FROM edges
         WHERE ${seedColumn} IN (${marks}) AND relation IN (${relations})
           AND NOT (relation = 'CALLS' AND confidence = 'AMBIGUOUS')
         LIMIT ${MAX_EXPANSION_EDGES}`,
      seedIds,
    );
    for (const { seed, other, relation } of rows) {
      const call = inbound ? CALLER_WEIGHT : CALLEE_WEIGHT;
      found.push([seed, other, relation === 'CALLS' ? call : CONTAINER_WEIGHT]);
    }
  };
  follow(true, "'CALLS', 'CONTAINS', 'HAS_METHOD'");
  follow(false, "'CALLS'");
  return found.slice(0, MAX_EXPANSION_EDGES);
}

/** What a neighbor keeps of its share, by how many edges it has. */
function hubFactors(db: any, ids: readonly string[]): Map<string, number> {
  const degree = new Map<string, number>();
  for (const column of ['source_id', 'target_id']) {
    const rows = inChunks<{ id: string; n: number }>(
      db,
      (marks) =>
        `SELECT ${column} AS id, COUNT(*) AS n FROM edges
         WHERE ${column} IN (${marks}) GROUP BY ${column}`,
      ids,
    );
    for (const { id, n } of rows) degree.set(id, (degree.get(id) ?? 0) + n);
  }
  return new Map(
    [...degree].map(([id, n]) => [id, n > HUB_DEGREE ? Math.sqrt(HUB_DEGREE / n) : 1]),
  );
}

/**
 * Expand one hop from `seedNodes` and merge the neighbors in as supporting
 * context.
 *
 * `options.label`, when set, is reapplied AFTER expansion: a filtered query
 * must not return an off-label node just because an on-label hit points at it.
 */
export function expandWithNeighbors(
  db: any,
  seedNodes: SeedNode[],
  damping: number,
  maxResults: number,
  options: { label?: string } = {},
): ExpandedNode[] {
  const factor = normalizeExpansionDamping(damping);
  const { label } = options;
  const seedScore = new Map(seedNodes.map((r) => [r.id, r.score]));
  const neighbors = neighborsOf(db, [...seedScore.keys()]);
  const hubs = hubFactors(db, [...new Set(neighbors.map(([, other]) => other))]);

  // Boost contributed by neighbors, keyed by node id. Kept separate from each
  // seed's own score so we can tell "raised by a neighbor" from "ranked on its
  // own merits" when reporting.
  const neighborBoost = new Map<string, number>();
  for (const [seed, other, weight] of neighbors) {
    const boost = (seedScore.get(seed) ?? 0) * factor * weight * (hubs.get(other) ?? 1);
    neighborBoost.set(other, Math.max(neighborBoost.get(other) ?? 0, boost));
  }

  const ranked: ExpandedNode[] = seedNodes.map((r) => {
    const boost = neighborBoost.get(r.id) ?? 0;
    return {
      ...r,
      score: Math.max(r.score, boost),
      isSupportingContext: false,
      scoreRaisedByNeighbors: boost > r.score,
    };
  });

  // Bound the expansion: keep only the highest-boosted non-seed nodes.
  const supportingIds = [...neighborBoost.keys()]
    .filter((id) => !seedScore.has(id))
    .sort((a, b) => (neighborBoost.get(b) ?? 0) - (neighborBoost.get(a) ?? 0))
    .slice(0, MAX_SUPPORTING_NODES);

  const rows = inChunks<{
    id: string;
    name: string;
    label: string;
    file_path: string;
    start_line: number | null;
  }>(
    db,
    (marks) => `SELECT id, name, label, file_path, start_line FROM nodes WHERE id IN (${marks})`,
    supportingIds,
  );
  for (const row of rows) {
    ranked.push({
      id: row.id,
      name: row.name,
      label: row.label,
      filePath: row.file_path,
      startLine: row.start_line,
      score: neighborBoost.get(row.id) ?? 0,
      isSupportingContext: true,
      scoreRaisedByNeighbors: true,
    });
  }

  // Reapply the caller's label filter AFTER expansion — a `label: Function`
  // query previously leaked a Document in via a neighbor edge.
  const filtered = label ? ranked.filter((r) => r.label === label) : ranked;

  return byScoreKeepingSearchOrder(filtered).slice(0, maxResults);
}

/**
 * Neighbors take their place among the direct hits by score; the direct hits
 * stay in the search's order, which is not always the order of their scores
 * (an exact name is pinned first).
 */
function byScoreKeepingSearchOrder(nodes: ExpandedNode[]): ExpandedNode[] {
  const direct = nodes.filter((n) => !n.isSupportingContext);
  // A direct hit ranks at least as high as every direct hit after it.
  const keys = new Array<number>(direct.length);
  for (let i = direct.length - 1, best = 0; i >= 0; i--) {
    best = Math.max(best, direct[i]!.score);
    keys[i] = best;
  }
  const support = nodes.filter((n) => n.isSupportingContext).sort((a, b) => b.score - a.score);
  const out: ExpandedNode[] = [];
  let next = 0;
  direct.forEach((hit, i) => {
    while (next < support.length && support[next]!.score > keys[i]!) out.push(support[next++]!);
    out.push(hit);
  });
  return [...out, ...support.slice(next)];
}
