import { readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { isSupportedExtension } from '../../parsers/loader.js';
import { bodiesByOwner, type OwnerSpan } from '../../search/body-chunks.js';
import { CODE_SCOPE_LABELS } from '../../search/hybrid-query.js';
import { resetBodyIndex } from '../../storage/body-search.js';
import type { PipelinePhase } from '../types.js';
import { definitionText } from './agent-registry.js';

const MAX_COMMENT_CHARS = 300;
const HEADER_SCAN_LINES = 40;
/** Bounded body excerpt indexed per document so body-only words are searchable (#698). */
const MAX_DOC_BODY_CHARS = 4000;

/** "pickAgents" / "pick_agents" / "pick-agents.ts" → "pick Agents" words. */
export function splitWords(identifier: string): string {
  return identifier
    .replace(/\.[A-Za-z0-9]+$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/(?<![A-Z])([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-./\\]+/g, ' ')
    .trim();
}

function stripJsDocTags(line: string): string {
  if (!line.includes('@')) return line;
  const tagRe = /@\w+\s*/g;
  const parts: string[] = [];
  let cursor = 0;
  let nextBrace = -2;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(line)) !== null) {
    parts.push(line.slice(cursor, m.index), ' ');
    let end = m.index + m[0].length;
    if (line[end] === '{') {
      if (nextBrace !== -1 && nextBrace <= end) {
        nextBrace = line.indexOf('}', end + 1);
      }
      if (nextBrace !== -1) {
        end = nextBrace + 1;
        tagRe.lastIndex = end;
      }
    }
    cursor = end;
  }
  if (cursor === 0) return line;
  parts.push(line.slice(cursor));
  return parts.join('');
}

function cleanCommentLine(line: string): string {
  return stripJsDocTags(
    line
      .trim()
      .replace(/^\/\*\*?|\*\/$/g, '')
      .replace(/^\/\/\/?!?|^#+|^\*+/g, ''),
  ).trim();
}

const isCommentLine = (l: string): boolean => /^(\/\/|\/\*|\*|#(?!\[)|--|""")/.test(l.trim());

/**
 * The comment block directly above a 1-based `startLine` (JSDoc, `//`, `///`,
 * `#`), skipping decorator/attribute lines; for a Python-style `def ...:` with
 * no comment above, the docstring that follows it. A `startLine` that names no
 * line of `lines` (stale row, unreadable file) has no comment.
 */
export function extractLeadingComment(lines: string[], startLine: number): string {
  if (!Number.isInteger(startLine) || startLine < 1 || startLine > lines.length) return '';
  let i = startLine - 2;
  while (i >= 0 && /^\s*(@|#\[)/.test(lines[i])) i--;
  const block: string[] = [];
  while (i >= 0 && lines[i].trim() !== '' && isCommentLine(lines[i])) {
    block.push(lines[i]);
    i--;
  }
  block.reverse();
  let text = block.map(cleanCommentLine).filter(Boolean).join(' ');
  if (!text) {
    const def = lines[startLine - 1] ?? '';
    const next = (lines[startLine] ?? '').trim();
    const m = def.trimEnd().endsWith(':') && /^[rRuU]?("""|''')/.exec(next);
    if (m) {
      const quote = m[1];
      const parts: string[] = [];
      for (let j = startLine; j < Math.min(lines.length, startLine + 8); j++) {
        const part = lines[j].trim().replace(/^[rRuU]?("""|''')/, '');
        const end = part.indexOf(quote);
        parts.push(end === -1 ? part : part.slice(0, end));
        if (end !== -1) break;
      }
      text = parts.join(' ');
    }
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENT_CHARS);
}

/** The first comment block near the top of a file (its stated purpose). */
export function extractFileHeader(lines: string[]): string {
  const head = lines.slice(0, HEADER_SCAN_LINES);
  let i = 0;
  while (i < head.length && (head[i].trim() === '' || head[i].startsWith('#!'))) i++;
  const block: string[] = [];
  while (i < head.length && isCommentLine(head[i])) block.push(head[i++]);
  return block
    .map(cleanCommentLine)
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_COMMENT_CHARS);
}

function stripHtmlComments(s: string): string {
  let start = s.indexOf('<!--');
  if (start === -1) return s;
  const parts: string[] = [];
  let cursor = 0;
  while (start !== -1) {
    const end = s.indexOf('-->', start + 4);
    if (end === -1) break;
    parts.push(s.slice(cursor, start), ' ');
    cursor = end + 3;
    start = s.indexOf('<!--', cursor);
  }
  if (cursor === 0) return s;
  parts.push(s.slice(cursor));
  return parts.join('');
}

function stripMarkdownLinks(s: string): string {
  let open = s.indexOf('[');
  if (open === -1) return s;
  const parts: string[] = [];
  let cursor = 0;
  let nextCloseBracket = -2;
  let nextCloseParen = -2;
  while (open !== -1) {
    if (nextCloseBracket !== -1 && nextCloseBracket <= open) {
      nextCloseBracket = s.indexOf(']', open + 1);
    }
    if (nextCloseBracket === -1) break;
    if (s[nextCloseBracket + 1] === '(') {
      if (nextCloseParen !== -1 && nextCloseParen <= nextCloseBracket + 1) {
        nextCloseParen = s.indexOf(')', nextCloseBracket + 2);
      }
      if (nextCloseParen === -1) break;
      const matchStart = open > cursor && s[open - 1] === '!' ? open - 1 : open;
      parts.push(s.slice(cursor, matchStart), s.slice(open + 1, nextCloseBracket));
      cursor = nextCloseParen + 1;
      open = s.indexOf('[', cursor);
    } else {
      open = s.indexOf('[', open + 1);
    }
  }
  if (cursor === 0) return s;
  parts.push(s.slice(cursor));
  return parts.join('');
}

const stripMarkdown = (s: string): string =>
  stripMarkdownLinks(stripHtmlComments(s))
    .replace(/[`*_>#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A markdown document's title and opening paragraph — what it says it is about. */
export function extractMarkdownLead(lines: string[]): string {
  let i = 0;
  if (lines[0]?.trim() === '---') {
    i = lines.findIndex((l, n) => n > 0 && l.trim() === '---') + 1 || 0;
  }
  let title = '';
  while (i < lines.length && !title) {
    const m = /^#{1,3}\s+(.+)/.exec(lines[i]);
    if (m) title = m[1];
    i++;
  }
  const para: string[] = [];
  for (; i < lines.length && para.length < 6; i++) {
    const l = lines[i].trim();
    if (/^#{1,6}\s/.test(l) || l.startsWith('```') || l.startsWith('|')) {
      if (para.length) break;
      continue;
    }
    if (l) para.push(l);
    else if (para.length) break;
  }
  return stripMarkdown(`${title}. ${para.join(' ')}`).slice(0, MAX_COMMENT_CHARS);
}

/** A bounded excerpt of a markdown document's body (front matter and fenced code dropped). */
export function extractMarkdownBody(lines: string[]): string {
  let i = 0;
  if (lines[0]?.trim() === '---') {
    i = lines.findIndex((l, n) => n > 0 && l.trim() === '---') + 1 || 0;
  }
  let fenced = false;
  const kept: string[] = [];
  for (; i < lines.length; i++) {
    if (lines[i].trim().startsWith('```')) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) kept.push(lines[i]);
  }
  return stripMarkdown(kept.join('\n')).slice(0, MAX_DOC_BODY_CHARS);
}

/** Words a person would use to describe a symbol: its name, location and comment. */
export function buildSummaryText(name: string, filePath: string | null, comment: string): string {
  const where = filePath
    ? `${splitWords(basename(filePath))} ${splitWords(basename(dirname(filePath)))}`
    : '';
  return `${splitWords(name)} ${comment} ${where}`.replace(/\s+/g, ' ').trim();
}

interface SummaryRow {
  id: string;
  label: string;
  name: string;
  file_path: string;
  start_line: number | null;
  end_line: number | null;
}

/** Indexes one code file's bodies: each symbol's own lines, the rest under the file. */
function indexBodies(
  lines: string[],
  rows: (SummaryRow & { summary: string })[],
  add: ReturnType<typeof resetBodyIndex>,
): void {
  // Data and prose files have File nodes too; only code has bodies to search.
  const file = rows[0]?.file_path;
  if (!file || !isSupportedExtension(extname(file).toLowerCase())) return;
  const spans: OwnerSpan[] = rows.flatMap((r) =>
    r.start_line && r.end_line ? [{ ...r, startLine: r.start_line, endLine: r.end_line }] : [],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const fileId = rows.find((r) => r.label === 'File')?.id ?? null;
  for (const chunk of bodiesByOwner(lines, spans, fileId)) {
    const r = byId.get(chunk.nodeId);
    if (r) add(chunk, r.name, r.summary);
  }
}

/**
 * Rebuilds `node_summaries_fts` for every code symbol and file in the graph,
 * and the body index for the code among them.
 */
export const summariesPhase: PipelinePhase<{ summarized: number }> = {
  name: 'summaries',
  deps: ['processes', 'agent-registry'],
  async execute(ctx) {
    const db = ctx.db;
    const labels = [...CODE_SCOPE_LABELS, 'Document'];
    const placeholders = labels.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, label, name, file_path, start_line, end_line FROM nodes
         WHERE label IN (${placeholders}) AND file_path IS NOT NULL ORDER BY file_path`,
      )
      .all(...labels) as SummaryRow[];

    db.exec('DELETE FROM node_summaries_fts');
    const insert = db.prepare('INSERT INTO node_summaries_fts (node_id, text) VALUES (?, ?)');
    let summarized = 0;

    // One node that cannot be summarized must not fail the (atomic) build.
    const summarize = (id: string, textOf: () => string): string => {
      let text: string;
      try {
        text = textOf();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        ctx.onProgress?.({ phase: 'warning', message: `summaries: skipped ${id}: ${reason}` });
        return '';
      }
      if (text) {
        insert.run(id, text);
        summarized++;
      }
      return text;
    };

    // Agent and skill definitions describe themselves in frontmatter.
    const defs = db
      .prepare("SELECT id, name, properties FROM nodes WHERE label IN ('Agent', 'Skill')")
      .all() as { id: string; name: string; properties: string | null }[];
    for (const d of defs) {
      let props: Record<string, unknown> = {};
      try {
        props = d.properties ? (JSON.parse(d.properties) as Record<string, unknown>) : {};
      } catch {
        /* malformed properties: index the name alone */
      }
      summarize(d.id, () => definitionText(props, splitWords(d.name)));
    }

    const addBody = resetBodyIndex(db);
    // What this file's symbols were summarised as, kept until its bodies are indexed.
    let inFile: (SummaryRow & { summary: string })[] = [];
    let currentFile = '';
    let lines: string[] = [];
    for (const r of rows) {
      if (r.file_path !== currentFile) {
        indexBodies(lines, inFile, addBody);
        inFile = [];
        currentFile = r.file_path;
        try {
          lines = readFileSync(join(ctx.repoPath, r.file_path), 'utf8').split('\n');
        } catch {
          lines = [];
        }
      }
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
    indexBodies(lines, inFile, addBody);
    return { summarized };
  },
};
