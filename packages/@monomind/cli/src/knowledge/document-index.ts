/**
 * The document index — the append-only metadata log that records which
 * documents are indexed, at which version, and whether that is still true.
 *
 * The log (`.monomind/knowledge/doc-metadata.jsonl`, see
 * document-metadata-log.ts) is the pipeline's source of truth. Everything here
 * reads or writes it:
 *
 *  - WRITE: append a version record, tombstone a removed one.
 *  - READ:  the last-wins live view, the full history, and lookups by path,
 *           canonical URL or `<scope>:<path>` docId.
 *  - JUDGE: which content hashes are current, which chunk keys are therefore
 *           superseded, and which indexed files no longer exist on disk.
 *
 * A removal asked for by name (`removeDocument`) also deletes the document's
 * rows. Every other forgetting (reconcile, sweep, exclusion, an emptied file)
 * tombstones metadata and lets the superseded filter hide the chunks; `doc gc`
 * reclaims them.
 *
 * Split out of document-pipeline.ts.
 *
 * @module v1/cli/knowledge/document-index
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
// Static import is safe and deliberate: memory-bridge imports only node builtins
// at module scope (everything heavy is lazy), and the project-root rule must not
// be duplicated — two copies of "which directory is this project" is exactly the
// bug this default exists to fix.
import { getProjectRoot } from '../memory/memory-bridge.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { excludedRecords } from './document-exclusion.js';
import {
  appendMetadata,
  METADATA_FILE,
  metadataPath,
  readMetadata,
  readMetadataLog,
} from './document-metadata-log.js';
import { unreadableDocuments } from './document-stale.js';
import { getBridge, storeDbPath } from './document-store.js';
import type { DocumentMeta, ReconcileReport, RemovalReport } from './document-types.js';
import { forgetVersions, identity, indexedRecords } from './document-versions.js';

export { appendMetadata, METADATA_FILE, metadataPath, readMetadata, readMetadataLog };

/**
 * One ingest's live view of the metadata log — the answer to "what is already
 * indexed here", kept current as the ingest itself indexes things.
 *
 * WHY IT IS NOT AN ARRAY. `ingestDirectory` used to read the log once and hand
 * the same frozen snapshot to every file, which made a batch blind to its own
 * writes: two members of one capture envelope both looked new, both got
 * indexed, and a first-ever ingest of one page reported two documents and
 * `versions: 2`. Re-reading the log per file would have fixed that by throwing
 * away the very thing the cache exists for — the log is read once and parsed
 * once, however large it has grown.
 *
 * So the cache stays, and the WRITES go through it: `record` after a version
 * commits, `forget` after a tombstone, mirroring `readMetadata`'s last-wins
 * key. It is keyed by root as well, because a sweep can route captures to
 * several stores (`global`, `profile:<id>`) and each has its own log.
 *
 * Deliberately not shared between ingests: it is a within-one-call view, not a
 * process-wide cache that could go stale behind a concurrent writer.
 */
export interface MetadataCache {
  /** The live record this ingest would supersede, by path or by capture
   *  identity — the rule `ingestDocument` keys dedupe on. */
  find(
    rootDir: string,
    filePath: string,
    scope: string,
    canonicalUrl?: string,
  ): DocumentMeta | undefined;
  /** A version just committed under `rootDir`. */
  record(rootDir: string, meta: DocumentMeta): void;
  /** A record just tombstoned under `rootDir`. */
  forget(rootDir: string, filePath: string, scope: string): void;
}

export function createMetadataCache(): MetadataCache {
  const key = (filePath: string, scope: string | undefined) => `${filePath} ${scope}`;
  const roots = new Map<string, Map<string, DocumentMeta>>();
  const load = (rootDir: string): Map<string, DocumentMeta> => {
    let byKey = roots.get(rootDir);
    if (!byKey) {
      byKey = new Map(readMetadata(rootDir).map((m) => [key(m.filePath, m.scope), m]));
      roots.set(rootDir, byKey);
    }
    return byKey;
  };

  return {
    find(rootDir, filePath, scope, canonicalUrl) {
      const byKey = load(rootDir);
      const samePath = byKey.get(key(filePath, scope));
      if (samePath) return samePath;
      // RCL-06: identity is the PAGE, not the path — a re-capture lands in a
      // new timestamped directory. But the same MEMBER of it: an envelope may
      // carry more than one document of that page (mono-agent's video capture
      // adds transcript.md and summary.md beside readable.md), and matching on
      // the URL alone made each member supersede the previous one — only the
      // last survived, and every sweep re-indexed all of them again.
      if (!canonicalUrl) return undefined;
      const member = path.basename(filePath);
      for (const m of byKey.values()) {
        if (
          m.scope === scope &&
          m.canonicalUrl === canonicalUrl &&
          path.basename(m.filePath) === member
        )
          return m;
      }
      return undefined;
    },
    record(rootDir, meta) {
      load(rootDir).set(key(meta.filePath, meta.scope), meta);
    },
    forget(rootDir, filePath, scope) {
      load(rootDir).delete(key(filePath, scope));
    },
  };
}

export function removeMetadataEntry(rootDir: string, filePath: string, scope: string): void {
  const file = metadataPath(rootDir);
  if (!fs.existsSync(file)) return;
  // Tombstone by APPEND (chunkCount -1) instead of read-filter-rewrite — the
  // rewrite raced concurrent appends and silently dropped them.
  appendMetadata(rootDir, {
    filePath,
    scope,
    contentHash: '',
    chunkCount: -1,
    indexedAt: new Date().toISOString(),
    size: 0,
  });
}

// ── Superseded-version filtering ───────────────────────────────────
//
// Chunk keys are `doc:<contentHash>:<chunkIndex>`, so re-ingesting a changed
// file stores its chunks under new keys. Ingest then deletes the version it
// replaced (document-versions.ts, which can keep a bounded history) and
// `doc gc` removes whatever older rows a store still holds.
//
// Until a row is deleted, the current-hash set from the metadata log decides
// what search RETURNS: the store applies it inside each query, and
// `includeSuperseded` puts retained old versions back (flagged
// `superseded: true`).

/** Content hashes of the documents currently indexed under `rootDir`, in one
 *  `scope` or in all of them, optionally narrowed by `predicate`. */
export function liveContentHashes(
  rootDir: string,
  scope?: string,
  predicate?: (meta: DocumentMeta) => boolean,
): Set<string> {
  const live = new Set<string>();
  for (const m of readMetadata(rootDir)) {
    if (m.contentHash && (!scope || m.scope === scope) && (!predicate || predicate(m))) {
      live.add(m.contentHash);
    }
  }
  return live;
}

/** True when a metadata log exists under `rootDir`.
 *
 * An empty live-hash set has two very different causes: the log is missing (we
 * cannot judge what is current) or the log exists and every document has been
 * removed (nothing is current). Collapsing them made `doc remove` of the LAST
 * document a no-op — the tombstoned chunks came straight back in search.
 *
 * Reads the path directly instead of via `metadataPath`, which mkdir's. */
export function hasKnowledgeMetadata(rootDir: string): boolean {
  return fs.existsSync(path.join(monomindDir(rootDir), 'knowledge', METADATA_FILE));
}

/**
 * True when `key` is a document chunk whose version is no longer current.
 * Non-`doc:` keys are never superseded. When no metadata is available nothing
 * is filtered, because "no metadata" must not read as "everything is stale".
 *
 * `metadataPresent` defaults to the old `live.size > 0` heuristic so existing
 * two-argument callers keep their exact behaviour; pass `hasKnowledgeMetadata`
 * to also filter correctly once the last document has been removed.
 */
export function isSupersededKey(
  key: string,
  live: Set<string>,
  metadataPresent = live.size > 0,
): boolean {
  if (!key?.startsWith('doc:')) return false;
  if (!metadataPresent) return false;
  return !live.has(key.split(':')[1] ?? '');
}

// ── List / lookup ──────────────────────────────────────────────────

export function listDocuments(rootDir = getProjectRoot(), scope?: string): DocumentMeta[] {
  const all = readMetadata(rootDir);
  return scope ? all.filter((m) => m.scope === scope) : all;
}

/**
 * Every recorded version of one document, oldest first (RCL-06).
 *
 * `target` is either an indexed file path or a capture's `canonicalUrl`. Read
 * from the append-only log rather than the last-wins view, which is how a
 * replaced version stays addressable. A document no longer indexed has none.
 *
 * History is bounded: compacting the log keeps each document's newest version
 * records only. The `supersedes` pointer on each record is the durable part.
 */
export function listDocumentVersions(
  rootDir = getProjectRoot(),
  target?: string,
  scope?: string,
): DocumentMeta[] {
  const resolved = target ? path.resolve(target) : undefined;
  return indexedRecords(rootDir)
    .filter((m) => !scope || m.scope === scope)
    .filter(
      (m) =>
        !target || m.filePath === resolved || m.filePath === target || m.canonicalUrl === target,
    )
    .sort((a, b) => (a.version ?? 0) - (b.version ?? 0) || a.indexedAt.localeCompare(b.indexedAt));
}

/**
 * The indexed record for whatever a caller wrote down: a file path, a
 * capture's `canonicalUrl` (fragment ignored), or the `<scope>:<path>` docId.
 *
 * Live records win. A superseded version of an indexed document is only reached
 * through the append-only log, and only when nothing live matches — otherwise
 * citing a re-captured page would resolve against the version it replaced.
 */
export function findDocumentRecord(
  rootDir = getProjectRoot(),
  target = '',
  scope?: string,
): DocumentMeta | undefined {
  const raw = target.trim();
  if (!raw) return undefined;
  // `<scope>:<path>` — but not `https://…`, whose colon is a URL scheme.
  const scoped = /^([a-z][a-z0-9_-]*):(?!\/\/)(.+)$/i.exec(raw);
  const candidates = scoped ? [raw, scoped[2]] : [raw];
  const hash = raw.indexOf('#');
  if (hash > 0) candidates.push(raw.slice(0, hash));
  const resolvedPaths = new Set(candidates.map((c) => path.resolve(c)));
  const wanted = new Set(candidates);
  const scopeFilter = scope ?? (scoped ? scoped[1] : undefined);

  const matches = (m: DocumentMeta): boolean => {
    if (scopeFilter && m.scope !== scopeFilter && !wanted.has(m.filePath)) return false;
    if (wanted.has(m.filePath) || resolvedPaths.has(path.resolve(m.filePath))) return true;
    return !!m.canonicalUrl && wanted.has(m.canonicalUrl);
  };

  const live = readMetadata(rootDir).filter(matches);
  if (live.length) {
    return live.sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
  }
  const historical = indexedRecords(rootDir).filter(matches);
  return historical.sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
}

/**
 * Forget one document: drop its index record, then delete the chunks and
 * highlight notes of every version of it that no other document needs. `purge`
 * also rewrites the store's files so nothing of them is left behind.
 *
 * The record goes first, so a failed deletion still hides the document; the
 * failure is reported, and `doc gc` removes the chunks later.
 */
export async function removeDocument(
  filePath: string,
  scope = 'shared',
  rootDir = getProjectRoot(),
  options: { purge?: boolean } = {},
): Promise<RemovalReport> {
  const resolved = path.resolve(filePath);
  const log = readMetadataLog(rootDir).filter((m) => m.chunkCount >= 0);
  const removed = new Set(
    log.filter((m) => m.filePath === resolved && m.scope === scope).map(identity),
  );
  const history = log.filter((m) => removed.has(identity(m)));
  const hashes = new Set(history.map((m) => m.contentHash));
  const paths = new Set([resolved, ...history.map((m) => m.filePath)]);
  removeMetadataEntry(rootDir, resolved, scope);
  const report: RemovalReport = { deletedRows: 0, purged: false };
  try {
    report.deletedRows = await forgetVersions(rootDir, scope, hashes, paths);
    const purge = options.purge === true;
    await (await getBridge())?.bridgeDiscardDeleted({ erase: purge, dbPath: storeDbPath(scope) });
    report.purged = purge;
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
  }
  return report;
}

/** Content hashes of every stored version of the documents indexed in `scope`
 *  (or in all scopes), optionally narrowed by `predicate`: what
 *  `includeSuperseded` may return. */
export function indexedVersionHashes(
  rootDir: string,
  scope?: string,
  predicate?: (meta: DocumentMeta) => boolean,
): Set<string> {
  return new Set(
    indexedRecords(rootDir)
      .filter((m) => m.contentHash && (!scope || m.scope === scope) && (!predicate || predicate(m)))
      .map((m) => m.contentHash),
  );
}

// ── Filesystem reconciliation (item 4b-i) ──────────────────────────

/**
 * True for macOS AppleDouble sidecars (`._name`).
 *
 * Matches on the BASENAME PREFIX only. A legitimate document may contain `._`
 * elsewhere in its name (`v1._2-release.md`), or live under a dot-directory
 * that is deliberately indexed (`.monodesign/` critique snapshots), and
 * neither may be rejected.
 */
export function isResourceFork(filePath: string): boolean {
  return path.basename(filePath).startsWith('._');
}

/** True only when nothing is at `filePath`: a permission or I/O error is not a
 *  deletion. */
function isGone(filePath: string): boolean {
  try {
    fs.statSync(filePath);
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/** Tombstone `records`, writing them to `<label>-<time>.jsonl` in the archive
 *  first, inside the operation so no caller can bypass it by forgetting — the
 *  same precondition rule the delete path uses. Returns the archive's path. */
export function forgetRecords(rootDir: string, records: DocumentMeta[], label: string): string {
  const dir = path.join(monomindDir(rootDir), 'knowledge', 'archive');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archivePath = path.join(dir, `${label}-${stamp}.jsonl`);
  const lines = records.map((m) => `${JSON.stringify(m)}\n`).join('');
  fs.appendFileSync(archivePath, lines, 'utf-8');
  for (const m of records) removeMetadataEntry(rootDir, m.filePath, m.scope);
  return archivePath;
}

/**
 * Reconcile the document index against the filesystem: find index entries whose
 * source file no longer exists, or that an ignore rule now leaves out
 * (document-exclusion.ts), and, only when explicitly asked, tombstone them.
 * `under` limits it to the files inside one directory, which `named` then counts
 * as named by the user; `within` limits it further.
 *
 * WHY — removing a document was a deliberate act only, and nothing had ever
 * compared the index against the disk, so a deleted file stayed searchable
 * forever. Measured 2026-07-28: 109 of 257 live entries (42.4%) had no file
 * behind them, including `docs/concepts/memory.md`. The Second Brain was
 * answering questions from documents the user had deleted.
 *
 * WHY IT IS THIS CAUTIOUS — "drop the index entry when the file is missing" is
 * a rule with a known catastrophic reading. A missing file is also an unmounted
 * volume, a checked-out branch, a partial clone, or a permissions failure. Two
 * guards were tried against real data and REJECTED; they are recorded here so
 * they are not re-proposed:
 *
 *   - "abort if >50% of entries are missing" — the real, legitimate missing
 *     fraction was 42.4%, so the threshold never fires in the one case we have.
 *     Any threshold that would have blocked this reconcile is fitted to nothing.
 *   - "only reconcile when the parent directory still exists" — 26 of the 109
 *     missing files had no parent directory, because `docs/concepts`,
 *     `docs/adrs` and `docs/commands` were legitimately deleted wholesale. A
 *     deleted directory and an unmounted volume are indistinguishable there.
 *
 * What does discriminate is the ROOT. An intact, readable root carrying a
 * metadata log means the tree is genuinely present, so a missing file is
 * genuinely gone. A missing root means nothing beneath it is knowable and
 * nothing may be removed — hence throw rather than reconcile.
 *
 * Removal tombstones metadata; it does not delete store rows. Chunks fall out
 * of search through the existing superseded filter and stay on disk until
 * `doc gc --apply`, so until then the operation is reversible from the archive.
 */
export async function reconcileIndex(
  rootDir = getProjectRoot(),
  opts?: {
    scope?: string;
    apply?: boolean;
    under?: string;
    named?: string[];
    within?: (filePath: string) => boolean;
  },
): Promise<ReconcileReport> {
  const apply = opts?.apply === true;

  // Root guard — the unmounted-volume case. Every file below a missing root
  // looks deleted, so this must abort rather than reconcile.
  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new Error(
      `reconcileIndex: project root does not exist: ${rootDir} — refusing to reconcile ` +
        `(an unmounted volume makes every indexed file look deleted)`,
    );
  }
  if (!hasKnowledgeMetadata(rootDir)) {
    throw new Error(
      `reconcileIndex: no knowledge metadata log under ${rootDir} — refusing to reconcile ` +
        `("no metadata" must not read as "everything is stale")`,
    );
  }

  const inScope = (m: DocumentMeta) => !opts?.scope || m.scope === opts.scope;
  const isUnder = (m: DocumentMeta) =>
    !opts?.under || m.filePath.startsWith(path.join(path.resolve(opts.under), path.sep));
  const records = readMetadata(rootDir).filter(
    (m) => inScope(m) && isUnder(m) && (opts?.within?.(m.filePath) ?? true),
  );
  const missing = records.filter((m) => isGone(m.filePath));
  const present = records.filter((m) => !missing.includes(m));
  const under = path.resolve(opts?.under ?? rootDir);
  const excluded = excludedRecords(rootDir, present, under, opts?.named);
  const unreadable = unreadableDocuments(rootDir).filter((u) =>
    present.some((m) => m.filePath === u.filePath && m.scope === u.scope),
  );
  const report: ReconcileReport = {
    missing,
    excluded,
    unreadable,
    scanned: records.length,
    applied: apply,
    removed: 0,
  };
  if (!apply) return report;

  return {
    ...report,
    removed: missing.length + excluded.length,
    ...(missing.length ? { archivePath: forgetRecords(rootDir, missing, 'reconcile') } : {}),
    ...(excluded.length
      ? { excludedArchivePath: forgetRecords(rootDir, excluded, 'excluded') }
      : {}),
  };
}
