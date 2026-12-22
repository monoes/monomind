/**
 * The two local embedding models monomind uses, and whether each is on disk.
 *
 * `monomind download-embeddings` fetches both; `doctor`, the init prompt and
 * the model loader all ask the same question here (#894). `doctor` and the
 * download command also load them: files can be there and still be unusable.
 */
import { type ModelDtype, missingModelFiles } from '@monoes/monograph/model-weights';
import {
  BRIDGE_EMBEDDING_MODEL,
  type EmbeddingTier,
  HIGH_EMBEDDING_MODEL,
  resolveEmbeddingTier,
} from '../memory/memory-bridge-core.js';
import { onnxThreadOptions } from './onnx-threads.js';
import { type Transformers, transformersCacheDir } from './transformers-loader.js';

export interface EmbeddingModelSpec {
  /** HuggingFace model id. */
  id: string;
  dtype: ModelDtype;
  /** What needs it, for messages. */
  use: string;
}

/** Default lightweight 384d quantized model for memory and document search. */
export const MEMORY_EMBEDDING_MODEL: EmbeddingModelSpec = {
  id: BRIDGE_EMBEDDING_MODEL,
  dtype: 'q8',
  use: 'memory and document search',
};

/** Opt-in high-accuracy 768d tier (`MONOMIND_EMBEDDING_TIER=high`). */
export const HIGH_ACCURACY_MEMORY_EMBEDDING_MODEL: EmbeddingModelSpec = {
  id: HIGH_EMBEDDING_MODEL,
  dtype: 'q8',
  use: 'memory and document search (high-accuracy tier)',
};

/** Kept in step with `routing/embedder.ts` and @monoes/monograph's embedder. */
export const ROUTING_EMBEDDING_MODEL: EmbeddingModelSpec = {
  id: 'Snowflake/snowflake-arctic-embed-xs',
  dtype: 'fp32',
  use: 'semantic routing and graph search',
};

export const EMBEDDING_MODELS = [MEMORY_EMBEDDING_MODEL, ROUTING_EMBEDDING_MODEL];

/** The memory/document embedding model selected by the active tier. */
export function activeMemoryEmbeddingModel(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingModelSpec {
  return resolveEmbeddingTier(env) === 'high'
    ? HIGH_ACCURACY_MEMORY_EMBEDDING_MODEL
    : MEMORY_EMBEDDING_MODEL;
}

/** Models to download/verify for a given tier (defaults to active tier). */
export function embeddingModelsForTier(
  tier: EmbeddingTier = resolveEmbeddingTier(),
): EmbeddingModelSpec[] {
  return tier === 'high'
    ? [HIGH_ACCURACY_MEMORY_EMBEDDING_MODEL, ROUTING_EMBEDDING_MODEL]
    : EMBEDDING_MODELS;
}

/** The files `model` still needs before it can load offline; empty when it can. */
export function missingEmbeddingFiles(
  model: EmbeddingModelSpec,
  cacheDir: string | null = transformersCacheDir(),
): string[] {
  return missingModelFiles(cacheDir, model.id, model.dtype);
}

/**
 * Why `model` cannot be loaded from the cache, or null when it can. A weights
 * file that was cut off or damaged has a plausible name and size; only loading
 * it tells. Never uses the network.
 */
export async function embeddingModelLoadError(
  hf: Transformers,
  model: EmbeddingModelSpec,
): Promise<string | null> {
  try {
    const loaded = await hf.pipeline('feature-extraction', model.id, {
      revision: 'main',
      dtype: model.dtype,
      local_files_only: true,
      ...onnxThreadOptions(),
    });
    await loaded?.dispose?.();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
