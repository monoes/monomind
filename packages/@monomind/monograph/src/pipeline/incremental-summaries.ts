import { readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { isSupportedExtension } from '../parsers/loader.js';
import { bodiesByOwner, type OwnerSpan } from '../search/body-chunks.js';
import { CODE_SCOPE_LABELS } from '../search/hybrid-query.js';
import { indexTerms } from '../search/identifier-terms.js';
import type { MonographDb } from '../storage/db.js';
import { fileId, type MonographNode, toNormLabel } from '../types.js';
import { agentRegistryPhase, definitionText } from './phases/agent-registry.js';
import { contextualProximityPhase } from './phases/contextual-proximity.js';
import { docsParsePhase } from './phases/docs-parse.js';
import { markdownPhase } from './phases/markdown.js';
import { pdfParsePhase } from './phases/pdf-parse.js';
import {
  buildSummaryText,
  extractFileHeader,
  extractLeadingComment,
  extractMarkdownBody,
  extractMarkdownLead,
  splitWords,
} from './phases/summaries.js';
import type { PipelineContext } from './types.js';

export const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.pdf']);

interface SummaryRow {
  id: string;
  label: string;
  name: string;
  file_path: string;
  start_line: number | null;
  end_line: number | null;
}

function hasBodyTables(db: MonographDb): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('node_bodies', 'node_bodies_fts')",
    )
    .get() as { n: number };
  return row.n === 2;
}

/** Removes a node's body chunks, postings first: the map is how they are found. */
function bodyDeleter(db: MonographDb): (nodeId: string) => void {
  const postings = db.prepare(
    'DELETE FROM node_bodies_fts WHERE rowid IN (SELECT rowid FROM node_bodies WHERE node_id = ?)',
  );
  const map = db.prepare('DELETE FROM node_bodies WHERE node_id = ?');
  return (nodeId) => {
    postings.run(nodeId);
    map.run(nodeId);
  };
}

/** Delete summary & body-index rows for a set of node IDs. */
export function deleteSummariesForNodeIds(db: MonographDb, nodeIds: string[]): void {
  if (nodeIds.length === 0) return;
  const delSummary = db.prepare('DELETE FROM node_summaries_fts WHERE node_id = ?');
  const bodiesExist = hasBodyTables(db);
  const delBody = bodiesExist ? bodyDeleter(db) : null;
  for (const id of nodeIds) {
    delSummary.run(id);
    delBody?.(id);
  }
}

/**
 * Incrementally update `node_summaries_fts` and `node_bodies` / `node_bodies_fts`
 * for only the specified files (plus Agent/Skill nodes when refreshed).
 */
export function updateSummariesForFiles(
  ctx: PipelineContext,
  filePaths: ReadonlySet<string>,
  options: { refreshAgents?: boolean } = {},
): void {
  const db = ctx.db;
  const labels = [...CODE_SCOPE_LABELS, 'Document'];
  const labelPlaceholders = labels.map(() => '?').join(',');
  const insertSummary = db.prepare('INSERT INTO node_summaries_fts (node_id, text) VALUES (?, ?)');
  const delSummary = db.prepare('DELETE FROM node_summaries_fts WHERE node_id = ?');

  const bodiesExist = hasBodyTables(db);
  let nextBodyRowid = 0;
  if (bodiesExist) {
    const maxDoc = db
      .prepare('SELECT COALESCE(MAX(id), 0) AS m FROM node_bodies_fts_docsize')
      .get() as { m: number };
    const maxMap = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM node_bodies').get() as {
      m: number;
    };
    nextBodyRowid = Math.max(maxDoc.m, maxMap.m) + 1;
  }
  const delBody = bodiesExist ? bodyDeleter(db) : null;
  const insBodyRow = bodiesExist
    ? db.prepare('INSERT INTO node_bodies (rowid, node_id) VALUES (?, ?)')
    : null;
  const insBodyFts = bodiesExist
    ? db.prepare('INSERT INTO node_bodies_fts (rowid, name, summary, body) VALUES (?, ?, ?, ?)')
    : null;

  const summarize = (id: string, textOf: () => string): string => {
    delSummary.run(id);
    let text: string;
    try {
      text = textOf();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      ctx.onProgress?.({ phase: 'warning', message: `summaries: skipped ${id}: ${reason}` });
      return '';
    }
    if (text) insertSummary.run(id, text);
    return text;
  };

  if (options.refreshAgents) {
    db.exec(
      "DELETE FROM node_summaries_fts WHERE node_id IN (SELECT id FROM nodes WHERE label IN ('Agent', 'Skill'))",
    );
    const defs = db
      .prepare("SELECT id, name, properties FROM nodes WHERE label IN ('Agent', 'Skill')")
      .all() as Array<{ id: string; name: string; properties: string | null }>;
    for (const d of defs) {
      let props: Record<string, unknown> = {};
      try {
        props = d.properties ? (JSON.parse(d.properties) as Record<string, unknown>) : {};
      } catch {
        props = {};
      }
      summarize(d.id, () => definitionText(props, splitWords(d.name)));
    }
  }

  const selectRows = db.prepare(
    `SELECT id, label, name, file_path, start_line, end_line FROM nodes
     WHERE file_path = ? AND label IN (${labelPlaceholders})`,
  );

  for (const rel of filePaths) {
    const rows = selectRows.all(rel, ...labels) as SummaryRow[];
    if (rows.length === 0) continue;

    let lines: string[];
    try {
      lines = readFileSync(join(ctx.repoPath, rel), 'utf8').split('\n');
    } catch {
      lines = [];
    }

    const inFile: Array<SummaryRow & { summary: string }> = [];
    for (const r of rows) {
      delBody?.(r.id);
      const isDoc = r.label === 'Document' || /\.(md|mdx)$/i.test(r.file_path);
      const summary = summarize(r.id, () => {
        const comment = isDoc
          ? `${extractMarkdownLead(lines)} ${extractMarkdownBody(lines)}`
          : r.label === 'File'
            ? extractFileHeader(lines)
            : r.start_line
              ? extractLeadingComment(lines, r.start_line)
              : '';
        return buildSummaryText(
          r.label === 'File' || r.label === 'Document' ? basename(r.file_path) : r.name,
          r.file_path,
          comment,
        );
      });
      if (!isDoc) inFile.push({ ...r, summary });
    }

    if (
      bodiesExist &&
      insBodyRow &&
      insBodyFts &&
      isSupportedExtension(extname(rel).toLowerCase())
    ) {
      const spans: OwnerSpan[] = inFile.flatMap((r) =>
        r.start_line && r.end_line ? [{ ...r, startLine: r.start_line, endLine: r.end_line }] : [],
      );
      const byId = new Map(inFile.map((r) => [r.id, r]));
      const fId = inFile.find((r) => r.label === 'File')?.id ?? null;
      for (const chunk of bodiesByOwner(lines, spans, fId)) {
        const r = byId.get(chunk.nodeId);
        if (!r) continue;
        const body = indexTerms(chunk.text);
        if (!body) continue;
        const rowid = nextBodyRowid++;
        insBodyRow.run(rowid, chunk.nodeId);
        insBodyFts.run(rowid, indexTerms(r.name), r.summary, body);
      }
    }
  }
}

/**
 * Refresh document nodes/edges incrementally:
 * - If any doc file changed (added/modified/deleted), rebuild doc phases cleanly
 *   from the current set of doc files so Sections, Concepts, CO_OCCURS, and
 *   cross-doc links stay 100% identical to a full build.
 * - If only code files changed AND symbol names changed, refresh markdown
 *   `Document -> symbol` REFERENCES edges only.
 */
export async function refreshDocsIncremental(
  ctx: PipelineContext,
  allCurrentFiles: ReadonlySet<string>,
  docFilesChanged: boolean,
  codeFilesChanged: boolean,
): Promise<string[]> {
  if (ctx.options.codeOnly) return [];
  const db = ctx.db;

  const currentDocFiles = [...allCurrentFiles]
    .filter((rel) => DOC_EXTENSIONS.has(extname(rel).toLowerCase()))
    .sort();
  const makeDocFileNode = (rel: string): MonographNode => ({
    id: fileId(rel),
    label: 'File',
    name: basename(rel),
    normLabel: toNormLabel(basename(rel)),
    filePath: rel,
    isExported: false,
  });

  if (docFilesChanged) {
    // Delete all doc-owned nodes and their edges (preserving nothing stale).
    const docNodeIds = (
      db
        .prepare(
          `SELECT id FROM nodes
           WHERE label IN ('Document', 'Section', 'Concept')
              OR (label = 'File' AND (
                file_path LIKE '%.md' OR file_path LIKE '%.mdx'
                OR file_path LIKE '%.txt' OR file_path LIKE '%.rst' OR file_path LIKE '%.pdf'
              ))`,
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id);

    deleteSummariesForNodeIds(db, docNodeIds);
    db.exec(`
      DELETE FROM edges WHERE relation IN ('TAGGED_AS', 'CO_OCCURS', 'PARENT_SECTION', 'DEFINES')
        AND (source_id IN (SELECT id FROM nodes WHERE label IN ('Document', 'Section', 'Concept', 'File'))
          OR target_id IN (SELECT id FROM nodes WHERE label IN ('Document', 'Section', 'Concept')))
    `);
    db.exec(`
      DELETE FROM edges WHERE source_id IN (
        SELECT id FROM nodes WHERE label IN ('Document', 'Section', 'Concept')
          OR (label = 'File' AND (
            file_path LIKE '%.md' OR file_path LIKE '%.mdx'
            OR file_path LIKE '%.txt' OR file_path LIKE '%.rst' OR file_path LIKE '%.pdf'
          ))
      ) OR target_id IN (
        SELECT id FROM nodes WHERE label IN ('Document', 'Section', 'Concept')
          OR (label = 'File' AND (
            file_path LIKE '%.md' OR file_path LIKE '%.mdx'
            OR file_path LIKE '%.txt' OR file_path LIKE '%.rst' OR file_path LIKE '%.pdf'
          ))
      )
    `);
    db.exec(`
      DELETE FROM nodes WHERE label IN ('Document', 'Section', 'Concept')
        OR (label = 'File' AND (
          file_path LIKE '%.md' OR file_path LIKE '%.mdx'
          OR file_path LIKE '%.txt' OR file_path LIKE '%.rst' OR file_path LIKE '%.pdf'
        ))
    `);

    const docFileNodes = currentDocFiles.map(makeDocFileNode);
    const deps = new Map<string, unknown>([
      ['structure', { fileNodes: docFileNodes, folderNodes: [], containsEdges: [] }],
      [
        'scan',
        {
          filePaths: currentDocFiles.map((rel) => join(ctx.repoPath, rel)),
          totalBytes: 0,
          sensitiveSkipped: 0,
        },
      ],
    ]);
    await markdownPhase.execute(ctx, deps);
    await docsParsePhase.execute(ctx, deps);
    await pdfParsePhase.execute(ctx, deps);
    await contextualProximityPhase.execute(ctx, deps);
    return currentDocFiles;
  }

  if (codeFilesChanged) {
    const mdFiles = currentDocFiles.filter((rel) => /\.(md|mdx)$/i.test(rel));
    if (mdFiles.length === 0) return [];
    db.exec(
      "DELETE FROM edges WHERE relation = 'REFERENCES' AND source_id IN (SELECT id FROM nodes WHERE label = 'Document')",
    );
    const deps = new Map<string, unknown>([
      [
        'structure',
        { fileNodes: mdFiles.map(makeDocFileNode), folderNodes: [], containsEdges: [] },
      ],
    ]);
    await markdownPhase.execute(ctx, deps);
  }
  return [];
}

/** Refresh Agent/Skill nodes when `includeToolAssets` is enabled. */
export async function refreshAgentRegistryIfNeeded(ctx: PipelineContext): Promise<boolean> {
  if (!ctx.options.includeToolAssets) return false;
  await agentRegistryPhase.execute(ctx, new Map());
  return true;
}
