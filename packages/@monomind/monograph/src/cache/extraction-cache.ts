import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ModuleRecord } from '../parsers/module-record.js';
import { type MonographEdge, type MonographNode, SYMBOL_ID_VERSION } from '../types.js';
import { extractorFingerprint } from './extractor-fingerprint.js';

/**
 * Bump this when the cache entry format changes. Extractor changes need no
 * bump: every entry also records the extractor that wrote it (see
 * extractorFingerprint) and any other entry is a miss.
 */
export const EXTRACTION_CACHE_VERSION = 4;

// SYMBOL_ID_VERSION is imported from ../types.js, which owns it. Cached
// nodes/edges are keyed by symbol ID, so an identity-scheme change makes every
// cached entry's IDs incompatible with freshly-parsed ones — the cache must
// invalidate with it (see isCurrentVersion below). It is deliberately NOT
// re-exported here: src/index.ts does `export *` from both this module and
// ../types.js, and exporting the same name from both is an ambiguous re-export
// (TS2308).

export interface CacheEntry {
  fileHash: string;
  mtimeMs?: number;
  size?: number;
  nodes: MonographNode[];
  edges: MonographEdge[];
  /** Extraction format version this entry was written under — see EXTRACTION_CACHE_VERSION. */
  cacheVersion?: number;
  /** Symbol-identity scheme this entry's node IDs were minted under — see SYMBOL_ID_VERSION. */
  symbolIdVersion?: number;
  /** The extractor build that wrote this entry — see extractorFingerprint. */
  extractor?: string;
  /** Parser warnings for this file, replayed on a hit so a rebuild still reports them. */
  parseErrors?: string[];
  /** The module's imports, exports and call sites, for JavaScript and TypeScript files. */
  module?: ModuleRecord;
}

/** The file's mtime and size, taken before its content was read. */
export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export interface ParsedFrom {
  stamp?: FileStamp;
  parseErrors?: string[];
  module?: ModuleRecord;
}

/** An entry is reusable only if the format, identity scheme and extractor all match. */
function isCurrentVersion(entry: CacheEntry): boolean {
  return (
    entry.cacheVersion === EXTRACTION_CACHE_VERSION &&
    (entry.symbolIdVersion ?? 0) === SYMBOL_ID_VERSION &&
    entry.extractor === extractorFingerprint()
  );
}

export class ExtractionCache {
  private pending: Array<{ path: string; data: string }> = [];

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  hashFile(filePath: string): string {
    const content = readFileSync(filePath);
    return createHash('sha256').update(content).digest('hex');
  }

  hashContent(content: string): string {
    return createHash('sha256').update(content).digest('hex');
  }

  private entryPath(filePath: string): string {
    const key = createHash('sha256').update(filePath).digest('hex');
    return join(this.dir, `${key}.json`);
  }

  /** tmp+rename write — cache corruption is low-stakes but a torn write from a
   * killed process still shouldn't poison the next read. */
  private writeAtomic(p: string, data: string): void {
    const tmp = `${p}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, data);
      renameSync(tmp, p);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Delete cache entries whose mtime exceeds maxAgeMs (default 30 days).
   * Covers files that were deleted/renamed (their cache entry is now orphaned
   * and would otherwise sit on disk forever) as well as entries simply not
   * touched in a long time. Single readdir + stat pass over the cache dir.
   * Returns the number of entries removed.
   */
  prune(maxAgeMs = 30 * 24 * 60 * 60 * 1000): number {
    let removed = 0;
    let entries: string[];
    try {
      entries = readdirSync(this.dir).filter((f) => f.endsWith('.json') && !f.startsWith('._'));
    } catch {
      return 0;
    }
    const cutoff = Date.now() - maxAgeMs;
    for (const f of entries) {
      const p = join(this.dir, f);
      try {
        if (statSync(p).mtimeMs < cutoff) {
          unlinkSync(p);
          removed++;
        }
      } catch {
        /* ignore */
      }
    }
    return removed;
  }

  /**
   * Fast-path: check mtime+size before falling back to content hash.
   * Returns cached entry if file hasn't changed, null on miss.
   */
  getWithStat(filePath: string): CacheEntry | null {
    const p = this.entryPath(filePath);
    if (!existsSync(p)) return null;
    try {
      const entry: CacheEntry = JSON.parse(readFileSync(p, 'utf-8'));
      if (!isCurrentVersion(entry)) return null;
      const st = statSync(filePath);
      if (entry.mtimeMs === st.mtimeMs && entry.size === st.size) return entry;
      // mtime/size differ or missing — recheck content hash
      const hash = this.hashFile(filePath);
      if (entry.fileHash !== hash) return null;
      // Hash matches — update entry with current mtime+size for next run
      entry.mtimeMs = st.mtimeMs;
      entry.size = st.size;
      try {
        this.writeAtomic(p, JSON.stringify(entry));
      } catch {
        /* non-fatal */
      }
      return entry;
    } catch {
      return null;
    }
  }

  get(filePath: string, fileHash: string): CacheEntry | null {
    const p = this.entryPath(filePath);
    if (!existsSync(p)) return null;
    try {
      const entry: CacheEntry = JSON.parse(readFileSync(p, 'utf-8'));
      if (!isCurrentVersion(entry)) return null;
      return entry.fileHash === fileHash ? entry : null;
    } catch {
      return null;
    }
  }

  /**
   * `from.stamp` is the file as it was before its content was read; stat'ing here
   * instead would let an edit made during parsing pass as already cached.
   */
  private serialize(
    filePath: string,
    fileHash: string,
    nodes: MonographNode[],
    edges: MonographEdge[],
    { stamp, parseErrors, module }: ParsedFrom = {},
  ): string {
    let at = stamp;
    if (!at) {
      try {
        at = statSync(filePath);
      } catch {
        /* ignore */
      }
    }
    const entry: CacheEntry = {
      fileHash,
      mtimeMs: at?.mtimeMs,
      size: at?.size,
      nodes,
      edges,
      cacheVersion: EXTRACTION_CACHE_VERSION,
      symbolIdVersion: SYMBOL_ID_VERSION,
      extractor: extractorFingerprint(),
      parseErrors: parseErrors?.length ? parseErrors : undefined,
      module,
    };
    return JSON.stringify(entry);
  }

  set(filePath: string, fileHash: string, nodes: MonographNode[], edges: MonographEdge[]): void {
    this.writeAtomic(this.entryPath(filePath), this.serialize(filePath, fileHash, nodes, edges));
  }

  setDeferred(
    filePath: string,
    fileHash: string,
    nodes: MonographNode[],
    edges: MonographEdge[],
    from?: ParsedFrom,
  ): void {
    this.pending.push({
      path: this.entryPath(filePath),
      data: this.serialize(filePath, fileHash, nodes, edges, from),
    });
  }

  flush(): void {
    for (const { path, data } of this.pending) {
      try {
        this.writeAtomic(path, data);
      } catch {
        /* non-fatal */
      }
    }
    this.pending = [];
  }
}
