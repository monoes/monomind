// ── Dead code candidates, checked against the sources (#882) ─────────────────
//
// The graph only knows the references it resolved. The sources say what else
// mentions a candidate, so a name or path that is written elsewhere is reported
// with that doubt instead of as plainly unused.

import { posix } from 'node:path';
import { readRepoFile } from '../mcp-tools/symbol-ref.js';
import type { MonographDb } from '../storage/db.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { type DeadCodeNode, detectDeadCodeNodes } from './dead-code.js';

export interface DeadSymbol extends DeadCodeNode {
  /** Why it may be in use after all; absent when nothing else mentions it. */
  doubt?: string;
  /** Other files that mention its name. */
  referencedBy: string[];
}

export interface OrphanFile {
  filePath: string;
  outboundImports: number;
  doubt?: string;
  /** Other files that mention its file name in a path. */
  referencedBy: string[];
}

export interface DeadCodeReport {
  /** Exported functions with no inbound edge; those nothing mentions come first. */
  symbols: DeadSymbol[];
  /** Candidates dropped because the file no longer holds them: the index is stale. */
  staleSymbols: number;
  /** Code files nothing imports, calls or re-exports, that import something themselves. */
  orphanFiles: OrphanFile[];
  /** The same with no outgoing import either. */
  isolatedFiles: OrphanFile[];
}

const CODE_FILE =
  /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte|py|go|rs|java|rb|php|swift|kt|scala|c|cc|cpp|h|hpp|cs|dart|lua|zig|ex|exs|ps1)$/i;
/** Read for mentions: code, and the configuration that names entry points. */
const CONFIG_FILE = /\.(json|ya?ml|toml|html|sh)$/i;
const BUILT = /(^|\/)(dist|node_modules)\//;

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
/** A word with a dot in it, then whether it is a source file name: `run.mjs` in a path. */
const DOTTED = /[\w@-]+(?:\.[\w@-]+)+/g;
const SOURCE_NAME = /^(.+)\.(?:[cm]?[jt]sx?|py)$/;
const RELATIVE_NAMED = /['"`]\.{1,2}\/(?:[\w@.-]+\/)*([\w@.-]+)['"`]/g;
const DYNAMIC_IMPORT = /\bimport\(\s*['"`](\.{1,2}\/[^'"`$]+)['"`]/g;
/** `import(new URL('<relative path>', import.meta.url).href)`: a path, not a specifier. */
const URL_IMPORT =
  /\bimport\(\s*new URL\(\s*['"`](\.{1,2}\/[^'"`$]+)['"`]\s*,\s*import\.meta\.url\s*\)/g;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx'];

/**
 * The package and the path inside it that a URL import names in its built form
 * (`../../../lib/dist/src/x.js` is `lib/src/x`), as the importer's own directory
 * depth differs between the source tree and the installed one.
 */
function builtTail(specifier: string): string | null {
  const m = /(?:^|\/)([\w@.-]+)\/dist\/(.+)$/.exec(specifier);
  if (!m || m[1] === '..' || m[1] === '.') return null;
  return `${m[1]}/${m[2]!.replace(/\.[cm]?[jt]sx?$/, '')}`;
}

const stemOf = (filePath: string): string => posix.basename(filePath).replace(/\.[^.]+$/, '');

/** The repository files a relative specifier may mean. */
function targetsOf(importer: string, specifier: string): string[] {
  const path = posix.join(posix.dirname(importer), specifier);
  const asTs = path.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
  return [
    path,
    asTs,
    ...SOURCE_EXTENSIONS.map((ext) => path + ext),
    ...SOURCE_EXTENSIONS.map((ext) => `${path}/index${ext}`),
  ];
}

interface Mentions {
  /** Candidate name → files that mention it, with how often. */
  names: Map<string, Map<string, number>>;
  /** Candidate file name (no extension) → files that mention it in a path. */
  files: Map<string, Set<string>>;
  /** Files a relative `import()` names, whether or not the graph says so. */
  dynamicallyImported: Set<string>;
  /** `pkg/path` (no extension) of built files an `import(new URL(...))` names. */
  builtImported: Set<string>;
}

function scanSources(
  repoRoot: string,
  sources: string[],
  names: ReadonlySet<string>,
  stems: ReadonlySet<string>,
): Mentions {
  const found: Mentions = {
    names: new Map(),
    files: new Map(),
    dynamicallyImported: new Set(),
    builtImported: new Set(),
  };
  const odd = [...names].filter((n) => n.match(IDENTIFIER)?.[0] !== n);
  const mention = (name: string, file: string): void => {
    let files = found.names.get(name);
    if (!files) {
      files = new Map();
      found.names.set(name, files);
    }
    files.set(file, (files.get(file) ?? 0) + 1);
  };
  const named = (stem: string, file: string): void => {
    if (!stems.has(stem)) return;
    const files = found.files.get(stem) ?? new Set<string>();
    found.files.set(stem, files.add(file));
  };
  for (const file of sources) {
    const text = readRepoFile(repoRoot, file);
    if (text === undefined) continue;
    for (const [word] of text.matchAll(IDENTIFIER)) if (names.has(word)) mention(word, file);
    for (const name of odd) if (text.includes(name)) mention(name, file);
    for (const [word] of text.matchAll(DOTTED)) {
      const stem = SOURCE_NAME.exec(word)?.[1];
      if (stem) named(stem, file);
    }
    for (const match of text.matchAll(RELATIVE_NAMED)) named(match[1]!, file);
    for (const match of text.matchAll(DYNAMIC_IMPORT)) {
      for (const target of targetsOf(file, match[1]!)) {
        if (target !== file) found.dynamicallyImported.add(target);
      }
    }
    for (const match of text.matchAll(URL_IMPORT)) {
      for (const target of targetsOf(file, match[1]!)) {
        if (target !== file) found.dynamicallyImported.add(target);
      }
      const built = builtTail(match[1]!);
      if (built) found.builtImported.add(built);
    }
  }
  return found;
}

/** Loaded by an `import()` somewhere, by path or by the built file's package and path. */
function isDynamicallyImported(found: Mentions, filePath: string): boolean {
  if (found.dynamicallyImported.has(filePath)) return true;
  if (found.builtImported.size === 0) return false;
  const bare = filePath.replace(/\.[^./]+$/, '');
  for (const built of found.builtImported) {
    if (bare === built || bare.endsWith(`/${built}`)) return true;
  }
  return false;
}

const plural = (n: number): string => `${n} other file${n === 1 ? '' : 's'}`;

/** `package.json` in every directory above a file: its scripts and entry points name files. */
function manifestsAbove(files: string[]): string[] {
  const dirs = new Set<string>(['.']);
  for (const file of files) {
    for (let dir = posix.dirname(file); !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
  }
  return [...dirs].map((dir) => posix.join(dir, 'package.json'));
}

/** Nothing else mentions it: first, as the safest to act on. */
const undoubtedFirst = <T extends { doubt?: string }>(items: T[]): T[] => [
  ...items.filter((i) => !i.doubt),
  ...items.filter((i) => i.doubt),
];

/** Code files with no inbound use from another file. */
function unusedFiles(db: MonographDb): { filePath: string; outboundImports: number }[] {
  const rows = db
    .prepare(
      `SELECT n.file_path AS filePath,
         (SELECT COUNT(*) FROM edges e WHERE e.source_id = n.id AND e.relation = 'IMPORTS')
           AS outboundImports
       FROM nodes n
       WHERE n.label = 'File'
         AND n.file_path NOT IN (
           SELECT target.file_path FROM edges e
           JOIN nodes target ON target.id = e.target_id
           JOIN nodes source ON source.id = e.source_id
           WHERE e.relation IN ('IMPORTS', 'RE_EXPORTS', 'REFERENCES', 'CALLS')
             AND ${resolvedEdgeSql('e')}
             AND target.file_path IS NOT NULL
             AND source.file_path IS NOT target.file_path
             AND source.label NOT IN ('Document', 'Section', 'Concept', 'Agent', 'Skill', 'Process')
         )
         AND n.file_path NOT LIKE '%/test/%'
         AND n.file_path NOT LIKE '%/tests/%'
         AND n.file_path NOT LIKE '%.test.%'
         AND n.file_path NOT LIKE '%__tests__%'
         AND n.file_path NOT LIKE '%/spec/%'
         AND n.file_path NOT LIKE '%.spec.%'
         AND n.file_path NOT LIKE '%/index.%'
         AND n.file_path NOT LIKE 'bin/%'
         AND n.file_path NOT LIKE 'scripts/%'
         AND n.file_path NOT LIKE '%/cli.ts'
         AND n.file_path NOT LIKE '%/cli.js'
         AND n.file_path NOT LIKE '%/main.ts'
         AND n.file_path NOT LIKE '%/main.js'
         AND n.file_path NOT LIKE '%/dist/%'
         AND n.file_path NOT LIKE '%node_modules%'
       ORDER BY n.file_path`,
    )
    .all() as { filePath: string; outboundImports: number }[];
  return rows.filter((r) => CODE_FILE.test(r.filePath));
}

/**
 * Dead code candidates of an indexed repository. Reads the sources under
 * `repoRoot`: to drop candidates that are gone or behind an `import()`, and to
 * say which are mentioned elsewhere.
 */
export function analyzeDeadCode(db: MonographDb, repoRoot: string): DeadCodeReport {
  const candidates = detectDeadCodeNodes(db);
  const unused = unusedFiles(db);
  const sources = (
    db.prepare("SELECT file_path AS p FROM nodes WHERE label = 'File'").all() as { p: string }[]
  )
    .map((r) => r.p)
    .filter((p) => p && (CODE_FILE.test(p) || CONFIG_FILE.test(p)) && !BUILT.test(p));
  const found = scanSources(
    repoRoot,
    [...new Set([...sources, ...candidates.map((c) => c.filePath!), ...manifestsAbove(sources)])],
    new Set(candidates.map((c) => c.name)),
    new Set(unused.map((f) => stemOf(f.filePath))),
  );
  // Imported by name, with no call traced: passed as a value, or handed on.
  const importedNotCalled = new Set(
    (
      db
        .prepare(
          "SELECT id FROM nodes WHERE json_valid(properties) AND json_extract(properties, '$.untracedImporters') IS NOT NULL",
        )
        .all() as { id: string }[]
    ).map((r) => r.id),
  );

  const symbols: DeadSymbol[] = [];
  let staleSymbols = 0;
  for (const candidate of candidates) {
    const own = candidate.filePath!;
    const mentions = found.names.get(candidate.name);
    if (!mentions?.has(own)) {
      staleSymbols++;
      continue;
    }
    if (isDynamicallyImported(found, own)) continue;
    const referencedBy = [...mentions.keys()].filter((f) => f !== own).sort();
    const doubt = importedNotCalled.has(candidate.id)
      ? 'imported, no call traced'
      : referencedBy.length > 0
        ? `named in ${plural(referencedBy.length)}`
        : mentions.get(own)! > 1
          ? 'named again in its own file'
          : undefined;
    symbols.push({ ...candidate, referencedBy, ...(doubt ? { doubt } : {}) });
  }

  const orphans: OrphanFile[] = [];
  for (const file of unused) {
    if (isDynamicallyImported(found, file.filePath)) continue;
    const referencedBy = [...(found.files.get(stemOf(file.filePath)) ?? [])]
      .filter((f) => f !== file.filePath)
      .sort();
    const doubt =
      referencedBy.length > 0 ? `file name in ${plural(referencedBy.length)}` : undefined;
    orphans.push({ ...file, referencedBy, ...(doubt ? { doubt } : {}) });
  }

  return {
    symbols: undoubtedFirst(symbols),
    staleSymbols,
    orphanFiles: undoubtedFirst(orphans.filter((f) => f.outboundImports > 0)),
    isolatedFiles: undoubtedFirst(orphans.filter((f) => f.outboundImports === 0)),
  };
}
