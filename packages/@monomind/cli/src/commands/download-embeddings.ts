/**
 * CLI Download-Embeddings Command
 * Explicitly fetch the local embedding models (opt-in pre-seed).
 */

import { output } from '../output.js';
import {
  downloadEmbeddingModels,
  EMBEDDING_MODELS_SIZE_LABEL,
  isEmbeddingModelCached,
} from '../routing/model-download.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

const downloadEmbeddingsAction = async (_ctx: CommandContext): Promise<CommandResult> => {
  output.printInfo(
    isEmbeddingModelCached()
      ? 'Checking that the cached embedding models load...'
      : `Downloading the local embedding models (${EMBEDDING_MODELS_SIZE_LABEL})...`,
  );

  let fetched: string[];
  try {
    ({ fetched } = await downloadEmbeddingModels((line) =>
      output.writeln(output.dim(`  ${line}`)),
    ));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    output.printError(`Embedding model download failed: ${message}`);
    return { success: false, exitCode: 1, message };
  }

  if (!fetched.length) {
    output.printInfo(`Embedding models already cached — nothing to download.`);
    return { success: true, message: 'already cached' };
  }

  output.printSuccess('Embedding models cached — semantic search and routing are now available.');
  return { success: true };
};

export const downloadEmbeddingsCommand: Command = {
  name: 'download-embeddings',
  description: `Download the local embedding models (opt-in, ${EMBEDDING_MODELS_SIZE_LABEL})`,
  options: [],
  examples: [
    {
      command: 'monomind download-embeddings',
      description: 'Fetch and cache the search and routing models',
    },
  ],
  action: downloadEmbeddingsAction,
};

export default downloadEmbeddingsCommand;
