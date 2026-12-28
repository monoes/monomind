/**
 * Path rules for `knowledge_ingest` and `knowledge_remove` (#902).
 *
 * Both tools used `validateInput(…, { type: 'path' })`, which refuses absolute
 * paths outside the working directory. Global-brain documents normally live
 * elsewhere (another project, or the global brain directory), so the global
 * store needs its own rule. It widens the guard only as far as that store needs.
 *
 * Ingest reads a file. A path is accepted when its real path, symlinks
 * resolved, lies inside the working directory or, for the global store, inside
 * the global brain directory but outside the store's own files (`.monomind`,
 * `profiles`, dot-named segments). The path must exist: a dangling link is
 * refused. What is ingested is the file that was checked: the path as given
 * when no symlink lies between the allowed root and the file, else the real
 * path. (A link above the root, as macOS's /tmp, keeps the caller's spelling.)
 *
 * Remove acts on an index record, never on a file, and the caller accepts only
 * a path equal to an indexed record. The project store keeps the
 * working-directory rule, lexically or by real path, so a document indexed
 * through a link stays removable; the global store skips that rule.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { globalBrainRoot, isGlobalScope } from '../knowledge/document-store.js';
import { realOrResolved, type ValidationResult } from '../utils/input-guards.js';
import { getProjectCwd } from '../utils/paths.js';

const MAX_PATH_LENGTH = 4096;
const ESCAPES_CWD = 'Absolute path must not escape the current working directory';
const ESCAPES_ROOTS =
  'Path must be inside the current working directory or the global brain directory';

/** The refusals of the path guard that do not depend on where a path points. */
function lexicalError(value: unknown): string | undefined {
  if (typeof value !== 'string') return 'Path must be a string';
  if (value.includes('\0')) return 'Path must not contain null bytes';
  if (/(^|[\\/])\.\.($|[\\/])/.test(value)) return 'Path must not contain directory traversal (..)';
  if (value.length > MAX_PATH_LENGTH) return `Path exceeds maximum length of ${MAX_PATH_LENGTH}`;
  return undefined;
}

/** `target` relative to `root`, or undefined when it is not at or under it. */
function relativeWithin(root: string, target: string): string | undefined {
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  return rel;
}

function realPath(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

/** The global brain's own files: the brain itself, its store, profile stores. */
function isStoreInternal(rel: string): boolean {
  const parts = rel.split(path.sep);
  return rel === '' || parts[0] === 'profiles' || parts.some((p) => p.startsWith('.'));
}

/** Whether any component of `given` below the real `root` is a symlink. */
function linkBelow(root: string, given: string): boolean {
  for (let p = given; realPath(p) !== root; p = path.dirname(p)) {
    if (fs.lstatSync(p).isSymbolicLink()) return true;
    if (path.dirname(p) === p) return false;
  }
  return false;
}

/** The guard for a path `knowledge_ingest` reads into the store of `scope`. */
export function checkIngestPath(value: unknown, scope: string): ValidationResult {
  const error = lexicalError(value);
  if (error) return { valid: false, error };
  const projectCwd = path.resolve(getProjectCwd());
  const given = path.resolve(projectCwd, value as string);
  const global = isGlobalScope(scope);
  const brain = realOrResolved(path.resolve(globalBrainRoot()));
  const cwd = realOrResolved(projectCwd);

  // Where it points decides first, so an outside path says nothing of existence.
  const probe = realOrResolved(given);
  const inBrain = relativeWithin(brain, probe);
  const allowed = global && inBrain !== undefined ? brain : cwd;
  if (relativeWithin(allowed, probe) === undefined) {
    return { valid: false, error: global ? ESCAPES_ROOTS : ESCAPES_CWD };
  }
  if (global && inBrain !== undefined && isStoreInternal(inBrain)) {
    return { valid: false, error: 'Path is inside the global brain store' };
  }

  const real = realPath(given);
  if (!real) return { valid: false, error: 'Path does not exist (or is a dangling link)' };
  if (relativeWithin(allowed, real) === undefined) {
    return { valid: false, error: global ? ESCAPES_ROOTS : ESCAPES_CWD };
  }
  return { valid: true, sanitized: linkBelow(allowed, given) ? real : given };
}

/**
 * The guard for a path `knowledge_remove` drops from a store. The caller must
 * still require an exact match with an indexed record.
 */
export function checkRemovePath(value: unknown, isGlobal: boolean): ValidationResult {
  const error = lexicalError(value);
  if (error) return { valid: false, error };
  if (isGlobal || !path.isAbsolute(value as string)) {
    return { valid: true, sanitized: value as string };
  }
  const given = path.resolve(value as string);
  const cwd = path.resolve(getProjectCwd());
  const inCwd =
    relativeWithin(cwd, given) !== undefined ||
    relativeWithin(realOrResolved(cwd), realOrResolved(given)) !== undefined;
  return inCwd ? { valid: true, sanitized: value as string } : { valid: false, error: ESCAPES_CWD };
}
