/**
 * The local embedding pipeline: the one place `onnxruntime-node` is loaded for
 * embeddings (via @huggingface/transformers), used in process by the memory
 * bridge and by the embedding child (#897). Once it has run, the process is
 * subject to docs/adrs/ADR-R001-onnxruntime-process-teardown.md.
 *
 * Split out of memory-bridge-backend.ts.
 */

import { MEMORY_EMBEDDING_MODEL, missingEmbeddingFiles } from '../utils/embedding-models.js';
import { onnxThreadOptions } from '../utils/onnx-threads.js';
import { type LoadTransformersOptions, loadTransformers } from '../utils/transformers-loader.js';
import { BRIDGE_EMBEDDING_MODEL } from './memory-bridge-core.js';

export type Embedder = (text: string) => Promise<Float32Array>;

/** Load the model from the transformers cache. Throws when it is not there. */
export async function loadLocalEmbedder(options?: LoadTransformersOptions): Promise<Embedder> {
  const hf = await loadTransformers(options);
  const cacheDir = (hf as any).env?.cacheDir;
  if (typeof cacheDir === 'string') {
    const missing = missingEmbeddingFiles(MEMORY_EMBEDDING_MODEL, cacheDir);
    if (missing.length)
      throw new Error(
        `model not on disk (missing ${missing.join(', ')}) — run \`monomind download-embeddings\``,
      );
  }
  // revision must be a git ref — 'main' is the HF default; 'default' 404s and
  // silently killed embeddings (every search degraded to keyword matching)
  // dtype pinned explicitly: transformers.js logs a "dtype not specified"
  // warning to the console on every load otherwise (leaks into CLI output).
  const extractor = await (hf as any).pipeline('feature-extraction', BRIDGE_EMBEDDING_MODEL, {
    revision: 'main',
    dtype: 'q8',
    local_files_only: true,
    ...onnxThreadOptions(),
  });
  return async (text: string) => {
    const output = await extractor(text, { pooling: 'cls', normalize: true });
    return new Float32Array(output.data);
  };
}
