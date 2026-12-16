/**
 * #868: with `init --setup-dir`, a project's `.monomind/` and `.swarm/` are not
 * inside the project. Code that joins those names onto a project root by hand
 * writes into the user's project, so it must go through the resolver:
 * `monomindDir(root)` / `swarmDir(root)`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../', import.meta.url));

const ROOTS = [
  '.claude/helpers',
  ...fs
    .readdirSync(path.join(repo, 'packages/@monomind'))
    .map((p) => `packages/@monomind/${p}/src`),
];

/** Files whose matches are all legitimate. */
const ALLOWED_FILES: [RegExp, string][] = [
  [/\/setup-dir\.(ts|mjs|cjs)$/, 'the resolver itself'],
  [
    /\/init\/(statusline-script-\w+|statusline-generator|helpers-[\w-]+)\.ts$|\/hook-bridge\.ts$/,
    'text of fallback scripts, written only when the bundled helpers are missing',
  ],
];

/** Single matches: [file, text the matched line contains, why it is not redirected]. */
const ALLOWED: [string, string, string][] = [
  ['.claude/helpers/handlers/gates-handler.cjs', "path.join(root, '.monomind')", 'no utils/'],
  [
    '.claude/helpers/handlers/gates-handler.cjs',
    "path.join(root, '.monomind', 'guidance'",
    "the project's own gates are never dropped",
  ],
  [
    '.claude/helpers/utils/monograph.cjs',
    "path.join(CWD, '.monomind', 'guidance'",
    "the project's own gates are never dropped",
  ],
  ['.claude/helpers/metrics-db.mjs', "path.join(root, '.monomind')", 'no utils/'],
  ['monograph/src/test-impact/coverage-ingest.ts', 'COVERAGE_DIR =', 'label, exported'],
  ['cli/src/init/written-files.ts', "path.join('.monomind', 'graph')", 'name inside a walk'],
  ['cli/src/init/init-manifest.ts', 'INIT_MANIFEST_REL =', 'label, not opened'],
  ['cli/src/init/helper-version.ts', 'HELPERS_VERSION_REL =', 'label, not opened'],
  ['cli/src/orgrt/types.ts', 'ORG_DIR =', 'label; join on projectOrgsDir(root)'],
  ['cli/src/orgrt/authority-mask.ts', "'.monomind'", 'under the home directory'],
  ['cli/src/knowledge/profile-store.ts', 'profilesRoot()', 'under the home directory'],
  ['cli/src/commands/doctor-monoes-checks.ts', 'RelPath =', 'checks what git tracks'],
  ['cli/src/mcp/monoes-mcp-entry.mjs', "'.monomind'", 'checks what git tracks'],
  ['cli/src/mcp-tools/embeddings-tools-config.ts', 'CONFIG_DIR =', 'label'],
  ['cli/src/mcp-tools/hooks-embedding-memory.ts', 'MEMORY_DIR =', 'label'],
];

const NAME = String.raw`\.(?:monomind|swarm)`;
const NESTED = String.raw`(?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*`;
const PATTERNS = [
  // join(root, '.monomind', …), also over several lines
  new RegExp(
    String.raw`\b(?:join|resolve|pathJoin|pjoin)\((?=(${NESTED})\))${NESTED}?['"\`]${NAME}(?:/[^'"\`]*)?['"\`]`,
    'g',
  ),
  // `${root}/.monomind`
  new RegExp(String.raw`\$\{[^}]+\}/${NAME}\b`, 'g'),
  // const X_DIR = '.monomind/…'
  new RegExp(String.raw`\bconst \w+(?:\s*:[^=\n]+)?\s*=\s*['"\`]${NAME}(?![\w-])`, 'g'),
];
/** `~/.monomind` is not a project folder. */
const HOME = /home|HOME/;

function files(dir: string): string[] {
  if (!fs.existsSync(path.join(repo, dir))) return [];
  return fs.readdirSync(path.join(repo, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === '__tests__' ? [] : files(rel);
    return /\.(ts|mjs|cjs|js)$/.test(e.name) && !/\.test\./.test(e.name) ? [rel] : [];
  });
}

function offences(source: string): { line: number; text: string }[] {
  // Blank out comment lines, keeping the line numbers.
  const code = source.replace(/^[ \t]*(\/\/|\*|\/\*).*$/gm, '');
  const lines = code.split('\n');
  const found: { line: number; text: string }[] = [];
  for (const pattern of PATTERNS) {
    for (const m of code.matchAll(pattern)) {
      if (HOME.test(m[1] ?? m[0])) continue;
      const line = code.slice(0, m.index + m[0].length).split('\n').length;
      const text = lines[line - 1];
      if (!HOME.test(text)) found.push({ line, text: text.trim() });
    }
  }
  return found;
}

describe('.monomind/.swarm go through the setup-dir resolver (#868)', () => {
  it('finds the joins it is meant to forbid', () => {
    for (const bad of [
      "join(root, '.monomind', 'a')",
      "path.join(\n  getProjectCwd(),\n  '.swarm/memory.db',\n)",
      'const db = `${repo}/.monomind/x.db`;',
      "const DIR = '.monomind/claims';",
    ]) {
      expect(offences(bad), bad).toHaveLength(1);
    }
    expect(offences("join(homedir(), '.monomind')")).toEqual([]);
    expect(offences("join(monomindDir(root), 'a')")).toEqual([]);
  });

  it('has no other hand-made join in the sources', () => {
    const bad: string[] = [];
    for (const file of ROOTS.flatMap(files)) {
      if (ALLOWED_FILES.some(([re]) => re.test(file))) continue;
      for (const { line, text } of offences(fs.readFileSync(path.join(repo, file), 'utf8'))) {
        if (ALLOWED.some(([f, needle]) => file.endsWith(f) && text.includes(needle))) continue;
        bad.push(`${file}:${line}: ${text}`);
      }
    }
    expect(bad, 'use monomindDir(root) / swarmDir(root) from the setup-dir module').toEqual([]);
  });

  it('keeps the per-package copies of the resolver identical', () => {
    const [first, ...rest] = ['hooks', 'memory', 'monograph'].map((p) =>
      fs.readFileSync(path.join(repo, `packages/@monomind/${p}/src/setup-dir.ts`), 'utf8'),
    );
    for (const other of rest) expect(other).toBe(first);
  });
});
