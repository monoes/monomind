/**
 * Directory ingest: the documents a directory holds are ingested, and the index
 * under it is brought in step with what is there.
 *
 * Split out of document-ingest.ts.
 *
 * @module v1/cli/knowledge/document-sweep
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProjectRoot } from '../memory/memory-bridge.js';
import { namedTargets } from './document-exclusion.js';
import { createMetadataCache, hasKnowledgeMetadata, reconcileIndex } from './document-index.js';
import { ingestDocument } from './document-ingest.js';
import { effectiveRoot } from './document-store.js';
import type { BatchIngestResult } from './document-types.js';
import { walkDocuments } from './document-walk.js';

/** Forget the documents under `scanDir` whose file is gone. A directory with
 *  nothing at all in it is also what an unmounted volume looks like. */
async function forgetDeleted(
  scanDir: string,
  scope: string,
  rootDir: string,
  result: BatchIngestResult,
): Promise<void> {
  if (!hasKnowledgeMetadata(rootDir)) return;
  let empty: boolean;
  try {
    empty = fs.readdirSync(scanDir).length === 0;
  } catch {
    return; // nothing below an unreadable directory can be judged
  }
  const report = await reconcileIndex(rootDir, { scope, under: scanDir, apply: !empty });
  if (report.missing.length === 0) return;
  if (empty) {
    result.forgetSkipped = `${scanDir} is empty, which an unmounted volume also looks like: kept ${report.missing.length} document(s) ('monomind doc reconcile --apply' forgets them)`;
    return;
  }
  result.forgotten = report.missing.map((m) => m.filePath);
  result.forgottenArchive = report.archivePath;
}

export async function ingestDirectory(
  dirPath: string,
  scope = 'shared',
  opts?: {
    rootDir?: string;
    onProgress?: (file: string, done: number, total: number) => void;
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
  const rootDir = effectiveRoot(scope, path.resolve(opts?.rootDir ?? getProjectRoot()));
  const automatic = opts?.automatic === true;
  const files = walkDocuments(
    scanDir,
    automatic ? { named: namedTargets(rootDir, scope) } : undefined,
  );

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

  for (let i = 0; i < files.length; i++) {
    opts?.onProgress?.(files[i], i, files.length);
    const r = await ingestDocument(files[i], scope, rootDir, metadataCache, { automatic });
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

  // After the ingests, so a moved capture has its new record before the old
  // path is judged.
  await forgetDeleted(scanDir, scope, rootDir, result);
  return result;
}
