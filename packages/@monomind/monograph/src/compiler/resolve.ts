/**
 * Optional TypeScript compiler-backed edge resolution pass (#891).
 *
 * Runs after tree-sitter parsing and heuristic scope resolution to confirm,
 * enrich, or replace heuristic `CALLS` and `REFERENCES` edges for TS/JS files
 * using the TypeScript type checker API (`typescript/sync` for TS 7.1+ or
 * classic `typescript` for TS 5.x/6.x).
 *
 * Design invariants:
 *  - Opt-in only; default builds never load TypeScript.
 *  - Zero required runtime dependency; missing `typescript` degrades cleanly.
 *  - Edge provenance lives in `edges.evidence` (`kind: 'compiler'`) and
 *    `edges.reason` (`'compiler: call'` / `'compiler: reference'`), matching
 *    the zero-migration convention established by `src/scip/import.ts`.
 *  - Existing `CALLS`/`REFERENCES` edges are loaded once in bulk so the DB pass
 *    stays O(E) even inside an uncommitted build transaction without ANALYZE stats.
 *  - Only provably false `AMBIGUOUS`/`INFERRED` heuristic `CALLS` edges (where
 *    the compiler resolved the callee name inside the caller to a different
 *    declaration or stdlib) are removed; unresolved `any`-typed calls stay.
 */

import type Database from 'better-sqlite3';
import { insertEdges } from '../storage/edge-store.js';
import { type EvidenceEntry, type MonographEdge, makeId, SYMBOL_NODE_LABELS } from '../types.js';
import type { CompilerEdgeSite, CompilerExtraction } from './extract-common.js';
import { loadTypeScript, type TypeScriptLoader } from './load-typescript.js';
import { extractWithTs6 } from './ts6-extract.js';
import { extractWithTs7 } from './ts7-extract.js';
import { collectCompilerPaths, isTsJsSource, isTypeScriptSource } from './tsconfig-options.js';

/** `evidence` entry kind marking an edge created or confirmed by the TS compiler. */
export const COMPILER_EVIDENCE_KIND = 'compiler';
/** `reason` of a `CALLS` edge created by the TypeScript compiler pass. */
export const COMPILER_CALL_REASON = 'compiler: call';
/** `reason` of a `REFERENCES` edge created by the TypeScript compiler pass. */
export const COMPILER_REF_REASON = 'compiler: reference';
/** Confidence score assigned to compiler-verified edges (matches SCIP). */
export const COMPILER_CONFIDENCE_SCORE = 0.95;

export interface TsCompilerOptions {
  /** Raise confidence of existing confirmed edges to EXTRACTED 0.95. Default true. */
  upgrade?: boolean;
  /** Remove provably false AMBIGUOUS/INFERRED heuristic CALLS edges in TS files. Default true. */
  replaceHeuristic?: boolean;
  /** Count what would change and write nothing. Default false. */
  dryRun?: boolean;
  /** Optional warning sink (non-fatal diagnostics). */
  onWarning?: (message: string) => void;
  /** Injectable TypeScript loader (primarily for testing). */
  loadTypeScript?: TypeScriptLoader;
}

export interface TsCompilerReport {
  available: boolean;
  unavailableReason?: string;
  tool: string;
  analyzedFiles: number;
  callsFound: number;
  referencesFound: number;
  confirmed: number;
  upgraded: number;
  addedCalls: number;
  addedReferences: number;
  replacedPrior: number;
  replacedHeuristic: number;
  unconfirmed: number;
  durationMs: number;
  rssBytes: number;
}

interface GraphNode {
  id: string;
  name: string;
  label: string;
  filePath: string;
  start: number;
  end: number;
}

interface NodeRow {
  id: string;
  label: string;
  name: string;
  file_path: string;
  start_line: number | null;
  end_line: number | null;
}

interface EdgeRow {
  id: string;
  source_id: string;
  target_id: string;
  relation: string;
  confidence: string;
  confidence_score: number;
  reason: string | null;
  evidence: string | null;
}

const SYMBOL_LABEL_SQL = [...SYMBOL_NODE_LABELS].map((l) => `'${l}'`).join(',');

function loadGraphNodes(db: Database.Database): {
  byFile: Map<string, GraphNode[]>;
  byId: Map<string, GraphNode>;
  fileNode: Map<string, string>;
  fileOfNodeId: Map<string, string>;
  tsJsFiles: string[];
} {
  const byFile = new Map<string, GraphNode[]>();
  const byId = new Map<string, GraphNode>();
  const fileNode = new Map<string, string>();
  const fileOfNodeId = new Map<string, string>();
  const tsJsFiles: string[] = [];

  const rows = db
    .prepare(
      `SELECT id, label, name, file_path, start_line, end_line FROM nodes
       WHERE file_path IS NOT NULL AND (label = 'File' OR label IN (${SYMBOL_LABEL_SQL}))`,
    )
    .all() as NodeRow[];

  for (const r of rows) {
    fileOfNodeId.set(r.id, r.file_path);
    if (r.label === 'File') {
      fileNode.set(r.file_path, r.id);
      if (isTsJsSource(r.file_path)) tsJsFiles.push(r.file_path);
      continue;
    }
    if (r.start_line == null) continue;
    const node: GraphNode = {
      id: r.id,
      name: r.name,
      label: r.label,
      filePath: r.file_path,
      start: r.start_line,
      end: r.end_line ?? r.start_line,
    };
    byId.set(r.id, node);
    const list = byFile.get(r.file_path);
    if (list) list.push(node);
    else byFile.set(r.file_path, [node]);
  }
  tsJsFiles.sort();
  return { byFile, byId, fileNode, fileOfNodeId, tsJsFiles };
}

/** Smallest node spanning `line` (1-based) passing `accept`; later start breaks ties. */
function innermost(
  nodes: GraphNode[] | undefined,
  line: number,
  accept: (n: GraphNode) => boolean = () => true,
): GraphNode | undefined {
  let best: GraphNode | undefined;
  for (const n of nodes ?? []) {
    if (n.start > line || n.end < line || !accept(n)) continue;
    if (
      !best ||
      n.end - n.start < best.end - best.start ||
      (n.end - n.start === best.end - best.start && n.start > best.start)
    ) {
      best = n;
    }
  }
  return best;
}

function parseEvidence(raw: string | null): EvidenceEntry[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value as EvidenceEntry[]) : [];
  } catch {
    return [];
  }
}

function emptyReport(
  available: boolean,
  tool: string,
  startedAt: number,
  unavailableReason?: string,
): TsCompilerReport {
  return {
    available,
    unavailableReason,
    tool,
    analyzedFiles: 0,
    callsFound: 0,
    referencesFound: 0,
    confirmed: 0,
    upgraded: 0,
    addedCalls: 0,
    addedReferences: 0,
    replacedPrior: 0,
    replacedHeuristic: 0,
    unconfirmed: 0,
    durationMs: Math.round(performance.now() - startedAt),
    rssBytes: process.memoryUsage().rss,
  };
}

function mapSitesToPairs(
  sites: readonly CompilerEdgeSite[],
  byFile: Map<string, GraphNode[]>,
  fileNode: Map<string, string>,
): Map<string, { source: string; target: string; targetName: string; fileLevel: boolean }> {
  const pairs = new Map<
    string,
    { source: string; target: string; targetName: string; fileLevel: boolean }
  >();
  for (const site of sites) {
    const fileId = fileNode.get(site.fromFile);
    if (!fileId) continue;
    // Match strictly by symbol name on the defining line (never fall back to an enclosing symbol).
    const target = innermost(
      byFile.get(site.toFile),
      site.toLine,
      (n) => n.name === site.targetName,
    );
    if (!target) continue;
    const holder = innermost(byFile.get(site.fromFile), site.fromLine);
    const source = holder?.id ?? fileId;
    if (source === target.id) continue;
    const key = `${source}\0${target.id}`;
    if (!pairs.has(key)) {
      pairs.set(key, {
        source,
        target: target.id,
        targetName: site.targetName,
        fileLevel: holder === undefined,
      });
    }
  }
  return pairs;
}

function callerHasResolvedName(
  resolvedByFile: Map<string, Map<number, Set<string>>>,
  sourceNode: GraphNode | undefined,
  sourceFile: string,
  targetName: string,
): boolean {
  const byLine = resolvedByFile.get(sourceFile);
  if (!byLine) return false;
  if (!sourceNode) {
    for (const names of byLine.values()) {
      if (names.has(targetName)) return true;
    }
    return false;
  }
  for (const [line, names] of byLine) {
    if (line >= sourceNode.start && line <= sourceNode.end && names.has(targetName)) {
      return true;
    }
  }
  return false;
}

const isCompilerReason = (r: string | null): boolean =>
  r === COMPILER_CALL_REASON || r === COMPILER_REF_REASON;

/**
 * Run the optional TypeScript compiler resolution pass against `db` for `repoPath`.
 * Never throws when TypeScript is missing; returns `{ available: false }` instead.
 */
export async function resolveWithTypeScript(
  db: Database.Database,
  repoPath: string,
  options: TsCompilerOptions = {},
): Promise<TsCompilerReport> {
  const startedAt = performance.now();
  const loader = options.loadTypeScript ?? loadTypeScript;
  const loaded = await loader(repoPath);
  if (loaded.kind === 'unavailable') {
    options.onWarning?.(loaded.reason);
    return emptyReport(false, 'typescript', startedAt, loaded.reason);
  }

  const tool = `typescript ${loaded.version}`;
  const { byFile, byId, fileNode, fileOfNodeId, tsJsFiles } = loadGraphNodes(db);
  if (tsJsFiles.length === 0) {
    return emptyReport(true, tool, startedAt);
  }

  const knownFiles = new Set(fileNode.keys());
  const paths = collectCompilerPaths(repoPath, knownFiles);

  let extraction: CompilerExtraction;
  try {
    extraction =
      loaded.kind === 'ts7'
        ? extractWithTs7(loaded.sync, loaded.ast, repoPath, tsJsFiles, paths)
        : extractWithTs6(loaded.ts, repoPath, tsJsFiles, paths);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    options.onWarning?.(`TypeScript compiler pass failed: ${reason}`);
    return emptyReport(false, tool, startedAt, reason);
  }

  const callPairs = mapSitesToPairs(extraction.calls, byFile, fileNode);
  const refPairs = mapSitesToPairs(extraction.references, byFile, fileNode);

  const report = emptyReport(true, tool, startedAt);
  report.analyzedFiles = extraction.analyzedFiles.size;
  report.callsFound = callPairs.size;
  report.referencesFound = refPairs.size;

  const upgrade = options.upgrade ?? true;
  const replaceHeuristic = options.replaceHeuristic ?? true;
  const dryRun = options.dryRun === true;

  db.transaction(() => {
    // Load all existing CALLS/REFERENCES edges in one linear pass (avoids O(N) SQL lookups).
    const allEdgeRows = db
      .prepare(
        `SELECT id, source_id, target_id, relation, confidence, confidence_score, reason, evidence
         FROM edges WHERE relation IN ('CALLS', 'REFERENCES')`,
      )
      .all() as EdgeRow[];

    const priorIds: string[] = [];
    const existingCallsByPair = new Map<string, EdgeRow[]>();
    const existingAnyByPair = new Map<string, EdgeRow[]>();
    const heuristicAnalyzedRows: EdgeRow[] = [];

    for (const row of allEdgeRows) {
      const srcFile = fileOfNodeId.get(row.source_id);
      if (isCompilerReason(row.reason)) {
        if (srcFile && extraction.analyzedFiles.has(srcFile)) priorIds.push(row.id);
        continue;
      }
      const key = `${row.source_id}\0${row.target_id}`;
      const anyList = existingAnyByPair.get(key);
      if (anyList) anyList.push(row);
      else existingAnyByPair.set(key, [row]);

      if (row.relation === 'CALLS') {
        const callList = existingCallsByPair.get(key);
        if (callList) callList.push(row);
        else existingCallsByPair.set(key, [row]);
      }

      if (srcFile && extraction.analyzedFiles.has(srcFile)) {
        const tgtFile = fileOfNodeId.get(row.target_id);
        if (tgtFile && extraction.analyzedFiles.has(tgtFile)) {
          heuristicAnalyzedRows.push(row);
        }
      }
    }

    const deleteEdge = db.prepare(`DELETE FROM edges WHERE id = ?`);
    const updateEdge = db.prepare(
      `UPDATE edges SET confidence = ?, confidence_score = ?, evidence = ? WHERE id = ?`,
    );

    // 1. Remove edges created by any previous compiler pass on these files (idempotent).
    report.replacedPrior = priorIds.length;
    if (!dryRun) {
      for (const id of priorIds) deleteEdge.run(id);
    }

    const freshEdges: MonographEdge[] = [];
    const confirmedEdgeIds = new Set<string>();

    const confirmRows = (rows: EdgeRow[], kindNote: string): void => {
      let raised = false;
      for (const row of rows) {
        confirmedEdgeIds.add(row.id);
        const evidence = parseEvidence(row.evidence);
        if (evidence.some((e) => e.kind === COMPILER_EVIDENCE_KIND)) continue;
        const lift = upgrade && row.confidence_score < COMPILER_CONFIDENCE_SCORE;
        const was = `was ${row.confidence} ${row.confidence_score}${row.reason ? ` (${row.reason})` : ''}`;
        evidence.push({
          kind: COMPILER_EVIDENCE_KIND,
          weight: COMPILER_CONFIDENCE_SCORE,
          note: `${tool}: confirmed ${kindNote}${lift ? `, raised; ${was}` : ''}`,
        });
        raised ||= lift;
        if (!dryRun) {
          updateEdge.run(
            lift ? 'EXTRACTED' : row.confidence,
            lift ? COMPILER_CONFIDENCE_SCORE : row.confidence_score,
            JSON.stringify(evidence),
            row.id,
          );
        }
      }
      report.confirmed++;
      if (raised) report.upgraded++;
    };

    // 2. Confirm or add compiler-resolved CALLS edges.
    for (const [key, { source, target, targetName }] of callPairs) {
      const existing = existingCallsByPair.get(key);
      if (existing && existing.length > 0) {
        confirmRows(existing, 'call');
        continue;
      }
      report.addedCalls++;
      freshEdges.push({
        id: makeId(source, target, 'compiler_call'),
        sourceId: source,
        targetId: target,
        relation: 'CALLS',
        confidence: 'EXTRACTED',
        confidenceScore: COMPILER_CONFIDENCE_SCORE,
        reason: COMPILER_CALL_REASON,
        evidence: [
          {
            kind: COMPILER_EVIDENCE_KIND,
            weight: COMPILER_CONFIDENCE_SCORE,
            note: `${tool}: call -> ${targetName}`,
          },
        ],
      });
    }

    // 3. Confirm or add compiler-resolved REFERENCES edges (skipping file-level-only additions).
    for (const [key, { source, target, targetName, fileLevel }] of refPairs) {
      if (callPairs.has(key)) continue;
      const existing = existingAnyByPair.get(key);
      if (existing && existing.length > 0) {
        confirmRows(existing, 'reference');
        continue;
      }
      if (fileLevel) continue;
      report.addedReferences++;
      freshEdges.push({
        id: makeId(source, target, 'compiler_ref'),
        sourceId: source,
        targetId: target,
        relation: 'REFERENCES',
        confidence: 'EXTRACTED',
        confidenceScore: COMPILER_CONFIDENCE_SCORE,
        reason: COMPILER_REF_REASON,
        evidence: [
          {
            kind: COMPILER_EVIDENCE_KIND,
            weight: COMPILER_CONFIDENCE_SCORE,
            note: `${tool}: reference -> ${targetName}`,
          },
        ],
      });
    }

    if (!dryRun && freshEdges.length > 0) {
      insertEdges(db, freshEdges);
    }

    // 4. Replace provably false AMBIGUOUS/INFERRED heuristic CALLS edges and count unconfirmed.
    let unconfirmed = 0;
    for (const row of heuristicAnalyzedRows) {
      if (confirmedEdgeIds.has(row.id)) continue;

      const srcFile = fileOfNodeId.get(row.source_id)!;
      const tgtFile = fileOfNodeId.get(row.target_id)!;
      const targetNode = byId.get(row.target_id);
      const canReplace =
        replaceHeuristic &&
        row.relation === 'CALLS' &&
        row.confidence !== 'EXTRACTED' &&
        targetNode !== undefined &&
        isTypeScriptSource(srcFile) &&
        isTypeScriptSource(tgtFile) &&
        callerHasResolvedName(
          extraction.resolvedCallNamesByFile,
          byId.get(row.source_id),
          srcFile,
          targetNode.name,
        );

      if (canReplace) {
        report.replacedHeuristic++;
        if (!dryRun) deleteEdge.run(row.id);
      } else {
        unconfirmed++;
      }
    }
    report.unconfirmed = unconfirmed;
  })();

  report.durationMs = Math.round(performance.now() - startedAt);
  report.rssBytes = process.memoryUsage().rss;
  return report;
}
