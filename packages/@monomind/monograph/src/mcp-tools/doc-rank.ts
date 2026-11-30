// ── Where instruction files and skill libraries rank among search hits ───────

import { basename, posix } from 'node:path';
import type Database from 'better-sqlite3';
import { TOOL_ASSET_DIRS } from '../pipeline/scan-excludes.js';

/** Files that instruct coding agents; `monomind init` writes most of them. */
const INSTRUCTION_FILES = new Set(['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md']);

export const isInstructionFile = (path: string): boolean => INSTRUCTION_FILES.has(basename(path));

const DOCUMENT = /\.(?:md|mdx|markdown|rst|adoc|txt)$/i;

export const isDocumentFile = (path: string): boolean => DOCUMENT.test(path);
const LIBRARY_DIRS = new Set([...TOOL_ASSET_DIRS, 'skills', 'org-skills']);
/** What a skill library's document keeps of its relevance. */
const LIBRARY_WEIGHT = 0.25;

/** Whether a path is a document of a skill library: advice, not about this project. */
function libraryDocuments(db: Database.Database): (path: string) => boolean {
  const manifests = db
    .prepare(
      "SELECT file_path AS p FROM nodes WHERE label = 'File' AND file_path LIKE '%/SKILL.md'",
    )
    .all() as { p: string }[];
  const skills = new Set(manifests.map((r) => posix.dirname(r.p)));
  return (path) => {
    if (!DOCUMENT.test(path)) return false;
    for (let dir = posix.dirname(path); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
      if (skills.has(dir) || LIBRARY_DIRS.has(posix.basename(dir))) return true;
    }
    return false;
  };
}

/**
 * The hits in their own order, but with a skill library's documents moved down
 * as if a quarter as relevant, and agent instruction files last.
 */
export function rankDocuments<T extends { filePath?: string | null; relevance: number }>(
  db: Database.Database,
  hits: readonly T[],
): T[] {
  const inLibrary = libraryDocuments(db);
  const own: T[] = [];
  const library: T[] = [];
  const instructions: T[] = [];
  for (const hit of hits) {
    const path = hit.filePath ?? '';
    if (isInstructionFile(path)) instructions.push(hit);
    else (inLibrary(path) ? library : own).push(hit);
  }
  const ranked: T[] = [];
  for (const hit of own) {
    while (library[0] && library[0].relevance * LIBRARY_WEIGHT > hit.relevance) {
      ranked.push(library.shift() as T);
    }
    ranked.push(hit);
  }
  return [...ranked, ...library, ...instructions];
}
