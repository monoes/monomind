import type Database from 'better-sqlite3';
import { TYPE_REASON } from '../pipeline/phases/type-edges.js';
import { VALUE_REASON } from '../pipeline/phases/value-references.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { getNodesByIds, rowToNode } from '../storage/node-store.js';
import type { MonographNode } from '../types.js';
import { dispatchOf } from './dispatch-callers.js';
import { resolveNode, type SymbolCandidate } from './resolve-node.js';
import { productionFirst } from './symbol-ref.js';

// ── Output type ────────────────────────────────────────────────────────────────

export type ContextList =
  | 'callers'
  | 'viaCallers'
  | 'valueReferences'
  | 'callees'
  | 'imports'
  | 'importedBy'
  | 'extends'
  | 'implements'
  | 'extendedBy'
  | 'implementedBy'
  | 'typeUsers'
  | 'testedBy'
  | 'fileTests';

const NO_COUNTS: Record<ContextList, number> = {
  callers: 0,
  viaCallers: 0,
  valueReferences: 0,
  callees: 0,
  imports: 0,
  importedBy: 0,
  extends: 0,
  implements: 0,
  extendedBy: 0,
  implementedBy: 0,
  typeUsers: 0,
  testedBy: 0,
  fileTests: 0,
};

export interface MonographContextResult {
  node: MonographNode | null;
  callers: MonographNode[];
  /** Callers through a base type or union member (see `MonographImpactResult.viaCallers`). */
  viaCallers: MonographNode[];
  /** For each of `viaCallers`, by node id: the `Type.method` it calls. */
  via: Record<string, string>;
  /** What passes the node on as a value, without calling it. */
  valueReferences: MonographNode[];
  callees: MonographNode[];
  /** Callers and callees guessed from the name alone: unverified, not in the lists above. */
  guessedCallers: MonographNode[];
  guessedCallees: MonographNode[];
  /** How many there are of each (the lists are capped). */
  guessedCounts: { callers: number; callees: number };
  /** How many there are in each list, before the cap. */
  counts: Record<ContextList, number>;
  imports: MonographNode[];
  importedBy: MonographNode[];
  /** What a class or interface extends and implements, and who does either to it. */
  extends: MonographNode[];
  implements: MonographNode[];
  extendedBy: MonographNode[];
  implementedBy: MonographNode[];
  /** What names a type without calling, extending or implementing it. */
  typeUsers: MonographNode[];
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

/** Every related node, production code first. */
function queryRelated(
  db: Database.Database,
  nodeId: string,
  relation: string,
  inbound: boolean,
  guessed = false,
  /** Only the edges recorded with this reason. */
  reason: string | null = null,
): MonographNode[] {
  // inbound=true  → this node is the target; source nodes are the result
  // inbound=false → this node is the source; target nodes are the result
  const [filterCol, joinCol] = inbound ? ['target_id', 'source_id'] : ['source_id', 'target_id'];
  // By source, keep SQLite on the source index (see `resolvedEdgeSql`).
  const relationColumn = inbound ? 'e.relation' : '+e.relation';

  const rows = db
    .prepare(
      `SELECT DISTINCT n.* FROM nodes n JOIN edges e ON n.id = e.${joinCol}
       WHERE e.${filterCol} = ? AND ${relationColumn} = ?
         AND ${guessed ? 'NOT ' : ''}(${resolvedEdgeSql('e')})
         AND (@reason IS NULL OR e.reason = @reason)`,
    )
    .all(nodeId, relation, { reason }) as Record<string, unknown>[];

  return rows.map(rowToNode).sort(productionFirst);
}

/** The callers that name the node, and those that may dispatch to it, apart. */
function queryCallers(db: Database.Database, nodeId: string) {
  const dispatch = dispatchOf(db);
  const rows = db
    .prepare(
      `SELECT source_id AS id, reason FROM edges
       WHERE target_id = ? AND relation = 'CALLS' AND ${resolvedEdgeSql()}`,
    )
    .all(nodeId) as { id: string; reason: string | null }[];
  const direct = new Set<string>();
  const via: Record<string, string> = {};
  for (const { id, reason } of rows) {
    const union = dispatch.unionCall(reason, nodeId);
    if (union) via[id] = union;
    else direct.add(id);
  }
  for (const caller of dispatch.callers(nodeId)) via[caller.id] ??= caller.via;
  for (const id of [...direct, nodeId]) delete via[id];
  return {
    callers: getNodesByIds(db, [...direct]).sort(productionFirst),
    viaCallers: getNodesByIds(db, Object.keys(via)).sort(productionFirst),
    via,
  };
}

// ── Implementation ─────────────────────────────────────────────────────────────

/**
 * The 360° view of one symbol: who calls it, what it calls, what imports it,
 * which tests cover it, which community and processes it belongs to. Each list
 * holds `limit` nodes (default 50), production code first, and `counts` says how
 * many there are. A name that matches several definitions comes back as
 * candidates rather than a guess.
 */
export function getMonographContext(
  db: Database.Database,
  input: { name: string; filePath?: string; nodeId?: string; limit?: number },
): MonographContextResult {
  const LIMIT = input.limit ?? 50;

  // 1. Find the node — several same-named definitions are returned as
  // candidates rather than silently narrowed to one.
  const { row: nodeRow, candidates } = resolveNode(db, input);

  if (!nodeRow) {
    return {
      node: null,
      callers: [],
      viaCallers: [],
      via: {},
      valueReferences: [],
      callees: [],
      guessedCallers: [],
      guessedCallees: [],
      guessedCounts: { callers: 0, callees: 0 },
      counts: NO_COUNTS,
      imports: [],
      importedBy: [],
      extends: [],
      implements: [],
      extendedBy: [],
      implementedBy: [],
      typeUsers: [],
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
  const { callers, viaCallers, via } = queryCallers(db, nodeId);
  const callees = queryRelated(db, nodeId, 'CALLS', false);
  const guessedCallers = queryRelated(db, nodeId, 'CALLS', true, true);
  const guessedCallees = queryRelated(db, nodeId, 'CALLS', false, true);
  const imports = queryRelated(db, nodeId, 'IMPORTS', false);
  const importedBy = queryRelated(db, nodeId, 'IMPORTS', true);

  // Tests: files with a TESTS edge to this symbol, and to the file defining it.
  const testedBy = queryRelated(db, nodeId, 'TESTS', true);
  const fileRow = node.filePath
    ? (db
        .prepare("SELECT id FROM nodes WHERE label = 'File' AND file_path = ? AND id != ?")
        .get(node.filePath, nodeId) as { id: string } | undefined)
    : undefined;
  const seen = new Set(testedBy.map((t) => t.id));
  const fileTests = fileRow
    ? queryRelated(db, fileRow.id, 'TESTS', true).filter((t) => !seen.has(t.id))
    : [];
  const heritage = {
    extends: queryRelated(db, nodeId, 'EXTENDS', false),
    implements: queryRelated(db, nodeId, 'IMPLEMENTS', false),
    extendedBy: queryRelated(db, nodeId, 'EXTENDS', true),
    implementedBy: queryRelated(db, nodeId, 'IMPLEMENTS', true),
  };
  const valueReferences = queryRelated(db, nodeId, 'REFERENCES', true, false, VALUE_REASON);
  const listed = new Set(
    [...callers, ...heritage.extendedBy, ...heritage.implementedBy].map((n) => n.id),
  );
  const typeUsers = queryRelated(db, nodeId, 'REFERENCES', true, false, TYPE_REASON).filter(
    (n) => !listed.has(n.id),
  );
  const calls = { callers, viaCallers, valueReferences, callees, typeUsers };
  const lists = { ...calls, imports, importedBy, testedBy, fileTests, ...heritage };
  const counts = { ...NO_COUNTS };
  for (const key of Object.keys(lists) as ContextList[]) counts[key] = lists[key].length;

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
    callers: callers.slice(0, LIMIT),
    viaCallers: viaCallers.slice(0, LIMIT),
    via,
    valueReferences: valueReferences.slice(0, LIMIT),
    callees: callees.slice(0, LIMIT),
    guessedCallers: guessedCallers.slice(0, LIMIT),
    guessedCallees: guessedCallees.slice(0, LIMIT),
    guessedCounts: { callers: guessedCallers.length, callees: guessedCallees.length },
    counts,
    imports: imports.slice(0, LIMIT),
    importedBy: importedBy.slice(0, LIMIT),
    extends: heritage.extends.slice(0, LIMIT),
    implements: heritage.implements.slice(0, LIMIT),
    extendedBy: heritage.extendedBy.slice(0, LIMIT),
    implementedBy: heritage.implementedBy.slice(0, LIMIT),
    typeUsers: typeUsers.slice(0, LIMIT),
    testedBy: testedBy.slice(0, LIMIT),
    fileTests: fileTests.slice(0, LIMIT),
    community,
    inProcesses: processRows,
    ambiguous: false,
    candidates: [],
  };
}
