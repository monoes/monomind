// ── `compilerOptions.paths` and `baseUrl` ────────────────────────────────────

import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { sourceFile } from './source-file.js';

interface Aliases {
  /** Repository directory non-relative specifiers are also looked up in. */
  baseUrl?: string;
  /** Pattern → targets, with the directory the targets start from. */
  paths?: { entries: [string, string[]][]; dir: string };
}

/** tsconfig files are JSON with comments and trailing commas. */
function parseJsonc(text: string): unknown {
  const json = text.replace(
    /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(?=(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]])/g,
    (_match, string: string | undefined) => string ?? '',
  );
  return JSON.parse(json);
}

interface TsConfig {
  extends?: string | string[];
  compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
}

function readConfig(repoPath: string, file: string): TsConfig | null {
  try {
    return parseJsonc(readFileSync(join(repoPath, file), 'utf-8')) as TsConfig;
  } catch {
    return null;
  }
}

/** The aliases of one config file, over those of the files in the repository it extends. */
function load(repoPath: string, file: string, seen: Set<string>): Aliases | null {
  if (seen.has(file)) return null;
  seen.add(file);
  const config = readConfig(repoPath, file);
  if (!config) return null;
  const dir = posix.dirname(file);
  let merged: Aliases = {};
  for (const parent of [config.extends ?? []].flat()) {
    if (!parent.startsWith('.')) continue; // a config from node_modules
    const path = posix.join(dir, parent);
    if (path.startsWith('..')) continue;
    const inherited =
      load(repoPath, path, seen) ?? load(repoPath, `${path}.json`, seen) ?? undefined;
    merged = { ...merged, ...inherited };
  }
  const { baseUrl, paths } = config.compilerOptions ?? {};
  if (baseUrl !== undefined) merged.baseUrl = posix.join(dir, baseUrl);
  if (paths) merged.paths = { entries: Object.entries(paths), dir };
  return merged;
}

/** Longest matching prefix wins, as in the compiler. */
function matchPaths(paths: NonNullable<Aliases['paths']>, specifier: string): string[] {
  let best: { prefix: string; targets: string[] } | undefined;
  for (const [pattern, targets] of paths.entries) {
    const [prefix, suffix] = pattern.split('*') as [string, string | undefined];
    if (suffix === undefined) {
      if (pattern === specifier) return targets;
      continue;
    }
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    if (best && best.prefix.length >= prefix.length) continue;
    const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
    best = { prefix, targets: targets.map((t) => t.replace('*', matched)) };
  }
  return best?.targets ?? [];
}

export type AliasResolver = (importer: string, specifier: string) => string | null;

/** Resolves a specifier by the tsconfig (or jsconfig) nearest to the importing file. */
export function createAliasResolver(repoPath: string, knownFiles: Set<string>): AliasResolver {
  const byDir = new Map<string, Aliases | null>();
  const nearest = (dir: string): Aliases | null => {
    let aliases = byDir.get(dir);
    if (aliases === undefined) {
      aliases =
        load(repoPath, posix.join(dir, 'tsconfig.json'), new Set()) ??
        load(repoPath, posix.join(dir, 'jsconfig.json'), new Set()) ??
        (dir === '.' ? null : nearest(posix.dirname(dir)));
      byDir.set(dir, aliases);
    }
    return aliases;
  };

  return (importer, specifier) => {
    const aliases = nearest(posix.dirname(importer));
    if (!aliases) return null;
    const { paths, baseUrl } = aliases;
    const candidates = paths
      ? matchPaths(paths, specifier).map((t) => posix.join(baseUrl ?? paths.dir, t))
      : [];
    if (baseUrl !== undefined) candidates.push(posix.join(baseUrl, specifier));
    for (const candidate of candidates) {
      const file = sourceFile(candidate, knownFiles);
      if (file) return file;
    }
    return null;
  };
}
