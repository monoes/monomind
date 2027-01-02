/**
 * Read-only SQLite helpers for Second Brain and Memory KG queries inside
 * `monomind_query_script` worker.
 *
 * Every database is opened with `{ readonly: true, fileMustExist: true }` and
 * `PRAGMA query_only = ON`, with strict SQL `LIMIT` row caps.
 */

import { createRequire } from 'node:module';
import type { MonographDb } from '@monoes/monograph';
import { assertNodeFloorForNativeSqlite } from '../utils/node-version.mjs';
import {
  MAX_EXCERPT_CHARS,
  MAX_KG_EDGE_SCAN,
  MAX_QUERY_LEN,
  MAX_ROW_CAP,
  type MemoryKgSearchSummary,
  type MemoryKgSeedHit,
  type MemoryKgTripletHit,
  type SecondBrainHit,
} from './query-script-types.js';

type BetterSqlite3Ctor = new (
  filename: string,
  options?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number },
) => MonographDb;

const require = createRequire(import.meta.url);
let cachedSqliteCtor: BetterSqlite3Ctor | null = null;

export function openReadOnlyDb(dbPath: string): MonographDb {
  assertNodeFloorForNativeSqlite('for better-sqlite3');
  if (!cachedSqliteCtor) {
    cachedSqliteCtor = require('better-sqlite3') as BetterSqlite3Ctor;
  }
  const db = new cachedSqliteCtor(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  db.pragma('query_only = ON');
  db.pragma('busy_timeout = 1000');
  return db;
}

export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

export function boundString(raw: unknown, maxLen = MAX_QUERY_LEN): string {
  if (typeof raw !== 'string') return '';
  return raw.length > maxLen ? raw.slice(0, maxLen) : raw;
}

export function extractTerms(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 2);
  return [...new Set(words)].slice(0, 16);
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function makeExcerpt(content: string, terms: string[]): string {
  const text = content.replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_EXCERPT_CHARS) return text;
  const lower = text.toLowerCase();
  let start = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      start = Math.max(0, idx - 80);
      break;
    }
  }
  const slice = text.slice(start, start + MAX_EXCERPT_CHARS);
  return `${start > 0 ? '…' : ''}${slice}${start + MAX_EXCERPT_CHARS < text.length ? '…' : ''}`;
}

function tokenCoverage(text: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const lower = text.toLowerCase();
  let matched = 0;
  for (const t of terms) {
    if (lower.includes(t)) matched++;
  }
  return matched / terms.length;
}

interface RawMemoryRow {
  id: string;
  key: string;
  content: string;
  namespace: string;
  tags: string;
  metadata: string;
}

function hasFtsTable(db: MonographDb): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries_fts'",
    )
    .get() as { ok?: number } | undefined;
  return row?.ok === 1;
}

function queryMemoryEntries(
  db: MonographDb,
  namespace: string,
  terms: string[],
  limit: number,
): RawMemoryRow[] {
  if (terms.length === 0) return [];
  const now = Date.now();
  const cap = Math.min(limit, MAX_ROW_CAP);

  if (hasFtsTable(db)) {
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    try {
      const rows = db
        .prepare(
          `SELECT e.id, e.key, e.content, e.namespace, e.tags, e.metadata
           FROM memory_entries_fts f
           JOIN memory_entries e ON e.id = f.entry_id
           WHERE memory_entries_fts MATCH ?
             AND e.namespace = ?
             AND (e.expires_at IS NULL OR e.expires_at > ?)
           ORDER BY bm25(memory_entries_fts)
           LIMIT ?`,
        )
        .all(ftsQuery, namespace, now, cap) as RawMemoryRow[];
      if (rows.length > 0) return rows;
    } catch {
      // Fall through to LIKE scan on FTS syntax/index mismatch.
    }
  }

  const clauses = terms.map(() => '(LOWER(content) LIKE ? OR LOWER(key) LIKE ?)').join(' OR ');
  const params: unknown[] = [namespace, now];
  for (const t of terms) {
    const pat = `%${t}%`;
    params.push(pat, pat);
  }
  params.push(cap);
  return db
    .prepare(
      `SELECT id, key, content, namespace, tags, metadata
       FROM memory_entries
       WHERE namespace = ?
         AND (expires_at IS NULL OR expires_at > ?)
         AND (${clauses})
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(...params) as RawMemoryRow[];
}

export function runSecondBrainSearch(
  getDb: (kind: 'project' | 'global') => MonographDb | null,
  args: unknown[],
): SecondBrainHit[] {
  const query = boundString(args[0]).trim();
  const terms = extractTerms(query);
  if (terms.length === 0) return [];
  const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
  const limit = clampInt(opts.limit, 10, 1, MAX_ROW_CAP);
  const scope = boundString(opts.scope, 64).trim() || 'shared';
  const store = opts.store === 'project' || opts.store === 'global' ? opts.store : 'all';

  const hits: SecondBrainHit[] = [];
  const searchStore = (kind: 'project' | 'global', ns: string, label: string, boost: number) => {
    const db = getDb(kind);
    if (!db) return;
    const rows = queryMemoryEntries(db, ns, terms, limit);
    for (const row of rows) {
      const tags = safeJsonParse<string[]>(row.tags, []);
      const srcTag = tags.find((t) => typeof t === 'string' && t.startsWith('src:'));
      const filePath = srcTag ? srcTag.slice(4) : '';
      const score = Number((tokenCoverage(row.content, terms) + boost).toFixed(4));
      hits.push({
        id: row.id,
        key: row.key,
        filePath,
        scope: label,
        excerpt: makeExcerpt(row.content, terms),
        score,
      });
    }
  };

  if (store !== 'global') searchStore('project', `knowledge:${scope}`, scope, 0.05);
  if (store !== 'project') searchStore('global', 'knowledge:global', 'global', 0);

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export function runMemoryKgSearch(
  getDb: (kind: 'project' | 'global') => MonographDb | null,
  args: unknown[],
): MemoryKgSearchSummary {
  const query = boundString(args[0]).trim();
  const terms = extractTerms(query);
  if (terms.length === 0) return { seeds: [], triplets: [] };
  const opts = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
  const limit = clampInt(opts.limit, 10, 1, MAX_ROW_CAP);
  const nodeSet = boundString(opts.nodeSet, 64).trim().toLowerCase() || undefined;
  const includeHistory = opts.includeHistory === true;

  const db = getDb('project');
  if (!db) return { seeds: [], triplets: [] };

  const rawNodes = queryMemoryEntries(db, 'kg:nodes', terms, Math.min(limit * 2, MAX_ROW_CAP));
  const seedScore = new Map<string, number>();
  const seeds: MemoryKgSeedHit[] = [];
  for (const row of rawNodes) {
    const tags = safeJsonParse<string[]>(row.tags, []);
    const isRule = tags[1] === 'rule' || tags.includes('rules');
    if (nodeSet ? !tags.includes(nodeSet) : isRule) continue;
    const score = Number(Math.max(0.1, tokenCoverage(row.content, terms)).toFixed(4));
    seedScore.set(row.key, score);
    const dash = row.content.indexOf(' — ');
    seeds.push({
      id: row.id,
      key: row.key,
      name: dash > 0 ? row.content.slice(0, dash) : row.key,
      type: tags[1] ?? 'entity',
      description: makeExcerpt(dash > 0 ? row.content.slice(dash + 3) : row.content, terms),
      score,
    });
  }

  const now = Date.now();
  const edgeRows = db
    .prepare(
      `SELECT id, key, content, metadata
       FROM memory_entries
       WHERE namespace = 'kg:edges'
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(now, MAX_KG_EDGE_SCAN) as Array<{
    id: string;
    key: string;
    content: string;
    metadata: string;
  }>;

  const triplets: MemoryKgTripletHit[] = [];
  for (const row of edgeRows) {
    const md = safeJsonParse<Record<string, unknown>>(row.metadata, {});
    if (md.kg !== 'edge') continue;
    const isClosed = md.valid_to != null;
    if (isClosed && !includeHistory) continue;
    const src = String(md.src ?? '');
    const dst = String(md.dst ?? '');
    const sSrc = seedScore.get(src) ?? 0;
    const sDst = seedScore.get(dst) ?? 0;
    const textCov = tokenCoverage(row.content, terms);
    if (sSrc === 0 && sDst === 0 && textCov === 0) continue;
    const score =
      sSrc > 0 || sDst > 0
        ? Number(
            (
              (Math.max(sSrc, 0.35) + Math.max(sDst, 0.35)) / 2 +
              (sSrc > 0 && sDst > 0 ? 0.1 : 0)
            ).toFixed(4),
          )
        : Number((textCov * 0.5).toFixed(4));
    triplets.push({
      source: String(md.source_name ?? src),
      relation: String(md.relation ?? 'related_to'),
      target: String(md.target_name ?? dst),
      fact: makeExcerpt(row.content, terms),
      score,
      ...(isClosed ? { validTo: Number(md.valid_to) } : {}),
    });
  }

  seeds.sort((a, b) => b.score - a.score);
  triplets.sort((a, b) => b.score - a.score);
  return {
    seeds: seeds.slice(0, limit),
    triplets: triplets.slice(0, limit),
  };
}
