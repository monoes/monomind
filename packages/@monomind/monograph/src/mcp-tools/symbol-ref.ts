// ── How a listed symbol is addressed and quoted (#882) ───────────────────────

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { isTestPath } from '../health/hotspot-utils.js';
import { changedSinceBuild } from '../staleness/worktree-state.js';
import { definitionsAmong } from './definitions.js';

/** The node fields these need: any `MonographNode` fits. */
export interface RefNode {
  id: string;
  name: string;
  label?: string;
  filePath?: string | null;
  startLine?: number | null;
  endLine?: number | null;
}

export interface SymbolRef {
  /** `path:Qualified.Name`, or the path alone for a file. Accepted back as a name or node id. */
  id: string;
  /** `L12-30`, `L12`, or empty. */
  lines: string;
  /** The line of the file that mentions `mention`, else the first line; empty if unreadable. */
  source: string;
  sourceLine?: number;
  /** Without `mention`: the symbol as declared, up to its body. */
  signature?: string;
  /** The file is not the one indexed: nothing is quoted, and `lines` may be off. */
  changed?: boolean;
}

const MAX_CONTAINMENT_DEPTH = 12;
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SIGNATURE_LINES = 8;
const MAX_SIGNATURE_CHARS = 160;

/** The name with the names of the symbols containing it, outermost first. */
export function qualifiedName(db: Database.Database, node: { id: string; name: string }): string {
  const parent = db.prepare(
    `SELECT p.id, p.name FROM edges e JOIN nodes p ON p.id = e.source_id
     WHERE e.target_id = ? AND e.relation = 'CONTAINS'
       AND p.label NOT IN ('File', 'Folder', 'Community') LIMIT 1`,
  );
  const names = [node.name];
  const seen = new Set([node.id]);
  let id = node.id;
  while (names.length < MAX_CONTAINMENT_DEPTH) {
    const row = parent.get(id) as { id: string; name: string } | undefined;
    if (!row || seen.has(row.id)) break;
    seen.add(row.id);
    names.unshift(row.name);
    id = row.id;
  }
  return names.join('.');
}

/** The `path:Qualified.Name` of a node; a file is its path, a node with no file its name. */
export function symbolPathId(db: Database.Database, node: RefNode): string {
  if (!node.filePath) return node.name;
  if (node.label === 'File') return node.filePath;
  return `${node.filePath}:${qualifiedName(db, node)}`;
}

/** The node rows a `path:Qualified.Name` id (or a file's path) stands for. */
export function rowsBySymbolId(db: Database.Database, ref: string): Record<string, unknown>[] {
  const files = db
    .prepare("SELECT * FROM nodes WHERE file_path = ? AND label = 'File'")
    .all(ref) as Record<string, unknown>[];
  if (files.length > 0) return files;
  const colon = ref.lastIndexOf(':');
  if (colon <= 0) return [];
  const path = ref.slice(0, colon);
  const qualified = ref.slice(colon + 1);
  const rows = db
    .prepare("SELECT * FROM nodes WHERE file_path = ? AND label NOT IN ('File', 'Process')")
    .all(path) as Record<string, unknown>[];
  const named = rows.filter((row) => {
    const name = row.name as string;
    if (qualified !== name && !qualified.endsWith(`.${name}`)) return false;
    return qualifiedName(db, { id: row.id as string, name }) === qualified;
  });
  return definitionsAmong(named);
}

const PROSE_LABELS = new Set(['Document', 'Section', 'Concept']);

/** Where a node is listed: production code (0), then tests (1), then documents (2). */
export function placeRank(node: { label?: string; filePath?: string | null }): number {
  if (PROSE_LABELS.has(node.label ?? '')) return 2;
  // With a leading slash, a `tests/` directory at the repository root counts too.
  return node.filePath && isTestPath(`/${node.filePath}`) ? 1 : 0;
}

/** Sort order of a listing: by `placeRank`, then path and line. */
export function productionFirst(a: RefNode, b: RefNode): number {
  const byPlace = placeRank(a) - placeRank(b);
  if (byPlace !== 0) return byPlace;
  const [pa, pb] = [a.filePath ?? '', b.filePath ?? ''];
  if (pa !== pb) return pa < pb ? -1 : 1;
  return (a.startLine ?? 0) - (b.startLine ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The lines of a repository file, or undefined. Paths come from the database: none may leave `root`. */
export function readRepoFile(root: string, filePath: string): string | undefined {
  try {
    const base = realpathSync(resolve(root));
    const file = realpathSync(resolve(base, filePath));
    if (!file.startsWith(base + sep) || statSync(file).size > MAX_SOURCE_FILE_BYTES)
      return undefined;
    return readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const IMPORT_LINE = /^\s*(import\b(?!\s*\()|export\s+(\*|\{)[^=]*\bfrom\b)/;

/** The first of `lines[from..to]` calling `mention`, else mentioning it. */
function lineMentioning(lines: string[], from: number, to: number, mention: string): number {
  const word = `(?<![\\w$])${escapeRegExp(mention)}(?![\\w$])`;
  const patterns = [new RegExp(`${word}\\s*(<[^()]*>)?\\(`), new RegExp(word)];
  for (const pattern of patterns) {
    for (let i = from; i <= to; i++) {
      const line = lines[i]!;
      if (pattern.test(line) && !IMPORT_LINE.test(line)) return i;
    }
  }
  return -1;
}

/** `lines[from]`, and the lines after it until its parentheses close, without the opening brace. */
function declarationAt(lines: string[], from: number, to: number): string {
  const parts: string[] = [];
  let open = 0;
  for (let i = from; i <= to && parts.length < MAX_SIGNATURE_LINES; i++) {
    const line = lines[i]!.trim();
    parts.push(line);
    for (const c of line) open += c === '(' ? 1 : c === ')' ? -1 : 0;
    if (open <= 0) break;
  }
  const joined = parts
    .join(' ')
    .replace(/\( /g, '(')
    .replace(/,? \)/g, ')')
    .replace(/\s*\{$/, '');
  return joined.length > MAX_SIGNATURE_CHARS
    ? `${joined.slice(0, MAX_SIGNATURE_CHARS - 1)}…`
    : joined;
}

/**
 * Describes nodes of one answer, reading each file once. With `mention`, the
 * quoted line is the one in the node's range that calls or names it. `repoRoot`
 * is the caller's checkout: a file there that differs from the indexed one is
 * reported as changed instead of quoted.
 */
export function symbolRefs(
  db: Database.Database,
  repoRoot: string,
): (node: RefNode, mention?: string) => SymbolRef {
  const files = new Map<string, string[] | undefined>();
  let changed: ((path: string) => boolean) | undefined;
  const linesOf = (filePath: string): string[] | undefined => {
    if (!files.has(filePath)) files.set(filePath, readRepoFile(repoRoot, filePath)?.split(/\r?\n/));
    return files.get(filePath);
  };
  return (node, mention) => {
    const start = node.startLine ?? undefined;
    const end = node.endLine ?? undefined;
    const lines =
      start === undefined
        ? ''
        : end !== undefined && end > start
          ? `L${start}-${end}`
          : `L${start}`;
    const ref: SymbolRef = { id: symbolPathId(db, node), lines, source: '' };
    const wanted = start !== undefined || mention !== undefined;
    if (wanted && node.filePath) {
      changed ??= changedSinceBuild(db, repoRoot);
      if (changed(node.filePath)) return { ...ref, changed: true };
    }
    const content = wanted && node.filePath ? linesOf(node.filePath) : undefined;
    if (!content) return ref;
    const from = Math.max((start ?? 1) - 1, 0);
    const to = Math.min(
      (start === undefined ? content.length : (end ?? start)) - 1,
      content.length - 1,
    );
    let at = mention ? lineMentioning(content, from, to, mention) : -1;
    if (at < 0 && start !== undefined && from < content.length) at = from;
    if (at < 0) return ref;
    ref.source = content[at]!.trim();
    ref.sourceLine = at + 1;
    if (!mention) ref.signature = declarationAt(content, at, to);
    return ref;
  };
}
