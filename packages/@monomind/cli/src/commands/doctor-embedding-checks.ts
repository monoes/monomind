/**
 * Doctor — how much of each memory store semantic search can reach (#897),
 * and whether the search reranker is on disk (#908).
 */

import type { HealthCheck } from './doctor-env-checks.js';

/** Below this share of embedded entries in any store, warn. */
const MIN_COVERAGE = 0.9;

/** Presence only: nothing is loaded or fetched. */
export async function checkSearchReranker(): Promise<HealthCheck> {
  const name = 'Search Reranker';
  const { rerankerDisabled } = await import('../memory/memory-bridge.js');
  if (rerankerDisabled())
    return {
      name,
      status: 'info',
      message: 'Switched off (MONOMIND_RERANKER=0) — search results are not reranked',
    };
  const { missingRerankerFiles, RERANKER_SIZE_LABEL } = await import(
    '../memory/reranker-scorer.js'
  );
  if (!missingRerankerFiles().length)
    return {
      name,
      status: 'pass',
      message: 'Present on disk — search results are reranked; prompt injection does not rerank',
    };
  const command = 'monomind download-embeddings';
  return {
    name,
    status: 'info',
    message: `Not downloaded — search results are not reranked. Get it with \`${command}\` (${RERANKER_SIZE_LABEL}); prompt injection does not rerank either way`,
    fix: command,
    fixSafety: 'confirm',
  };
}

export async function checkEmbeddingCoverage(): Promise<HealthCheck> {
  const name = 'Embedding Coverage';
  try {
    const { listMemoryStores, storeCoverage, describeCoverage } = await import(
      '../memory/embedding-coverage.js'
    );
    const bridge = await import('../memory/memory-bridge.js');
    const covered: Awaited<ReturnType<typeof storeCoverage>>[] = [];
    // One store at a time: the bridge keeps a handful of databases open.
    for (const store of listMemoryStores()) covered.push(await storeCoverage(store));
    await bridge.shutdownBridge().catch(() => {
      /* best effort */
    });
    if (!covered.length) return { name, status: 'pass', message: 'No memory stores yet' };

    const message = covered
      .map((c) => `${c.store} ${c.error ? `unreadable (${c.error})` : describeCoverage(c)}`)
      .join(' · ');
    const short = covered.some(
      (c) => c.error || (c.total > 0 && c.embedded / c.total < MIN_COVERAGE),
    );
    if (!short) return { name, status: 'pass', message };
    return {
      name,
      status: 'warn',
      message: `${message} — entries without a vector from the current model match by keyword only`,
      fix: 'monomind memory backfill (needs the model from `monomind download-embeddings`)',
    };
  } catch (err) {
    return {
      name,
      status: 'warn',
      message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
