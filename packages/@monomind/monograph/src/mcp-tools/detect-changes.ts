import { lstatSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { isTestPath } from '../health/hotspot-utils.js';
import { parseFile } from '../parsers/loader.js';
import { extractVariables, variableToNode } from '../pipeline/phases/variables.js';
import {
  fileAt,
  fileHunks,
  findMergeBase,
  type LineRange,
  listChanges,
} from './detect-changes-git.js';
import { getMonographImpact } from './impact.js';

// ── Output type ────────────────────────────────────────────────────────────────

export interface ChangedSymbol {
  /** Node id, absent when the index does not know the symbol. */
  id?: string;
  name: string;
  filePath: string;
  label: string;
  /** Line in the working tree; for a removed symbol, at the merge-base. */
  startLine: number | null;
  indexed: boolean;
  removed: boolean;
}

export interface MonographDetectChangesResult {
  /** Everything that differs from the merge-base, untracked files included. */
  changedFiles: string[];
  untrackedFiles: string[];
  /** Changed files beyond the cap, not analysed. */
  omittedFiles: number;
  /** Symbols the changed lines fall in. */
  affectedSymbols: ChangedSymbol[];
  /** Direct callers and referrers of those symbols that did not change themselves. */
  affectedCallers: Array<{
    name: string;
    filePath: string | null;
    label: string;
    startLine: number | null;
  }>;
  /** Test files to run: changed ones and those linked to the changes or their callers. */
  affectedTests: string[];
  affectedProcesses: Array<{ id: string; name: string }>;
  baseBranch: string;
  mergeBase: string | null;
  /** What was compared with what, in words. */
  comparison: string;
  error?: string;
}

// ── Symbols touched by a change ────────────────────────────────────────────────

const MAX_FILES = 200; // cap on changed-file count to bound parsing and queries
const MAX_PARSE_BYTES = 1_048_576;
const MAX_IMPACT_SYMBOLS = 100;

interface Span {
  name: string;
  label: string;
  startLine: number;
  endLine: number;
}

async function parsedSpans(repoPath: string, path: string, source: string): Promise<Span[]> {
  const { nodes } = await parseFile(join(repoPath, path), source, path);
  if (['.ts', '.tsx', '.js', '.jsx'].includes(extname(path))) {
    nodes.push(...extractVariables(source, path).map(variableToNode));
  }
  return nodes.flatMap((n) =>
    n.label === 'File' || n.startLine == null
      ? []
      : [
          {
            name: n.name,
            label: n.label,
            startLine: n.startLine,
            endLine: n.endLine ?? n.startLine,
          },
        ],
  );
}

/** For files the code parsers do not cover (documents): the ranges the index recorded. */
function indexedSpans(db: Database.Database, path: string): Span[] {
  const rows = db
    .prepare(
      `SELECT name, label, start_line AS startLine, end_line AS endLine FROM nodes
       WHERE file_path = ? AND label != 'File' AND start_line IS NOT NULL ORDER BY start_line`,
    )
    .all(path) as Array<Omit<Span, 'endLine'> & { endLine: number | null }>;
  // A section without an end runs to the next one.
  return rows.map((r, i) => ({
    ...r,
    endLine:
      r.endLine ?? Math.max(r.startLine, (rows[i + 1]?.startLine ?? Number.MAX_SAFE_INTEGER) - 1),
  }));
}

/** The innermost symbol around each changed line; a variable only outside every other symbol. */
function touchedSpans(spans: Span[], ranges: LineRange[]): Span[] {
  const hit = new Set<Span>();
  const size = (s: Span) => s.endLine - s.startLine + (s.label === 'Variable' ? 1e9 : 0);
  const last = spans.reduce((max, s) => Math.max(max, s.endLine), 0);
  for (const range of ranges) {
    for (let line = range.start; line <= Math.min(range.end, last); line++) {
      let best: Span | undefined;
      for (const s of spans) {
        if (s.startLine <= line && line <= s.endLine && (!best || size(s) < size(best))) best = s;
      }
      if (best) hit.add(best);
    }
  }
  return [...hit];
}

function readWorktreeFile(repoPath: string, path: string): string | null {
  try {
    const full = join(repoPath, path);
    const stat = lstatSync(full);
    return stat.isFile() && stat.size <= MAX_PARSE_BYTES ? readFileSync(full, 'utf-8') : null;
  } catch {
    return null;
  }
}

function toSymbol(
  db: Database.Database,
  path: string,
  span: Span,
  removed: boolean,
): ChangedSymbol {
  const row = db
    .prepare(
      `SELECT id FROM nodes WHERE file_path = ? AND name = ? AND label != 'File'
       ORDER BY label = ? DESC, ABS(COALESCE(start_line, 0) - ?) LIMIT 1`,
    )
    .get(path, span.name, span.label, span.startLine) as { id: string } | undefined;
  return {
    ...(row ? { id: row.id } : {}),
    name: span.name,
    filePath: path,
    label: span.label,
    startLine: span.startLine,
    indexed: row !== undefined,
    removed,
  };
}

async function symbolsOfFile(
  db: Database.Database,
  repoPath: string,
  mergeBase: string,
  path: string,
  untracked: boolean,
): Promise<ChangedSymbol[]> {
  const before = untracked ? null : fileAt(repoPath, mergeBase, path);
  const after = readWorktreeFile(repoPath, path);
  const parse = (source: string | null) =>
    source === null || source.length > MAX_PARSE_BYTES
      ? Promise.resolve([])
      : parsedSpans(repoPath, path, source);
  let [oldSpans, newSpans] = await Promise.all([parse(before), parse(after)]);
  if (oldSpans.length === 0 && newSpans.length === 0) {
    const known = indexedSpans(db, path);
    oldSpans = before === null ? [] : known;
    newSpans = after === null ? [] : known;
  }
  // Nothing to map lines onto (and no need to read a large patch).
  if (oldSpans.length === 0 && newSpans.length === 0) return [];
  const everything = [{ start: 1, end: Number.MAX_SAFE_INTEGER }];
  const hunks = untracked ? null : fileHunks(repoPath, mergeBase, path);

  const key = (s: Span) => `${s.label}\0${s.name}`;
  const surviving = new Set(newSpans.map(key));
  const found = new Map<string, ChangedSymbol>();
  const add = (span: Span, removed: boolean) => {
    const symbol = toSymbol(db, path, span, removed);
    const id = symbol.id ?? key(span);
    if (!found.has(id)) found.set(id, symbol);
  };
  for (const s of touchedSpans(newSpans, hunks?.added ?? everything)) add(s, false);
  for (const s of touchedSpans(oldSpans, hunks?.removed ?? everything)) {
    // A symbol that is still there is reported at its working-tree line.
    const current = newSpans.find((n) => key(n) === key(s));
    add(current ?? s, !surviving.has(key(s)));
  }
  return [...found.values()];
}

// ── What depends on the touched symbols ────────────────────────────────────────

function dependents(
  db: Database.Database,
  symbols: ChangedSymbol[],
  files: string[],
): Pick<MonographDetectChangesResult, 'affectedCallers' | 'affectedTests'> {
  const changed = new Set(symbols.map((s) => s.id));
  const callers = new Map<string, MonographDetectChangesResult['affectedCallers'][number]>();
  const tests = new Set<string>();
  for (const symbol of symbols.filter((s) => s.id).slice(0, MAX_IMPACT_SYMBOLS)) {
    const impact = getMonographImpact(db, { name: symbol.name, nodeId: symbol.id });
    for (const node of impact.directCallers) {
      if (node.label === 'File' || changed.has(node.id)) continue;
      callers.set(node.id, {
        name: node.name,
        filePath: node.filePath ?? null,
        label: node.label,
        startLine: node.startLine ?? null,
      });
    }
    for (const test of impact.affectedTests) tests.add(test);
  }
  // Tests of a changed file as a whole, whichever lines changed.
  const covering = db.prepare(
    `SELECT DISTINCT s.file_path AS p FROM edges e
     JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
     WHERE e.relation = 'TESTS' AND t.label = 'File' AND t.file_path = ?`,
  );
  for (const file of files) {
    for (const row of covering.all(file) as Array<{ p: string | null }>) {
      if (row.p) tests.add(row.p);
    }
  }
  return { affectedCallers: [...callers.values()], affectedTests: [...tests].sort() };
}

/** Processes that contain any of the affected symbols as steps (process → step_symbol). */
function processesOf(db: Database.Database, ids: string[]): Array<{ id: string; name: string }> {
  const found = new Map<string, string>();
  const BATCH = 50;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const rows = db
      .prepare(
        `SELECT DISTINCT n.id, n.name
         FROM nodes n JOIN edges e ON n.id = e.source_id
         WHERE e.relation = 'STEP_IN_PROCESS' AND e.target_id IN (${batch.map(() => '?').join(',')})`,
      )
      .all(...batch) as Array<{ id: string; name: string }>;
    for (const row of rows) found.set(row.id, row.name);
  }
  return Array.from(found, ([id, name]) => ({ id, name }));
}

// ── Implementation ─────────────────────────────────────────────────────────────

/**
 * What changed since the working tree left `baseBranch`: committed, staged,
 * unstaged and untracked work, mapped from changed lines to symbols, with their
 * callers and tests. `repoPath` is the checkout the index's paths are relative to.
 */
export async function detectMonographChanges(
  db: Database.Database,
  input: { baseBranch?: string; includeTests?: boolean },
  repoPath: string,
): Promise<MonographDetectChangesResult> {
  const baseBranch = input.baseBranch ?? 'main';
  const result: MonographDetectChangesResult = {
    changedFiles: [],
    untrackedFiles: [],
    omittedFiles: 0,
    affectedSymbols: [],
    affectedCallers: [],
    affectedTests: [],
    affectedProcesses: [],
    baseBranch,
    mergeBase: null,
    comparison: '',
  };
  // Reject branch names that could be read as options or path traversal
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._\-/]*$/.test(baseBranch)) {
    return { ...result, error: `Invalid branch name: ${baseBranch}` };
  }

  try {
    const mergeBase = findMergeBase(repoPath, baseBranch);
    result.mergeBase = mergeBase;
    result.comparison = `merge-base of ${baseBranch} and HEAD (${mergeBase.slice(0, 7)}) against the working tree: committed, staged, unstaged and untracked changes`;

    const changes = listChanges(repoPath, mergeBase);
    const wanted = (f: string) => (input.includeTests ?? true) || !isTestPath(f);
    const untracked = new Set(changes.untracked.filter(wanted));
    const all = [...new Set([...changes.tracked.filter(wanted), ...untracked])];
    const files = all.slice(0, MAX_FILES);
    result.changedFiles = files;
    result.untrackedFiles = files.filter((f) => untracked.has(f));
    result.omittedFiles = all.length - files.length;

    for (const file of files) {
      result.affectedSymbols.push(
        ...(await symbolsOfFile(db, repoPath, mergeBase, file, untracked.has(file))),
      );
    }

    const { affectedCallers, affectedTests } = dependents(db, result.affectedSymbols, files);
    const changedTests = files.filter(
      (f) => isTestPath(f) && readWorktreeFile(repoPath, f) !== null,
    );
    result.affectedCallers = affectedCallers;
    result.affectedTests = [...new Set([...affectedTests, ...changedTests])].sort();
    result.affectedProcesses = processesOf(
      db,
      result.affectedSymbols.flatMap((s) => (s.id ? [s.id] : [])),
    );
    return result;
  } catch (err) {
    return { ...result, error: err instanceof Error ? err.message : String(err) };
  }
}
