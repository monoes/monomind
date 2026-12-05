/**
 * Where a path really leads, for the ingests that must stay inside a folder:
 * a link in a project can name any file on the machine, and an ingest that
 * follows it indexes that file as if it were part of the project.
 *
 * @module v1/cli/knowledge/real-path
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** `p` with every link resolved, or null when it does not resolve. */
export function realPathOf(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Whether `child` is `parent` or below it, comparing the paths as written. */
export function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Whether `p`, links resolved, is `root` or below it (`root` resolved too).
 *  False when `p` does not resolve. */
export function resolvesWithin(p: string, root: string): boolean {
  const real = realPathOf(p);
  return real !== null && isWithin(realPathOf(root) ?? path.resolve(root), real);
}

/** Whether `p` itself is a link. */
export function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
