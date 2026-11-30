/**
 * Which changed files change detection analyses, and in what order: `monomind
 * init` leaves hundreds of untracked agent assets that must not hide the user's
 * own work.
 */

import { extname } from 'node:path';
import type Database from 'better-sqlite3';
import { isTestPath } from '../health/hotspot-utils.js';
import { isSupportedExtension } from '../parsers/loader.js';
import { DEFAULT_IGNORE, INIT_ROOT_FILES, TOOL_ASSET_DIRS } from '../pipeline/scan-excludes.js';
import { isInstructionFile } from './doc-rank.js';

export interface SelectedChanges {
  /**
   * The user's source first, then its tests, other files, ignored directories
   * and agent instruction files.
   */
  files: string[];
  /** Untracked agent tool assets the index does not read, left out. */
  assets: string[];
}

const directories = (path: string): string[] => path.split('/').slice(0, -1);

const isToolAsset = (path: string): boolean =>
  INIT_ROOT_FILES.has(path) || directories(path).some((dir) => TOOL_ASSET_DIRS.has(dir));

function placeOf(path: string): number {
  if (isInstructionFile(path)) return 4;
  if (directories(path).some((dir) => DEFAULT_IGNORE.has(dir))) return 3;
  if (!isSupportedExtension(extname(path).toLowerCase())) return 2;
  // With a leading slash, a `tests/` directory at the repository root counts too.
  return isTestPath(`/${path}`) ? 1 : 0;
}

export function selectChangedFiles(
  db: Database.Database,
  changes: { tracked: string[]; untracked: string[] },
): SelectedChanges {
  const indexed = db.prepare('SELECT 1 FROM nodes WHERE file_path = ? LIMIT 1');
  const leftOut = new Set(
    changes.untracked.filter((path) => isToolAsset(path) && !indexed.get(path)),
  );
  const files = [...new Set([...changes.tracked, ...changes.untracked])]
    .filter((path) => !leftOut.has(path))
    // Stable: within one place, tracked changes stay ahead of untracked files.
    .sort((a, b) => placeOf(a) - placeOf(b));
  return { files, assets: [...leftOut] };
}
