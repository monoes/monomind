/**
 * Memory Bridge — store maintenance: listing and deleting key families, and
 * reclaiming what nothing can reach. Used by document ingest and `doc gc`
 * (#896). Re-exported by memory-bridge.ts.
 */

import type { KeyGroup, OrphanRows } from '@monoes/memory';
import { flushBackend, getBackend } from './memory-bridge-backend.js';
import { logBridgeError } from './memory-bridge-core.js';

async function requireBackend(dbPath?: string): Promise<any> {
  const backend = await getBackend(dbPath);
  if (!backend) throw new Error('memory store unavailable');
  return backend;
}

/** The `<prefix><group>:…` key families of one namespace. Throws when the store
 *  is unavailable, so an empty answer always means an empty namespace. */
export async function bridgeListKeyGroups(options: {
  namespace: string;
  prefix: string;
  dbPath?: string;
}): Promise<KeyGroup[]> {
  const backend = await requireBackend(options.dbPath);
  return backend.listKeyGroups(options.namespace, options.prefix);
}

/** Delete one key family. Returns the rows removed. */
export async function bridgeDeleteByKeyPrefix(options: {
  namespace: string;
  prefix: string;
  dbPath?: string;
}): Promise<number> {
  const backend = await requireBackend(options.dbPath);
  const deleted = await backend.deleteByKeyPrefix(options.namespace, options.prefix);
  if (deleted > 0) await flushBackend(backend);
  return deleted;
}

export interface StoreCompaction {
  orphans: OrphanRows;
  /** Size of an ANN cache search does not use. */
  annCacheBytes: number;
  /** Why the file could not be shrunk, when it could not. */
  reclaimError?: string;
}

/** Orphan rows, the unused ANN cache and free pages. A dry run (`apply: false`)
 *  only measures. */
export async function bridgeCompactStore(options: {
  apply: boolean;
  dbPath?: string;
}): Promise<StoreCompaction> {
  const backend = await requireBackend(options.dbPath);
  const result: StoreCompaction = {
    orphans: await backend.purgeOrphans(options.apply),
    annCacheBytes: await backend.removeUnusedAnnCache(options.apply),
  };
  if (options.apply) {
    try {
      await backend.reclaimSpace();
    } catch (e) {
      logBridgeError('bridgeCompactStore.reclaimSpace', e);
      result.reclaimError = e instanceof Error ? e.message : String(e);
    }
  }
  return result;
}
