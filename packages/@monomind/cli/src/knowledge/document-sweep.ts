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
import { monomindDir } from '../utils/setup-dir.mjs';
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

const MISSING_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const FIRST_MISSING_FILE = 'missing-paths.json';

function firstMissingPath(root: string): string {
  return path.join(monomindDir(root), 'knowledge', FIRST_MISSING_FILE);
}

function readFirstMissing(root: string): Record<string, number> {
  try {
    const parsed = JSON.parse(fs.readFileSync(firstMissingPath(root), 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeFirstMissing(root: string, map: Record<string, number>): void {
  const file = firstMissingPath(root);
  if (Object.keys(map).length === 0) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* not present */
    }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`, 'utf-8');
}

function isFileGone(filePath: string): boolean {
  try {
    fs.statSync(filePath);
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function isHandNamed(filePath: string, root: string, named: string[]): boolean {
  return named.some((target) => {
    const resolved = path.resolve(target);
    if (resolved === root) return false;
    return filePath === resolved || filePath.startsWith(`${resolved}${path.sep}`);
  });
}

/**
 * Bring the part of a project an automatic run takes (its top-level files,
 * `docs/` and `doc/`) in step: archive the records of files there that are gone
 * or excluded. For other folders inside the project, record `firstMissing` in
 * `.monomind/knowledge/missing-paths.json` and archive after 7 days missing,
 * keeping the empty-folder guard and never dropping paths the user added by hand.
 */
export async function forgetStaleAutomatic(
  rootDir = getProjectRoot(),
  opts?: { now?: number },
): Promise<ReconcileReport | undefined> {
  const root = path.resolve(rootDir);
  if (!hasKnowledgeMetadata(root)) return undefined;
  const now = opts?.now ?? Date.now();
  // A docs/ that is gone was renamed or deleted: its files are gone with it.
  const directories = ['docs', 'doc']
    .map((name) => path.join(root, name))
    .filter((dir) => (doubt(dir) ?? 'missing') === 'missing');
  const isImmediate = (file: string) =>
    path.dirname(file) === root || directories.some((d) => file.startsWith(`${d}${path.sep}`));

  const named = namedTargets(root, 'shared');
  const tracked = readFirstMissing(root);
  const nextTracked: Record<string, number> = {};
  const expired = new Set<string>();
  const topDoubtCache = new Map<string, ReturnType<typeof doubt>>();

  for (const m of listDocuments(root, 'shared')) {
    if (m.canonicalUrl || m.provenance) continue;
    if (!m.filePath.startsWith(`${root}${path.sep}`)) continue;
    if (isImmediate(m.filePath)) continue;
    if (isHandNamed(m.filePath, root, named)) continue;

    const rel = path.relative(root, m.filePath);
    const topDir = path.join(root, rel.split(path.sep)[0]);
    if (!topDoubtCache.has(topDir)) topDoubtCache.set(topDir, doubt(topDir));
    const topDoubt = topDoubtCache.get(topDir);
    if (topDoubt === 'empty' || topDoubt === 'unreadable') continue;

    if (!isFileGone(m.filePath)) continue;
    const first = tracked[m.filePath] ?? now;
    if (now - first >= MISSING_GRACE_MS) {
      expired.add(m.filePath);
    } else {
      nextTracked[m.filePath] = first;
    }
  }

  writeFirstMissing(root, nextTracked);

  return reconcileIndex(root, {
    scope: 'shared',
    apply: true,
    within: (file) => isImmediate(file) || expired.has(file),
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
