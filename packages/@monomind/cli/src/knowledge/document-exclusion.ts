/**
 * Which documents the ignore rules leave out, and what a user's naming of a
 * path overrides.
 *
 * A path named in `doc ingest`, `knowledge_ingest` or an import is recorded in
 * `.monomind/knowledge/named-paths.jsonl`, so later runs nobody asked for
 * (session start, init) and sweeps of a parent directory know it was meant:
 * `.gitignore` does not apply to a named file, nor, under a named directory, do
 * the patterns that exclude that directory or its whole contents.
 * `.monomindignore` applies whatever was named. The hooks read the same file
 * (.claude/helpers/utils/doc-ignore.cjs).
 *
 * @module v1/cli/knowledge/document-exclusion
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';
import {
  type GitIgnore,
  gitIgnoredFiles,
  IGNORE_FILE,
  monomindIgnore,
  namedDirectoryIgnore,
} from './document-ignore.js';
import type { DocumentMeta, ExcludedBy, ExcludedDocument } from './document-types.js';

export const NAMED_PATHS_FILE = 'named-paths.jsonl';

const namedFile = (rootDir: string) =>
  path.join(monomindDir(rootDir), 'knowledge', NAMED_PATHS_FILE);

/** The paths users named for `scope` in the knowledge base at `rootDir`. */
export function namedTargets(rootDir: string, scope: string): string[] {
  let lines: string[];
  try {
    lines = fs.readFileSync(namedFile(rootDir), 'utf-8').split('\n');
  } catch {
    return [];
  }
  const named = new Set<string>();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as { path?: unknown; scope?: unknown };
      if (entry.scope === scope && typeof entry.path === 'string') named.add(entry.path);
    } catch {
      /* blank or torn line */
    }
  }
  return [...named];
}

/** Record that a user named `target`. Appends once per path and scope. */
export function rememberNamed(rootDir: string, scope: string, target: string): void {
  const resolved = path.resolve(target);
  if (namedTargets(rootDir, scope).includes(resolved)) return;
  const file = namedFile(rootDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entry = { path: resolved, scope, at: new Date().toISOString() };
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf-8');
}

const isInside = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Whether naming any of `named` lets a file git ignores be read. */
function namingKeeps(named: string[]): (file: string) => boolean {
  const files = new Set(named);
  const lifted = new Map<string, GitIgnore | undefined>();
  return (file) =>
    files.has(file) ||
    named.some((dir) => {
      if (!isInside(dir, file)) return false;
      if (!lifted.has(dir)) lifted.set(dir, namedDirectoryIgnore(dir));
      const ignored = lifted.get(dir);
      return !!ignored && !ignored(file, false);
    });
}

type Judged = Pick<DocumentMeta, 'filePath' | 'canonicalUrl' | 'provenance'>;

/**
 * Those of `documents` an ignore rule leaves out, with the rule, and those git
 * ignores that `named` keeps. Git's rules judge only files under `under` (the
 * directory swept, or the knowledge base's root) and never captured pages.
 */
export function judgeDocuments(
  documents: Judged[],
  options: { under: string; named: string[] },
): { excluded: Map<string, ExcludedBy>; kept: string[] } {
  const ignore = monomindIgnore();
  const excluded = new Map<string, ExcludedBy>();
  const ask: string[] = [];
  for (const { filePath, canonicalUrl, provenance } of documents) {
    const verdict = ignore.verdict(filePath);
    if (verdict === 'excluded') excluded.set(filePath, IGNORE_FILE);
    else if (verdict !== 'included' && !canonicalUrl && !provenance) {
      if (isInside(options.under, filePath)) ask.push(filePath);
    }
  }
  const keeps = namingKeeps(options.named);
  const kept: string[] = [];
  for (const file of gitIgnoredFiles(options.under, ask)) {
    if (keeps(file)) kept.push(file);
    else excluded.set(file, '.gitignore');
  }
  return { excluded, kept };
}

/** The records of the knowledge base at `rootDir` that an ignore rule leaves
 *  out, each scope judged by what was named in it, and by `named`. */
export function excludedRecords(
  rootDir: string,
  records: DocumentMeta[],
  under: string,
  named: string[] = [],
): ExcludedDocument[] {
  const byScope = new Map<string, DocumentMeta[]>();
  for (const m of records) byScope.set(m.scope, [...(byScope.get(m.scope) ?? []), m]);
  return [...byScope].flatMap(([scope, inScope]) => {
    const options = { under, named: [...namedTargets(rootDir, scope), ...named] };
    const { excluded } = judgeDocuments(inScope, options);
    return inScope.flatMap((m) => {
      const excludedBy = excluded.get(m.filePath);
      return excludedBy ? [{ ...m, excludedBy }] : [];
    });
  });
}

/** Why an ingest nobody asked for leaves `filePath` out, if it does. */
export function excludedFromAutomatic(
  rootDir: string,
  scope: string,
  filePath: string,
): ExcludedBy | undefined {
  const under = path.dirname(filePath);
  const named = namedTargets(rootDir, scope);
  return judgeDocuments([{ filePath }], { under, named }).excluded.get(filePath);
}

const isDiscarded = (fd: number): boolean => {
  try {
    const stat = fs.fstatSync(fd);
    return stat.isCharacterDevice() && stat.rdev === fs.statSync(os.devNull).rdev;
  } catch {
    return false;
  }
};

/**
 * Whether this process is an ingest nobody asked for. The session-start hook
 * says so in the environment; the hooks of earlier releases do not, but start
 * the run with all of its input and output discarded.
 */
export function isAutomaticRun(): boolean {
  if (process.env.MONOMIND_DOC_INGEST_AUTOMATIC === '1') return true;
  return process.platform !== 'win32' && [0, 1, 2].every(isDiscarded);
}
