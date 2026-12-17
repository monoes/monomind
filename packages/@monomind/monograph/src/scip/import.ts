/**
 * Import of a SCIP index into the graph (#891).
 *
 * SCIP (https://github.com/scip-code/scip) is what a compiler-backed indexer
 * such as scip-typescript or scip-python writes: for every identifier in the
 * source, which symbol it names and whether that is its definition. This reads
 * such a file and, for each reference, finds the graph node that holds it (the
 * innermost symbol of that file around the line) and the graph node that
 * defines the symbol, then writes one edge between them.
 *
 * What is written, and what is not:
 *  - A pair the build already linked by `CALLS` or `REFERENCES` is confirmed:
 *    an `evidence` entry of kind `scip` is added. The row is never replaced. If
 *    the build was unsure of it (below 0.95) the confidence is raised and the
 *    old values go into that entry's note.
 *  - Any other pair gets a new `REFERENCES` edge, `EXTRACTED` at 0.95, with the
 *    reason `scip: reference` and an `evidence` entry of kind `scip`. SCIP does
 *    not say a reference is a call, so no `CALLS` edge is made from it.
 *  - A reference outside every symbol of its file (top-level code, and the
 *    names of an `import` statement, which scip-typescript does not mark with
 *    the `Import` role) only confirms: the file would gain an edge that the
 *    `IMPORTS` edges already say.
 *  - Nothing is removed except the edges an earlier import of the same files made.
 */

import type Database from 'better-sqlite3';
import { insertEdges } from '../storage/edge-store.js';
import { type EvidenceEntry, type MonographEdge, makeId, SYMBOL_NODE_LABELS } from '../types.js';
import { decodeDocuments, decodeMetadata, ROLE, type ScipOccurrence } from './decode.js';
import { isLocalSymbol, symbolName } from './symbol.js';

/** The `evidence` kind that marks an edge, or a confirmation, as coming from a SCIP index. */
export const SCIP_EVIDENCE_KIND = 'scip';
/** The `reason` of an edge this import created. */
export const SCIP_REASON = 'scip: reference';
/** Confidence score of a reference a compiler-backed indexer resolved. */
export const SCIP_CONFIDENCE_SCORE = 0.95;

export interface ScipImportOptions {
  /** Put in front of every document path before it is looked up in the graph, for an index of a subdirectory. */
  pathPrefix?: string;
  /** Raise the confidence of an existing edge the index confirms. Default true. */
  upgrade?: boolean;
  /** Count what would change and write nothing. */
  dryRun?: boolean;
}

export interface ScipImportReport {
  tool: string;
  documents: number;
  /** Documents whose file the graph has no nodes for. */
  documentsNotInGraph: number;
  /** Reference occurrences read from documents the graph has. */
  references: number;
  /** Distinct (holder, definition) pairs the references resolved to. */
  pairs: number;
  /** New `REFERENCES` edges. */
  added: number;
  /** Pairs held by no symbol of the file that the build had not linked; no edge is added for them. */
  fileLevelSkipped: number;
  /** Pairs the build had linked already; an `evidence` entry was added. */
  confirmed: number;
  /**
   * `CALLS` and `REFERENCES` edges of the build between two files of the index
   * that no reference of the index matches. Not all are wrong: SCIP misses what
   * the compiler cannot see (dynamic access, untyped JavaScript). The share of
   * these among all heuristic edges is the number to watch for precision.
   */
  unconfirmed: number;
  /** Of `confirmed`, edges whose confidence was raised. */
  upgraded: number;
  /** Edges of an earlier import of the same files, replaced by this one. */
  replaced: number;
  /** References to a local symbol, or one whose definition is not in the index. */
  unresolvedSymbol: number;
  /** References whose definition has no node in the graph. */
  unresolvedDefinition: number;
}

interface GraphNode {
  id: string;
  name: string;
  start: number;
  end: number;
}

interface Definition {
  path: string;
  /** 0-based line of the defining occurrence. */
  line: number;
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
  confidence: string;
  confidence_score: number;
  reason: string | null;
  evidence: string | null;
}

const labelList = [...SYMBOL_NODE_LABELS].map((l) => `'${l}'`).join(',');

/** The symbol nodes of every file, by file path, and the File node of each. */
function loadNodes(db: Database.Database): {
  byFile: Map<string, GraphNode[]>;
  fileNode: Map<string, string>;
} {
  const byFile = new Map<string, GraphNode[]>();
  const fileNode = new Map<string, string>();
  const rows = db
    .prepare(
      `SELECT id, label, name, file_path, start_line, end_line FROM nodes
       WHERE file_path IS NOT NULL AND (label = 'File' OR label IN (${labelList}))`,
    )
    .all() as NodeRow[];
  for (const r of rows) {
    if (r.label === 'File') {
      fileNode.set(r.file_path, r.id);
      continue;
    }
    if (r.start_line == null) continue;
    const list = byFile.get(r.file_path) ?? [];
    list.push({ id: r.id, name: r.name, start: r.start_line, end: r.end_line ?? r.start_line });
    byFile.set(r.file_path, list);
  }
  return { byFile, fileNode };
}

/** The smallest of `nodes` spanning `line` (1-based) that passes `accept`; the later start wins a tie. */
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

const isDefinition = (o: ScipOccurrence): boolean =>
  (o.roles & ROLE.definition) !== 0 && (o.roles & ROLE.forwardDefinition) === 0;

function parseEvidence(raw: string | null): EvidenceEntry[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value as EvidenceEntry[]) : [];
  } catch {
    return [];
  }
}

interface Pair {
  source: string;
  target: string;
  symbol: string;
  /** The reference is held by the file, not by a symbol in it. */
  fileLevel: boolean;
}

/**
 * Reads `bytes`, a SCIP index, into the graph in `db`. Throws `ScipDecodeError`
 * when the bytes are not an index; nothing is written then.
 */
export function importScip(
  db: Database.Database,
  bytes: Uint8Array,
  options: ScipImportOptions = {},
): ScipImportReport {
  const prefix = options.pathPrefix ? `${options.pathPrefix.replace(/\/+$/, '')}/` : '';
  const meta = decodeMetadata(bytes);
  const tool = [meta.toolName, meta.toolVersion].filter(Boolean).join(' ') || 'unknown indexer';
  const { byFile, fileNode } = loadNodes(db);
  const report: ScipImportReport = {
    tool,
    documents: 0,
    documentsNotInGraph: 0,
    references: 0,
    pairs: 0,
    added: 0,
    fileLevelSkipped: 0,
    confirmed: 0,
    unconfirmed: 0,
    upgraded: 0,
    replaced: 0,
    unresolvedSymbol: 0,
    unresolvedDefinition: 0,
  };

  // Pass 1: where each global symbol is defined. A local symbol is only visible in its own document.
  const definitions = new Map<string, Definition>();
  const documentPaths: string[] = [];
  for (const doc of decodeDocuments(bytes)) {
    const path = prefix + doc.relativePath;
    documentPaths.push(path);
    for (const o of doc.occurrences) {
      if (o.symbol && !isLocalSymbol(o.symbol) && isDefinition(o) && !definitions.has(o.symbol)) {
        definitions.set(o.symbol, { path, line: o.line });
      }
    }
  }

  /** The node a symbol is defined by, found by name around the defining occurrence's line. */
  const targetCache = new Map<string, string | null>();
  const targetOf = (symbol: string): string | null => {
    const cached = targetCache.get(symbol);
    if (cached !== undefined) return cached;
    let id: string | null = null;
    const def = definitions.get(symbol);
    const parsed = symbolName(symbol);
    if (def && parsed) {
      const name = parsed.name === '<constructor>' ? 'constructor' : parsed.name;
      id = innermost(byFile.get(def.path), def.line + 1, (n) => n.name === name)?.id ?? null;
    }
    targetCache.set(symbol, id);
    return id;
  };

  // Pass 2: the references, as distinct (holder, target) pairs.
  const pairs = new Map<string, Pair>();
  for (const doc of decodeDocuments(bytes)) {
    const path = prefix + doc.relativePath;
    report.documents++;
    const file = fileNode.get(path);
    if (!file) {
      report.documentsNotInGraph++;
      continue;
    }
    const nodes = byFile.get(path);
    for (const o of doc.occurrences) {
      if (
        !o.symbol ||
        isDefinition(o) ||
        (o.roles & (ROLE.import | ROLE.forwardDefinition)) !== 0
      ) {
        continue;
      }
      report.references++;
      if (isLocalSymbol(o.symbol) || !definitions.has(o.symbol)) {
        report.unresolvedSymbol++;
        continue;
      }
      const target = targetOf(o.symbol);
      if (!target) {
        report.unresolvedDefinition++;
        continue;
      }
      const holder = innermost(nodes, o.line + 1)?.id;
      const source = holder ?? file;
      if (source === target) continue;
      const key = `${source}\0${target}`;
      if (!pairs.has(key)) {
        pairs.set(key, { source, target, symbol: o.symbol, fileLevel: holder === undefined });
      }
    }
  }
  report.pairs = pairs.size;

  const prior = options.dryRun
    ? `SELECT COUNT(*) AS n FROM edges WHERE reason = ? AND source_id IN (SELECT id FROM nodes WHERE file_path = ?)`
    : `DELETE FROM edges WHERE reason = ? AND source_id IN (SELECT id FROM nodes WHERE file_path = ?)`;

  db.transaction(() => {
    // An earlier import of these files may have found pairs that this one no longer does.
    const earlier = db.prepare(prior);
    for (const path of documentPaths) {
      report.replaced += options.dryRun
        ? ((earlier.get(SCIP_REASON, path) as { n: number }).n ?? 0)
        : earlier.run(SCIP_REASON, path).changes;
    }

    const existing = db.prepare(
      `SELECT id, confidence, confidence_score, reason, evidence FROM edges
       WHERE source_id = ? AND target_id = ? AND relation IN ('CALLS', 'REFERENCES')`,
    );
    const annotate = db.prepare(
      `UPDATE edges SET confidence = ?, confidence_score = ?, evidence = ? WHERE id = ?`,
    );
    const fresh: MonographEdge[] = [];
    let confirmedRows = 0;
    for (const { source, target, symbol, fileLevel } of pairs.values()) {
      // A dry run has not removed an earlier import's edges yet; they count as absent.
      const rows = (existing.all(source, target) as EdgeRow[]).filter(
        (r) => r.reason !== SCIP_REASON,
      );
      if (rows.length === 0 && fileLevel) {
        report.fileLevelSkipped++;
        continue;
      }
      if (rows.length === 0) {
        report.added++;
        fresh.push({
          id: makeId(source, target, 'scip_ref'),
          sourceId: source,
          targetId: target,
          relation: 'REFERENCES',
          confidence: 'EXTRACTED',
          confidenceScore: SCIP_CONFIDENCE_SCORE,
          reason: SCIP_REASON,
          evidence: [
            { kind: SCIP_EVIDENCE_KIND, weight: SCIP_CONFIDENCE_SCORE, note: `${tool}: ${symbol}` },
          ],
        });
        continue;
      }
      report.confirmed++;
      confirmedRows += rows.length;
      let raised = false;
      for (const row of rows) {
        const evidence = parseEvidence(row.evidence);
        if (evidence.some((e) => e.kind === SCIP_EVIDENCE_KIND)) continue; // marked by an earlier import
        const lift = (options.upgrade ?? true) && row.confidence_score < SCIP_CONFIDENCE_SCORE;
        const was = `was ${row.confidence} ${row.confidence_score}${row.reason ? ` (${row.reason})` : ''}`;
        evidence.push({
          kind: SCIP_EVIDENCE_KIND,
          weight: SCIP_CONFIDENCE_SCORE,
          note: `${tool}: confirmed${lift ? `, raised; ${was}` : ''}`,
        });
        raised ||= lift;
        if (!options.dryRun) {
          annotate.run(
            lift ? 'EXTRACTED' : row.confidence,
            lift ? SCIP_CONFIDENCE_SCORE : row.confidence_score,
            JSON.stringify(evidence),
            row.id,
          );
        }
      }
      if (raised) report.upgraded++;
    }
    if (!options.dryRun) insertEdges(db, fresh);

    // The build's own edges between indexed files, to set against the ones confirmed.
    const indexed = new Set(documentPaths);
    const own = db.prepare(
      `SELECT t.file_path AS target FROM edges e
         JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE s.file_path = ? AND e.relation IN ('CALLS', 'REFERENCES')
         AND (e.reason IS NULL OR e.reason != ?)`,
    );
    let heuristic = 0;
    for (const path of documentPaths) {
      for (const row of own.all(path, SCIP_REASON) as { target: string }[]) {
        if (indexed.has(row.target)) heuristic++;
      }
    }
    report.unconfirmed = Math.max(0, heuristic - confirmedRows);
  })();
  return report;
}
