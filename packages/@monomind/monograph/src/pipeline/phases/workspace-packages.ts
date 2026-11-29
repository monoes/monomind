// ── Workspace packages and their entry files ─────────────────────────────────

import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import micromatch from 'micromatch';
import { sourceFile } from './source-file.js';

const workspacePackageMapCache = new Map<string, Map<string, string>>();
const manifestCache = new Map<string, Record<string, unknown> | null>();

export function clearWorkspacePackageMapCache(repoPath: string): void {
  workspacePackageMapCache.delete(repoPath);
  manifestCache.clear();
}

function readManifest(dir: string): Record<string, unknown> | null {
  let manifest = manifestCache.get(dir);
  if (manifest === undefined) {
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) ?? null;
    } catch {
      manifest = null;
    }
    manifestCache.set(dir, manifest!);
  }
  return manifest!;
}

function subDirs(repoPath: string, dir: string): string[] {
  try {
    return readdirSync(join(repoPath, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
      .map((e) => posix.join(dir, e.name));
  } catch {
    return [];
  }
}

/** The globs of `workspaces` in package.json and of pnpm-workspace.yaml. */
function workspaceGlobs(repoPath: string): string[] {
  const declared = readManifest(repoPath)?.workspaces as
    | string[]
    | { packages?: string[] }
    | undefined;
  const globs = Array.isArray(declared) ? [...declared] : [...(declared?.packages ?? [])];
  try {
    let inPackages = false;
    for (const line of readFileSync(join(repoPath, 'pnpm-workspace.yaml'), 'utf-8').split('\n')) {
      if (/^\S/.test(line)) inPackages = /^packages\s*:/.test(line);
      const item = inPackages ? /^\s*-\s*(?:'([^']+)'|"([^"]+)"|([^\s#]+))/.exec(line) : null;
      if (item) globs.push(item[1] ?? item[2] ?? item[3]!);
    }
  } catch {
    /* not a pnpm workspace */
  }
  return globs.filter((g) => typeof g === 'string');
}

/** Directories a workspace glob names, relative to the repository. */
function expandGlob(repoPath: string, glob: string): string[] {
  const segments = glob.replace(/^\.\//, '').replace(/\/+$/, '').split('/');
  if (segments.includes('..')) return [];
  let dirs = [''];
  for (const segment of segments) {
    if (segment === '**') {
      for (let depth = 0, level = dirs; depth < 4; depth++) {
        level = level.flatMap((d) => subDirs(repoPath, d));
        dirs = [...dirs, ...level];
      }
    } else if (segment.includes('*')) {
      dirs = dirs.flatMap((d) =>
        subDirs(repoPath, d).filter((s) => micromatch.isMatch(posix.basename(s), segment)),
      );
    } else dirs = dirs.map((d) => posix.join(d, segment));
  }
  return dirs;
}

/** Package name → repository directory: the workspace's, else whatever sits in `packages/`. */
export function buildWorkspacePackageMap(repoPath: string): Map<string, string> {
  const cached = workspacePackageMapCache.get(repoPath);
  if (cached) return cached;
  const result = new Map<string, string>();
  const add = (dir: string): boolean => {
    const name = readManifest(join(repoPath, dir))?.name;
    if (typeof name !== 'string' || !name) return false;
    result.set(name, dir);
    return true;
  };
  const scanDirs = (base: string, depth: number) => {
    if (depth > 2) return;
    for (const dir of subDirs(repoPath, base)) {
      if (!add(dir) && posix.basename(dir).startsWith('@')) scanDirs(dir, depth + 1);
    }
  };
  scanDirs('packages', 0);
  // Declared workspaces come last: they win a name over a directory that only looks like one.
  const globs = workspaceGlobs(repoPath);
  const excluded = globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1));
  for (const glob of globs.filter((g) => !g.startsWith('!'))) {
    for (const dir of expandGlob(repoPath, glob)) {
      if (dir && !micromatch.isMatch(dir, excluded)) add(dir);
    }
  }
  workspacePackageMapCache.set(repoPath, result);
  return result;
}

const CONDITIONS = ['source', 'import', 'module', 'default', 'node', 'require', 'types'];

/** Every file a conditional `exports` value can name, preferred conditions first. */
function targetsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(targetsOf);
  if (!value || typeof value !== 'object') return [];
  const conditions = value as Record<string, unknown>;
  const rank = (key: string) => CONDITIONS.indexOf(key) + 1 || CONDITIONS.length + 1;
  return Object.keys(conditions)
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((key) => targetsOf(conditions[key]));
}

/** The files `package.json` names for `subpath` (`.` or `./x`). */
function entryTargets(manifest: Record<string, unknown>, subpath: string): string[] {
  const { exports } = manifest;
  if (exports === undefined || exports === null) {
    const fields = ['source', 'module', 'main', 'types'].map((f) => manifest[f]);
    return subpath === '.' ? fields.filter((v) => typeof v === 'string') : [];
  }
  const keyed =
    typeof exports === 'object' && Object.keys(exports).some((key) => key.startsWith('.'));
  if (!keyed) return subpath === '.' ? targetsOf(exports) : [];
  const map = exports as Record<string, unknown>;
  if (map[subpath] !== undefined) return targetsOf(map[subpath]);
  // `./features/*` patterns, the longest prefix first.
  for (const key of Object.keys(map).sort((a, b) => b.length - a.length)) {
    const [head, tail, more] = key.split('*');
    if (tail === undefined || more !== undefined) continue;
    if (!subpath.startsWith(head!) || !subpath.endsWith(tail)) continue;
    const matched = subpath.slice(head!.length, subpath.length - tail.length);
    return targetsOf(map[key]).map((t) => t.replaceAll('*', matched));
  }
  return [];
}

const BUILD_DIR = /^(dist|build|lib|out)\//;

/** The indexed source behind an entry, which usually names build output. */
function entrySource(dir: string, target: string, knownFiles: Set<string>): string | null {
  const entry = target.replace(/^\.\//, '');
  // An entry that already is TypeScript source needs no mapping.
  const direct = posix.join(dir, entry);
  if (/(?<!\.d)\.[mc]?tsx?$/.test(entry) && knownFiles.has(direct)) return direct;
  const built = BUILD_DIR.test(entry) ? entry.replace(BUILD_DIR, '') : null;
  const sources =
    built === null ? [] : built.startsWith('src/') ? [built] : [`src/${built}`, built];
  for (const candidate of [...sources, entry]) {
    const file = sourceFile(posix.join(dir, candidate), knownFiles);
    if (file) return file;
  }
  return null;
}

/** The source file `name` or `name/sub` of a workspace package resolves to. */
export function resolvePackageSpecifier(
  specifier: string,
  repoPath: string,
  knownFiles: Set<string>,
  workspaceMap: Map<string, string>,
): string | null {
  const parts = specifier.split('/');
  const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
  const dir = workspaceMap.get(name);
  if (dir === undefined) return null;
  const rest = specifier.slice(name.length + 1);
  const manifest = readManifest(join(repoPath, dir)) ?? {};
  for (const target of entryTargets(manifest, rest ? `./${rest}` : '.')) {
    const file = entrySource(dir, target, knownFiles);
    if (file) return file;
  }
  for (const fallback of rest ? [rest, `src/${rest}`] : ['src/index', 'index']) {
    const file = sourceFile(posix.join(dir, fallback), knownFiles);
    if (file) return file;
  }
  return null;
}
