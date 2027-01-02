import { existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { assertNodeFloorForSqlite } from '../node-version.js';
import { MonographError } from '../types.js';
import {
  CREATE_AGENT_INTERACTIONS,
  CREATE_AGENT_INTERACTIONS_IDX,
  CREATE_AGENT_INTERACTIONS_ORG_IDX,
  CREATE_AGENT_INTERACTIONS_TS_IDX,
  CREATE_AGENT_INTERACTIONS_TYPE_IDX,
  CREATE_COMMUNITIES,
  CREATE_EDGES,
  CREATE_FILE_LABEL_INDEX,
  CREATE_INDEX_META,
  CREATE_INDEXES,
  CREATE_NODE_BODIES,
  CREATE_NODE_BODIES_FTS,
  CREATE_NODE_EMBEDDINGS,
  CREATE_NODE_SUMMARIES_FTS,
  CREATE_NODES,
  CREATE_NODES_FTS,
  CREATE_WIKI_PAGES,
  FTS_SYNC_TRIGGERS,
} from './schema.js';

export type MonographDb = Database.Database;

export interface OpenDbOptions {
  /**
   * When true, throw a clear error instead of silently creating a fresh,
   * empty-but-migrated database if `dbPath` doesn't exist yet. Defaults to
   * false to preserve legacy build-time behavior (the `monograph build`
   * codepath legitimately creates new DBs). Read-only analysis tools should
   * pass `true` so pointing them at a repo whose real index lives elsewhere
   * (e.g. running from a subdirectory) fails loudly instead of reporting
   * fake-successful-looking empty results.
   */
  fileMustExist?: boolean;
}

export function openDb(dbPath: string, options: OpenDbOptions = {}): MonographDb {
  assertNodeFloorForSqlite();
  if (options.fileMustExist && !existsSync(dbPath)) {
    throw new MonographError(
      `Monograph database does not exist at ${dbPath}. Run monograph build first.`,
    );
  }
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    // Concurrent pipeline phases + long-lived MCP connections share this DB —
    // without a busy timeout, writers fail immediately with "database is locked".
    db.pragma('busy_timeout = 10000');
    db.pragma('synchronous = NORMAL');
    // node-store uses INSERT OR REPLACE; without recursive_triggers the implicit
    // DELETE never fires the nodes_fts delete trigger, leaving ghost FTS rows that
    // corrupt queries ("missing row N from content table") and bloat the index.
    db.pragma('recursive_triggers = ON');
    applyMigrations(db);
    return db;
  } catch (err) {
    throw new MonographError(`Failed to open database at ${dbPath}`, err);
  }
}

export function closeDb(db: MonographDb): void {
  db.close();
}

function applyMigrations(db: MonographDb): void {
  db.exec(CREATE_NODES);
  db.exec(CREATE_EDGES);
  db.exec(CREATE_COMMUNITIES);
  db.exec(CREATE_INDEX_META);
  db.exec(CREATE_NODES_FTS);
  db.exec(CREATE_NODE_SUMMARIES_FTS);
  db.exec(CREATE_NODE_EMBEDDINGS);
  for (const idx of CREATE_INDEXES) db.exec(idx);
  db.exec(FTS_SYNC_TRIGGERS);
  db.exec(CREATE_WIKI_PAGES);
  db.exec(CREATE_AGENT_INTERACTIONS);
  db.exec(CREATE_AGENT_INTERACTIONS_IDX);
  db.exec(CREATE_AGENT_INTERACTIONS_ORG_IDX);
  db.exec(CREATE_AGENT_INTERACTIONS_TYPE_IDX);
  db.exec(CREATE_AGENT_INTERACTIONS_TS_IDX);

  // Schema version table — tracks incremental column additions.
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)`);
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as {
    v: number | null;
  };
  const current = row?.v ?? 0;

  if (current < 1) {
    // v1: added `reason TEXT` to edges
    try {
      db.exec('ALTER TABLE edges ADD COLUMN reason TEXT');
    } catch {
      /* already present */
    }
    db.prepare('INSERT OR REPLACE INTO schema_version VALUES (1)').run();
  }

  // In order, stopping at one that has to wait: a later version recorded first
  // would mark the earlier one as done.
  if (current < 2 && !migrateUnlessBusy(db, 2, toV2)) return;
  if (current < 3 && !migrateUnlessBusy(db, 3, toV3)) return;
  if (current < 4) migrateUnlessBusy(db, 4, toV4);
}

/**
 * v2 (#881): an update trigger that only fires when the indexed text changes,
 * and the (file_path, label) index in place of the file_path one. Both are
 * `IF NOT EXISTS` DDL, which leaves an existing database as it was.
 */
function toV2(db: MonographDb): void {
  db.exec('DROP TRIGGER IF EXISTS nodes_fts_update');
  db.exec(FTS_SYNC_TRIGGERS);
  db.exec(CREATE_FILE_LABEL_INDEX);
  db.exec('DROP INDEX IF EXISTS idx_nodes_file');
}

/** v3 (#886): the index over code bodies, empty until the next build fills it. */
function toV3(db: MonographDb): void {
  db.exec(CREATE_NODE_BODIES);
  db.exec(CREATE_NODE_BODIES_FTS);
}

/**
 * v4 (#881 follow-up): removes what nothing uses. `idx_edges_target` is a prefix of
 * `idx_edges_target_relation`; the `embeddings` table and the `nodes.embedding`
 * column belonged to a vector branch that was removed (the semantic index is
 * `node_embeddings`). The file keeps its size until the freed pages are reused
 * or the database is rebuilt: VACUUM cannot run inside this transaction.
 */
function toV4(db: MonographDb): void {
  db.exec('DROP INDEX IF EXISTS idx_edges_target');
  db.exec('DROP TABLE IF EXISTS embeddings');
  const columns = db.pragma('table_info(nodes)') as { name: string }[];
  if (columns.some((c) => c.name === 'embedding'))
    db.exec('ALTER TABLE nodes DROP COLUMN embedding');
}

/**
 * Applies one schema version in its own write transaction. The database works
 * as it is, so a reader must not stall behind a running build just to migrate
 * it: false then, and a later open does it.
 */
function migrateUnlessBusy(
  db: MonographDb,
  version: number,
  change: (db: MonographDb) => void,
): boolean {
  const migrate = db.transaction(() => {
    change(db);
    db.prepare('INSERT OR REPLACE INTO schema_version VALUES (?)').run(version);
  });
  const timeout = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma('busy_timeout = 1000');
  try {
    migrate.immediate();
    return true;
  } catch (err) {
    if (!(err as { code?: string }).code?.startsWith('SQLITE_BUSY')) throw err;
    return false;
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

/** Write to a .tmp file then rename for atomic replacement. */
export function atomicRebuild(dbPath: string, buildFn: (db: MonographDb) => void): void {
  const tmpPath = `${dbPath}.tmp`;
  const db = openDb(tmpPath);
  try {
    buildFn(db);
    db.close();
    renameSync(tmpPath, dbPath);
    // The old db's WAL-mode sidecar files belong to the file we just replaced —
    // if left behind, the next process to open dbPath pairs the NEW db file with
    // a STALE -wal/-shm whose salt/checkpoint state doesn't match, which can
    // surface as "file is not a database" or subtle corruption.
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = dbPath + suffix;
      if (existsSync(sidecar)) {
        try {
          unlinkSync(sidecar);
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  } catch (err) {
    db.close();
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}
