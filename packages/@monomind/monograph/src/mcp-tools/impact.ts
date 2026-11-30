import type Database from 'better-sqlite3';
import { VALUE_REASON } from '../pipeline/phases/value-references.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { getNodesByIds, rowToNode } from '../storage/node-store.js';
import { type RankedTest, rankAffectedTests } from '../test-impact/select.js';
import type { MonographNode } from '../types.js';
import { dispatchOf } from './dispatch-callers.js';
import { resolveNode, type SymbolCandidate } from './resolve-node.js';

// ── Risk level ─────────────────────────────────────────────────────────────────

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export function computeRiskLevel(riskScore: number): RiskLevel {
  if (riskScore > 0.75) return 'CRITICAL';
  if (riskScore > 0.5) return 'HIGH';
  if (riskScore > 0.25) return 'MEDIUM';
  return 'LOW';
}

// ── Options ────────────────────────────────────────────────────────────────────

export interface ImpactOptions {
  minConfidenceScore?: number;
  relationTypes?: string[];
  maxDepth?: number;
}

// ── Output type ────────────────────────────────────────────────────────────────

export interface MonographImpactResult {
  node: MonographNode | null;
  directCallers: MonographNode[];
  /**
   * Callers that name a base type or union member instead: their call may
   * dispatch to the node. Not in `directCallers`.
   */
  viaCallers: MonographNode[];
  /** For each of `viaCallers`, by node id: the `Type.method` it calls. */
  via: Record<string, string>;
  /**
   * What passes the node on as a value, without calling it. Not in
   * `directCallers`.
   */
  valueReferences: MonographNode[];
  transitiveCallers: Array<{ depth: number; nodes: MonographNode[] }>;
  affectedFiles: string[];
  /** Test files to run after a change to the node, the closest first. */
  affectedTests: string[];
  /** The same tests, each with how it reaches the node (its tier). */
  rankedTests: RankedTest[];
  /** The base members the node overrides or implements, as `Type.method`. */
  overrides: string[];
  /**
   * True while callers may be missing: a file imports the node, or its module,
   * with no call traced, or the node overrides a member other code may call.
   */
  possiblyIncomplete: boolean;
  /** Those files. */
  untracedImporters: string[];
  /**
   * Direct callers guessed from the name alone (`AMBIGUOUS` calls): unverified,
   * and left out of the caller lists, files, tests and risk, whatever the options.
   */
  guessedCallers: MonographNode[];
  riskScore: number;
  riskLevel: RiskLevel;
  /** True when `name` matched several nodes and nothing narrowed it to one. */
  ambiguous?: boolean;
  /** Populated when ambiguous (non-test first) — re-query with `nodeId` or `filePath`. */
  candidates?: SymbolCandidate[];
}

/** The answer about a node that was not found. */
const nothingReached = (): Omit<MonographImpactResult, 'node'> => ({
  directCallers: [],
  viaCallers: [],
  via: {},
  valueReferences: [],
  transitiveCallers: [],
  affectedFiles: [],
  affectedTests: [],
  rankedTests: [],
  overrides: [],
  possiblyIncomplete: false,
  untracedImporters: [],
  guessedCallers: [],
  riskScore: 0,
  riskLevel: 'LOW',
});

// ── Reverse BFS on CALLS edges ────────────────────────────────────────────────

/**
 * How a node reaches the one before it: by name, through a base type or union,
 * or by passing it on as a value.
 */
type Kind = 'direct' | 'via' | 'value';
/** The closest kinds first: a node reached several ways at one depth keeps the first. */
const KIND_RANK: Record<Kind, number> = { direct: 0, via: 1, value: 2 };

interface Reached {
  depth: number;
  kind: Kind;
  /** With `via`: the `Type.method` the call names. */
  via?: string;
}

function reverseBfs(
  startNodeId: string,
  db: Database.Database,
  maxDepth: number,
  options: ImpactOptions = {},
): Map<string, Reached> {
  const visited = new Map<string, Reached>([[startNodeId, { depth: 0, kind: 'direct' }]]);
  const queue: Array<{ id: string; depth: number }> = [{ id: startNodeId, depth: 0 }];
  const dispatch = dispatchOf(db);
  const reach = (id: string, found: Reached): void => {
    const known = visited.get(id);
    if (!known) {
      visited.set(id, found);
      queue.push({ id, depth: found.depth });
    } else if (known.depth === found.depth && KIND_RANK[found.kind] < KIND_RANK[known.kind]) {
      visited.set(id, found);
    }
  };

  // Default to a broad set of relation types, not just CALLS — a class extended
  // in 20 files, or a function only ever referenced via import/re-export (never
  // directly called), should still show up in the blast radius. A narrow default
  // reports "0 symbols affected, risk LOW" for changes that are anything but low
  // risk. Callers that need the old narrow/fast behavior can still pass
  // relationTypes: ['CALLS'] explicitly.
  const relations = options.relationTypes ?? [
    'CALLS',
    'IMPORTS',
    'REFERENCES',
    'EXTENDS',
    'IMPLEMENTS',
    'RE_EXPORTS',
  ];
  const placeholders = relations.map(() => '?').join(',');
  const baseQuery = `SELECT source_id, reason FROM edges
    WHERE target_id = ? AND relation IN (${placeholders}) AND ${resolvedEdgeSql()}`;
  const query =
    options.minConfidenceScore !== undefined ? `${baseQuery} AND confidence_score >= ?` : baseQuery;

  const stmt = db.prepare(query);

  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;

    const params: unknown[] = [id, ...relations];
    if (options.minConfidenceScore !== undefined) {
      params.push(options.minConfidenceScore);
    }
    const callers = stmt.all(...params) as Array<{ source_id: string; reason: string | null }>;
    for (const { source_id, reason } of callers) {
      const via = dispatch.unionCall(reason, id);
      const kind = reason === VALUE_REASON ? 'value' : via ? 'via' : 'direct';
      reach(source_id, { depth: depth + 1, kind, ...(via ? { via } : {}) });
    }
    if (!relations.includes('CALLS')) continue;
    for (const caller of dispatch.callers(id)) {
      if (caller.score < (options.minConfidenceScore ?? 0)) continue;
      reach(caller.id, { depth: depth + 1, kind: 'via', via: caller.via });
    }
  }

  return visited;
}

/** The symbols that call, import or extend a node directly, or may dispatch to it. */
export function directDependentsOf(db: Database.Database, nodeId: string): MonographNode[] {
  const reached = [...reverseBfs(nodeId, db, 1).keys()];
  return getNodesByIds(
    db,
    reached.filter((id) => id !== nodeId),
  );
}

// ── Implementation ─────────────────────────────────────────────────────────────

/**
 * "What breaks if I change this?" — walks outward from a symbol through its
 * callers, importers, references and subclasses. Returns the affected symbols
 * by distance, the affected files, the tests that cover any of them
 * (`affectedTests`) and a risk level. A name that matches several definitions
 * comes back as candidates rather than a guess.
 */
export function getMonographImpact(
  db: Database.Database,
  input: { name: string; filePath?: string; nodeId?: string; depth?: number },
): MonographImpactResult {
  const maxDepth = Math.min(input.depth ?? 3, 6);

  // Find the node. Several same-named definitions (say, a test mock) are not
  // silently narrowed to one — a wrong "0 callers, LOW" is worse than asking.
  const { row: nodeRow, candidates } = resolveNode(db, input);

  if (!nodeRow) {
    return {
      node: null,
      ...nothingReached(),
      ambiguous: candidates.length > 1,
      candidates,
    };
  }

  const node = rowToNode(nodeRow);
  const nodeId = node.id;

  // Reverse BFS to find all callers (depth 0 = start node)
  const visited = reverseBfs(nodeId, db, maxDepth, {});
  const result = extractCallerResult(db, nodeId, visited, maxDepth);
  return { node, ...result, ambiguous: false, candidates: [] };
}

// ── Shared helper: turn a visited map into structured caller lists ─────────────

function extractCallerResult(
  db: Database.Database,
  startNodeId: string,
  visited: Map<string, Reached>,
  maxDepth: number,
): Omit<MonographImpactResult, 'node'> {
  const directCallerIds: string[] = [];
  const valueIds: string[] = [];
  const via: Record<string, string> = {};
  const byDepth = new Map<number, string[]>();

  for (const [id, { depth, kind, via: through }] of visited.entries()) {
    if (id === startNodeId) continue;
    if (depth === 1) {
      if (kind === 'via') via[id] = through!;
      else if (kind === 'value') valueIds.push(id);
      else directCallerIds.push(id);
    } else {
      const existing = byDepth.get(depth) ?? [];
      existing.push(id);
      byDepth.set(depth, existing);
    }
  }

  const directCallers = getNodesByIds(db, directCallerIds);
  const viaCallers = getNodesByIds(db, Object.keys(via));
  const valueReferences = getNodesByIds(db, valueIds);

  const transitiveCallers: Array<{ depth: number; nodes: MonographNode[] }> = [];
  const sortedDepths = Array.from(byDepth.keys()).sort((a, b) => a - b);
  for (const depth of sortedDepths) {
    transitiveCallers.push({ depth, nodes: getNodesByIds(db, byDepth.get(depth)!) });
  }

  const allAffectedNodes = [
    ...directCallers,
    ...viaCallers,
    ...valueReferences,
    ...transitiveCallers.flatMap((t) => t.nodes),
  ];
  const affectedFiles = [
    ...new Set(allAffectedNodes.map((n) => n.filePath).filter((p): p is string => p != null)),
  ];

  const own = db.prepare('SELECT file_path FROM nodes WHERE id = ?').get(startNodeId) as
    | { file_path: string | null }
    | undefined;
  const rankedTests = rankAffectedTests(db, {
    targets: [startNodeId],
    files: own?.file_path ? [own.file_path] : [],
    depth: maxDepth,
  });

  const totalCallerCount = visited.size - 1; // exclude start node
  const rawScore = Math.min(Math.log2(totalCallerCount + 1), 10);
  const riskScore = rawScore / 10;

  const untracedImporters = findUntracedImporters(db, startNodeId);
  const overrides = dispatchOf(db).overrides(startNodeId);

  return {
    directCallers,
    viaCallers,
    via,
    valueReferences,
    transitiveCallers,
    affectedFiles,
    affectedTests: rankedTests.map((t) => t.filePath),
    rankedTests,
    overrides,
    possiblyIncomplete: untracedImporters.length > 0 || overrides.length > 0,
    untracedImporters,
    guessedCallers: findGuessedCallers(db, startNodeId, visited),
    riskScore,
    riskLevel: computeRiskLevel(riskScore),
  };
}

/** Direct callers by an `AMBIGUOUS` edge that no resolved path already lists. */
function findGuessedCallers(
  db: Database.Database,
  nodeId: string,
  visited: Map<string, Reached>,
): MonographNode[] {
  const rows = db
    .prepare(
      `SELECT source_id FROM edges WHERE target_id = ? AND relation = 'CALLS'
         AND NOT (${resolvedEdgeSql()})`,
    )
    .all(nodeId) as { source_id: string }[];
  const ids = [...new Set(rows.map((r) => r.source_id))].filter((id) => !visited.has(id));
  return getNodesByIds(db, ids);
}

/**
 * Files recorded as importing, with no call traced, the node, its file (the
 * module as a whole) or, for a method, its class. For a File node: anything in it.
 */
function findUntracedImporters(db: Database.Database, nodeId: string): string[] {
  const rows = db
    .prepare(
      `WITH start AS (SELECT id, label, file_path FROM nodes WHERE id = ?)
       SELECT DISTINCT f.value AS p
       FROM nodes n, start s, json_each(n.properties, '$.untracedImporters') f
       WHERE n.file_path = s.file_path AND json_valid(n.properties)
         AND (s.label = 'File' OR n.id = s.id OR n.label = 'File' OR (
           n.label = 'Class' AND n.id IN
             (SELECT source_id FROM edges WHERE target_id = s.id AND relation = 'CONTAINS')))
       ORDER BY p`,
    )
    .all(nodeId) as { p: string }[];
  return rows.map((r) => r.p);
}

// ── id-based impact with filtering options ────────────────────────────────────

export async function monographImpact(
  db: Database.Database,
  nodeId: string,
  options: ImpactOptions = {},
): Promise<MonographImpactResult> {
  const maxDepth = Math.min(options.maxDepth ?? 3, 6);

  const nodeRow = db.prepare('SELECT * FROM nodes WHERE id = ? LIMIT 1').get(nodeId) as
    | Record<string, unknown>
    | undefined;

  if (!nodeRow) return { node: null, ...nothingReached() };

  const node = rowToNode(nodeRow);
  const visited = reverseBfs(nodeId, db, maxDepth, options);
  return { node, ...extractCallerResult(db, nodeId, visited, maxDepth) };
}
