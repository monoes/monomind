/**
 * Which document versions a store still needs, and deleting the others (#896).
 *
 * A version's chunks (`doc:<hash>:<i>` in `knowledge:<scope>`) are needed while
 * a live record of that scope uses the hash, or while it is among the newest
 * `MONOMIND_DOC_KEEP_VERSIONS` versions such a document replaced. Every deletion re-reads that answer while holding the
 * version's lock, which an ingest holds from its first chunk to its commit, so
 * current content cannot be removed underneath a writer.
 *
 * @module v1/cli/knowledge/document-versions
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getProjectRoot } from '../memory/memory-bridge.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { withVersionLock } from './document-lock.js';
import {
  keepVersions,
  METADATA_FILE,
  readMetadata,
  readMetadataLog,
  unreadableMetadataLines,
} from './document-metadata-log.js';
import { getBridge, namespace, storeDbPath } from './document-store.js';
import type { DocumentMeta } from './document-types.js';

/** What makes two records versions of one document: the page for a capture
 *  (the same member of it), else the path. */
export const identity = (m: DocumentMeta): string =>
  m.canonicalUrl
    ? `${m.scope}\0${m.canonicalUrl}\0${path.basename(m.filePath)}`
    : `${m.scope}\0${m.filePath}`;

/** Every content hash the log at `rootDir` still needs in `scope`. */
export function neededVersions(rootDir: string, scope: string): Set<string> {
  const keep = keepVersions();
  const live = readMetadata(rootDir).filter((m) => m.scope === scope);
  const needed = new Set(live.map((m) => m.contentHash).filter(Boolean));
  if (keep > 0) {
    const older = new Map<string, Set<string>>();
    for (const m of live) older.set(identity(m), new Set());
    const current = new Map(live.map((m) => [identity(m), m.contentHash]));
    for (const m of readMetadataLog(rootDir).reverse()) {
      const kept = older.get(identity(m));
      if (!kept || kept.size >= keep || m.chunkCount < 0 || !m.contentHash) continue;
      if (m.contentHash !== current.get(identity(m))) kept.add(m.contentHash);
    }
    for (const kept of older.values()) for (const hash of kept) needed.add(hash);
  }
  // A line that does not parse may still name a version: keep whatever it names.
  for (const line of unreadableMetadataLines(rootDir)) {
    for (const hash of line.match(/[0-9a-f]{64}/g) ?? []) needed.add(hash);
  }
  return needed;
}

const isInside = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * Whether rows ingested from `sources` may belong to a metadata log other than
 * `rootDir`'s. A project store is chosen by the working directory, so an ingest
 * for another root can write into it; such rows are not this log's to delete.
 * The global and profile stores each have exactly one log.
 */
export function heldElsewhere(
  rootDir: string,
  scope: string,
  hash: string,
  sources: string[],
): boolean {
  if (storeDbPath(scope) !== undefined) return false;
  const root = path.resolve(rootDir);
  // The project the working directory selects owns this store.
  const owner = path.resolve(getProjectRoot());
  if (owner !== root && neededVersions(owner, scope).has(hash)) return true;
  if (sources.length === 0) return false;
  const known = new Set(readMetadataLog(root).map((m) => m.filePath));
  let mine = false;
  for (const source of sources) {
    if (known.has(source)) mine = true;
    if (!isInside(root, source)) continue;
    mine = true;
    // A nearer knowledge root around the source may still use this version.
    for (let dir = path.dirname(source); isInside(root, dir); dir = path.dirname(dir)) {
      const log = path.join(monomindDir(dir), 'knowledge', METADATA_FILE);
      if (fs.existsSync(log) && neededVersions(dir, scope).has(hash)) return true;
    }
  }
  return !mine;
}

/**
 * After a commit under `rootDir`: delete the chunks of any of `hashes` nothing
 * needs any more. Returns the rows removed.
 */
export async function pruneVersions(
  rootDir: string,
  scope: string,
  hashes: Iterable<string>,
): Promise<number> {
  const bridge = await getBridge();
  if (!bridge) return 0;
  const dbPath = storeDbPath(scope);
  let removed = 0;
  for (const hash of hashes) {
    removed += await withVersionLock(rootDir, hash, async () => {
      if (neededVersions(rootDir, scope).has(hash)) return 0;
      const store = { namespace: namespace(scope), prefix: `doc:${hash}:`, dbPath };
      const sources = (await bridge.bridgeListKeyGroups(store)).flatMap((g) => g.sources);
      if (heldElsewhere(rootDir, scope, hash, sources)) return 0;
      return bridge.bridgeDeleteByKeyPrefix(store);
    });
  }
  return removed;
}

/**
 * The log's version records of documents that are still indexed. An ordinary
 * file's history starts again after its record is dropped; a captured page's
 * spans the paths it was captured under.
 */
export function indexedRecords(rootDir: string): DocumentMeta[] {
  const indexed = new Set(readMetadata(rootDir).map(identity));
  const log = readMetadataLog(rootDir);
  const key = (m: DocumentMeta) => `${m.filePath}\0${m.scope}`;
  const dropped = new Map<string, number>();
  log.forEach((m, i) => {
    if (m.chunkCount < 0) dropped.set(key(m), i);
  });
  return log.filter(
    (m, i) =>
      m.chunkCount >= 0 &&
      indexed.has(identity(m)) &&
      (!!m.canonicalUrl || i > (dropped.get(key(m)) ?? -1)),
  );
}

/**
 * Delete everything the store holds for a document that has just been removed:
 * the chunks and highlight notes of `hashes` (the versions its log history
 * names) and of any version stored under its `paths`. A version another
 * document still needs stays. Returns the rows removed.
 */
export async function forgetVersions(
  rootDir: string,
  scope: string,
  hashes: Iterable<string>,
  paths: ReadonlySet<string>,
): Promise<number> {
  const bridge = await getBridge();
  if (!bridge) throw new Error('memory bridge unavailable');
  const dbPath = storeDbPath(scope);
  // Rows an older version left behind may be gone from the log's history.
  const stored = await bridge.bridgeListKeyGroups({
    namespace: namespace(scope),
    prefix: 'doc:',
    dbPath,
  });
  const all = new Set(hashes);
  for (const g of stored) if (g.sources.some((s) => paths.has(s))) all.add(g.group);
  let removed = 0;
  for (const hash of all) {
    removed += await withVersionLock(rootDir, hash, async () => {
      if (neededVersions(rootDir, scope).has(hash)) return 0;
      const target = { namespace: namespace(scope), dbPath };
      const chunks = { ...target, prefix: `doc:${hash}:` };
      const sources = (await bridge.bridgeListKeyGroups(chunks)).flatMap((g) => g.sources);
      if (heldElsewhere(rootDir, scope, hash, sources)) return 0;
      return (
        (await bridge.bridgeDeleteByKeyPrefix(chunks)) +
        (await bridge.bridgeDeleteByKeyPrefix({ ...target, prefix: `highlight:${hash}:` }))
      );
    });
  }
  return removed;
}

/** The versions of `meta`'s document that its commit pushed out of retention.
 *  Anything older was pruned by an earlier commit; `doc gc` takes the rest. */
export function outgrownVersions(rootDir: string, meta: DocumentMeta): string[] {
  const keep = keepVersions();
  const replaced = new Set<string>();
  for (const m of readMetadataLog(rootDir).reverse()) {
    if (identity(m) !== identity(meta) || m.chunkCount < 0) continue;
    if (m.contentHash && m.contentHash !== meta.contentHash) replaced.add(m.contentHash);
  }
  const outgrown = [...replaced].slice(keep, keep + 1);
  // The record it replaced may be filed under another identity (a path that has
  // since gained a capture URL).
  if (keep === 0 && meta.supersedes) outgrown.push(meta.supersedes);
  return [...new Set(outgrown)];
}
