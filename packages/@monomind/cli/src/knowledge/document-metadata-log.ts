/**
 * The document metadata log (`.monomind/knowledge/doc-metadata.jsonl`): an
 * append-only file with one record per indexed version or removal.
 *
 * Reads never modify it. Writes take the metadata lock, and a write is also
 * where it is compacted, once it is large and most of its lines are dead.
 * Compaction keeps a bounded version history per document (#896).
 *
 * @module v1/cli/knowledge/document-metadata-log
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { monomindDir } from '../utils/setup-dir.mjs';
import { withFileLockSync } from './document-lock.js';
import type { DocumentMeta } from './document-types.js';

export const METADATA_FILE = 'doc-metadata.jsonl';

/** Below this size the log is never worth rewriting. */
const COMPACT_MIN_BYTES = 1024 * 1024;
const COMPACT_DEAD_RATIO = 0.5;
/** Version records compaction keeps per document, at least. */
const HISTORY_PER_DOCUMENT = 20;

/** Superseded versions whose chunks are kept per document. Default 0. */
export function keepVersions(): number {
  const n = Number.parseInt(process.env.MONOMIND_DOC_KEEP_VERSIONS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const logPath = (rootDir: string) => path.join(monomindDir(rootDir), 'knowledge', METADATA_FILE);

export function metadataPath(rootDir: string): string {
  const file = logPath(rootDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

const readLines = (file: string): string[] =>
  fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim());

function parse(line: string): DocumentMeta | null {
  try {
    return JSON.parse(line) as DocumentMeta;
  } catch {
    return null; // torn line
  }
}

/** Every record on file, in order, including superseded versions and removal
 *  tombstones. */
export function readMetadataLog(rootDir: string): DocumentMeta[] {
  const file = logPath(rootDir);
  if (!fs.existsSync(file)) return [];
  return readLines(file).flatMap((line) => parse(line) ?? []);
}

/** Lines that do not parse, for callers that must not misjudge them. */
export function unreadableMetadataLines(rootDir: string): string[] {
  const file = logPath(rootDir);
  if (!fs.existsSync(file)) return [];
  return readLines(file).filter((line) => !parse(line));
}

interface MetadataCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  records: DocumentMeta[];
}

const metadataCache = new Map<string, MetadataCacheEntry>();

/** The live records: last-wins per (filePath, scope), tombstones dropped.
 *  Duplicates are expected, since concurrent ingests append to one file. */
export function readMetadata(rootDir: string): DocumentMeta[] {
  const file = logPath(rootDir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    metadataCache.delete(file);
    return [];
  }
  const hit = metadataCache.get(file);
  if (
    hit &&
    hit.mtimeMs === stat.mtimeMs &&
    hit.ctimeMs === stat.ctimeMs &&
    hit.size === stat.size &&
    hit.ino === stat.ino
  ) {
    return hit.records.slice();
  }
  const latest = new Map<string, DocumentMeta>();
  for (const m of readMetadataLog(rootDir)) latest.set(`${m.filePath}\0${m.scope}`, m);
  // chunkCount -1 records are removal tombstones (see removeMetadataEntry)
  const records = [...latest.values()].filter((m) => m.chunkCount >= 0);
  metadataCache.set(file, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    records,
  });
  return records.slice();
}

/** The lines worth keeping, in order: each document's newest version records,
 *  plus its tombstone when that is its final state. */
function liveAndHistory(lines: string[]): string[] {
  const history = Math.max(HISTORY_PER_DOCUMENT, keepVersions() + 1);
  const seen = new Map<string, { versions: number }>();
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = parse(lines[i]);
    if (!m) continue;
    const key = `${m.filePath}\0${m.scope}`;
    let doc = seen.get(key);
    const isFinal = !doc;
    if (!doc) {
      doc = { versions: 0 };
      seen.set(key, doc);
    }
    if (m.chunkCount < 0) {
      if (isFinal) kept.push(lines[i]);
    } else if (doc.versions < history) {
      doc.versions++;
      kept.push(lines[i]);
    }
  }
  return kept.reverse();
}

/** Size each log must reach before this process looks at it again. */
const nextLook = new Map<string, number>();

/** Metadata lock holder only. */
function compactIfMostlyDead(file: string): void {
  const before = fs.statSync(file).size;
  if (before <= (nextLook.get(file) ?? COMPACT_MIN_BYTES)) return;
  const lines = readLines(file);
  const kept = liveAndHistory(lines);
  let size = before;
  if (kept.length < lines.length * (1 - COMPACT_DEAD_RATIO)) {
    const tmp = `${file}.${process.pid}.compact`;
    fs.writeFileSync(tmp, kept.map((line) => `${line}\n`).join(''), 'utf-8');
    // A writer from an older release appends without the lock: leave the log
    // alone if it grew while we were reading it.
    if (fs.statSync(file).size !== before) {
      fs.rmSync(tmp, { force: true });
      return;
    }
    fs.renameSync(tmp, file);
    size = fs.statSync(file).size;
  }
  nextLook.set(file, Math.max(COMPACT_MIN_BYTES, Math.floor(size * 1.25)));
}

export function appendMetadata(rootDir: string, meta: DocumentMeta): void {
  const file = metadataPath(rootDir);
  withFileLockSync(`${file}.lock`, () => {
    fs.appendFileSync(file, `${JSON.stringify(meta)}\n`, 'utf-8');
    metadataCache.delete(file);
    try {
      compactIfMostlyDead(file);
    } catch {
      /* compaction is best-effort; the record is already on file */
    }
  });
}
