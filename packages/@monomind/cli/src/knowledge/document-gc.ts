/**
 * `doc gc` — reclaim what one knowledge store no longer needs (#896):
 * superseded document chunks, rows orphaned by a vanished entry (full-text,
 * vector, tag), and an ANN cache search does not use.
 *
 * It judges chunks against the store's metadata log, so without a readable log
 * it deletes no chunk at all. Three kinds of non-current rows stay: retained
 * versions (see document-versions.ts), rows another knowledge root may own, and
 * rows of a version the log never recorded that were written within the last
 * hour — an ingest may still be about to commit them.
 *
 * @module v1/cli/knowledge/document-gc
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { bridgeGetDbPath } from '../memory/memory-bridge.js';
import { withVersionLock } from './document-lock.js';
import { readMetadataLog } from './document-metadata-log.js';
import { getBridge, getKnowledgeRoot, KNOWLEDGE_NS_PREFIX, storeDbPath } from './document-store.js';
import { heldElsewhere, neededVersions } from './document-versions.js';

/** An unrecorded version younger than this may still be committing. */
const RECENT_MS = 60 * 60 * 1000;

export interface GcReport {
  applied: boolean;
  /** Chunk rows deleted, or on a dry run the rows that would be. */
  supersededRows: number;
  /** Document versions those rows belong to. */
  supersededVersions: number;
  keptRecentRows: number;
  keptForeignRows: number;
  /** Why no chunk row was judged, when none was. */
  documentsSkipped?: string;
  orphans: { fts: number; embeddings: number; tags: number };
  annCacheBytes: number;
  dbBytesBefore: number;
  dbBytesAfter: number;
  /** Why the database file could not be shrunk, when it could not. */
  reclaimError?: string;
}

function databaseBytes(dbPath: string | undefined): number {
  const file = path.join(bridgeGetDbPath(dbPath), 'memory.db');
  return [file, `${file}-wal`].reduce(
    (total, f) => total + (fs.existsSync(f) ? fs.statSync(f).size : 0),
    0,
  );
}

export async function collectGarbage(options: {
  /** Which store: `global`, `profile:<id>`, anything else the project's. */
  scope?: string;
  rootDir?: string;
  apply?: boolean;
}): Promise<GcReport> {
  const scope = options.scope ?? 'shared';
  const apply = options.apply === true;
  const rootDir = getKnowledgeRoot(scope, options.rootDir);
  const dbPath = storeDbPath(scope);
  const bridge = await getBridge();
  const stats = await bridge?.bridgeGetBackendStats(dbPath);
  if (!bridge || !stats) throw new Error('memory store unavailable');

  const report: GcReport = {
    applied: apply,
    supersededRows: 0,
    supersededVersions: 0,
    keptRecentRows: 0,
    keptForeignRows: 0,
    orphans: { fts: 0, embeddings: 0, tags: 0 },
    annCacheBytes: 0,
    dbBytesBefore: databaseBytes(dbPath),
    dbBytesAfter: 0,
  };

  const log = readMetadataLog(rootDir);
  if (log.length === 0) {
    report.documentsSkipped = `no readable metadata log under ${rootDir}`;
  } else {
    const recorded = new Set(log.map((m) => m.contentHash));
    const recent = (hash: string, updatedAt: number) =>
      !recorded.has(hash) && updatedAt > Date.now() - RECENT_MS;
    // A global or profile store holds its own scope; the project store holds
    // every scope that has no store of its own.
    const namespaces = Object.keys(stats.entriesByNamespace).filter((ns) => {
      if (!ns.startsWith(KNOWLEDGE_NS_PREFIX)) return false;
      const owner = ns.slice(KNOWLEDGE_NS_PREFIX.length);
      return dbPath === undefined ? storeDbPath(owner) === undefined : owner === scope;
    });
    const versions = new Set<string>();

    for (const namespace of namespaces) {
      const owner = namespace.slice(KNOWLEDGE_NS_PREFIX.length);
      const needed = neededVersions(rootDir, owner);
      const groups = await bridge.bridgeListKeyGroups({ namespace, prefix: 'doc:', dbPath });
      for (const { group: hash, rows, newestUpdatedAt, sources } of groups) {
        if (needed.has(hash)) continue;
        if (recent(hash, newestUpdatedAt)) {
          report.keptRecentRows += rows;
          continue;
        }
        if (heldElsewhere(rootDir, owner, hash, sources)) {
          report.keptForeignRows += rows;
          continue;
        }
        let removed = rows;
        if (apply) {
          // Judged again under the version's lock: an ingest may have brought
          // this content back since the list was read.
          removed = await withVersionLock(rootDir, hash, async () => {
            if (neededVersions(rootDir, owner).has(hash)) return 0;
            const store = { namespace, prefix: `doc:${hash}:`, dbPath };
            const now = await bridge.bridgeListKeyGroups(store);
            if (now.some((g) => recent(hash, g.newestUpdatedAt))) return 0;
            return bridge.bridgeDeleteByKeyPrefix(store);
          });
        }
        report.supersededRows += removed;
        if (removed > 0) versions.add(hash);
      }
    }
    report.supersededVersions = versions.size;
  }

  Object.assign(report, await bridge.bridgeCompactStore({ apply, dbPath }));
  report.dbBytesAfter = databaseBytes(dbPath);
  return report;
}
