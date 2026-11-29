// ── Shortest path between two symbols (#882) ─────────────────────────────────

import type Database from 'better-sqlite3';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { getNodesByIds, rowToNode } from '../storage/node-store.js';
import type { MonographNode } from '../types.js';
import { resolveNode, type SymbolCandidate } from './resolve-node.js';

export interface PathHop {
  from: MonographNode;
  to: MonographNode;
  relation: string;
  /** A call matched by name only: unverified. */
  guessed: boolean;
}

export interface SymbolPathResult {
  source: MonographNode | null;
  target: MonographNode | null;
  /** The first argument that did not resolve to one node. */
  unresolved?: { argument: 'source' | 'target'; candidates: SymbolCandidate[] };
  /** The hops from source to target; null when there is no such path. */
  hops: PathHop[] | null;
}

export interface SymbolPathInput {
  /** A node id, a `path:Qualified.Name` id or a name. */
  source: string;
  target: string;
  /** Default 6. */
  maxDepth?: number;
  /** Follow only these relations. Default: all but the derived groupings. */
  relations?: string[];
}

/** Groupings derived by the build: two members of a process or community do not depend on each other. */
const DERIVED_RELATIONS = ['CO_OCCURS', 'STEP_IN_PROCESS', 'ENTRY_POINT_OF', 'MEMBER_OF'];

interface Step {
  from: string;
  relation: string;
  guessed: boolean;
}

/** Breadth-first along edge direction; the step each reached node was reached by. */
function search(
  db: Database.Database,
  sourceId: string,
  targetId: string,
  input: SymbolPathInput,
  withGuesses: boolean,
): Map<string, Step> | null {
  const wanted = input.relations?.length ? input.relations : undefined;
  const list = wanted ?? DERIVED_RELATIONS;
  // `+relation` keeps SQLite on the source index (see `resolvedEdgeSql`).
  const outgoing = db.prepare(
    `SELECT target_id, relation, NOT (${resolvedEdgeSql()}) AS guessed FROM edges
     WHERE source_id = ? AND +relation ${wanted ? '' : 'NOT '}IN (${list.map(() => '?').join(',')})
       ${withGuesses ? '' : `AND ${resolvedEdgeSql()}`}
     ORDER BY guessed, relation != 'CALLS', relation, target_id`,
  );
  const reached = new Map<string, Step>();
  let frontier = [sourceId];
  for (let depth = 0; depth < (input.maxDepth ?? 6) && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const from of frontier) {
      const rows = outgoing.all(from, ...list) as {
        target_id: string;
        relation: string;
        guessed: number;
      }[];
      for (const row of rows) {
        if (row.target_id === sourceId || reached.has(row.target_id)) continue;
        reached.set(row.target_id, { from, relation: row.relation, guessed: row.guessed === 1 });
        if (row.target_id === targetId) return reached;
        next.push(row.target_id);
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * The shortest path from one symbol to another. Resolved edges are preferred; a
 * path through guessed calls is returned only when there is no other, with
 * those hops marked.
 */
export function findSymbolPath(db: Database.Database, input: SymbolPathInput): SymbolPathResult {
  const ends: MonographNode[] = [];
  for (const argument of ['source', 'target'] as const) {
    const ref = input[argument];
    let found = resolveNode(db, { nodeId: ref });
    if (!found.row && found.candidates.length === 0) found = resolveNode(db, { name: ref });
    if (!found.row) {
      return {
        source: ends[0] ?? null,
        target: null,
        unresolved: { argument, candidates: found.candidates },
        hops: null,
      };
    }
    ends.push(rowToNode(found.row));
  }
  const [source, target] = ends as [MonographNode, MonographNode];
  if (source.id === target.id) return { source, target, hops: [] };

  const reached =
    search(db, source.id, target.id, input, false) ?? search(db, source.id, target.id, input, true);
  if (!reached) return { source, target, hops: null };

  const steps: Array<Step & { to: string }> = [];
  for (let to = target.id; to !== source.id; ) {
    const step = reached.get(to)!;
    steps.unshift({ ...step, to });
    to = step.from;
  }
  const ids = [source.id, ...steps.map((s) => s.to)];
  const nodes = new Map(getNodesByIds(db, ids).map((n) => [n.id, n]));
  const hops = steps.map((s) => ({
    from: nodes.get(s.from)!,
    to: nodes.get(s.to)!,
    relation: s.relation,
    guessed: s.guessed,
  }));
  return { source, target, hops };
}
