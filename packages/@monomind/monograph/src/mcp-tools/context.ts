import type Database from 'better-sqlite3';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { rowToNode } from '../storage/node-store.js';
import type { MonographNode } from '../types.js';
import { resolveNodeByName, type SymbolCandidate } from './resolve-node.js';

// ── Output type ────────────────────────────────────────────────────────────────

export interface MonographContextResult {
  node: MonographNode | null;
  callers: MonographNode[];
  callees: MonographNode[];
  /** Callers and callees guessed from the name alone: unverified, not in the lists above. */
  guessedCallers: MonographNode[];
  guessedCallees: MonographNode[];
  /** How many there are of each (the lists are capped). */
  guessedCounts: { callers: number; callees: number };
  imports: MonographNode[];
  importedBy: MonographNode[];
  /** What a class or interface extends and implements, and who does either to it. */
  extends: MonographNode[];
  implements: MonographNode[];
  extendedBy: MonographNode[];
  implementedBy: MonographNode[];
  /** Test files that call this symbol directly (TESTS edges to the node). */
  testedBy: MonographNode[];
  /** Test files that import this symbol's file — coarser than `testedBy`. */
  fileTests: MonographNode[];
  community: { id: number; label?: string } | null;
  inProcesses: Array<{ id: string; name: string }>;
  /** True when `name` matched several nodes and nothing narrowed it to one. */
  ambiguous?: boolean;
  /** Populated when ambiguous (non-test first) — re-query with `nodeId` or `filePath`. */
  candidates?: SymbolCandidate[];
}

// ── Shared helper: query related nodes by edge relation and direction ──────────

function queryRelated(
  db: Database.Database,
  nodeId: string,
  relation: string,
  inbound: boolean,
  limit = 50,
  guessed = false,
): MonographNode[] {
  // inbound=true  → this node is the target; source nodes are the result
  // inbound=false → this node is the source; target nodes are the result
  const [filterCol, joinCol] = inbound ? ['target_id', 'source_id'] : ['source_id', 'target_id'];
  // By source, keep SQLite on the source index (see `resolvedEdgeSql`).
  const relationColumn = inbound ? 'e.relation' : '+e.relation';

  const rows = db
    .prepare(
      `SELECT n.* FROM nodes n JOIN edges e ON n.id = e.${joinCol}
       WHERE e.${filterCol} = ? AND ${relationColumn} = ?
         AND ${guessed ? 'NOT ' : ''}(${resolvedEdgeSql('e')}) LIMIT ?`,
    )
    .all(nodeId, relation, limit) as Record<string, unknown>[];

  return rows.map(rowToNode);
}

// ── Implementation ─────────────────────────────────────────────────────────────

/**
 * The 360° view of one symbol: who calls it, what it calls, what imports it,
 * which tests cover it, which community and processes it belongs to. A name
 * that matches several definitions comes back as candidates rather than a guess.
 */
export function getMonographContext(
  db: Database.Database,
  input: { name: string; filePath?: string; nodeId?: string },
): MonographContextResult {
  const LIMIT = 50;

  // 1. Find the node — several same-named definitions are returned as
  // candidates rather than silently narrowed to one.
  const { row: nodeRow, candidates } = input.nodeId
    ? {
        row: db.prepare('SELECT * FROM nodes WHERE id = ?').get(input.nodeId) as
          | Record<string, unknown>
          | undefined,
        candidates: [],
      }
    : resolveNodeByName(db, input.name, input.filePath);

  if (!nodeRow) {
    return {
      node: null,
      callers: [],
      callees: [],
      guessedCallers: [],
      guessedCallees: [],
      guessedCounts: { callers: 0, callees: 0 },
      imports: [],
      importedBy: [],
      extends: [],
      implements: [],
      extendedBy: [],
      implementedBy: [],
      testedBy: [],
      fileTests: [],
      community: null,
      inProcesses: [],
      ambiguous: candidates.length > 1,
      candidates,
    };
  }

  const node = rowToNode(nodeRow);
  const nodeId = node.id;

  // 2–5. Callers / callees / imports / importedBy via shared helper
  const callers = queryRelated(db, nodeId, 'CALLS', true, LIMIT);
  const callees = queryRelated(db, nodeId, 'CALLS', false, LIMIT);
  const guessedCallers = queryRelated(db, nodeId, 'CALLS', true, LIMIT, true);
  const guessedCallees = queryRelated(db, nodeId, 'CALLS', false, LIMIT, true);
  const countGuessed = (column: 'source_id' | 'target_id'): number =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM edges WHERE ${column} = ? AND +relation = 'CALLS'
             AND NOT (${resolvedEdgeSql()})`,
        )
        .get(nodeId) as { n: number }
    ).n;
  const imports = queryRelated(db, nodeId, 'IMPORTS', false, LIMIT);
  const importedBy = queryRelated(db, nodeId, 'IMPORTS', true, LIMIT);

  // Tests: files with a TESTS edge to this symbol, and to the file defining it.
  const testedBy = queryRelated(db, nodeId, 'TESTS', true, LIMIT);
  const fileRow = node.filePath
    ? (db
        .prepare("SELECT id FROM nodes WHERE label = 'File' AND file_path = ? AND id != ?")
        .get(node.filePath, nodeId) as { id: string } | undefined)
    : undefined;
  const seen = new Set(testedBy.map((t) => t.id));
  const fileTests = fileRow
    ? queryRelated(db, fileRow.id, 'TESTS', true, LIMIT).filter((t) => !seen.has(t.id))
    : [];

  // 6. Community: from node's community_id field
  let community: { id: number; label?: string } | null = null;
  if (node.communityId != null) {
    const commRow = db
      .prepare('SELECT id, label FROM communities WHERE id = ?')
      .get(node.communityId) as { id: number; label?: string } | undefined;
    community = commRow ?? { id: node.communityId };
  }

  // 7. inProcesses: processes that contain this node as a step
  // STEP_IN_PROCESS edge goes: process → step_symbol
  const processRows = db
    .prepare(
      `SELECT n.id, n.name FROM nodes n JOIN edges e ON n.id = e.source_id
       WHERE e.target_id = ? AND e.relation = 'STEP_IN_PROCESS' LIMIT ?`,
    )
    .all(nodeId, LIMIT) as Array<{ id: string; name: string }>;

  return {
    node,
    callers,
    callees,
    guessedCallers,
    guessedCallees,
    guessedCounts: { callers: countGuessed('target_id'), callees: countGuessed('source_id') },
    imports,
    importedBy,
    extends: queryRelated(db, nodeId, 'EXTENDS', false, LIMIT),
    implements: queryRelated(db, nodeId, 'IMPLEMENTS', false, LIMIT),
    extendedBy: queryRelated(db, nodeId, 'EXTENDS', true, LIMIT),
    implementedBy: queryRelated(db, nodeId, 'IMPLEMENTS', true, LIMIT),
    testedBy,
    fileTests,
    community,
    inProcesses: processRows,
    ambiguous: false,
    candidates: [],
  };
}
