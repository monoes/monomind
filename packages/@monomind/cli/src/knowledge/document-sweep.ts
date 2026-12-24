/**
 * Directory ingest: the documents a directory holds are ingested, and the index
 * under it is brought in step with what is there: records of files that are gone
 * or that an ignore rule now leaves out are archived.
 *
 * Split out of document-ingest.ts.
 *
 * @module v1/cli/knowledge/document-sweep
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProjectRoot } from '../memory/memory-bridge.js';
import { judgeDocuments, namedTargets } from './document-exclusion.js';
import {
  createMetadataCache,
  hasKnowledgeMetadata,
  listDocuments,
  reconcileIndex,
} from './document-index.js';
import { ingestDocument } from './document-ingest.js';
import { markUnreadable } from './document-stale.js';
import { effectiveRoot } from './document-store.js';
import type { BatchIngestResult, ReconcileReport } from './document-types.js';
import { walkDocuments } from './document-walk.js';

/** Why the files below `dir` may not be judged, if they may not: it holds
 *  nothing at all, which is also what an unmounted volume looks like, it is not
 *  there, or it cannot be read. */
function doubt(dir: string): 'empty' | 'missing' | 'unreadable' | undefined {
  try {
    return fs.readdirSync(dir).length === 0 ? 'empty' : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** Forget the documents under `scanDir` whose file is gone or is now excluded. */
async function forgetStale(
  scanDir: string,
  scope: string,
  rootDir: string,
  automatic: boolean,
  result: BatchIngestResult,
): Promise<void> {
  if (!hasKnowledgeMetadata(rootDir)) return;
  const unjudged = doubt(scanDir);
  if (unjudged === 'missing' || unjudged === 'unreadable') return;
  const report = await reconcileIndex(rootDir, {
    scope,
    under: scanDir,
    named: automatic ? [] : [scanDir],
    apply: !unjudged,
  });
  if (report.excluded.length && report.applied) {
    result.excluded = report.excluded.map(({ filePath, excludedBy }) => ({ filePath, excludedBy }));
    result.excludedArchive = report.excludedArchivePath;
  }
  if (report.missing.length === 0) return;
  if (unjudged) {
    result.forgetSkipped = `${scanDir} is empty, which an unmounted volume also looks like: kept ${report.missing.length} document(s) ('monomind doc reconcile --apply' forgets them)`;
    return;
  }
  result.forgotten = report.missing.map((m) => m.filePath);
  result.forgottenArchive = report.archivePath;
}

/**
 * Bring the part of a project an automatic run takes (its top-level files,
 * `docs/` and `doc/`) in step: archive the records of files there that are gone
 * or excluded. A renamed top-level file has no directory sweep to do it.
 */
export async function forgetStaleAutomatic(
  rootDir = getProjectRoot(),
): Promise<ReconcileReport | undefined> {
  const root = path.resolve(rootDir);
  if (!hasKnowledgeMetadata(root)) return undefined;
  // A docs/ that is gone was renamed or deleted: its files are gone with it.
  const directories = ['docs', 'doc']
    .map((name) => path.join(root, name))
    .filter((dir) => (doubt(dir) ?? 'missing') === 'missing');
  return reconcileIndex(root, {
    scope: 'shared',
    apply: true,
    within: (file) =>
      path.dirname(file) === root || directories.some((d) => file.startsWith(`${d}${path.sep}`)),
  });
}

export async function ingestDirectory(
  dirPath: string,
  scope = 'shared',
  opts?: {
    rootDir?: string;
    /** The files the sweep will take, once they are known. */
    onFiles?: (files: string[]) => void;
    onProgress?: (file: string, done: number, total: number) => void;
    onChunk?: () => void;
    /** Nobody asked for this sweep: git's ignore rules apply to `dirPath` too
     *  unless a user named it (document-exclusion.ts). */
    automatic?: boolean;
  },
): Promise<BatchIngestResult> {
  const scanDir = path.resolve(dirPath);
  // Through `effectiveRoot`, exactly as `ingestDocument` does one line after
  // it resolves the scope. The batch reads its metadata cache from this root
  // while every version record is written to the SCOPE's store — so a root
  // taken from the project alone meant a `global` or `profile:<id>` sweep read
  // a store nothing had ever been written to. `existing` was then never found,
  // `unchanged` could never fire, and every sweep re-indexed the whole tree at
  // a new version. `effectiveRoot` is idempotent, so applying it here and
  // again inside `ingestDocument` (where a capture may re-route the scope to a
  // profile) resolves to the same place.
  const projectRoot = path.resolve(opts?.rootDir ?? getProjectRoot());
  const rootDir = effectiveRoot(scope, projectRoot);
  const automatic = opts?.automatic === true;
  const named = namedTargets(rootDir, scope);
  const unreadable: string[] = [];
  // What the sweep may take, links resolved: the project for a run nobody
  // asked for, the directory itself for one somebody named.
  const within = automatic ? projectRoot : scanDir;
  const skippedLinks: string[] = [];
  const files = walkDocuments(
    scanDir,
    automatic ? { named } : undefined,
    (dir) => unreadable.push(dir),
    { within, onSkippedLink: (p) => skippedLinks.push(p) },
  );
  // Indexed files the walk left out only because git ignores them, and that a
  // name keeps: they are refreshed too.
  const walked = new Set(files);
  const left = listDocuments(rootDir, scope).filter(
    (m) =>
      !walked.has(m.filePath) &&
      m.filePath.startsWith(path.join(scanDir, path.sep)) &&
      fs.existsSync(m.filePath),
  );
  files.push(...judgeDocuments(left, { under: scanDir, named }).kept);

  // One view of the log for the whole sweep, updated by each ingest that
  // commits — see `createMetadataCache`. Still one read per store, which is
  // what this cache was always for.
  const metadataCache = createMetadataCache();
  const result: BatchIngestResult = {
    filesProcessed: 0,
    filesSkipped: 0,
    totalChunks: 0,
    unembeddedChunks: 0,
    errors: [],
    results: [],
  };

  opts?.onFiles?.(files);
  for (let i = 0; i < files.length; i++) {
    opts?.onProgress?.(files[i], i, files.length);
    const r = await ingestDocument(files[i], scope, rootDir, metadataCache, {
      automatic,
      within,
      onChunk: opts?.onChunk,
    });
    result.results.push(r);
    if (r.reembeddedChunks) {
      result.reembeddedChunks = (result.reembeddedChunks ?? 0) + r.reembeddedChunks;
    }

    if (r.skipped) {
      result.filesSkipped++;
    } else {
      result.filesProcessed++;
      result.totalChunks += r.chunksIndexed;
      result.unembeddedChunks += r.unembeddedChunks ?? 0;
    }

    if (r.error && !r.skipped) {
      result.errors.push(`${r.filePath}: ${r.error}`);
    }
  }

  if (skippedLinks.length) result.skippedLinks = skippedLinks;
  if (unreadable.length) {
    result.unreadableDirectories = unreadable;
    for (const m of listDocuments(rootDir, scope)) {
      if (unreadable.some((dir) => m.filePath.startsWith(path.join(dir, path.sep)))) {
        markUnreadable(rootDir, scope, m.filePath, 'its directory cannot be read');
      }
    }
  }

  // After the ingests, so a moved capture has its new record before the old
  // path is judged.
  await forgetStale(scanDir, scope, rootDir, automatic, result);
  return result;
}
