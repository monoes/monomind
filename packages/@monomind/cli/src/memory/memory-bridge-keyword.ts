/**
 * Memory Bridge — the keyword half of a search (#895): which entries contain
 * the query's words, and how much of the query each one covers.
 *
 * The score is absolute: the IDF-weighted share of the query's content words
 * that an entry contains, in [0,1]. A weak best match scores low, and a query
 * whose words are nowhere in the store matches nothing.
 */

import { lastUsedAt } from './memory-bridge-age.js';
import { KG_NODES_NS } from './memory-kg-model.js';
import { STOPWORDS } from './text-tokens.js';

/** A pasted prompt can be very long; each term costs one store query. */
const MAX_QUERY_TERMS = 32;
/** Rows read when the store has no FTS5. */
const SCAN_LIMIT = 50_000;
/** Above this many rows the FTS5-less path skips building a BM25 index to order
 *  ties (#126: ~1.7 s at 12.5k chunks). `MONOMIND_BM25=0` skips it always. */
const BM25_ENTRY_CAP = 1500;

export interface KeywordCandidate {
  id: string;
  key: string;
  content: string;
  namespace: string;
  tags: string[];
  lastUsed: number;
}

export interface KeywordMatches {
  /** Entries containing at least one query term, in BM25 order. */
  candidates: KeywordCandidate[];
  /** Query coverage of a candidate or of one of the `alsoScore` ids. */
  coverage(id: string): number;
  engine: 'fts5' | 'bm25' | 'scan';
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

/** The words of a query that carry information: whole, distinct, no stop words. */
export function queryTerms(query: string): string[] {
  const content = words(query).filter((w) => !STOPWORDS.has(w));
  return [...new Set(content)].slice(0, MAX_QUERY_TERMS);
}

/**
 * Share of the query's IDF mass found in an entry. `counts[i]` is the number of
 * entries, of `total`, containing term i; `matched` holds the entry's terms. A
 * term the store has never seen weighs the most.
 */
function coverageOf(counts: number[], total: number, matched: ReadonlySet<number>): number {
  let found = 0;
  let all = 0;
  counts.forEach((count, i) => {
    const weight = Math.log(1 + total / (1 + count));
    all += weight;
    if (matched.has(i)) found += weight;
  });
  return all > 0 ? found / all : 0;
}

/** Enough stemming for the FTS5-less path to match what porter would. */
function stem(word: string): string {
  let s = word;
  if (s.length > 4 && s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  return s.length > 3 && s.endsWith('e') ? s.slice(0, -1) : s;
}

const candidate = (e: any): KeywordCandidate => ({
  id: e.id,
  key: e.key,
  content: e.content || '',
  namespace: e.namespace,
  tags: e.tags ?? [],
  lastUsed: lastUsedAt(e),
});

interface Scope {
  namespace?: string;
  liveDocHashes?: string[];
  strictDocHashes?: boolean;
}

/** When to stop (epoch ms), and what to call when that left work undone. */
interface Deadline {
  deadline?: number;
  onDeadline?: () => void;
}

/**
 * `termMatches` over one namespace instead of the whole store. A knowledge graph
 * repeats each entity name in its edges and name index, so in a small store a
 * named entity looked like a common word and fell under kgSearch's floor (#913).
 */
async function namespaceTermMatches(backend: any, terms: string[], namespace: string) {
  const [total, ...found]: [number, ...any[][]] = await Promise.all([
    backend.count(namespace),
    ...terms.map((term) =>
      backend.keywordSearch(term, { namespace, limit: SCAN_LIMIT, anyTerm: true }),
    ),
  ]);
  return {
    total,
    terms: found.map((rows) => ({ count: rows.length, ids: rows.map((r) => String(r.id)) })),
  };
}

/** FTS5 path; null when the store cannot serve it. */
async function fromIndex(
  backend: any,
  terms: string[],
  scope: Scope,
  pool: number,
  alsoScore: string[],
  deadline: Deadline,
): Promise<KeywordMatches | null> {
  if (typeof backend.keywordSearch !== 'function' || typeof backend.termMatches !== 'function')
    return null;
  try {
    const hits: any[] | null = await backend.keywordSearch(terms.join(' '), {
      ...scope,
      limit: pool,
      anyTerm: true,
    });
    if (hits === null) return null;
    const matches = scope.namespace?.startsWith(KG_NODES_NS)
      ? await namespaceTermMatches(backend, terms, scope.namespace)
      : await backend.termMatches(terms, [...hits.map((h) => h.id), ...alsoScore], deadline);
    if (matches === null) return null;
    const matched = new Map<string, Set<number>>();
    matches.terms.forEach((term: { ids: string[] }, i: number) => {
      for (const id of term.ids) matched.set(id, (matched.get(id) ?? new Set()).add(i));
    });
    const counts: number[] = matches.terms.map((t: { count: number }) => t.count);
    return {
      candidates: hits.map(candidate),
      coverage: (id) => coverageOf(counts, matches.total, matched.get(id) ?? new Set()),
      engine: 'fts5',
    };
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[memory-bridge] FTS5 keyword search failed — scanning the rows:', e);
    return null;
  }
}

/** BM25 scores by array position: a key can repeat across namespaces (#126). */
async function bm25Scores(query: string, entries: any[]): Promise<Map<number, number> | null> {
  if ((process.env.MONOMIND_BM25 ?? '1') === '0' || entries.length > BM25_ENTRY_CAP) return null;
  try {
    const { Bm25Index } = await import('./bm25-index.js');
    const chunks = entries.map((e, i) => ({ key: String(i), text: `${e.key} ${e.content}` }));
    // Superseded document versions are already left out by the store query.
    const hits = Bm25Index.build(chunks, () => false).search(query, entries.length);
    return new Map(hits.map((h) => [Number(h.key), h.score]));
  } catch (e) {
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG)
      console.error('[memory-bridge] BM25 ordering failed — ordering by coverage only:', e);
    return null;
  }
}

/** The same matching over rows read into memory, for a store without FTS5. */
async function fromScan(
  backend: any,
  query: string,
  terms: string[],
  scope: Scope,
  pool: number,
): Promise<KeywordMatches> {
  const { namespace, ...live } = scope;
  const entries: any[] = await backend.query({
    type: 'exact',
    ...(namespace ? { namespace } : {}),
    ...live,
    limit: SCAN_LIMIT,
  });
  const stems = terms.map(stem);
  const counts = stems.map(() => 0);
  const matched = entries.map((e) => {
    const present = new Set(words(`${e.key || ''} ${e.content || ''}`).map(stem));
    const found = new Set<number>();
    stems.forEach((s, i) => {
      if (!present.has(s)) return;
      found.add(i);
      counts[i]++;
    });
    return found;
  });
  const coverage = new Map<string, number>();
  entries.forEach((e, i) => {
    coverage.set(e.id, coverageOf(counts, entries.length, matched[i]));
  });
  const bm25 = await bm25Scores(query, entries);
  const candidates = entries
    .map((e, i) => ({ e, covered: coverage.get(e.id) ?? 0, bm25: bm25?.get(i) ?? 0 }))
    .filter((x) => x.covered > 0)
    .sort((a, b) => b.covered - a.covered || b.bm25 - a.bm25)
    .slice(0, pool)
    .map((x) => candidate(x.e));
  return {
    candidates,
    coverage: (id) => coverage.get(id) ?? 0,
    engine: bm25 ? 'bm25' : 'scan',
  };
}

/** Match `query` against the entries in scope; null when it has no content word. */
export async function keywordMatches(
  backend: any,
  query: string,
  options: Scope & Deadline & { pool: number; alsoScore: string[] },
): Promise<KeywordMatches | null> {
  const terms = queryTerms(query);
  if (!terms.length) return null;
  const { pool, alsoScore, deadline, onDeadline, ...scope } = options;
  return (
    (await fromIndex(backend, terms, scope, pool, alsoScore, { deadline, onDeadline })) ??
    (await fromScan(backend, query, terms, scope, pool))
  );
}
