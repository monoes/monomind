/** Source files and workspace packages of a repository under test (#873). */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.monomind',
  '.claude',
  '.agents',
  '.gemini',
  '.kimi-code',
]);

const SOURCE = /\.([mc]?tsx?|[mc]?jsx?)$/;
const DECLARATION = /\.d\.[mc]?ts$/;

export interface WorkspacePackage {
  name: string;
  /** Repo-relative directory, `''` for the root. */
  dir: string;
  exports: unknown;
  main?: string;
}

export interface Workspace {
  root: string;
  /** Repo-relative source paths with `/` separators, sorted. */
  files: string[];
  /** Deepest directory first, so the first match owns a file. */
  packages: WorkspacePackage[];
}

export function readWorkspace(root: string): Workspace {
  const files: string[] = [];
  const packages: WorkspacePackage[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(path);
        continue;
      }
      const rel = relative(root, path).split(sep).join('/');
      if (entry.name === 'package.json') {
        const pkg = JSON.parse(readFileSync(path, 'utf8'));
        if (pkg.name)
          packages.push({
            name: pkg.name,
            dir: rel.slice(0, -'package.json'.length).replace(/\/$/, ''),
            exports: pkg.exports,
            main: pkg.main,
          });
      } else if (SOURCE.test(entry.name) && !DECLARATION.test(entry.name)) files.push(rel);
    }
  };
  walk(root);
  packages.sort((a, b) => b.dir.length - a.dir.length);
  return { root, files: files.sort(), packages };
}

export function packageOf(ws: Workspace, file: string): string {
  return ws.packages.find((p) => p.dir === '' || file.startsWith(`${p.dir}/`))?.name ?? '';
}

/**
 * The source file behind a `package.json` entry, which usually names build
 * output: `./dist/src/index.js` is `src/index.ts` before the build.
 */
function sourceOf(ws: Workspace, dir: string, entry: string): string | null {
  const bare = entry.replace(/^\.\//, '').replace(/(\.d)?\.[mc]?[jt]sx?$/, '');
  const candidates = [bare.replace(/^dist\/(src\/)?/, 'src/'), 'src/index', bare];
  for (const candidate of candidates) {
    for (const ext of ['.ts', '.tsx', '.mts', '.mjs', '.js']) {
      const path = join(dir, `${candidate}${ext}`);
      if (existsSync(join(ws.root, path))) return path.split(sep).join('/');
    }
  }
  return null;
}

/** `paths` entries that point every workspace specifier at source, for the type checker. */
export function workspacePaths(ws: Workspace): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  for (const pkg of ws.packages) {
    const entries =
      pkg.exports && typeof pkg.exports === 'object'
        ? Object.entries(pkg.exports as Record<string, unknown>)
        : [['.', pkg.exports ?? pkg.main ?? 'dist/index.js'] as [string, unknown]];
    for (const [key, value] of entries) {
      const target =
        typeof value === 'string'
          ? value
          : ((value as Record<string, unknown>)?.import ??
            (value as Record<string, unknown>)?.types ??
            (value as Record<string, unknown>)?.default);
      if (typeof target !== 'string') continue;
      const spec = key === '.' ? pkg.name : `${pkg.name}/${key.replace(/^\.\//, '')}`;
      if (spec.includes('*')) {
        const src = target.replace(/^\.\//, '').replace(/^dist\/(src\/)?/, 'src/');
        paths[spec] = [`./${join(pkg.dir, src.replace(/(\.d)?\.[mc]?[jt]sx?$/, ''))}`];
        continue;
      }
      const source = sourceOf(ws, pkg.dir, target);
      if (source) paths[spec] = [`./${source}`];
    }
  }
  return paths;
}
