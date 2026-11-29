/**
 * Retrieval evaluation: run gold queries through {@link searchGraph} and report
 * how often, and how high, the expected node shows up.
 *
 * A case passes at rank r when a hit matches one of its `expect` strings
 * (case-insensitive): by default the hit's name, its file's basename, or that
 * basename without extension must equal it (an expectation with a `/` must end
 * the path). Names keep gold files stable across line-number and id-scheme
 * changes.
 */

import { basename, extname } from 'node:path';
import type Database from 'better-sqlite3';
import type { Embedder } from '../embeddings/store.js';
import { searchGraphFused } from './fused-search.js';
import type { GraphSearchOptions } from './hybrid-query.js';

/**
 * `exact`: symbol or basename equality. `substring`: the name or path merely
 * contains the expectation (the looser measure used before #873, which also
 * counts e.g. any path with "dead" in it).
 */
export type EvalMatch = 'exact' | 'substring';

export interface EvalCase {
  query: string;
  /** Any hit that matches one of these (see {@link EvalMatch}) counts as found. */
  expect: string[];
  /** Free-form bucket for the report: exact, ambiguous, natural, doc, dependency. */
  kind?: string;
  scope?: GraphSearchOptions['scope'];
}

export interface EvalCaseResult {
  query: string;
  kind: string;
  /** 1-based rank of the first expected hit, or null when absent from the top k. */
  rank: number | null;
}

export interface EvalReport {
  k: number;
  cases: number;
  recallAtK: number;
  /** Mean reciprocal rank: 1/rank per case, 0 when absent. */
  mrr: number;
  byKind: Record<string, { cases: number; recallAtK: number; mrr: number }>;
  results: EvalCaseResult[];
}

function hitMatches(
  hit: { name: string; filePath?: string | null },
  wanted: string,
  match: EvalMatch,
): boolean {
  const name = hit.name.toLowerCase();
  const path = (hit.filePath ?? '').toLowerCase();
  if (match === 'substring') return name.includes(wanted) || path.includes(wanted);
  const file = basename(path);
  if (name === wanted || file === wanted || basename(file, extname(file)) === wanted) return true;
  // `lsp/server` names a file by its trailing path segments.
  if (!wanted.includes('/')) return false;
  const whole = `/${path}`;
  return whole.slice(0, whole.length - extname(path).length).endsWith(`/${wanted}`);
}

export async function evaluateRetrieval(
  db: Database.Database,
  cases: EvalCase[],
  options: {
    k?: number;
    search?: Partial<GraphSearchOptions>;
    embedder?: Embedder | null;
    match?: EvalMatch;
  } = {},
): Promise<EvalReport> {
  const k = options.k ?? 10;
  const match = options.match ?? 'exact';
  const results: EvalCaseResult[] = [];
  for (const c of cases) {
    const hits = await searchGraphFused(db, c.query, {
      ...options.search,
      scope: c.scope ?? options.search?.scope,
      limit: k,
      embedder: options.embedder,
    });
    const wanted = c.expect.map((e) => e.toLowerCase());
    const idx = hits.findIndex((h) => wanted.some((w) => hitMatches(h, w, match)));
    results.push({ query: c.query, kind: c.kind ?? 'general', rank: idx === -1 ? null : idx + 1 });
  }

  const summarize = (rs: EvalCaseResult[]) => ({
    cases: rs.length,
    recallAtK: rs.length ? rs.filter((r) => r.rank !== null).length / rs.length : 0,
    mrr: rs.length ? rs.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / rs.length : 0,
  });
  const byKind: EvalReport['byKind'] = {};
  for (const kind of new Set(results.map((r) => r.kind))) {
    byKind[kind] = summarize(results.filter((r) => r.kind === kind));
  }
  return { k, ...summarize(results), byKind, results };
}
