/**
 * Builds in-memory `compilerOptions.paths` and source file lists for the
 * optional TypeScript compiler pass (#891), without writing any config file
 * into the user's repository.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import { buildWorkspacePackageMap } from '../pipeline/phases/workspace-packages.js';

const TS_JS_EXT = /\.([mc]?tsx?|[mc]?jsx?)$/;
const DECL_EXT = /\.d\.[mc]?ts$/;
const TS_EXT = /\.[mc]?tsx?$/;

/** True for indexed TS/JS implementation files (excluding `.d.ts` declarations). */
export function isTsJsSource(relPath: string): boolean {
  return TS_JS_EXT.test(relPath) && !DECL_EXT.test(relPath);
}

/** True for indexed TypeScript source files (`.ts`, `.tsx`, `.mts`, `.cts`). */
export function isTypeScriptSource(relPath: string): boolean {
  return TS_EXT.test(relPath) && !DECL_EXT.test(relPath);
}

/** Strip JSONC comments and trailing commas so root `tsconfig.json` parses cleanly. */
function parseJsonc(text: string): Record<string, unknown> | null {
  try {
    const cleaned = text.replace(
      /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(?=(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]])/g,
      (_match, str: string | undefined) => str ?? '',
    );
    const parsed: unknown = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readRootPaths(root: string): Record<string, string[]> {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const cfg = parseJsonc(readFileSync(file, 'utf8'));
    const opts = cfg?.compilerOptions as { paths?: Record<string, string[]> } | undefined;
    if (opts?.paths && typeof opts.paths === 'object') return { ...opts.paths };
  }
  return {};
}

const SRC_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'];

function resolvePackageSource(
  root: string,
  dir: string,
  entry: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  const bare = entry.replace(/^\.\//, '').replace(/(\.d)?\.[mc]?[jt]sx?$/, '');
  const candidates = [bare.replace(/^(dist|build|lib|out)\/(src\/)?/, 'src/'), 'src/index', bare];
  for (const candidate of candidates) {
    for (const ext of SRC_EXTS) {
      const rel = posix.join(dir, `${candidate}${ext}`);
      if (knownFiles.has(rel) || existsSync(join(root, rel.split('/').join(sep)))) return rel;
    }
  }
  return null;
}

/**
 * Combines root `tsconfig.json` `paths` with workspace package source mappings
 * so monorepo imports resolve straight to TypeScript sources even without `dist/`.
 */
export function collectCompilerPaths(
  root: string,
  knownFiles: ReadonlySet<string>,
): Record<string, string[]> {
  const paths = readRootPaths(root);
  const workspaceMap = buildWorkspacePackageMap(root);

  for (const [pkgName, rawDir] of workspaceMap) {
    const dir = rawDir.replace(/\\/g, '/');
    let manifest: { exports?: unknown; main?: unknown; source?: unknown } | null = null;
    try {
      manifest = JSON.parse(
        readFileSync(join(root, dir.split('/').join(sep), 'package.json'), 'utf8'),
      ) as {
        exports?: unknown;
        main?: unknown;
        source?: unknown;
      };
    } catch {
      continue;
    }
    const entries: Array<[string, unknown]> =
      manifest.exports && typeof manifest.exports === 'object'
        ? Object.entries(manifest.exports as Record<string, unknown>)
        : [['.', manifest.source ?? manifest.main ?? 'dist/index.js']];

    for (const [key, value] of entries) {
      if (key !== '.' && !key.startsWith('./')) continue;
      const target =
        typeof value === 'string'
          ? value
          : ((value as Record<string, unknown>)?.source ??
            (value as Record<string, unknown>)?.import ??
            (value as Record<string, unknown>)?.types ??
            (value as Record<string, unknown>)?.default);
      if (typeof target !== 'string') continue;

      const spec = key === '.' ? pkgName : `${pkgName}/${key.replace(/^\.\//, '')}`;
      if (spec.includes('*')) {
        const src = target.replace(/^\.\//, '').replace(/^(dist|build|lib|out)\/(src\/)?/, 'src/');
        paths[spec] = [`./${posix.join(dir, src.replace(/(\.d)?\.[mc]?[jt]sx?$/, ''))}`];
        continue;
      }
      const source = resolvePackageSource(root, dir, target, knownFiles);
      if (source) paths[spec] = [`./${source}`];
    }
  }
  return paths;
}
