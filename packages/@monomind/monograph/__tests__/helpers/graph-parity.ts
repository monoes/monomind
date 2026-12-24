/**
 * Everything a reader of the graph can observe, in a form two builds of the
 * same files can be compared in.
 *
 * Ignored, and nothing else: `nodes.community_id` and the `communities` table
 * (community numbering depends on insertion order), SQLite rowids (the FTS
 * postings are resolved to node ids), `index_meta` (timestamps, stamps), and
 * the digits of a number past the sixth decimal (`churnScore` weighs commits by
 * their age at the moment of the build).
 * Query results are compared in order. The lists inside an impact result are
 * compared as sets: their order follows edge rows.
 */
import { monographImpact } from '../../src/mcp-tools/impact.js';
import { searchGraph } from '../../src/search/hybrid-query.js';
import { closeDb, type MonographDb, openDb } from '../../src/storage/db.js';

export type Snapshot = Record<string, string[]>;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => k !== 'communityId' && k !== 'community_id')
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return typeof value === 'number' ? Number(value.toFixed(6)) : value;
}

function rows(db: MonographDb, sql: string): Array<Record<string, unknown>> {
  return db.prepare(sql).all() as Array<Record<string, unknown>>;
}

function tableRows(db: MonographDb, table: string): string[] {
  return rows(db, `SELECT * FROM ${table}`)
    .map((row) => {
      if (typeof row.properties === 'string') row.properties = JSON.parse(row.properties);
      return JSON.stringify(canonical(row));
    })
    .sort();
}

/** The postings of an FTS5 table, each with the node it belongs to. */
function postings(db: MonographDb, table: string, nodeIdOf: string): string[] {
  db.exec(`CREATE VIRTUAL TABLE temp.vocab_${table} USING fts5vocab(main, '${table}', 'instance')`);
  return rows(
    db,
    `SELECT o.id AS node, v.col, v.term, COUNT(*) AS n FROM temp.vocab_${table} v
     LEFT JOIN (${nodeIdOf}) o ON o.r = v.doc GROUP BY o.id, v.col, v.term`,
  )
    .map((r) => `${r.node}|${r.col}|${r.term}|${r.n}`)
    .sort();
}

export async function snapshot(dbPath: string, sample = 60): Promise<Snapshot> {
  const db = openDb(dbPath);
  try {
    const symbols = rows(
      db,
      `SELECT id, name FROM nodes WHERE label IN ('Function','Class','Method','Interface','File')
       ORDER BY id`,
    ) as Array<{ id: string; name: string }>;
    const every = Math.max(1, Math.floor(symbols.length / sample));
    const picked = symbols.filter((_, i) => i % every === 0);

    const queries: string[] = [];
    const terms = ['build the graph', 'import resolution', ...picked.map((s) => s.name)];
    for (const q of terms) {
      // In result order: ties are broken by node id, not by when a row was written.
      for (const mode of ['bm25', 'hybrid'] as const) {
        const hits = searchGraph(db, q, { limit: 20, mode }).map(
          (h) => `${h.relevance.toFixed(6)} ${h.id} ${h.matchStrategy}`,
        );
        queries.push(`${mode} ${q}: ${hits.join(', ')}`);
      }
    }

    const impact: string[] = [];
    for (const { id } of picked) {
      const result = await monographImpact(db, id);
      const sorted = JSON.stringify(canonical(result), (_k, v) =>
        Array.isArray(v) ? [...v].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : v,
      );
      impact.push(`${id}: ${sorted}`);
    }

    return {
      nodes: tableRows(db, 'nodes'),
      edges: tableRows(db, 'edges'),
      nameFts: postings(db, 'nodes_fts', 'SELECT rowid AS r, id FROM nodes'),
      summaryFts: postings(
        db,
        'node_summaries_fts',
        'SELECT rowid AS r, node_id AS id FROM node_summaries_fts',
      ),
      bodyFts: postings(db, 'node_bodies_fts', 'SELECT rowid AS r, node_id AS id FROM node_bodies'),
      queries,
      impact,
    };
  } finally {
    closeDb(db);
  }
}

/** Per category, the first rows only one side has; empty when the two agree. */
export function diffSnapshots(incremental: Snapshot, full: Snapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(full)) {
    const a = new Set(incremental[key]);
    const b = new Set(full[key]);
    const extra = [...a].filter((x) => !b.has(x));
    const missing = [...b].filter((x) => !a.has(x));
    if (extra.length || missing.length || incremental[key].length !== full[key].length) {
      out[key] = {
        extra: extra.length,
        missing: missing.length,
        incrementalRows: incremental[key].length,
        fullRows: full[key].length,
        onlyIncremental: extra.slice(0, 3).map((x) => x.slice(0, 400)),
        onlyFull: missing.slice(0, 3).map((x) => x.slice(0, 400)),
      };
    }
  }
  return out;
}
