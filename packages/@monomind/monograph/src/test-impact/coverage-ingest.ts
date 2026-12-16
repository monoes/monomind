// ── Per-test coverage reports → TESTS edges (#889) ───────────────────────────

import { createHash } from 'node:crypto';
import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { monomindDir } from '../setup-dir.js';
import { COVERAGE_REASON, STALE_COVERAGE_REASON } from './coverage-hits.js';
import { type CoveredFile, parseLcov, parseV8 } from './coverage-parse.js';
import { testClassifier } from './test-files.js';

/**
 * Where reports are read from. A report belongs to one test: the one its lcov
 * `TN` names, else the one its directory (or file name) spells as a repository
 * path, else the only test file a V8 report ran.
 */
export const COVERAGE_DIR = '.monomind/test-coverage';

const REPORT = /\.(?:info|lcov|json)$/;
const MAX_REPORTS = 5_000;
const MAX_REPORT_BYTES = 20 * 1024 * 1024;
const MAX_WALK_DEPTH = 24;

interface Report {
  /** Relative to the coverage directory, with forward slashes. */
  path: string;
  size: number;
  mtimeMs: number;
}

/** The reports present, in a stable order. Links are not followed. */
function listReports(root: string): Report[] {
  const base = join(monomindDir(root), 'test-coverage');
  const found: Report[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(base, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (found.length >= MAX_REPORTS) return;
      const path = posix.join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_WALK_DEPTH) walk(path, depth + 1);
      else if (entry.isFile() && REPORT.test(entry.name)) {
        // A test run may be rewriting its reports while the build reads them.
        const stat = statSync(join(base, path), { throwIfNoEntry: false });
        if (stat && stat.size <= MAX_REPORT_BYTES) {
          found.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
    }
  };
  walk('', 0);
  return found;
}

/** Changes whenever a report is added, removed or rewritten; empty without any. */
export function coverageFingerprint(root: string): string {
  const reports = listReports(root);
  if (reports.length === 0) return '';
  const hash = createHash('sha1');
  for (const r of reports) hash.update(`${r.path}\0${r.size}\0${r.mtimeMs}\n`);
  return hash.digest('hex');
}

export interface CoverageSummary {
  fingerprint: string;
  reports: number;
  /** Tests at least one report was read for. */
  tests: number;
  edges: number;
  /** Edges measured before their source or test was last modified. */
  stale: number;
  /** Reports that could not be read or name no indexed test. */
  unmatched: number;
}

interface Symbol {
  id: string;
  name: string;
  start: number;
  end: number;
}

/** The symbols of one file that a report says ran, and whether the file did. */
function ranIn(
  covered: CoveredFile,
  symbols: Symbol[],
  stale: boolean,
  source: () => string,
): { ids: string[]; file: boolean } {
  const ids = new Set<string>();
  // Lines and offsets of a report older than the file may point anywhere.
  const ran = covered.functions.filter((f) => f.ran);
  let text: string | undefined;
  for (const fn of ran) {
    const name = fn.name.slice(fn.name.lastIndexOf('.') + 1);
    let line = fn.line;
    if (!stale && !line && fn.offset !== undefined) {
      text ??= source();
      line = text.slice(0, fn.offset).split('\n').length;
    }
    if (stale || !line) {
      for (const s of symbols) if (s.name === name) ids.add(s.id);
      continue;
    }
    const around = symbols
      .filter((s) => s.start <= line && line <= s.end)
      .sort((a, b) => a.end - a.start - (b.end - b.start));
    const hit = around.find((s) => s.name === name) ?? around[0];
    if (hit) ids.add(hit.id);
  }
  if (covered.functions.length === 0 && !stale) {
    // A declaration's first line runs on import; only the lines after it tell.
    for (const s of symbols) {
      if (covered.lines.some((l) => l > s.start && l <= s.end)) ids.add(s.id);
    }
  }
  const linesOnly = covered.functions.length === 0 && covered.lines.length > 0;
  return {
    ids: [...ids],
    file: ids.size > 0 || ran.length > 0 || (linesOnly && (stale || symbols.length === 0)),
  };
}

const within = (root: string, path: string): string | null => {
  const rel = relative(root, path);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(sep).join('/');
};

/** Reads every report and writes its `TESTS` edges. */
export function ingestCoverage(db: Database.Database, repoPath: string): CoverageSummary | null {
  const root = resolve(repoPath);
  const reports = listReports(root);
  if (reports.length === 0) return null;
  const realRoot = realpathSync(root);
  const files = new Map(
    (
      db.prepare("SELECT file_path AS p, id FROM nodes WHERE label = 'File'").all() as {
        p: string;
        id: string;
      }[]
    ).map((r) => [r.p, r.id]),
  );
  const classify = testClassifier(db);
  const symbolsOf = db.prepare(
    `SELECT id, name, start_line AS start, COALESCE(end_line, start_line) AS end FROM nodes
     WHERE file_path = ? AND label IN ('Function','Method','Constructor') AND start_line IS NOT NULL`,
  );
  const mtime = (path: string): number => {
    try {
      return statSync(join(root, path)).mtimeMs;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  const isTest = (path: string): boolean => files.has(path) && classify(path) === 'test';

  /** A report's path for a source file, which may be relative to the test's package. */
  const resolveSource = (path: string, test: string): string | null => {
    if (isAbsolute(path)) {
      const rel = within(root, path) ?? within(realRoot, path);
      return rel && files.has(rel) ? rel : null;
    }
    for (let dir = posix.dirname(test); ; dir = posix.dirname(dir)) {
      const joined = posix.normalize(posix.join(dir, path.split(sep).join('/')));
      if (files.has(joined)) return joined;
      if (dir === '.') return null;
    }
  };

  const testNamed = (name: string): string | null => {
    const path = isAbsolute(name)
      ? (within(root, name) ?? within(realRoot, name))
      : posix.normalize(name);
    return path && isTest(path) ? path : null;
  };
  const testOfLocation = (report: string): string | null => {
    for (let path = report.replace(REPORT, ''); path !== '.'; path = posix.dirname(path)) {
      if (isTest(path)) return path;
    }
    return null;
  };

  /** `test\0target` → whether the freshest report of it is stale. */
  const edges = new Map<string, boolean>();
  const tests = new Set<string>();
  let unmatched = 0;
  for (const report of reports) {
    let covered: CoveredFile[];
    const v8 = report.path.endsWith('.json');
    try {
      const text = readFileSync(join(monomindDir(root), 'test-coverage', report.path), 'utf-8');
      covered = v8 ? parseV8(text) : parseLcov(text);
    } catch {
      unmatched++;
      continue;
    }
    let fallback = testOfLocation(report.path);
    if (!fallback && v8) {
      const ran = covered.flatMap((c) => testNamed(c.path) ?? []);
      if (new Set(ran).size === 1) fallback = ran[0]!;
    }
    let used = false;
    for (const file of covered) {
      const test = (file.testName ? testNamed(file.testName) : null) ?? fallback;
      if (!test) continue;
      used = true;
      tests.add(test);
      const source = resolveSource(file.path, test);
      if (!source || classify(source) !== null) continue;
      const stale = Math.max(mtime(source), mtime(test)) > report.mtimeMs;
      const symbols = symbolsOf.all(source) as Symbol[];
      const ran = ranIn(file, symbols, stale, () => readFileSync(join(root, source), 'utf-8'));
      for (const target of ran.file ? [files.get(source)!, ...ran.ids] : []) {
        const key = `${files.get(test)}\0${target}`;
        edges.set(key, stale && (edges.get(key) ?? true));
      }
    }
    if (!used) unmatched++;
  }

  const insert = db.prepare(
    `INSERT OR REPLACE INTO edges (id, source_id, target_id, relation, confidence, confidence_score, reason)
     VALUES (?, ?, ?, 'TESTS', 'EXTRACTED', ?, ?)`,
  );
  for (const [key, stale] of edges) {
    const [source, target] = key.split('\0') as [string, string];
    const reason = stale ? STALE_COVERAGE_REASON : COVERAGE_REASON;
    insert.run(`coverage:${source}>${target}`, source, target, stale ? 0.6 : 0.95, reason);
  }
  return {
    fingerprint: coverageFingerprint(root),
    reports: reports.length,
    tests: tests.size,
    edges: edges.size,
    stale: [...edges.values()].filter(Boolean).length,
    unmatched,
  };
}
