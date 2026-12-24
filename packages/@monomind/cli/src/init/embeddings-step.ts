/**
 * `monomind init --with-embeddings`: record the embeddings config and fetch
 * the local model memory embeds with, so semantic search works from the first
 * query instead of silently falling back to keyword matching, and the reranker
 * search orders results with.
 *
 * It used to shell out to `npx monomind@latest embeddings init`, a command
 * that does not exist, so the step always printed "skipped".
 */

import { RERANKER_SIZE_LABEL } from '../memory/reranker-scorer.js';
import { output } from '../output.js';
import type { RerankerDownload } from '../routing/reranker-download.js';
import { isOffline, offlineErrorMessage } from '../utils/offline.mjs';
import { DEFAULT_EMBEDDING_MODEL } from './types.js';

export interface EmbeddingsStepDeps {
  /** Writes .monomind/embeddings.json (the embeddings_init MCP tool). */
  writeConfig(model: string): Promise<{ success: boolean; error?: string }>;
  /** Fetches the memory bridge's embedding model; throws when it can't. */
  downloadModel(): Promise<void>;
  /** Fetches the search reranker; throws when it can't. */
  downloadReranker(): Promise<RerankerDownload>;
}

const defaultDeps: EmbeddingsStepDeps = {
  async writeConfig(model) {
    const { embeddingsTools } = await import('../mcp-tools/embeddings-tools.js');
    const tool = embeddingsTools.find((t) => t.name === 'embeddings_init');
    if (!tool) return { success: false, error: 'embeddings_init tool unavailable' };
    return (await tool.handler({ model, hyperbolic: true, force: true })) as {
      success: boolean;
      error?: string;
    };
  },
  async downloadModel() {
    const { downloadEmbeddingModel } = await import('../memory/memory-bridge.js');
    await downloadEmbeddingModel();
  },
  async downloadReranker() {
    const { downloadReranker } = await import('../routing/reranker-download.js');
    return downloadReranker((line) => output.writeln(output.dim(`    ${line}`)));
  },
};

/** Never throws: an offline or failed download degrades to a warning. */
export async function runEmbeddingsStep(
  model: string,
  deps: EmbeddingsStepDeps = defaultDeps,
): Promise<{ configured: boolean; modelReady: boolean; rerankerReady: boolean }> {
  let configured = false;
  try {
    const r = await deps.writeConfig(model);
    configured = r.success;
    if (r.success)
      output.writeln(output.success(`  ✓ Embeddings config written (model: ${model})`));
    else output.writeln(output.warning(`  Embeddings config not written: ${r.error ?? 'unknown'}`));
  } catch (e) {
    output.writeln(
      output.warning(
        `  Embeddings config not written: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }

  if (model !== DEFAULT_EMBEDDING_MODEL) {
    output.writeln(
      output.dim(
        `    Memory and document search always embed with ${DEFAULT_EMBEDDING_MODEL}; ${model} is recorded for the embeddings_* tools only.`,
      ),
    );
  }

  if (isOffline()) {
    output.writeln(output.warning(`  ${offlineErrorMessage('download embedding models')}`));
    return { configured, modelReady: false, rerankerReady: false };
  }

  output.writeln(
    output.dim(`  Preparing ${DEFAULT_EMBEDDING_MODEL} (downloaded once, then cached)...`),
  );
  try {
    await deps.downloadModel();
    output.writeln(output.success(`  ✓ Embedding model ready (${DEFAULT_EMBEDDING_MODEL})`));
  } catch (e) {
    output.writeln(
      output.warning(
        `  Embedding model not downloaded (${e instanceof Error ? e.message : String(e)}) — search uses keyword matching until it is.`,
      ),
    );
    output.writeln(output.dim('    Run once while online: monomind download-embeddings'));
    return { configured, modelReady: false, rerankerReady: false };
  }
  return { configured, modelReady: true, rerankerReady: await rerankerStep(deps) };
}

async function rerankerStep(deps: EmbeddingsStepDeps): Promise<boolean> {
  output.writeln(
    output.dim(`  Preparing the search reranker (${RERANKER_SIZE_LABEL}, downloaded once)...`),
  );
  try {
    if ((await deps.downloadReranker()) === 'disabled') {
      output.writeln(
        output.dim('    Search reranker not downloaded: switched off (MONOMIND_RERANKER=0).'),
      );
      return false;
    }
    output.writeln(output.success('  ✓ Search reranker ready'));
    return true;
  } catch (e) {
    output.writeln(
      output.warning(
        `  Search reranker not downloaded (${e instanceof Error ? e.message : String(e)}) — search works without it.`,
      ),
    );
    output.writeln(output.dim('    Run once while online: monomind download-embeddings'));
    return false;
  }
}
