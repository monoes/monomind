/**
 * Storage maintenance for SqlBackend: prefix deletes, key-group listing, orphan
 * rows, the unused ANN cache and space reclamation (#896).
 *
 * Mixed into SqlBackend through thin wrappers, like the other sql-backend-*
 * modules.
 *
 * @module v1/memory/sql-backend-maintenance
 */

import { existsSync, rmSync, statSync } from 'node:fs';
import type { SqlBackend } from './sql-backend.js';
import type { KeyGroup, OrphanRows } from './types.js';

/** Above every key that can follow a prefix, so the range uses the index. */
const KEY_RANGE_END = String.fromCodePoint(0x10ffff);

/** `[prefix, end, prefix, prefix]` for `KEY_PREFIX_SQL`. */
const prefixParams = (prefix: string) => [prefix, prefix + KEY_RANGE_END, prefix, prefix];
/** A literal prefix match: no LIKE, so `%`, `_` and `\` mean themselves. */
const KEY_PREFIX_SQL = 'key >= ? AND key < ? AND substr(key, 1, length(?)) = ?';

const ORPHAN_WHERE = 'entry_id NOT IN (SELECT id FROM memory_entries)';

export const sqlBackendMaintenanceMethods = {
  async deleteByKeyPrefix(this: SqlBackend, namespace: string, prefix: string): Promise<number> {
    this.ensureInitialized();
    if (!prefix.trim()) {
      throw new Error('deleteByKeyPrefix: refusing an empty prefix');
    }
    const d = this.driver!;
    const where = `namespace = ? AND ${KEY_PREFIX_SQL}`;
    const params = [namespace, ...prefixParams(prefix)];
    const count = d.transaction(() => {
      for (const table of ['memory_entry_tags', 'memory_embeddings']) {
        d.run(
          `DELETE FROM ${table} WHERE entry_id IN (SELECT id FROM memory_entries WHERE ${where})`,
          params,
        );
      }
      return d.run(`DELETE FROM memory_entries WHERE ${where}`, params);
    });
    if (count > 0) this.emit('bulk:deleted', { count });
    return count;
  },

  /** One row per `<prefix><group>:…` key family, without loading any content. */
  async listKeyGroups(this: SqlBackend, namespace: string, prefix: string): Promise<KeyGroup[]> {
    this.ensureInitialized();
    const d = this.driver!;
    const rest = 'substr(e.key, length(?) + 1)';
    const group = `substr(${rest}, 1, instr(${rest} || ':', ':') - 1)`;
    // `group` binds the prefix twice.
    const params = [prefix, prefix, namespace, ...prefixParams(prefix)];
    const where = `e.namespace = ? AND ${KEY_PREFIX_SQL.replace(/\bkey\b/g, 'e.key')}`;

    const groups = new Map<string, KeyGroup>();
    for (const row of d.all(
      `SELECT ${group} AS g, COUNT(*) AS n, MAX(e.updated_at) AS newest
         FROM memory_entries e WHERE ${where} GROUP BY g`,
      params,
    )) {
      groups.set(String(row.g), {
        group: String(row.g),
        rows: Number(row.n),
        newestUpdatedAt: Number(row.newest),
        sources: [],
      });
    }
    for (const row of d.all(
      `SELECT DISTINCT ${group} AS g, t.tag AS tag
         FROM memory_entries e JOIN memory_entry_tags t ON t.entry_id = e.id
        WHERE ${where} AND t.tag GLOB 'src:*'`,
      params,
    )) {
      groups.get(String(row.g))?.sources.push(String(row.tag).slice(4));
    }
    return [...groups.values()];
  },

  /** Rows whose entry no longer exists. Counts always; deletes when `apply`. */
  async purgeOrphans(this: SqlBackend, apply: boolean): Promise<OrphanRows> {
    this.ensureInitialized();
    const d = this.driver!;
    return d.transaction(() => {
      const purge = (table: string): number => {
        const n = Number(d.get(`SELECT COUNT(*) AS c FROM ${table} WHERE ${ORPHAN_WHERE}`)?.c ?? 0);
        if (apply && n > 0) d.run(`DELETE FROM ${table} WHERE ${ORPHAN_WHERE}`);
        return n;
      };
      return {
        fts: this._fts5Available ? purge('memory_entries_fts') : 0,
        embeddings: purge('memory_embeddings'),
        tags: purge('memory_entry_tags'),
      };
    });
  },

  /**
   * Bytes held by the on-disk ANN cache when search does not use it (fewer
   * embedded entries than the threshold); removes it when `apply`. 0 when there
   * is no cache or it is in use.
   */
  async removeUnusedAnnCache(this: SqlBackend, apply: boolean): Promise<number> {
    this.ensureInitialized();
    const cache = this.annCachePath();
    if (!cache || !existsSync(cache)) return 0;
    const threshold = (this.constructor as typeof SqlBackend).ANN_THRESHOLD;
    if (this.countEmbeddedActiveEntries().count >= threshold) return 0;
    const bytes = statSync(cache).size;
    if (apply) rmSync(cache, { force: true });
    return bytes;
  },

  /** Return deleted rows' pages to the filesystem. Throws when another
   *  connection keeps the database busy. */
  async reclaimSpace(this: SqlBackend): Promise<void> {
    this.ensureInitialized();
    const d = this.driver!;
    d.exec('VACUUM');
    d.pragma('wal_checkpoint(TRUNCATE)');
    await d.persist();
  },
};
