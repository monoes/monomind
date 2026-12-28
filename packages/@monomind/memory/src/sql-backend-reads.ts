/**
 * Read-path methods for SqlBackend (get/query/search family).
 *
 * File-size sweep: split out of sql-backend.ts. Mixed into
 * SqlBackend.prototype at the bottom of sql-backend.ts.
 *
 * @module v1/memory/sql-backend-reads
 */

import { liveDocHashesParam, liveDocKeyFilter, liveDocSql } from './doc-version-filter.js';
import type { SqlBackend } from './sql-backend.js';
import { ftsRowids } from './sql-backend-held-fts.js';
import { scoreVectorRows } from './sql-backend-held-rows.js';
import type { SqlParam } from './sql-driver.js';
import type { MemoryEntry, MemoryQuery, SearchOptions, SearchResult } from './types.js';

/** Cap on votes/rows pulled in one go, guarding against unbounded memory use. */
const MAX_QUERY_LIMIT = 10_000;

export const sqlBackendReadMethods = {
  async get(this: SqlBackend, id: string, agentId?: string): Promise<MemoryEntry | null> {
    this.ensureInitialized();
    const startTime = performance.now();
    const row = this.driver?.get(
      'SELECT memory_entries.*, emb.embedding AS _emb FROM memory_entries LEFT JOIN memory_embeddings emb ON emb.entry_id = memory_entries.id WHERE memory_entries.id = ?',
      [id],
    );
    if (!row) return null;

    // Collaborative memory promotion — https://arxiv.org/abs/2505.18279
    const AGENT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
    if (agentId && AGENT_ID_RE.test(agentId)) {
      try {
        this.driver?.run(
          'INSERT OR IGNORE INTO agent_reads (entry_id, agent_id, read_at) VALUES (?, ?, ?)',
          [id, agentId, Date.now()],
        );
        this._readCount++;
        if (this._readCount % 1000 === 0) this.checkAndPromoteEntry(id);
      } catch {
        /* non-critical */
      }
    }

    const entry = this.rowToEntry(row);
    this.emit('entry:retrieved', { id, duration: performance.now() - startTime });
    return entry;
  },

  /**
   * Promote an entry to 'team' once 3+ distinct agents have read it within 24h.
   * https://arxiv.org/abs/2505.18279
   */
  checkAndPromoteEntry(this: SqlBackend, entryId: string): void {
    const d = this.driver;
    if (!d) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    d.run('DELETE FROM agent_reads WHERE read_at <= ?', [cutoff]);
    const row = d.get(
      'SELECT COUNT(DISTINCT agent_id) as cnt FROM agent_reads WHERE entry_id = ? AND read_at > ?',
      [entryId, cutoff],
    );
    if (Number(row?.cnt ?? 0) >= 3) {
      d.run(
        "UPDATE memory_entries SET access_level = 'team' WHERE id = ? AND access_level = 'private'",
        [entryId],
      );
    }
  },

  async getByKey(this: SqlBackend, namespace: string, key: string): Promise<MemoryEntry | null> {
    this.ensureInitialized();
    const startTime = performance.now();
    const row = this.driver?.get(
      'SELECT memory_entries.*, emb.embedding AS _emb FROM memory_entries LEFT JOIN memory_embeddings emb ON emb.entry_id = memory_entries.id WHERE memory_entries.namespace = ? AND memory_entries.key = ?',
      [namespace, key],
    );
    if (!row) return null;
    const entry = this.rowToEntry(row);
    this.emit('entry:retrieved', { namespace, key, duration: performance.now() - startTime });
    return entry;
  },

  async query(this: SqlBackend, query: MemoryQuery): Promise<MemoryEntry[]> {
    this.ensureInitialized();
    const startTime = performance.now();

    // PKG-3: LEFT JOIN memory_embeddings once so rowToEntry can read the
    // embedding column without an N+1 round-trip per result row.
    let sql =
      'SELECT memory_entries.*, emb.embedding AS _emb FROM memory_entries LEFT JOIN memory_embeddings emb ON emb.entry_id = memory_entries.id WHERE 1=1';
    const params: SqlParam[] = [];

    if (query.namespace) {
      sql += ' AND namespace = ?';
      params.push(query.namespace);
    }
    if (query.key) {
      sql += ' AND key = ?';
      params.push(query.key);
    }
    if (query.keyPrefix) {
      sql += ' AND key LIKE ?';
      params.push(`${query.keyPrefix}%`);
    }
    if (query.liveDocHashes) {
      sql += ` AND ${liveDocSql('key', query.strictDocHashes)}`;
      params.push(liveDocHashesParam(query.liveDocHashes));
    }
    if (query.memoryType) {
      sql += ' AND type = ?';
      params.push(query.memoryType);
    }
    if (query.accessLevel) {
      sql += ' AND access_level = ?';
      params.push(query.accessLevel);
    }
    if (query.ownerId) {
      sql += ' AND owner_id = ?';
      params.push(query.ownerId);
    }
    if (query.createdAfter) {
      sql += ' AND created_at >= ?';
      params.push(query.createdAfter);
    }
    if (query.createdBefore) {
      sql += ' AND created_at <= ?';
      params.push(query.createdBefore);
    }
    if (query.updatedAfter) {
      sql += ' AND updated_at >= ?';
      params.push(query.updatedAfter);
    }
    if (query.updatedBefore) {
      sql += ' AND updated_at <= ?';
      params.push(query.updatedBefore);
    }
    // Bi-temporal event-time filters (arXiv:2501.13956 — Zep/Graphiti)
    if (query.eventAfter) {
      sql += ' AND event_at >= ?';
      params.push(query.eventAfter);
    }
    if (query.eventBefore) {
      sql += ' AND event_at <= ?';
      params.push(query.eventBefore);
    }

    if (!query.includeExpired) {
      sql += ' AND (expires_at IS NULL OR expires_at > ?)';
      params.push(Date.now());
    }

    // MemoryQuery.tags is documented as "entries must have all specified tags"
    // (types.ts). Counting distinct matches enforces that; an EXISTS(... IN ...)
    // would be ANY-match, which is exactly the divergence that made the two old
    // backends return different result sets for the same call.
    if (query.tags && query.tags.length > 0) {
      this.validateTags(query.tags);
      const placeholders = query.tags.map(() => '?').join(', ');
      sql += ` AND (
        SELECT COUNT(DISTINCT t.tag) FROM memory_entry_tags t
        WHERE t.entry_id = memory_entries.id AND t.tag IN (${placeholders})
      ) = ?`;
      params.push(...query.tags, query.tags.length);
    }

    const colMap: Record<string, string> = {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      lastAccessedAt: 'last_accessed_at',
      accessCount: 'access_count',
      key: 'key',
    };
    const orderCol =
      query.sortField && query.sortField !== 'score' && colMap[query.sortField]
        ? colMap[query.sortField]
        : 'created_at';
    const orderDir = query.sortDirection === 'asc' ? 'ASC' : 'DESC';
    sql += ` ORDER BY ${orderCol} ${orderDir} LIMIT ?`;

    const effectiveLimit = Math.min(Math.max(1, query.limit ?? MAX_QUERY_LIMIT), MAX_QUERY_LIMIT);
    params.push(effectiveLimit);
    if (query.offset) {
      sql += ' OFFSET ?';
      params.push(query.offset);
    }

    const rows = this.driver?.all(sql, params) ?? [];
    const results = rows.map((r) => this.rowToEntry(r));

    const duration = performance.now() - startTime;
    this.stats.queryCount++;
    this.stats.totalQueryTime += duration;
    this.emit('query:executed', { query, resultCount: results.length, duration });
    return results;
  },

  /**
   * Semantic search. Below MONOMIND_HNSW_THRESHOLD active embedded entries
   * (default 100,000), brute-force cosine over stored embeddings — namespace-,
   * TTL- and version-filtered, from rows held in memory until the store
   * changes — stays cheaper. `options.deadline` bounds it. Above it, getAnnIndex() builds (or loads a persisted) HNSW graph
   * and this searches that instead; results are still namespace/threshold
   * filtered post-search to match the brute-force semantics exactly.
   */
  async search(
    this: SqlBackend,
    embedding: Float32Array,
    options: SearchOptions,
  ): Promise<SearchResult[]> {
    this.ensureInitialized();
    const ns = options.filters?.namespace;
    const liveHashes = options.filters?.liveDocHashes;
    const strictDocHashes = options.filters?.strictDocHashes;
    const isLive = liveDocKeyFilter(liveHashes, strictDocHashes);

    const ann = await this.getAnnIndex(embedding.length).catch(() => null);
    if (ann) {
      const applyFilters = (raw: Array<{ id: string; distance: number }>): SearchResult[] => {
        const out: SearchResult[] = [];
        for (const r of raw) {
          const entry = ann.entries.get(r.id);
          if (!entry) continue;
          if (ns && entry.namespace !== ns) continue;
          if (isLive && !isLive(entry.key)) continue;
          const score = 1 - r.distance;
          if (options.threshold !== undefined && score < options.threshold) continue;
          out.push({ entry, score, distance: r.distance });
          if (out.length >= options.k) break;
        }
        return out;
      };

      const overFetch = Math.max(options.k * 4, options.k + 20);
      let results = applyFilters(
        await ann.index.search(embedding, Math.min(overFetch, ann.entries.size)),
      );

      // A fixed over-fetch multiple assumes matches are spread roughly evenly
      // through the globally-nearest candidates. A namespace filter can
      // violate that — a namespace's true nearest neighbors may simply not be
      // among the top `overFetch` globally, understating recall (or
      // returning nothing) even though matches exist elsewhere in the graph.
      // There's no way to know how deep those matches rank without searching
      // further, so the only correct fallback is to widen all the way to the
      // full index rather than guessing a bigger-but-still-arbitrary number.
      if ((ns || isLive) && results.length < options.k && ann.entries.size > overFetch) {
        results = applyFilters(await ann.index.search(embedding, ann.entries.size));
      }

      results.sort((a, b) => b.score - a.score);
      return results;
    }

    // Scored from rows kept in memory between searches, read from the store
    // only when it has changed (#899): reading every vector cost ~0.3 s at 50k.
    const scored: Array<{ id: string; score: number }> = [];
    const budget = { deadline: options.deadline, stopped: false };
    scoreVectorRows(
      this,
      this.driver!,
      { embedding, namespace: ns, liveDocHashes: liveHashes, strictDocHashes },
      budget,
      (id, similarity) => {
        if (options.threshold !== undefined && similarity < options.threshold) return;
        scored.push({ id, score: similarity });
      },
    );
    if (budget.stopped) options.onDeadline?.();
    scored.sort((a, b) => b.score - a.score);

    const results: SearchResult[] = [];
    for (const { id, score } of scored.slice(0, options.k)) {
      // PKG-3: the row carries _emb from the JOIN; rowToEntry reads it.
      const row = this.driver?.get(
        `SELECT e.*, emb.embedding AS _emb FROM memory_entries e
          JOIN memory_embeddings emb ON emb.entry_id = e.id WHERE e.id = ?`,
        [id],
      );
      if (row) results.push({ entry: this.rowToEntry(row), score, distance: 1 - score });
    }
    return results;
  },

  /**
   * FTS5-accelerated keyword search (Issue #66).
   *
   * When the FTS5 index is available, text matching runs inside SQLite via
   * `MATCH` — orders of magnitude faster than loading 50k rows into JS. When
   * FTS5 is unavailable (e.g. sql.js WASM compiled without the extension) the
   * method returns `null` so the caller can fall back to JS-side matching.
   *
   * `queryText` is the raw user query; it is FTS5-tokenized automatically.
   * Special characters are escaped to prevent FTS5 syntax errors.
   */
  async keywordSearch(
    this: SqlBackend,
    queryText: string,
    options: {
      namespace?: string;
      limit?: number;
      liveDocHashes?: readonly string[];
      strictDocHashes?: boolean;
      /** Match any token from the start, ranked by BM25, for a caller that
       *  scores coverage itself. */
      anyTerm?: boolean;
    } = {},
  ): Promise<
    | {
        id: string;
        key: string;
        content: string;
        namespace: string;
        tags: string[];
        rank: number;
        updatedAt: number;
        lastAccessedAt: number;
      }[]
    | null
  > {
    this.ensureInitialized();
    if (!this._fts5Available) return null;

    const limit = Math.min(Math.max(1, options.limit ?? 50), MAX_QUERY_LIMIT);

    // Escape FTS5 special characters and build a query where every token must
    // appear (implicit AND). Tokens shorter than 2 chars are dropped — they
    // produce noise and FTS5 may reject single-char tokens depending on the
    // tokenizer configuration.
    const tokens = queryText
      .replace(/[":*^~(){}[\]\\]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1)
      .map((t) => `"${t}"`);
    if (!tokens.length) return null;

    const d = this.driver!;
    const ns = options.namespace;

    const live = options.liveDocHashes;
    const strict = options.strictDocHashes === true;
    const filters: SqlParam[] = [
      Date.now(),
      ...(ns ? [ns] : []),
      ...(live ? [liveDocHashesParam(live)] : []),
    ];
    const search = (match: string) =>
      d.all(
        `SELECT f.entry_id, f.key, f.content, e.namespace, e.tags, e.updated_at,
                e.last_accessed_at, rank
           FROM memory_entries_fts f
           JOIN memory_entries e ON e.id = f.entry_id
          WHERE memory_entries_fts MATCH ?
            AND (e.expires_at IS NULL OR e.expires_at = 0 OR e.expires_at > ?)
            ${ns ? 'AND e.namespace = ?' : ''}
            ${live ? `AND ${liveDocSql('e.key', strict)}` : ''}
          ORDER BY rank
          LIMIT ?`,
        [match, ...filters, limit],
      );

    // Preserve the precise all-terms query first. Natural-language queries
    // often contain context words absent from the target document, though; a
    // zero-result strict search should still surface the best lexical leads.
    let rows = options.anyTerm ? [] : search(tokens.join(' '));
    if (rows.length === 0 && (options.anyTerm || tokens.length > 1))
      rows = search(tokens.join(' OR '));

    return rows.map((r) => ({
      id: String(r.entry_id),
      key: String(r.key),
      content: String(r.content),
      namespace: String(r.namespace),
      tags: JSON.parse(String(r.tags)) as string[],
      updatedAt: Number(r.updated_at),
      lastAccessedAt: Number(r.last_accessed_at),
      // FTS5 rank is negative (lower = better match); invert to a 0–1 score.
      rank: Number(r.rank),
    }));
  },

  /**
   * How many entries in the store contain each term, and which of `ids` do —
   * the numbers behind IDF-weighted query coverage. Matching is FTS5's (whole,
   * stemmed words). Returns `null` without FTS5.
   *
   * The counts cover the whole store, whatever the namespace: counting inside
   * the FTS index costs a fraction of a join per term.
   */
  async termMatches(
    this: SqlBackend,
    terms: readonly string[],
    ids: readonly string[],
    options: { deadline?: number; onDeadline?: () => void } = {},
  ): Promise<{ total: number; terms: { count: number; ids: string[] }[] } | null> {
    this.ensureInitialized();
    if (!this._fts5Available) return null;

    const d = this.driver!;
    // The ids' FTS rowids, which MATCH can look up directly. Past the deadline
    // an id not yet mapped counts as matching no term.
    const budget = { deadline: options.deadline, stopped: false };
    const byRowid = ftsRowids(this, d, ids, budget);
    if (budget.stopped) options.onDeadline?.();
    const rowids = JSON.stringify([...byRowid.keys()]);
    const total = d.get('SELECT COUNT(*) AS n FROM memory_entries');

    return {
      total: Number(total?.n ?? 0),
      terms: terms.map((term) => {
        const match = `"${term.replace(/"/g, '')}"`;
        const count = d.get(
          'SELECT COUNT(*) AS n FROM memory_entries_fts WHERE memory_entries_fts MATCH ?',
          [match],
        );
        const hits = d.all(
          `SELECT rowid AS row FROM memory_entries_fts
            WHERE memory_entries_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))`,
          [match, rowids],
        );
        return {
          count: Number(count?.n ?? 0),
          ids: hits.map((r) => byRowid.get(Number(r.row))!),
        };
      }),
    };
  },

  async count(
    this: SqlBackend,
    namespace?: string,
    options?: { excludeExpired?: boolean },
  ): Promise<number> {
    this.ensureInitialized();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (namespace) {
      clauses.push('namespace = ?');
      params.push(namespace);
    }
    if (options?.excludeExpired) {
      clauses.push('(expires_at IS NULL OR expires_at > ?)');
      params.push(Date.now());
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const row = this.driver?.get(`SELECT COUNT(*) as count FROM memory_entries${where}`, params);
    return Number(row?.count ?? 0);
  },

  async listNamespaces(this: SqlBackend): Promise<string[]> {
    this.ensureInitialized();
    return (this.driver?.all('SELECT DISTINCT namespace FROM memory_entries') ?? []).map((r) =>
      String(r.namespace),
    );
  },
};
