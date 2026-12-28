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

const STRAY_DIR_ENTRIES = new Set(['icon', 'icon\r', 'desktop.ini', 'thumbs.db']);

function isStrayDirEntry(name: string): boolean {
  return name.startsWith('.') || STRAY_DIR_ENTRIES.has(name.toLowerCase());
}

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
const MIN_MISSING_DAYS = 3;
const FIRST_MISSING_FILE = 'missing-paths.json';

interface MissingTrackEntry {
  firstMissing: number;
  lastMissing: number;
  days: string[];
}

function firstMissingPath(root: string): string {
  return path.join(monomindDir(root), 'knowledge', FIRST_MISSING_FILE);
}

function readMissingTracker(root: string): Record<string, MissingTrackEntry> {
  try {
    const parsed = JSON.parse(fs.readFileSync(firstMissingPath(root), 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, MissingTrackEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const e = v as Record<string, unknown>;
      if (
        typeof e.firstMissing === 'number' &&
        Number.isFinite(e.firstMissing) &&
        typeof e.lastMissing === 'number' &&
        Number.isFinite(e.lastMissing) &&
        Array.isArray(e.days) &&
        e.days.every((d) => typeof d === 'string')
      ) {
        out[k] = {
          firstMissing: e.firstMissing,
          lastMissing: e.lastMissing,
          days: [...e.days],
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeMissingTracker(root: string, map: Record<string, MissingTrackEntry>): void {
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

/** True only when `filePath` is absent (`ENOENT`/`ENOTDIR`). A dangling symlink
 *  or permission error is not treated as a deletion. */
function isFileGone(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * True only when the path from `root` to `filePath` has no dangling link or
 * mount point (different device), and the nearest existing parent folder is on
 * the same device as `root` and is not empty. When anything cannot be decided,
 * returns `false` so the record is kept.
 */
function isSafeToDropMissing(
  root: string,
  filePath: string,
  devOf: (p: string) => number,
): boolean {
  let rootDev: number;
  try {
    rootDev = devOf(root);
  } catch {
    return false;
  }
  const relDir = path.relative(root, path.dirname(filePath));
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) return false;
  const segments = relDir === '' ? [] : relDir.split(path.sep);
  let nearest = root;
  let cur = root;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') break;
      return false;
    }
    if (lstat.isSymbolicLink()) {
      let target: fs.Stats;
      try {
        target = fs.statSync(cur);
      } catch {
        return false; // dangling or unreadable symlink on the way
      }
      if (!target.isDirectory()) return false;
      try {
        if (devOf(cur) !== rootDev) return false;
      } catch {
        return false;
      }
    } else if (lstat.isDirectory()) {
      try {
        if (devOf(cur) !== rootDev) return false;
      } catch {
        return false;
      }
    } else {
      break;
    }
    nearest = cur;
  }
  try {
    if (devOf(nearest) !== rootDev) return false;
  } catch {
    return false;
  }
  try {
    // a hidden file left in an unmounted folder does not make it present
    return fs.readdirSync(nearest).some((name) => !isStrayDirEntry(name));
  } catch {
    return false;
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
 * or excluded. For other folders inside the project, archive only after
 * continuous absence over at least 7 days (>=3 runs on different days, no gap
 * >7 days) when the nearest existing parent is on the same device and non-empty
 * with no dangling links or mount points on the way; never drop hand-named paths.
 */
export async function forgetStaleAutomatic(
  rootDir = getProjectRoot(),
  opts?: { now?: number; devOf?: (p: string) => number },
): Promise<ReconcileReport | undefined> {
  const root = path.resolve(rootDir);
  if (!hasKnowledgeMetadata(root)) return undefined;
  const now = opts?.now ?? Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const devOf = opts?.devOf ?? ((p: string) => fs.statSync(p).dev);
  // A docs/ that is gone was renamed or deleted: its files are gone with it.
  const directories = ['docs', 'doc']
    .map((name) => path.join(root, name))
    .filter((dir) => (doubt(dir) ?? 'missing') === 'missing');
  const isImmediate = (file: string) =>
    path.dirname(file) === root || directories.some((d) => file.startsWith(`${d}${path.sep}`));

  const named = namedTargets(root, 'shared');
  const tracked = readMissingTracker(root);
  const nextTracked: Record<string, MissingTrackEntry> = {};
  const expired = new Set<string>();

  for (const m of listDocuments(root, 'shared')) {
    if (m.canonicalUrl || m.provenance) continue;
    if (!m.filePath.startsWith(`${root}${path.sep}`)) continue;
    if (isImmediate(m.filePath)) continue;
    if (isHandNamed(m.filePath, root, named)) continue;

    if (!isFileGone(m.filePath)) continue;
    if (!isSafeToDropMissing(root, m.filePath, devOf)) continue;

    const prev = tracked[m.filePath];
    let entry: MissingTrackEntry;
    if (!prev || now < prev.lastMissing || now - prev.lastMissing > MISSING_GRACE_MS) {
      entry = { firstMissing: now, lastMissing: now, days: [today] };
    } else {
      const days = prev.days.includes(today) ? prev.days : [...prev.days, today];
      entry = { firstMissing: prev.firstMissing, lastMissing: now, days };
    }

    if (now - entry.firstMissing >= MISSING_GRACE_MS && entry.days.length >= MIN_MISSING_DAYS) {
      expired.add(m.filePath);
    } else {
      nextTracked[m.filePath] = entry;
    }
  }

  writeMissingTracker(root, nextTracked);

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
    { within, named, onSkippedLink: (p) => skippedLinks.push(p) },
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
