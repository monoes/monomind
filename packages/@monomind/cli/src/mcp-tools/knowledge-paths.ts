/**
 * Path rules for `knowledge_ingest` and `knowledge_remove` (#902).
 *
 * Both tools take `validateInput(…, { type: 'path' })`, which refuses absolute
 * paths outside the working directory. Global-brain documents normally live
 * elsewhere (another project, or the global brain directory), so the global
 * store needs its own rule. It widens the guard only as far as that store needs:
 *
 * - remove acts on an index record, never on a file. For the global store it
 *   skips the working-directory rule and keeps the refusals that do not depend
 *   on where a path points; the caller then accepts only a path equal to an
 *   indexed record, so a symlink to an indexed document does not match.
 * - ingest reads a file. For the global store it also accepts files inside the
 *   global brain directory, with symlinks resolved on both sides.
 *
 * Every other scope keeps the working-directory rule. Here that rule also
 * resolves symlinks in relative paths, which `validateInput` checks only for
 * absolute ones, so `./link -> /elsewhere` is refused like `/abs/link` is.
 */

import * as path from 'node:path';
import { globalBrainRoot, isGlobalScope } from '../knowledge/document-store.js';
import { realOrResolved, type ValidationResult, validateInput } from '../utils/input-guards.js';

const MAX_PATH_LENGTH = 4096;

/** The refusals of the path guard that do not depend on where a path points. */
function lexicalError(value: unknown): string | undefined {
  if (typeof value !== 'string') return 'Path must be a string';
  if (value.includes('\0')) return 'Path must not contain null bytes';
  if (/(^|[\\/])\.\.($|[\\/])/.test(value)) return 'Path must not contain directory traversal (..)';
  if (value.length > MAX_PATH_LENGTH) return `Path exceeds maximum length of ${MAX_PATH_LENGTH}`;
  return undefined;
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** `validateInput`'s path rule, with symlinks resolved for relative paths too. */
function checkInCwd(value: unknown): ValidationResult {
  const check = validateInput(value, { type: 'path' });
  if (!check.valid || path.isAbsolute(value as string)) return check;
  const target = realOrResolved(path.resolve(value as string));
  if (isWithin(realOrResolved(process.cwd()), target)) return check;
  return { valid: false, error: 'Absolute path must not escape the current working directory' };
}

/** The guard for a path `knowledge_ingest` reads into the store of `scope`. */
export function checkIngestPath(value: unknown, scope: string): ValidationResult {
  const check = checkInCwd(value);
  if (check.valid || !isGlobalScope(scope) || lexicalError(value)) return check;
  const target = realOrResolved(path.resolve(value as string));
  if (isWithin(realOrResolved(path.resolve(globalBrainRoot())), target)) {
    return { valid: true, sanitized: value as string };
  }
  return {
    valid: false,
    error: 'Path must be inside the current working directory or the global brain directory',
  };
}

/**
 * The guard for a path `knowledge_remove` drops from a store. For the global
 * store the caller must still require an exact match with an indexed record.
 */
export function checkRemovePath(value: unknown, isGlobal: boolean): ValidationResult {
  if (!isGlobal) return checkInCwd(value);
  const error = lexicalError(value);
  return error ? { valid: false, error } : { valid: true, sanitized: value as string };
}
