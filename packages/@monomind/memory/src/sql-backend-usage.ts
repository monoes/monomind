/**
 * Usage records for SqlBackend (#909): how often each entry was returned to a
 * caller, and per-surface search counters. Counters only — no query text.
 *
 * Mixed into SqlBackend.prototype at the bottom of sql-backend.ts.
 *
 * @module v1/memory/sql-backend-usage
 */

import type { SqlBackend } from './sql-backend.js';

export interface SearchCounter {
  /** Which search this was, e.g. `knowledge_search`. */
  surface: string;
  /** What actually ran, e.g. `semantic` or `keyword-fallback`. */
  method: string;
  searches: number;
  /** Searches among them that returned nothing. */
  zeroHits: number;
}

export interface SearchUsage {
  counters: SearchCounter[];
  /** Entries returned at least once. */
  accessedEntries: number;
}

const CREATE_COUNTERS = `CREATE TABLE IF NOT EXISTS search_counters (
  surface TEXT NOT NULL,
  method TEXT NOT NULL,
  searches INTEGER NOT NULL DEFAULT 0,
  zero_hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (surface, method)
)`;

export const sqlBackendUsageMethods = {
  /** Count one access of each id. Not a revision: `updated_at` and `version`
   *  stay, so no compare-and-swap writer or ANN cache sees a change.
   *  @returns how many of the ids name an entry. */
  recordAccess(this: SqlBackend, ids: readonly string[], at = Date.now()): number {
    this.ensureInitialized();
    const d = this.driver!;
    return d.transaction(() => {
      let counted = 0;
      for (const id of new Set(ids)) {
        counted += d.run(
          `UPDATE memory_entries SET access_count = access_count + 1, last_accessed_at = ?
            WHERE id = ?`,
          [at, id],
        );
      }
      return counted;
    });
  },

  recordSearch(this: SqlBackend, surface: string, method: string, zeroHit: boolean): void {
    this.ensureInitialized();
    const d = this.driver!;
    d.exec(CREATE_COUNTERS);
    d.run(
      `INSERT INTO search_counters (surface, method, searches, zero_hits) VALUES (?, ?, 1, ?)
       ON CONFLICT (surface, method)
       DO UPDATE SET searches = searches + 1, zero_hits = zero_hits + excluded.zero_hits`,
      [surface, method, zeroHit ? 1 : 0],
    );
  },

  /** Read-only: a store nobody searched has no counter table. */
  searchUsage(this: SqlBackend): SearchUsage {
    this.ensureInitialized();
    const d = this.driver!;
    const exists = d.get("SELECT 1 FROM sqlite_master WHERE name = 'search_counters'");
    const rows = exists
      ? d.all('SELECT * FROM search_counters ORDER BY surface, method')
      : ([] as Record<string, unknown>[]);
    const accessed = d.get('SELECT COUNT(*) AS n FROM memory_entries WHERE access_count > 0');
    return {
      counters: rows.map((r) => ({
        surface: String(r.surface),
        method: String(r.method),
        searches: Number(r.searches),
        zeroHits: Number(r.zero_hits),
      })),
      accessedEntries: Number(accessed?.n ?? 0),
    };
  },
};
