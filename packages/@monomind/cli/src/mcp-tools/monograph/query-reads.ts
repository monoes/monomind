/**
 * What monograph_query and monograph_suggest read from the index, run by the
 * read worker (#880) or, when it is gone, in the server process. Plain
 * functions of a database and the tool input, returning the answer text.
 */

import type { Embedder, MonographDb } from '@monoes/monograph';
import type { ExpandedNode, SeedNode } from './expansion.js';
import { expandWithNeighbors } from './expansion.js';

/** Long texts waste parse time and stress the FTS tokenizer. */
const MAX_QUERY_LEN = 16 * 1024;

/** The query as searched; also the text the server embeds for it. */
export function cappedQuery(raw: unknown): string {
  return typeof raw === 'string' && raw.length > MAX_QUERY_LEN
    ? raw.slice(0, MAX_QUERY_LEN)
    : (raw as string);
}

/** The task as searched; also the text the server embeds for it. */
export function cappedTask(raw: unknown): string {
  const task = (raw as string | undefined) ?? '';
  return typeof task === 'string' && task.length > MAX_QUERY_LEN
    ? task.slice(0, MAX_QUERY_LEN)
    : task;
}

/** An embedder that answers with the query vector the server computed, or null without one. */
export function vectorEmbedder(vector: Float32Array | undefined, model = ''): Embedder | null {
  if (!vector) return null;
  return {
    model,
    dim: vector.length,
    embedPassages: async () => [],
    embedQuery: async () => vector,
  };
}

/**
 * What to say when `label` or `scope` is why a search found nothing; null when
 * it finds nothing without them too.
 */
async function excludingFilter(
  { label, scope }: { label: string | undefined; scope: string },
  search: (without: { label?: undefined; scope?: 'all' }) => Promise<Array<{ label?: string }>>,
): Promise<string | null> {
  const restricted = scope !== 'auto' && scope !== 'all';
  const tries = [
    label ? { named: `label=${label}`, without: { label: undefined } } : null,
    restricted ? { named: `scope=${scope}`, without: { scope: 'all' as const } } : null,
    label && restricted
      ? {
          named: `label=${label} and scope=${scope}`,
          without: { label: undefined, scope: 'all' as const },
        }
      : null,
  ];
  for (const attempt of tries) {
    if (!attempt) continue;
    const found = await search(attempt.without);
    if (found.length === 0) continue;
    const labels = [...new Set(found.map((r) => r.label ?? '?'))].join(', ');
    return `No results with ${attempt.named}. Without it there are matches (${labels}).`;
  }
  return null;
}

/** The monograph_query answer, without the notes the server appends. */
export async function runQuery(
  db: MonographDb,
  input: Record<string, unknown>,
  embedder: Embedder | null,
): Promise<string> {
  const { searchGraphFused } = await import('@monoes/monograph');
  // Cap limit: passed directly to SQLite queries and searchGraph; an
  // unlimited value saturates memory with rows.
  const MAX_QUERY_LIMIT = 1_000;
  const rawLimit = (input.limit as number | undefined) ?? 20;
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_QUERY_LIMIT)
      : 20;
  // Cap query: passed to FTS5 via searchGraph; very long queries waste
  // parse time and can stress the FTS tokenizer.
  const query = cappedQuery(input.query);
  const label = input.label as string | undefined;
  const mode = input.mode === 'bm25' ? 'bm25' : 'hybrid';
  const scope =
    (['code', 'docs', 'agents', 'all'] as const).find((v) => v === input.scope) ?? 'auto';
  const expandNeighbors = (input.expandNeighbors as boolean | undefined) ?? true;
  const damping = input.damping as number | undefined;
  const tokenBudget = input.tokenBudget as number | undefined;

  // P2-9/P2-10: render results, prune to the token budget, and separate
  // direct matches from graph-derived supporting context. A node whose
  // displayed score was raised by a neighbor is never labelled a plain
  // lexical match — that overstated how well it matched the query.
  function render(results: ExpandedNode[]): string[] {
    const rendered = results.map((r) => {
      const loc = r.filePath
        ? r.startLine != null
          ? `${r.filePath}:${r.startLine}`
          : r.filePath
        : '';
      // P2-10: Agentic reason field — deterministic template, no LLM call.
      const why = r.isSupportingContext
        ? 'reached via graph neighbor'
        : r.scoreRaisedByNeighbors
          ? `direct ${mode} match, score raised by graph neighbors`
          : `direct ${mode} match`;
      return {
        node: r,
        line: `[${r.label}] ${r.name}  ${loc}  (score: ${r.score.toFixed(3)}, ${why})`,
      };
    });

    // P2-9: Token-budget pruning — ~4 chars per token heuristic. Prune in
    // score order (lowest dropped first) before grouping into sections.
    let kept = rendered;
    let prunedCount = 0;
    if (tokenBudget && tokenBudget > 0) {
      let totalChars = 0;
      const fit: typeof rendered = [];
      for (const entry of rendered) {
        const lineChars = entry.line.length + 1; // +1 for newline
        if (totalChars + lineChars > tokenBudget * 4) break;
        totalChars += lineChars;
        fit.push(entry);
      }
      prunedCount = rendered.length - fit.length;
      kept = fit;
    }

    const direct = kept.filter((e) => !e.node.isSupportingContext);
    const supporting = kept.filter((e) => e.node.isSupportingContext);
    const out: string[] = [];
    if (direct.length > 0) {
      out.push(`Direct matches (${direct.length}):`);
      for (const e of direct) out.push(`  ${e.line}`);
    }
    if (supporting.length > 0) {
      if (out.length > 0) out.push('');
      out.push(`Supporting context — graph neighbors, not query matches (${supporting.length}):`);
      for (const e of supporting) out.push(`  ${e.line}`);
    }
    if (prunedCount > 0) {
      out.push(`(${prunedCount} more results pruned to fit token budget of ${tokenBudget})`);
    }
    return out;
  }

  const zeroResultHint =
    /\s/.test(query) && !/[A-Z]/.test(query.replace(/\s+/g, '').slice(1))
      ? ' Hint: monograph indexes identifiers and filenames — try camelCase/PascalCase (e.g. "AgentSpawn") or a filename instead of a phrase.'
      : '';

  // One retrieval path, shared with the package-level monograph_query tool.
  // searchGraph returns monograph's single score convention (higher is
  // better, never negative), so nothing here has to know about FTS5 rank.
  const search = {
    // Neighbors never change what is searched: a larger pool ranks worse (#890).
    limit,
    label,
    mode,
    scope,
    embedder,
  } as const;
  const results = await searchGraphFused(db, query, search);
  if (results.length === 0) {
    const filtered = await excludingFilter({ label, scope }, (without) =>
      searchGraphFused(db, query, { ...search, ...without }),
    );
    return filtered ?? `No results found.${zeroResultHint}`;
  }

  const seeds: SeedNode[] = results.map((r) => ({
    id: r.id,
    name: r.name ?? r.id,
    label: r.label ?? '?',
    filePath: r.filePath ?? '',
    startLine: r.startLine ?? null,
    score: r.relevance,
  }));

  const ranked: ExpandedNode[] = expandNeighbors
    ? expandWithNeighbors(db, seeds, damping ?? 0.5, limit, { label })
    : seeds.map((s) => ({ ...s, isSupportingContext: false, scoreRaisedByNeighbors: false }));

  return render(ranked).join('\n');
}

/** The monograph_suggest answer. */
export async function runSuggest(
  db: MonographDb,
  input: Record<string, unknown>,
  embedder: Embedder | null,
): Promise<string> {
  const { searchGraphFused, assessRelevance, rankDocuments } = await import('@monoes/monograph');
  // "Run monograph_build" is only true when the graph has no nodes; a
  // built graph that has no answer for a query must say so instead.
  const { n: nodeCount } = db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number };
  if (nodeCount === 0) return 'Monograph index is empty. Run monograph_build first.';
  // Cap limit and task: limit is passed directly to SQL LIMIT clause;
  // task is forwarded to searchGraph.
  const MAX_SUGGEST_LIMIT = 1_000;
  const rawSuggestLimit = (input.limit as number | undefined) ?? 10;
  const limit =
    Number.isFinite(rawSuggestLimit) && rawSuggestLimit > 0
      ? Math.min(Math.floor(rawSuggestLimit), MAX_SUGGEST_LIMIT)
      : 10;
  const task = cappedTask(input.task);

  // Without a task there is nothing to rank by.
  if (!task) {
    return 'Pass task= (a task in plain words) to get the nodes relevant to it.';
  }
  // scope "auto" ranks code ahead of documentation, so a task phrased in
  // generic words ("improve", "discovery") no longer fills the result
  // with headings from unrelated docs.
  const hits = await searchGraphFused(db, task, {
    limit: Math.max(limit, 20),
    embedder,
  });
  // Ranked search always returns its best N; judge them against the task's own words.
  if (hits.length > 0 && !assessRelevance(db, task, hits).relevant) {
    return (
      `No relevant match for this task in the built graph (${nodeCount} nodes): the closest nodes share too few of its words. ` +
      'Try identifiers (camelCase/PascalCase) or filenames, or the concept may not exist in the code yet.'
    );
  }
  if (hits.length === 0) {
    return (
      `No nodes match this task in the built graph (${nodeCount} nodes). ` +
      'Try identifiers (camelCase/PascalCase) or filenames from the codebase.'
    );
  }
  // Skill library documents move down; agent instruction files come last.
  const nodeLines = rankDocuments(db, hits)
    .slice(0, limit)
    .map((h) => {
      const loc = h.filePath
        ? h.startLine != null
          ? `${h.filePath}:${h.startLine}`
          : h.filePath
        : '';
      return `  [${h.label}] ${h.name}  ${loc}  (score: ${h.relevance.toFixed(3)})`;
    });
  return [`Relevant nodes for this task (${nodeLines.length}):`, ...nodeLines].join('\n');
}
