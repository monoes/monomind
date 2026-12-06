/**
 * A change counter for the rows a search keeps in memory between searches
 * (#899). Triggers bump it on every insert and delete of an entry or a vector,
 * and on every update that changes what a held row records (id, key, text,
 * namespace, expiry, vector), whichever connection or process writes. Recording
 * usage does not bump it, so serving a search does not throw the rows away.
 *
 * Counts and largest rowids are not enough: without AUTOINCREMENT SQLite gives
 * a new row the rowid of a deleted last row, so a delete and an insert can
 * leave every count, rowid and timestamp as it was.
 *
 * Created with IF NOT EXISTS, never dropped and recreated: there is no moment
 * in which another process could write unseen.
 *
 * @module v1/memory/sql-generation
 */

import type { SqlDriver } from './sql-driver.js';

const bump = 'BEGIN UPDATE memory_generation SET n = n + 1 WHERE id = 1; END';

export function createGenerationCounter(driver: SqlDriver): void {
  driver.exec(`
    CREATE TABLE IF NOT EXISTS memory_generation (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      n INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO memory_generation (id, n) VALUES (1, 0);
    CREATE TRIGGER IF NOT EXISTS memory_generation_entries_ai
      AFTER INSERT ON memory_entries ${bump};
    CREATE TRIGGER IF NOT EXISTS memory_generation_entries_ad
      AFTER DELETE ON memory_entries ${bump};
    CREATE TRIGGER IF NOT EXISTS memory_generation_entries_au
      AFTER UPDATE OF id, key, content, namespace, expires_at ON memory_entries ${bump};
    CREATE TRIGGER IF NOT EXISTS memory_generation_embeddings_ai
      AFTER INSERT ON memory_embeddings ${bump};
    CREATE TRIGGER IF NOT EXISTS memory_generation_embeddings_ad
      AFTER DELETE ON memory_embeddings ${bump};
    CREATE TRIGGER IF NOT EXISTS memory_generation_embeddings_au
      AFTER UPDATE ON memory_embeddings ${bump};
  `);
}

/** The counter, or null when the store has none (opened read-only before it
 *  was created): then nothing may be held. */
export function storeGeneration(driver: SqlDriver): number | null {
  try {
    const row = driver.get('SELECT n FROM memory_generation WHERE id = 1');
    return row ? Number(row.n) : null;
  } catch {
    return null;
  }
}

/** For a change no trigger sees: VACUUM renumbers the entries' rowids. */
export function bumpGeneration(driver: SqlDriver): void {
  try {
    driver.run('UPDATE memory_generation SET n = n + 1 WHERE id = 1');
  } catch {
    /* no counter: nothing is held */
  }
}
