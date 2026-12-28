import type Database from 'better-sqlite3';
import type { Embedder } from '../embeddings/store.js';
import { isTestPath } from '../health/hotspot-utils.js';
import { searchGraphFused } from '../search/fused-search.js';
import type { GraphSearchResult } from '../search/hybrid-query.js';
import { assessRelevance } from '../search/relevance.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { rowToNode } from '../storage/node-store.js';
import type { RankedTest } from '../test-impact/select.js';
import type { MonographNode } from '../types.js';
import { rankByCallers } from './brief-rank.js';
import { isDocumentFile, rankDocuments } from './doc-rank.js';
import { monographImpact, type RiskLevel } from './impact.js';

export interface BriefSymbol {
  node: MonographNode;
  relevance: number;
  callers: MonographNode[];
  callees: MonographNode[];
  /** Test files that call this symbol, or import its file. */
  tests: string[];
}

export interface MonographBrief {
  task: string;
  /** False when nothing in the graph is about the task — the lists below are then empty. */
  relevant: boolean;
  /** Best-matching code symbols/files, each with its immediate surroundings. */
  entryPoints: BriefSymbol[];
  /** Documentation sections about the task. */
  docs: MonographNode[];
  /** Blast radius of the best entry point that is a function, method or class. */
  impact: {
    nodeId: string;
    name: string;
    riskLevel: RiskLevel;
    riskScore: number;
    affectedFiles: string[];
    affectedTests: string[];
    rankedTests: RankedTest[];
    /** Untraced test files mentioning the symbol or its file when `rankedTests` is empty. */
    mentionedTests: string[];
    /** Distant tests excluded by default from `rankedTests` and `affectedTests`. */
    omittedDistantTests: number;
    /** Callers may be missing: see `MonographImpactResult.possiblyIncomplete`. */
    possiblyIncomplete: boolean;
    /** See `MonographImpactResult.overrides`. */
    overrides: string[];
  } | null;
}

function related(
  db: Database.Database,
  nodeId: string,
  inbound: boolean,
  limit: number,
): MonographNode[] {
  const [filterCol, joinCol] = inbound ? ['target_id', 'source_id'] : ['source_id', 'target_id'];
  const rows = db
    .prepare(
      `SELECT n.* FROM nodes n JOIN edges e ON n.id = e.${joinCol}
       WHERE e.${filterCol} = ? AND +e.relation = 'CALLS' AND ${resolvedEdgeSql('e')} LIMIT ?`,
    )
    .all(nodeId, limit) as Record<string, unknown>[];
  return rows.map(rowToNode);
}

function testsFor(db: Database.Database, node: MonographNode): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT s.file_path AS p FROM edges e JOIN nodes s ON s.id = e.source_id
       WHERE e.relation = 'TESTS' AND (e.target_id = ? OR e.target_id IN
         (SELECT id FROM nodes WHERE label = 'File' AND file_path = ?))`,
    )
    .all(node.id, node.filePath ?? '') as { p: string | null }[];
  return rows.flatMap((r) => (r.p ? [r.p] : [])).sort();
}

const CHANGEABLE = new Set(['Function', 'Method', 'Class']);
/** Hits whose blast radius says little: a whole file, or a constant. */
const COARSE = new Set(['File', 'Variable']);
/** Hits ranked to choose from: library documents often fill the first places. */
const MIN_CANDIDATES = 15;

/**
 * The entry point to compute the blast radius of: the best function, method or
 * class, production code first; then another symbol; the best hit only when
 * there is nothing else.
 */
function impactTarget(entryPoints: BriefSymbol[]): MonographNode | undefined {
  const nodes = entryPoints.map((e) => e.node);
  const changeable = nodes.filter((n) => CHANGEABLE.has(n.label));
  return (
    changeable.find((n) => !isTestPath(`/${n.filePath ?? ''}`)) ??
    changeable[0] ??
    nodes.find((n) => !COARSE.has(n.label)) ??
    nodes[0]
  );
}

/**
 * Prefer one entry point per file so a file with many matching symbols does not
 * crowd out other relevant files; append extra symbols from already-seen files
 * only when fewer than `limit` distinct files matched.
 */
function dedupeByFile(hits: readonly GraphSearchResult[], limit: number): GraphSearchResult[] {
  const seen = new Set<string>();
  const firstPerFile: GraphSearchResult[] = [];
  const overflow: GraphSearchResult[] = [];
  for (const hit of hits) {
    const key = hit.filePath || hit.id;
    if (!seen.has(key)) {
      seen.add(key);
      firstPerFile.push(hit);
    } else {
      overflow.push(hit);
    }
  }
  return [...firstPerFile, ...overflow].slice(0, limit);
}

/**
 * One call that answers "where do I start on this task": the best code entry
 * points with their callers, callees and tests, the docs that cover it, and the
 * blast radius of the best function or class among them — what an agent
 * otherwise assembles from four or five separate tool calls.
 */
export async function getMonographBrief(
  db: Database.Database,
  task: string,
  options: { entryPoints?: number; docs?: number; embedder?: Embedder | null } = {},
): Promise<MonographBrief> {
  const nEntry = options.entryPoints ?? 5;
  const nDocs = options.docs ?? 3;
  const { embedder } = options;
  // The code scope matches a markdown file by its `File` node: those are docs.
  // A larger pool ranks worse (#890): only as many candidates as are needed.
  const codeLimit = Math.max(nEntry, MIN_CANDIDATES);
  const found = await searchGraphFused(db, task, { limit: codeLimit, scope: 'code', embedder });
  const candidates = found.filter((h) => !isDocumentFile(h.filePath ?? ''));
  // With embeddings the search order is kept: see `rankByCallers`.
  const ranked = embedder ? candidates : rankByCallers(db, task, candidates);
  const rawCode = dedupeByFile(ranked, nEntry);
  const docLimit = Math.max(nDocs * 5, MIN_CANDIDATES);
  const rawDocs = await searchGraphFused(db, task, { limit: docLimit, scope: 'docs', embedder });
  const code = assessRelevance(db, task, rawCode).relevant ? rawCode : [];
  const docHits = assessRelevance(db, task, rawDocs).relevant
    ? rankDocuments(db, rawDocs).slice(0, nDocs)
    : [];

  const entryPoints: BriefSymbol[] = [];
  for (const hit of code) {
    const row = db.prepare('SELECT * FROM nodes WHERE id = ?').get(hit.id) as
      | Record<string, unknown>
      | undefined;
    if (!row) continue;
    const node = rowToNode(row);
    entryPoints.push({
      node,
      relevance: hit.relevance,
      callers: related(db, node.id, true, 4),
      callees: related(db, node.id, false, 4),
      tests: testsFor(db, node),
    });
  }

  const docs = docHits.flatMap((h) => {
    const row = db.prepare('SELECT * FROM nodes WHERE id = ?').get(h.id) as
      | Record<string, unknown>
      | undefined;
    return row ? [rowToNode(row)] : [];
  });

  const top = impactTarget(entryPoints);
  let impact: MonographBrief['impact'] = null;
  if (top) {
    const result = await monographImpact(db, top.id, { maxDepth: 3 });
    impact = {
      nodeId: top.id,
      name: top.name,
      riskLevel: result.riskLevel,
      riskScore: result.riskScore,
      affectedFiles: result.affectedFiles,
      affectedTests: result.affectedTests,
      rankedTests: result.rankedTests,
      mentionedTests: result.mentionedTests,
      omittedDistantTests: result.omittedDistantTests,
      possiblyIncomplete: result.possiblyIncomplete,
      overrides: result.overrides,
    };
  }
  return { task, relevant: entryPoints.length + docs.length > 0, entryPoints, docs, impact };
}
