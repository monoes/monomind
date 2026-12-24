/**
 * How a knowledge search actually ran — semantic or keyword, and why — so no
 * surface can answer from keyword matching without saying so (#894).
 *
 * @module v1/cli/knowledge/search-method
 */

import { embeddingUnavailableDetail } from '../utils/stale-runtimes.js';

/** The bridge's own report of one search. */
export interface SearchMethodReport {
  searchMethod?: string;
  fallbackReason?: string;
  /** Why no embedding model could be used, and what to run about it. */
  fallbackDetail?: string;
}

/** Reasons in the order a user can do something about them. */
const REASONS: Record<string, string> = {
  'no-embedding-model': 'embedding model unavailable — run `monomind download-embeddings`',
  'other-model-vectors':
    'entries were embedded with another model — run `monomind memory backfill`',
  'embedding-failed': 'embedding generation failed',
  'empty-query': 'empty query',
  'no-semantic-matches': 'nothing above the similarity threshold',
};

/**
 * One report for a search over several stores: semantic if any of them searched
 * semantically (an empty store falls back on its own), else the most actionable
 * reason. Empty when no store reported.
 */
export function combineSearchMethods(
  reports: Array<SearchMethodReport | null | undefined>,
): SearchMethodReport {
  const ran = reports.filter((r): r is SearchMethodReport => !!r?.searchMethod);
  if (ran.some((r) => r.searchMethod === 'semantic')) return { searchMethod: 'semantic' };
  const rank = (r: SearchMethodReport): number => {
    const i = Object.keys(REASONS).indexOf(r.fallbackReason ?? '');
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const worst = [...ran].sort((a, b) => rank(a) - rank(b))[0];
  if (!worst) return {};
  return {
    searchMethod: worst.searchMethod,
    ...(worst.fallbackReason ? { fallbackReason: worst.fallbackReason } : {}),
    ...(worst.fallbackDetail ? { fallbackDetail: worst.fallbackDetail } : {}),
  };
}

/** `semantic`, or `keyword (why)`, for terminal output. */
export function describeSearchMethod(report: SearchMethodReport): string {
  const why =
    report.fallbackDetail ??
    (report.fallbackReason ? (REASONS[report.fallbackReason] ?? report.fallbackReason) : undefined);
  return why ? `${report.searchMethod} (${why})` : String(report.searchMethod);
}

/** `memory search`'s wording for why the vector path did not serve. */
export function memorySearchFallbackText(report: SearchMethodReport): string | undefined {
  const text: Record<string, string> = {
    'no-embedding-model': 'embedding model unavailable',
    'empty-query': 'query was empty, so no vector could be built',
    'embedding-failed': 'embedding generation failed',
    'other-model-vectors':
      'entries were embedded with another model — run `monomind memory backfill`',
    'no-semantic-matches': 'vector search returned no matches',
  };
  const { fallbackReason: reason, fallbackDetail } = report;
  return fallbackDetail ?? (reason ? (text[reason] ?? reason) : undefined);
}

/** What an ingest says when chunks were stored with no vector to search by. */
export function unembeddedWarning(count: number): string {
  return (
    `stored ${count} chunk${count === 1 ? '' : 's'} without vectors — they match by keyword only: ` +
    `${embeddingUnavailableDetail()}. ` +
    'Run `monomind doctor`; once the embedding model loads, run `monomind memory backfill` (or ingest again) to embed them.'
  );
}
