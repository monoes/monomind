/**
 * The two local embedding models monomind uses, and whether each is on disk.
 *
 * `monomind download-embeddings` fetches both; `doctor`, the init prompt and
 * the model loader all ask the same question here (#894).
 */
import { type ModelDtype, missingModelFiles } from '@monoes/monograph/model-weights';
import { BRIDGE_EMBEDDING_MODEL } from '../memory/memory-bridge-core.js';
import { transformersCacheDir } from './transformers-loader.js';

export interface EmbeddingModelSpec {
  /** HuggingFace model id. */
  id: string;
  dtype: ModelDtype;
  /** What needs it, for messages. */
  use: string;
}

/** Everything the memory bridge embeds: documents, memories, the knowledge graph. */
export const MEMORY_EMBEDDING_MODEL: EmbeddingModelSpec = {
  id: BRIDGE_EMBEDDING_MODEL,
  dtype: 'q8',
  use: 'memory and document search',
};

/** Kept in step with `routing/embedder.ts` and @monoes/monograph's embedder. */
export const ROUTING_EMBEDDING_MODEL: EmbeddingModelSpec = {
  id: 'Snowflake/snowflake-arctic-embed-xs',
  dtype: 'fp32',
  use: 'semantic routing and graph search',
};

export const EMBEDDING_MODELS = [MEMORY_EMBEDDING_MODEL, ROUTING_EMBEDDING_MODEL];

/** The files `model` still needs before it can load offline; empty when it can. */
export function missingEmbeddingFiles(
  model: EmbeddingModelSpec,
  cacheDir: string | null = transformersCacheDir(),
): string[] {
  return missingModelFiles(cacheDir, model.id, model.dtype);
}
