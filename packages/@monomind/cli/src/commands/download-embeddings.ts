/**
 * CLI Download-Embeddings Command
 * Explicitly fetch the local embedding models and the search reranker (opt-in
 * pre-seed).
 */

import { type EmbeddingTier, rerankerDisabled } from '../memory/memory-bridge.js';
import { missingRerankerFiles, RERANKER_SIZE_LABEL } from '../memory/reranker-scorer.js';
import { output } from '../output.js';
import {
  downloadEmbeddingModels,
  EMBEDDING_MODELS_SIZE_LABEL,
  isEmbeddingModelCached,
} from '../routing/model-download.js';
import { downloadReranker, type RerankerDownload } from '../routing/reranker-download.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

const downloadEmbeddingsAction = async (ctx: CommandContext): Promise<CommandResult> => {
  const rawTier = typeof ctx?.flags?.tier === 'string' ? ctx.flags.tier.toLowerCase() : undefined;
  const tier: EmbeddingTier | undefined =
    rawTier === 'high' || rawTier === 'fast' ? rawTier : undefined;
  const wanted = [
    isEmbeddingModelCached(tier)
      ? ''
      : `the local embedding models (${EMBEDDING_MODELS_SIZE_LABEL})`,
    rerankerDisabled() || !missingRerankerFiles().length
      ? ''
      : `the search reranker (${RERANKER_SIZE_LABEL})`,
  ].filter(Boolean);
  output.printInfo(
    wanted.length
      ? `Downloading ${wanted.join(' and ')}...`
      : 'Checking that the cached models load...',
  );
  const progress = (line: string): void => output.writeln(output.dim(`  ${line}`));

  let fetched: string[];
  try {
    ({ fetched } = await downloadEmbeddingModels(progress, tier ? { tier } : undefined));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    output.printError(`Embedding model download failed: ${message}`);
    return { success: false, exitCode: 1, message };
  }
  if (fetched.length)
    output.printSuccess('Embedding models cached — semantic search and routing are now available.');
  else output.printInfo('Embedding models already cached — nothing to download.');

  let reranker: RerankerDownload;
  try {
    reranker = await downloadReranker(progress);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    output.printError(
      `Search reranker download failed: ${message} — search works without it; ` +
        'run `monomind download-embeddings` again to get it.',
    );
    return { success: false, exitCode: 1, message };
  }
  if (reranker === 'fetched')
    output.printSuccess('Search reranker cached — knowledge and memory search rerank results.');
  else if (reranker === 'cached')
    output.printInfo('Search reranker already cached — nothing to download.');
  else output.printInfo('Search reranker not downloaded: switched off (MONOMIND_RERANKER=0).');

  return fetched.length || reranker === 'fetched'
    ? { success: true }
    : { success: true, message: 'already cached' };
};

export const downloadEmbeddingsCommand: Command = {
  name: 'download-embeddings',
  description: `Download the local embedding models (${EMBEDDING_MODELS_SIZE_LABEL}) and search reranker (${RERANKER_SIZE_LABEL}), opt-in`,
  options: [
    {
      name: 'tier',
      description:
        'Embedding tier: fast (default 384d arctic-embed-xs) or high (768d gte-modernbert-base)',
      type: 'string',
    },
  ],
  examples: [
    {
      command: 'monomind download-embeddings',
      description: 'Fetch and cache the default search, routing and reranking models',
    },
    {
      command: 'monomind download-embeddings --tier high',
      description: 'Fetch the opt-in high-accuracy 768d model (Alibaba-NLP/gte-modernbert-base)',
    },
  ],
  action: downloadEmbeddingsAction,
};

export default downloadEmbeddingsCommand;
