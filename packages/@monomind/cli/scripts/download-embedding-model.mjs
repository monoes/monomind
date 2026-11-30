#!/usr/bin/env node
/**
 * Pre-seed the local embedding models and the search reranker on a fresh install.
 *
 * Same step as `monomind download-embeddings`, for a built checkout:
 *
 *   node packages/@monomind/cli/scripts/download-embedding-model.mjs   (from the repo root)
 *
 * Nothing downloads these weights implicitly. Exits 0 without downloading when
 * the models are already cached and load.
 */

async function main() {
  let download;
  let reranker;
  try {
    download = await import('../dist/src/routing/model-download.js');
    reranker = await import('../dist/src/routing/reranker-download.js');
  } catch (err) {
    console.error(
      `Error: the CLI is not built (${err.message}).\n` +
        'Run pnpm run build, or use `monomind download-embeddings`.',
    );
    process.exit(1);
  }

  const progress = (line) => console.log(`  ${line}`);
  let fetched;
  let rerankerState;
  try {
    ({ fetched } = await download.downloadEmbeddingModels(progress));
    rerankerState = await reranker.downloadReranker(progress);
  } catch (err) {
    console.error(`Error: model download failed: ${err.message}`);
    // Not process.exit(): with onnxruntime loaded it aborts (ADR-R001).
    process.exitCode = 1;
    return;
  }

  console.log(
    fetched.length
      ? 'Embedding models cached — semantic search and routing are now available.'
      : 'Embedding models already cached — nothing to download.',
  );
  console.log(
    {
      fetched: 'Search reranker cached — knowledge and memory search rerank results.',
      cached: 'Search reranker already cached — nothing to download.',
      disabled: 'Search reranker not downloaded: switched off (MONOMIND_RERANKER=0).',
    }[rerankerState],
  );
}

main();
