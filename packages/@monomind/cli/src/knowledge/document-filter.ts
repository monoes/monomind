/**
 * Fail-closed query-time metadata filters for document search and listing
 * (path prefixes, tags).
 *
 * Narrows retrieval to matching documents (not an access-control boundary:
 * Monomind has no user accounts, and identical files share one stored chunk):
 *  - Missing/blank/unparseable paths or tags are excluded.
 *  - Empty allow-list arrays (`[]`) exclude everything.
 *  - Path prefixes match whole segments after normalising `.`, `..`, trailing
 *    separators and symlinks, with platform-consistent separators and case.
 *  - Relative prefixes resolve against the project root.
 *
 * @module v1/cli/knowledge/document-filter
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProjectRoot } from '../memory/memory-bridge.js';
import {
  normalizeSegment,
  pathFolds,
  pathSegments,
  type SegmentFold,
} from '../orgrt/policy-paths.js';
import type { LibraryFilter } from './library.js';

const MAX_LINK_DEPTH = 40;

export interface PathMatchOptions {
  /** Base directory for resolving relative prefixes (default: `getProjectRoot()`). */
  rootDir?: string;
  /** Platform path semantics (default: `process.platform`). */
  platform?: NodeJS.Platform;
  /** Resolve symlinks on the local filesystem (default: true when native platform). */
  resolveSymlinks?: boolean;
}

const isUncPath = (p: string): boolean => /^\\\\[^\\]/.test(p) || /^\/\/[^/]/.test(p);

/**
 * Resolve symlinks on `p` (walking up to the nearest existing ancestor when
 * the leaf does not exist), returning `null` on symlink loops or access errors
 * so callers fail closed.
 */
function resolveRealStrict(p: string, depth = 0): string | null {
  if (depth > MAX_LINK_DEPTH) return null;
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest.length ? path.join(real, ...rest) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        return resolveRealStrict(rest.length ? path.join(target, ...rest) : target, depth + 1);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return rest.length ? path.join(cur, ...rest) : cur;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
}

function foldFor(resolved: string, platform: NodeJS.Platform, useFs: boolean): SegmentFold {
  if (platform === 'linux') return 'exact';
  if (!useFs) return platform === 'win32' || platform === 'darwin' ? 'case' : 'exact';
  return pathFolds(resolved, platform).allow;
}

/**
 * True when any non-`.`/`..` segment in `p` normalises to empty (e.g. win32
 * `...`, `.. .`, `:stream`), which `pathSegments` would otherwise silently
 * drop and widen the prefix to its parent directory.
 */
function hasCollapsedSegment(p: string, platform: NodeJS.Platform, fold: SegmentFold): boolean {
  const splitRe = platform === 'win32' ? /[\\/]+/ : /\/+/;
  for (const raw of p.split(splitRe)) {
    if (!raw || raw === '.' || raw === '..') continue;
    const norm = normalizeSegment(raw, platform, fold);
    if (norm === '' || norm === '.') return true;
  }
  return false;
}

/**
 * True when `docPath` equals `prefix` or lies beneath it on whole path
 * segments. Fails closed on missing, blank, relative document paths, NUL bytes,
 * symlink loops, or evaluation errors.
 */
export function matchesPathPrefix(
  docPath: string,
  prefix: string,
  opts?: PathMatchOptions,
): boolean {
  if (typeof docPath !== 'string' || typeof prefix !== 'string') return false;
  if (docPath.trim() === '' || prefix.trim() === '') return false;
  if (docPath.includes('\0') || prefix.includes('\0')) return false;

  const platform = opts?.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(docPath)) return false;

  const rootDir = opts?.rootDir ?? getProjectRoot();
  if (typeof rootDir !== 'string' || rootDir.trim() === '' || rootDir.includes('\0')) {
    return false;
  }

  const resolvedRoot = pathMod.resolve(rootDir);
  const resolvedPrefix = pathMod.resolve(resolvedRoot, prefix);
  const resolvedDoc = pathMod.resolve(docPath);

  const useFs = opts?.resolveSymlinks !== false && platform === process.platform;
  const canonPrefix = useFs ? resolveRealStrict(resolvedPrefix) : resolvedPrefix;
  const canonDoc = useFs ? resolveRealStrict(resolvedDoc) : resolvedDoc;
  if (canonPrefix === null || canonDoc === null) return false;

  if (platform === 'win32' && isUncPath(canonPrefix) !== isUncPath(canonDoc)) return false;

  const fold: SegmentFold =
    foldFor(canonPrefix, platform, useFs) === 'case' &&
    foldFor(canonDoc, platform, useFs) === 'case'
      ? 'case'
      : 'exact';

  if (hasCollapsedSegment(canonPrefix, platform, fold)) return false;

  const prefixSegs = pathSegments(canonPrefix, platform, fold);
  const docSegs = pathSegments(canonDoc, platform, fold);
  if (docSegs.length < prefixSegs.length) return false;
  return prefixSegs.every((seg, i) => seg === docSegs[i]);
}

/** True when `docPath` matches at least one prefix in `prefixes`. Empty list
 *  returns false (nothing allowed). */
export function matchesAnyPathPrefix(
  docPath: string | undefined,
  prefixes: readonly string[],
  opts?: PathMatchOptions,
): boolean {
  if (!docPath || !prefixes.length) return false;
  return prefixes.some((prefix) => matchesPathPrefix(docPath, prefix, opts));
}

/** True when `filter` carries at least one active constraint (including an
 *  explicit empty allow-list array like `{ path: [] }` or `{ tag: [] }`). */
export function hasDocumentFilter(filter?: LibraryFilter): boolean {
  if (!filter) return false;
  return (
    filter.path !== undefined ||
    filter.tag !== undefined ||
    filter.site !== undefined ||
    filter.collection !== undefined ||
    filter.source !== undefined ||
    filter.since !== undefined ||
    filter.until !== undefined ||
    filter.capturedOnly === true ||
    filter.scope !== undefined ||
    filter.text !== undefined
  );
}
