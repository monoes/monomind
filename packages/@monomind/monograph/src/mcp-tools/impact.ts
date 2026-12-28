import type Database from 'better-sqlite3';
import { TYPE_REASON } from '../pipeline/phases/type-edges.js';
import { VALUE_REASON } from '../pipeline/phases/value-references.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { getNodesByIds, rowToNode } from '../storage/node-store.js';
import { type RankedTest, selectAffectedTests } from '../test-impact/select.js';
import type { MonographNode } from '../types.js';
import { dispatchOf } from './dispatch-callers.js';
import { isDocumentFile } from './doc-rank.js';
import { findMentionedTests } from './mentioned-tests.js';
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
  includeDistant?: boolean;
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
  /**
   * For those of `directCallers` that extend or implement the node, or only name
   * it as a type: by node id, which.
   */
  directKinds: Record<string, DirectKind>;
  /**
   * What reaches the node only through type references, beyond its direct users.
   * Not callers: left out of the files, tests and risk.
   */
  typeDependents: Array<{ depth: number; nodes: MonographNode[] }>;
  /** Documents that mention the node. Not callers. */
  documents: MonographNode[];
  affectedFiles: string[];
  /** Test files to run after a change to the node, the closest first. */
  affectedTests: string[];
  /** The same tests, each with how it reaches the node (its tier). */
  rankedTests: RankedTest[];
  /**
   * When `rankedTests` is empty: indexed test files whose body mentions the
   * symbol or its source file name (text match only, not statically traced).
   */
  mentionedTests: string[];
  /** Distant tests excluded because `includeDistant` was not set. */
  omittedDistantTests: number;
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
  directKinds: {},
  typeDependents: [],
  documents: [],
  affectedFiles: [],
  affectedTests: [],
  rankedTests: [],
  mentionedTests: [],
  omittedDistantTests: 0,
  overrides: [],
  possiblyIncomplete: false,
  untracedImporters: [],
  guessedCallers: [],
  riskScore: 0,
  riskLevel: 'LOW',
});

// ── Reverse BFS on CALLS edges ────────────────────────────────────────────────

/** A direct caller's tie to the node, when it is not a call or a plain use. */
export type DirectKind = 'extends' | 'implements' | 'type';

/**
 * How a node reaches the one before it: as its subclass or implementer, by name,
 * through a base type or union, by passing it on as a value, or by naming it as
 * a type.
 */
type Kind = DirectKind | 'direct' | 'via' | 'value';
/** The closest kinds first: a node reached several ways at one depth keeps the first. */
const KIND_RANK: Record<Kind, number> = {
  extends: 0,
  implements: 1,
  direct: 2,
  via: 3,
  value: 4,
  type: 5,
};

interface Reached {
  depth: number;
  kind: Kind;
  /** With `via`: the `Type.method` the call names. */
  via?: string;
}

const DOCUMENT_LABELS = new Set(['Document', 'Section', 'Concept']);

interface Source {
  id: string;
  relation: string;
  reason: string | null;
  label: string;
  filePath: string | null;
}

/** Documentation may mention a symbol, but never calls it. */
const isDocument = (source: Source): boolean =>
  DOCUMENT_LABELS.has(source.label) || isDocumentFile(source.filePath ?? '');

/** The columns of a `Source`, for an edge `e` and its source node `s`. */
const SOURCE_COLUMNS = `e.source_id AS id, e.relation AS relation, e.reason AS reason,
  s.label AS label, s.file_path AS filePath`;

function kindOf(relation: string, reason: string | null): Kind {
  if (relation === 'EXTENDS') return 'extends';
  if (relation === 'IMPLEMENTS') return 'implements';
  if (reason === VALUE_REASON) return 'value';
  return reason === TYPE_REASON ? 'type' : 'direct';
}

/** The nodes reaching `startNodeId`; documents are never among them (see `documentsOf`). */
function reverseBfs(
  startNodeId: string,
  db: Database.Database,
  maxDepth: number,
  options: ImpactOptions = {},
  /** Whether to follow references that only name a type. */
  typeReferences = true,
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
  const baseQuery = `SELECT ${SOURCE_COLUMNS} FROM edges e JOIN nodes s ON s.id = e.source_id
    WHERE e.target_id = ? AND e.relation IN (${placeholders}) AND ${resolvedEdgeSql('e')}`;
  const query =
    options.minConfidenceScore !== undefined
      ? `${baseQuery} AND e.confidence_score >= ?`
      : baseQuery;

  const stmt = db.prepare(query);

  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;

    const params: unknown[] = [id, ...relations];
    if (options.minConfidenceScore !== undefined) {
      params.push(options.minConfidenceScore);
    }
    for (const source of stmt.all(...params) as Source[]) {
      if (isDocument(source)) continue;
      const via = dispatch.unionCall(source.reason, id);
      const kind = via ? 'via' : kindOf(source.relation, source.reason);
      if (kind === 'type' && !typeReferences) continue;
      reach(source.id, { depth: depth + 1, kind, ...(via ? { via } : {}) });
    }
    if (!relations.includes('CALLS')) continue;
    for (const caller of dispatch.callers(id)) {
      if (caller.score < (options.minConfidenceScore ?? 0)) continue;
      reach(caller.id, { depth: depth + 1, kind: 'via', via: caller.via });
    }
  }

  return visited;
}

/**
 * The callers of a node, with the direct users of it as a type; and, apart, what
 * reaches it only through type references further out, by distance.
 */
function reachCallers(
  startNodeId: string,
  db: Database.Database,
  maxDepth: number,
  options: ImpactOptions = {},
): { visited: Map<string, Reached>; typeOnly: Map<string, number> } {
  const visited = reverseBfs(startNodeId, db, maxDepth, options, false);
  const typeOnly = new Map<string, number>();
  for (const [id, found] of reverseBfs(startNodeId, db, maxDepth, options)) {
    if (found.depth === 1 && found.kind === 'type') {
      if (visited.get(id)?.depth !== 1) visited.set(id, found);
    } else if (!visited.has(id)) typeOnly.set(id, found.depth);
  }
  return { visited, typeOnly };
}

/** The documents with an edge to a node. */
function documentsOf(db: Database.Database, nodeId: string): MonographNode[] {
  const rows = db
    .prepare(
      `SELECT ${SOURCE_COLUMNS} FROM edges e JOIN nodes s ON s.id = e.source_id
       WHERE e.target_id = ? AND e.relation IN ('IMPORTS','REFERENCES') AND ${resolvedEdgeSql('e')}`,
    )
    .all(nodeId) as Source[];
  return getNodesByIds(db, [...new Set(rows.filter(isDocument).map((r) => r.id))]);
}

/** Nodes grouped by their distance, nearest first. */
function byDistance(
  db: Database.Database,
  distances: Iterable<[string, number]>,
): Array<{ depth: number; nodes: MonographNode[] }> {
  const groups = new Map<number, string[]>();
  for (const [id, depth] of distances) groups.set(depth, [...(groups.get(depth) ?? []), id]);
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([depth, ids]) => ({ depth, nodes: getNodesByIds(db, ids) }));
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
  input: {
    name: string;
    filePath?: string;
    nodeId?: string;
    depth?: number;
    includeDistant?: boolean;
  },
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

  const result = extractCallerResult(
    db,
    nodeId,
    reachCallers(nodeId, db, maxDepth),
    maxDepth,
    input.includeDistant,
  );
  return { node, ...result, ambiguous: false, candidates: [] };
}

// ── Shared helper: turn a visited map into structured caller lists ─────────────

function extractCallerResult(
  db: Database.Database,
  startNodeId: string,
  { visited, typeOnly }: ReturnType<typeof reachCallers>,
  maxDepth: number,
  includeDistant = false,
): Omit<MonographImpactResult, 'node'> {
  const directCallerIds: string[] = [];
  const directKinds: Record<string, DirectKind> = {};
  const valueIds: string[] = [];
  const via: Record<string, string> = {};
  const further: Array<[string, number]> = [];

  for (const [id, { depth, kind, via: through }] of visited.entries()) {
    if (id === startNodeId) continue;
    if (depth > 1) further.push([id, depth]);
    else if (kind === 'via') via[id] = through!;
    else if (kind === 'value') valueIds.push(id);
    else {
      directCallerIds.push(id);
      if (kind !== 'direct') directKinds[id] = kind;
    }
  }

  const directCallers = getNodesByIds(db, directCallerIds);
  const viaCallers = getNodesByIds(db, Object.keys(via));
  const valueReferences = getNodesByIds(db, valueIds);

  const transitiveCallers = byDistance(db, further);

  const allAffectedNodes = [
    ...directCallers,
    ...viaCallers,
    ...valueReferences,
    ...transitiveCallers.flatMap((t) => t.nodes),
  ];
  const affectedFiles = [
    ...new Set(allAffectedNodes.map((n) => n.filePath).filter((p): p is string => p != null)),
  ];

  const own = db
    .prepare('SELECT name, label, file_path FROM nodes WHERE id = ?')
    .get(startNodeId) as { name: string; label: string; file_path: string | null } | undefined;
  const { tests: rankedTests, omittedDistant: omittedDistantTests } = selectAffectedTests(db, {
    targets: [startNodeId],
    files: own?.file_path ? [own.file_path] : [],
    depth: maxDepth,
    includeDistant,
  });
  const isDocTarget =
    own !== undefined &&
    (DOCUMENT_LABELS.has(own.label) || (own.file_path != null && isDocumentFile(own.file_path)));
  const mentionedTests =
    rankedTests.length === 0 && !isDocTarget
      ? findMentionedTests(db, {
          names: own && own.label !== 'File' ? [own.name] : [],
          filePaths: own?.file_path ? [own.file_path] : [],
        })
      : [];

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
    directKinds,
    typeDependents: byDistance(db, typeOnly),
    documents: documentsOf(db, startNodeId),
    affectedFiles,
    affectedTests: rankedTests.map((t) => t.filePath),
    rankedTests,
    mentionedTests,
    omittedDistantTests,
    overrides,
    possiblyIncomplete:
      untracedImporters.length > 0 || overrides.length > 0 || mentionedTests.length > 0,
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
 * A file that extends or implements the node, or names the type it is, uses it.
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
         AND NOT EXISTS (
           SELECT 1 FROM edges x JOIN nodes u ON u.id = x.source_id
           WHERE x.target_id = s.id AND u.file_path = f.value
             AND (x.relation IN ('EXTENDS','IMPLEMENTS')
               OR (s.label = 'Interface' AND x.relation = 'REFERENCES')))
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
  const reached = reachCallers(nodeId, db, maxDepth, options);
  return { node, ...extractCallerResult(db, nodeId, reached, maxDepth, options.includeDistant) };
}
