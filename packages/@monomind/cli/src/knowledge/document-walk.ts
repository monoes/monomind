/**
 * Which files a directory ingest takes.
 *
 * Split out of document-ingest.ts.
 *
 * @module v1/cli/knowledge/document-walk
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DOC_EXTENSIONS } from '../capabilities/cap-documents.js';

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.monomind',
  '.claude',
  '.next',
  '__pycache__',
  '.venv',
  'vendor',
]);

/** Reports a tool rewrites on every run. Indexing them piles up versions of
 *  text nobody wrote (#896); `doc ingest <file>` still takes one by name. */
const GENERATED_DOCUMENTS = new Set(['GRAPH_REPORT.md']);

export function isGeneratedDocument(filePath: string): boolean {
  return GENERATED_DOCUMENTS.has(path.basename(filePath));
}

/** Every indexable document under `dirPath`, skipping dependency, build and
 *  dot directories and generated reports. */
export function walkDocuments(dirPath: string): string[] {
  const files: string[] = [];

  function walk(dir: string, depth = 0) {
    if (depth > 10) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      // Skip dotfiles/dot-dirs (incl. exFAT `._*` junk) — except `.monodesign`,
      // whose critique snapshots are markdown worth surfacing in the Second Brain.
      if (entry.name.startsWith('.') && entry.name !== '.monodesign') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (DOC_EXTENSIONS.has(ext) && !isGeneratedDocument(entry.name)) files.push(full);
      }
    }
  }

  walk(dirPath);
  return files;
}
