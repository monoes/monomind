/**
 * Doctor — how much of each memory store semantic search can reach (#897).
 */

import type { HealthCheck } from './doctor-env-checks.js';

/** Below this share of embedded entries in any store, warn. */
const MIN_COVERAGE = 0.9;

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
      message: `${message} — entries without a vector match by keyword only`,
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
