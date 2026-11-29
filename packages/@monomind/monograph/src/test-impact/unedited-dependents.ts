// ── Who depends on a changed signature and was not edited (#889) ─────────────

import type Database from 'better-sqlite3';
import { readRepoFile, symbolPathId } from '../mcp-tools/symbol-ref.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { overridesOf } from './overrides.js';
import { signatureText } from './signature.js';
import { testClassifier } from './test-files.js';

export interface DeclarationSpan {
  name: string;
  label: string;
  startLine: number;
  endLine: number;
}

export interface SignatureChange extends DeclarationSpan {
  filePath: string;
  change: 'signature' | 'removed';
}

export interface Dependent {
  /** `path:Qualified.Name`, or the path for a file's top-level code. */
  ref: string;
  name: string;
  filePath: string;
  startLine: number | null;
}

export interface UneditedDependents {
  name: string;
  label: string;
  filePath: string;
  startLine: number;
  change: 'signature' | 'removed';
  /** Production code calling or naming it, outside the changed symbols. */
  callers: Dependent[];
  /** Overrides, implementations, subclasses, and the method it overrides. */
  overrides: Dependent[];
  /** Tests that call or name it and were not edited. */
  tests: string[];
  /** Removed symbols only: other files importing its file that still name it. */
  mentions: string[];
}

const CONTRACTS = new Set([
  'Function',
  'Method',
  'Constructor',
  'Class',
  'Interface',
  'Enum',
  'Struct',
  'Trait',
  'TypeAlias',
]);
const CALLABLE = new Set(['Function', 'Method', 'Constructor']);
const MAX_CHANGES = 50;

interface Declaration {
  span: DeclarationSpan;
  container: DeclarationSpan | undefined;
  key: string;
  signature: string;
}

/** The declarations other code can depend on, each with what holds it. */
function declarations(path: string, source: string, spans: DeclarationSpan[]): Declaration[] {
  const lines = source.split('\n');
  const contracts = spans.filter((s) => CONTRACTS.has(s.label));
  return contracts.flatMap((span) => {
    const around = contracts
      .filter(
        (o) =>
          o !== span &&
          o.startLine <= span.startLine &&
          o.endLine >= span.endLine &&
          o.endLine - o.startLine > span.endLine - span.startLine,
      )
      .sort((a, b) => a.startLine - b.startLine);
    // A function inside a function is nobody else's business.
    if (around.some((o) => CALLABLE.has(o.label))) return [];
    const text = lines.slice(span.startLine - 1, span.endLine).join('\n');
    return [
      {
        span,
        container: around.at(-1),
        key: [span.label, ...around.map((o) => o.name), span.name].join('\0'),
        signature: signatureText(text, span.label, path),
      },
    ];
  });
}

/** The declarations of a file whose signature differs, or which are gone. */
export function signatureChanges(
  filePath: string,
  before: { source: string; spans: DeclarationSpan[] },
  after: { source: string; spans: DeclarationSpan[] },
): SignatureChange[] {
  const group = (list: Declaration[]) => {
    const byKey = new Map<string, Declaration[]>();
    for (const d of list) byKey.set(d.key, [...(byKey.get(d.key) ?? []), d]);
    return byKey;
  };
  const old = group(declarations(filePath, before.source, before.spans));
  const now = group(declarations(filePath, after.source, after.spans));
  const removed = new Set<DeclarationSpan>();
  for (const [key, list] of old) if (!now.has(key)) removed.add(list[0]!.span);

  const changes = new Map<string, SignatureChange>();
  const report = (span: DeclarationSpan, change: SignatureChange['change']) =>
    changes.set(`${span.label}\0${span.name}\0${span.startLine}`, { ...span, filePath, change });
  for (const [key, list] of old) {
    const first = list[0]!;
    const current = now.get(key);
    if (!current) {
      // A member of a removed class is covered by the class.
      if (!first.container || !removed.has(first.container)) report(first.span, 'removed');
      continue;
    }
    const was = list.map((d) => d.signature);
    const is = current.map((d) => d.signature);
    if (was.sort().join('\n') === [...is].sort().join('\n')) continue;
    const next = current.find((d) => !was.includes(d.signature)) ?? current[0]!;
    // Callers of a constructor call the class.
    const isConstructor = next.span.name === 'constructor' && next.container;
    report(isConstructor ? next.container! : next.span, 'signature');
  }
  return [...changes.values()];
}

interface Row {
  id: string;
  name: string;
  label: string;
  filePath: string;
  startLine: number | null;
  relation: string;
}

const NODE_COLUMNS = 'n.id, n.name, n.label, n.file_path AS filePath, n.start_line AS startLine';

/** What the change itself touched: symbol node ids and file paths. */
export interface Edited {
  symbols: Set<string>;
  files: Set<string>;
}

/**
 * For each changed signature (with its node id, when the index knows it): the
 * code and tests that depend on it and were not edited. Tests and top-level
 * code count by file, other code by symbol.
 */
export function uneditedDependents(
  db: Database.Database,
  repoPath: string,
  changes: Array<SignatureChange & { id?: string }>,
  edited: Edited,
): UneditedDependents[] {
  const incoming = db.prepare(
    `SELECT ${NODE_COLUMNS}, e.relation AS relation FROM edges e JOIN nodes n ON n.id = e.source_id
     WHERE e.target_id = ? AND e.relation IN ('CALLS','REFERENCES','EXTENDS','IMPLEMENTS')
       AND ${resolvedEdgeSql('e')}`,
  );
  const related = db.prepare(
    `SELECT ${NODE_COLUMNS}, 'OVERRIDES' AS relation FROM nodes n WHERE n.id = ?`,
  );
  const { above, below } = overridesOf(db);
  const importers = db.prepare(
    `SELECT DISTINCT s.file_path AS p FROM nodes t
     JOIN edges e ON e.target_id = t.id AND e.relation IN ('IMPORTS','RE_EXPORTS')
     JOIN nodes s ON s.id = e.source_id
     WHERE t.label = 'File' AND t.file_path = ? ORDER BY p`,
  );
  const classify = testClassifier(db);
  const sources = new Map<string, string>();
  const sourceOf = (path: string): string => {
    if (!sources.has(path)) sources.set(path, readRepoFile(repoPath, path) ?? '');
    return sources.get(path)!;
  };

  const found: UneditedDependents[] = [];
  for (const { id, endLine: _end, ...change } of changes.slice(0, MAX_CHANGES)) {
    const callers = new Map<string, Dependent>();
    const overrides = new Map<string, Dependent>();
    const tests = new Set<string>();
    const rows = id
      ? ([
          ...incoming.all(id),
          ...[...below(id), ...above(id)].map((other) => related.get(other)),
        ] as Row[])
      : [];
    for (const row of rows) {
      if (edited.symbols.has(row.id) || row.id === id) continue;
      const isTest = classify(row.filePath) === 'test';
      if ((isTest || row.label === 'File') && edited.files.has(row.filePath)) continue;
      const entry = {
        ref: symbolPathId(db, row),
        name: row.name,
        filePath: row.filePath,
        startLine: row.startLine,
      };
      if (isTest) tests.add(row.filePath);
      else if (row.relation === 'CALLS' || row.relation === 'REFERENCES') {
        callers.set(row.id, entry);
      } else overrides.set(row.id, entry);
    }
    const mentions: string[] = [];
    // Only a plain identifier can be looked for as a word.
    if (change.change === 'removed' && /^[\w$]+$/.test(change.name)) {
      const known = new Set([...callers.values()].map((c) => c.filePath));
      const named = new RegExp(`(?<![\\w$])${change.name.replaceAll('$', '\\$')}(?![\\w$])`);
      for (const { p } of importers.all(change.filePath) as { p: string | null }[]) {
        if (!p || p === change.filePath || known.has(p) || tests.has(p)) continue;
        if (named.test(sourceOf(p))) mentions.push(p);
      }
    }
    const dependents = {
      callers: [...callers.values()],
      overrides: [...overrides.values()],
      tests: [...tests].sort(),
      mentions,
    };
    if (Object.values(dependents).some((list) => list.length > 0)) {
      found.push({ ...change, ...dependents });
    }
  }
  return found;
}
