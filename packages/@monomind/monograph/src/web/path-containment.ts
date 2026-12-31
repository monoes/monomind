import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { monomindDir } from '../setup-dir.js';

export function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

export function resolveRepoRoot(db: Database.Database, explicitRoot?: string): string {
  if (explicitRoot) return resolve(explicitRoot);
  const dbName = typeof db.name === 'string' ? db.name : '';
  if (dbName && dbName !== ':memory:') {
    const dbDir = dirname(resolve(dbName));
    if (basename(dbDir) === '.monomind') {
      const setupProject = process.env.MONOMIND_SETUP_PROJECT;
      if (setupProject && safeRealpath(monomindDir(setupProject)) === safeRealpath(dbDir)) {
        return resolve(setupProject);
      }
      return dirname(dbDir);
    }
  }
  return process.cwd();
}

export function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isRootOrInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function hasParentSegment(filePath: string): boolean {
  return filePath.split(/[\\/]/).includes('..');
}

export function lexicalRepoRelative(
  filePath: string,
  resolvedRoot: string,
  realRoot: string,
): string | null {
  if (hasParentSegment(filePath)) return null;
  if (isAbsolute(filePath)) {
    const resolved = resolve(filePath);
    if (isInsideRoot(realRoot, resolved)) return relative(realRoot, resolved);
    if (isInsideRoot(resolvedRoot, resolved)) return relative(resolvedRoot, resolved);
    return null;
  }
  const resolved = resolve(realRoot, filePath);
  if (!isInsideRoot(realRoot, resolved)) return null;
  return relative(realRoot, resolved);
}

function nearestRealAncestor(targetPath: string): string | null {
  let cur = dirname(targetPath);
  while (true) {
    try {
      return realpathSync(cur);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

export type AnalyzeTargetResult =
  { ok: true; realTarget: string } | { ok: false; status: 400 | 403 | 404; error: string };

/**
 * Resolves and validates a `POST /api/analyze` target directory against the
 * served repository root, accepting only the root itself or a directory inside
 * it after realpath resolution.
 */
export function resolveAnalyzeTarget(repoRoot: string, rawPath: unknown): AnalyzeTargetResult {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, status: 400, error: 'repoPath is required' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, status: 400, error: 'Invalid repoPath' };
  }

  const resolvedRoot = resolve(repoRoot);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch {
    return { ok: false, status: 403, error: 'Repository root is not accessible' };
  }

  const candidatePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realRoot, rawPath);
  let realTarget: string;
  try {
    realTarget = realpathSync(candidatePath);
  } catch {
    const insideLexical =
      isRootOrInside(realRoot, candidatePath) || isRootOrInside(resolvedRoot, candidatePath);
    if (!insideLexical) {
      return { ok: false, status: 403, error: 'Path is outside repository' };
    }
    const ancestor = nearestRealAncestor(candidatePath);
    if (!ancestor || !isRootOrInside(realRoot, ancestor)) {
      return { ok: false, status: 403, error: 'Path is outside repository' };
    }
    return { ok: false, status: 404, error: 'Directory not found' };
  }

  if (!isRootOrInside(realRoot, realTarget)) {
    return { ok: false, status: 403, error: 'Path is outside repository' };
  }
  if (!statSync(realTarget).isDirectory()) {
    return { ok: false, status: 400, error: 'repoPath must be a directory' };
  }
  return { ok: true, realTarget };
}
