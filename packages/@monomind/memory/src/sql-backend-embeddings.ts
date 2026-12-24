/**
 * Vector storage for SqlBackend: writing a vector with the model that produced
 * it, coverage counts, and the rows still waiting for one (#897).
 *
 * The `model` and `dimensions` columns are added by the first vector write, not
 * by a numbered migration: opening a store changes nothing, and releases that
 * predate the columns keep opening it (their inserts leave them NULL, which
 * means "unknown model").
 *
 * @module v1/memory/sql-backend-embeddings
 */

import { liveDocHashesParam, liveDocSql } from './doc-version-filter.js';
import { keyPrefixParams, keyPrefixSql } from './key-prefix.js';
import type { SqlBackend } from './sql-backend.js';
import type { SqlDriver, SqlParam } from './sql-driver.js';
import type { EmbeddingCoverage, UnembeddedEntry, UnembeddedQuery } from './types.js';

/** Live entries of one namespace that have text to embed. */
function candidates(namespace: string, liveDocHashes?: readonly string[], keyPrefix?: string) {
  const params: SqlParam[] = [namespace, Date.now()];
  let where = `e.namespace = ? AND e.content <> ''
    AND (e.expires_at IS NULL OR e.expires_at = 0 OR e.expires_at > ?)`;
  if (liveDocHashes) {
    where += ` AND ${liveDocSql('e.key')}`;
    params.push(liveDocHashesParam(liveDocHashes));
  }
  if (keyPrefix) {
    where += ` AND ${keyPrefixSql('e.key')}`;
    params.push(...keyPrefixParams(keyPrefix));
  }
  return { where, params };
}

const JOIN = 'FROM memory_entries e LEFT JOIN memory_embeddings emb ON emb.entry_id = e.id';
const HAS_VECTOR = 'length(emb.embedding) > 0';
/** Vectors of two models cannot be compared. One of unknown model is kept. */
const OTHER_MODEL = `(${HAS_VECTOR} AND emb.model IS NOT NULL AND emb.model <> ?)`;

const embeddingColumns = (driver: SqlDriver): Set<string> =>
  new Set(driver.all('PRAGMA table_info(memory_embeddings)').map((c) => String(c.name)));

/** SQL for "its vector came from another model"; a store without the column
 *  cannot tell, and reading must not add it. */
function otherModel(driver: SqlDriver, model?: string): { sql: string; params: SqlParam[] } {
  return model && embeddingColumns(driver).has('model')
    ? { sql: OTHER_MODEL, params: [model] }
    : { sql: '0', params: [] };
}

export const sqlBackendEmbeddingMethods = {
  /** Must run outside a transaction: a rollback would take the columns with it. */
  ensureEmbeddingInfoColumns(this: SqlBackend): void {
    if (this._embeddingInfoColumns) return;
    const d = this.driver!;
    const existing = embeddingColumns(d);
    for (const [name, type] of [
      ['model', 'TEXT'],
      ['dimensions', 'INTEGER'],
    ]) {
      if (existing.has(name)) continue;
      try {
        d.exec(`ALTER TABLE memory_embeddings ADD COLUMN ${name} ${type}`);
      } catch (error) {
        // Another process added it first.
        if (!/duplicate column/i.test(String(error))) throw error;
      }
    }
    this._embeddingInfoColumns = true;
  },

  /** Insert or replace one entry's vector. Callers ensure the columns first. */
  writeEmbedding(this: SqlBackend, id: string, vector: Float32Array, model?: string): void {
    // Slice by byteOffset/byteLength: for copies under Node's 4KB pooling
    // threshold, `.buffer` refers to the entire shared pool, so writing it
    // whole silently stores unrelated memory.
    const bytes = Buffer.from(vector.buffer as ArrayBuffer, vector.byteOffset, vector.byteLength);
    this.driver!.run(
      `INSERT OR REPLACE INTO memory_embeddings (entry_id, embedding, model, dimensions)
       VALUES (?, ?, ?, ?)`,
      [id, bytes, model ?? null, vector.length],
    );
  },

  async embeddingCoverage(
    this: SqlBackend,
    namespace: string,
    liveDocHashes?: readonly string[],
    model?: string,
  ): Promise<EmbeddingCoverage> {
    this.ensureInitialized();
    const { where, params } = candidates(namespace, liveDocHashes);
    const other = otherModel(this.driver!, model);
    const row = this.driver!.get(
      `SELECT COUNT(*) AS total, COALESCE(SUM(${HAS_VECTOR}), 0) AS vectors,
              COALESCE(SUM(${other.sql}), 0) AS other ${JOIN}
        WHERE ${where}`,
      [...other.params, ...params],
    );
    const stale = Number(row?.other ?? 0);
    return {
      total: Number(row?.total ?? 0),
      embedded: Number(row?.vectors ?? 0) - stale,
      otherModel: stale,
    };
  },

  /** Entries with no vector (of `model`), ordered by id; pass the last id back as `afterId`. */
  async listUnembedded(this: SqlBackend, query: UnembeddedQuery): Promise<UnembeddedEntry[]> {
    this.ensureInitialized();
    const { where, params } = candidates(query.namespace, query.liveDocHashes, query.keyPrefix);
    const other = otherModel(this.driver!, query.model);
    return this.driver!.all(
      `SELECT e.id, e.key, e.content, e.updated_at ${JOIN}
        WHERE ${where} AND (NOT COALESCE(${HAS_VECTOR}, 0) OR ${other.sql}) AND e.id > ?
        ORDER BY e.id LIMIT ?`,
      [...params, ...other.params, query.afterId ?? '', query.limit],
    ).map((r) => ({
      id: String(r.id),
      key: String(r.key),
      content: String(r.content),
      updatedAt: Number(r.updated_at),
    }));
  },

  /**
   * Give an existing entry a vector without touching the entry. False when the
   * entry is gone or has changed since `updatedAt`, so a vector never lands on
   * text it was not computed from.
   */
  async setEmbedding(
    this: SqlBackend,
    id: string,
    vector: Float32Array,
    model: string,
    updatedAt: number,
  ): Promise<boolean> {
    this.ensureInitialized();
    this.ensureEmbeddingInfoColumns();
    return this.driver!.transaction(() => {
      const row = this.driver!.get(
        'SELECT 1 AS found FROM memory_entries WHERE id = ? AND updated_at = ?',
        [id, updatedAt],
      );
      if (!row) return false;
      this.writeEmbedding(id, vector, model);
      return true;
    });
  },
};
