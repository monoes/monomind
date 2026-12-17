#!/usr/bin/env node
/**
 * Fails when `@monoes/monograph` gains code or public exports that nothing in
 * this repository uses (#885: half of the package had become unwired).
 *
 * Rules:
 *  1. Every value `src/index.ts` exports is named by a non-test file outside
 *     the package that loads monograph. Types are exempt: callers need them to
 *     name results. The index lists its exports by name: `export *` there
 *     fails, because it hides what the package publishes.
 *  2. Every source file is reachable by imports from a package.json `exports`
 *     entry, or from a `monograph/dist/src/…` path written outside the package.
 *
 * What is kept on purpose goes in check-monograph-unused.allowlist.json:
 * { "exports": { "<name>": "<reason>" },
 *   "heldForMajor": { "groups": [{ "group": "<area>", "reason": "…", "names": ["<name>"] }] },
 *   "files": { "src/…": "<reason>" } }
 * `heldForMajor` is the unused public surface that only a major release may
 * drop, one group per area, each with its reason. A group without a reason, or
 * an entry that is no longer needed, fails.
 *
 * Usage: node scripts/ci/check-monograph-unused.mjs [--root <repo>] [--allowlist <file>]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const flag = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : resolve(process.argv[at + 1]);
};
const root = flag('--root', join(here, '..', '..'));
const allowlist = JSON.parse(
  readFileSync(flag('--allowlist', join(here, 'check-monograph-unused.allowlist.json')), 'utf8'),
);

const PKG = 'packages/@monomind/monograph';
const INDEX = 'src/index.ts';
/** Directories, relative to the repository root, whose code may use monograph. */
const CONSUMER_ROOTS = ['packages', 'scripts', '.claude/helpers', '.github'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.git', '__tests__', 'tests', 'worktrees']);
const CODE = /\.(?:[cm]?[jt]sx?|ya?ml|sh)$/;
const LOADS_MONOGRAPH =
  /@monoes\/monograph|monograph\/(?:dist|src)\/|monograph-resolve|(?:require|resolve|load)Monograph/;

const read = (rel) => readFileSync(join(root, rel), 'utf8');
/** Without whole-line comments, so a name mentioned in prose is not a use. */
const code = (rel) =>
  read(rel).replace(/\.(?:ya?ml|sh)$/.test(rel) ? /^\s*#.*$/gm : /^\s*(?:\/\/|\/\*|\*).*$/gm, '');

/** Consumer candidates under `dir`: no tests, no build output, not the package itself. */
function walk(dir, out = []) {
  if (!existsSync(join(root, dir))) return out;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name) && rel !== PKG) walk(rel, out);
    } else if (entry.isFile() && !/\.(?:test|spec)\.|^\._/.test(entry.name) && CODE.test(rel)) {
      out.push(rel);
    }
  }
  return out;
}

const consumers = CONSUMER_ROOTS.flatMap((dir) => walk(dir))
  .filter((rel) => !rel.startsWith('scripts/ci/check-monograph-unused'))
  .map(code)
  .filter((text) => LOADS_MONOGRAPH.test(text));
const consumerWords = new Set(consumers.flatMap((t) => t.match(/[A-Za-z_$][\w$]*/g) ?? []));

const sourceSet = new Set(
  walk(`${PKG}/src`)
    .filter((rel) => rel.endsWith('.ts') && !rel.endsWith('.d.ts'))
    .map((rel) => rel.slice(PKG.length + 1)),
);
const asSource = (path) => {
  const stem = path.replace(/\.js$/, '');
  return [`${stem}.ts`, `${stem}/index.ts`, path].find((p) => sourceSet.has(p));
};

/** Source files the package's `exports` map publishes. */
function entryFiles() {
  const { exports: map } = JSON.parse(read(`${PKG}/package.json`));
  return Object.values(map).flatMap((target) => {
    const built = typeof target === 'string' ? target : target.import;
    const path = built.replace(/^\.\/dist\//, '');
    if (!path.includes('*')) return [asSource(path)];
    const [prefix] = path.split('*');
    return [...sourceSet].filter((file) => file.startsWith(prefix));
  });
}

/** Source files named by a dist path outside the package (the dashboard server does this). */
const pathRoots = consumers.flatMap((text) =>
  [...text.matchAll(/monograph\/dist\/(src\/[\w./-]+\.js)/g)]
    .map((m) => asSource(m[1]))
    .filter((file) => file && file !== INDEX),
);

const IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
function reachableFrom(roots, seen = new Set()) {
  const queue = roots.filter((file) => file && !seen.has(file));
  for (const file of queue) seen.add(file);
  while (queue.length > 0) {
    const file = queue.pop();
    for (const [, spec] of code(`${PKG}/${file}`).matchAll(IMPORT)) {
      const target = asSource(posix.join(posix.dirname(file), spec));
      if (target && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

const problems = [];

// Rule 1: what the index publishes.
const DECLARED =
  /^export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\b\s*\*?|const\s+enum\b|(?:const|let|var|class|enum)\b)\s*([A-Za-z_$][\w$]*)/gm;
const LISTED = /^export\s+(type\s+)?\{([^}]*)\}/gm;
const STARRED_LINE = /^(export\s+\*\s+from\s*['"][^'"]+['"])/gm;
const STARRED = /^export\s+\*\s+from\s*['"](\.{1,2}\/[^'"]+)['"]/gm;
/** Value names `file` exports, its `export *` targets included. */
function valueExports(file, seen = new Set()) {
  if (!file || seen.has(file)) return [];
  seen.add(file);
  const text = code(`${PKG}/${file}`);
  const listed = [...text.matchAll(LISTED)]
    .filter(([, typeOnly]) => !typeOnly)
    .flatMap(([, , list]) => list.split(',').map((item) => item.trim()))
    .filter((item) => item && !item.startsWith('type '))
    .map((item) => item.split(/\s+as\s+/).at(-1));
  const starred = [...text.matchAll(STARRED)].flatMap(([, spec]) =>
    valueExports(asSource(posix.join(posix.dirname(file), spec)), seen),
  );
  return [...[...text.matchAll(DECLARED)].map((m) => m[1]), ...listed, ...starred];
}
const published = new Set(valueExports(INDEX));
const allowedExports = allowlist.exports ?? {};
const heldGroups = allowlist.heldForMajor?.groups ?? [];
const held = new Set(heldGroups.flatMap((g) => g.names ?? []));
for (const g of heldGroups) {
  if (!g.reason?.trim()) problems.push(`held group without a reason: ${g.group ?? '(unnamed)'}`);
}
for (const [, spec] of code(`${PKG}/${INDEX}`).matchAll(STARRED_LINE)) {
  problems.push(`index uses export *: ${spec.trim()}`);
}
for (const name of [...published].sort()) {
  if (!consumerWords.has(name) && !allowedExports[name] && !held.has(name)) {
    problems.push(`unused export: ${name} (exported by ${INDEX}, named by no consumer)`);
  }
}
for (const name of [...Object.keys(allowedExports), ...held]) {
  if (!published.has(name)) problems.push(`stale allowlist export: ${name} is not exported`);
  else if (consumerWords.has(name)) problems.push(`stale allowlist export: ${name} is now used`);
}

// Rule 2: files nothing can reach.
const wired = reachableFrom([...entryFiles(), ...pathRoots]);
const allowedFiles = Object.keys(allowlist.files ?? {});
for (const file of allowedFiles) {
  if (!sourceSet.has(file)) problems.push(`stale allowlist file: ${file} does not exist`);
  else if (wired.has(file)) problems.push(`stale allowlist file: ${file} is reachable`);
}
const kept = reachableFrom(
  allowedFiles.filter((file) => sourceSet.has(file)),
  new Set(wired),
);
for (const file of [...sourceSet].sort()) {
  if (!kept.has(file)) problems.push(`unreachable file: ${file}`);
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  console.error(
    `\n${problems.length} problem(s). Wire the code, remove it, or add it to scripts/ci/check-monograph-unused.allowlist.json with the reason it is kept.`,
  );
  process.exit(1);
}
console.log(
  `monograph unused check ok — ${published.size} value exports, ${sourceSet.size} source files`,
);
