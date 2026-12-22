/**
 * Embedding Operations
 * ONNX model loading, embedding generation, and hash-based fallback.
 * Extracted from memory-initializer.ts (ARCH-4)
 *
 * @module v1/cli/embedding-operations
 */

import { onnxThreadOptions } from '../utils/onnx-threads.js';
import { loadTransformers } from '../utils/transformers-loader.js';
import { type EmbedKind, formatEmbeddingInput } from './local-embedder.js';
import { activeBridgeEmbeddingSpec, localEmbeddingsDisabled } from './memory-bridge.js';

// ADR-053: Lazy import of memory bridge
let _bridge: typeof import('./memory-bridge.js') | null | undefined;
async function getBridge(): Promise<typeof import('./memory-bridge.js') | null> {
  if (_bridge === null) return null;
  if (_bridge) return _bridge;
  try {
    _bridge = await import('./memory-bridge.js');
    return _bridge;
  } catch {
    _bridge = null;
    return null;
  }
}

// ============================================================================
// ONNX Model Manager for lazy loading embeddings
// Avoids loading 100MB+ models unless actually needed
// ============================================================================

interface EmbeddingModel {
  loaded: boolean;
  model: unknown;
  tokenizer: unknown;
  dimensions: number;
}

let embeddingModelState: EmbeddingModel | null = null;

/**
 * Lazy load ONNX embedding model
 * Only loads when first embedding is requested
 */
export async function loadEmbeddingModel(options?: {
  modelPath?: string;
  verbose?: boolean;
}): Promise<{
  success: boolean;
  dimensions: number;
  modelName: string;
  loadTime?: number;
  error?: string;
}> {
  const { verbose = false } = options || {};
  const startTime = Date.now();

  // Already loaded
  if (embeddingModelState?.loaded) {
    return {
      success: true,
      dimensions: embeddingModelState.dimensions,
      modelName: 'cached',
      loadTime: 0,
    };
  }

  // ADR-053: Try SQLite-backed memory bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeLoadEmbeddingModel();
    if (bridgeResult?.success) {
      embeddingModelState = {
        loaded: true,
        model: null,
        tokenizer: null,
        dimensions: bridgeResult.dimensions,
      };
      return bridgeResult;
    }
  }

  try {
    // MONOMIND_NO_LOCAL_EMBEDDINGS: see the matching guard in
    // memory-bridge-backend.ts's loadEmbedder() — same native-crash rationale,
    // same switch (env var, or disableLocalModels() for org runs).
    const transformers = localEmbeddingsDisabled()
      ? null
      : // Try to import @huggingface/transformers for ONNX embeddings
        // (@huggingface/transformers is the maintained successor to @xenova/transformers,
        // same maintainers/API — this is the package actually declared as a dependency)
        await loadTransformers().catch(() => null);

    if (transformers) {
      const spec = activeBridgeEmbeddingSpec();
      if (verbose) {
        console.log(`Loading ONNX embedding model (${spec.id})...`);
      }

      // Own try/catch: with local_files_only:true, pipeline() throws when the
      // model isn't cached locally (fresh installs, sandboxed/offline test
      // environments). That failure must fall through to the fallback chain
      // below, not bail out of the whole function via the outer catch — the
      // outer catch returns without ever setting embeddingModelState, which
      // left it null and crashed every generateEmbedding() caller with
      // "Cannot read properties of null (reading 'model')".
      try {
        const { pipeline } = transformers;
        // dtype pinned to q8, matching memory-bridge-backend.ts's loadEmbedder(). Since
        // transformers v4 the default is fp32 (`onnx/model.onnx`), which the
        // provisioning step never fetches — leaving it unset made every load
        // here fail with local_files_only and silently drop to hash-fallback.
        const embedder = await pipeline('feature-extraction', spec.id, {
          dtype: spec.dtype,
          local_files_only: true,
          ...onnxThreadOptions(),
        });

        embeddingModelState = {
          loaded: true,
          model: embedder,
          tokenizer: null,
          dimensions: spec.dims,
        };

        return {
          success: true,
          dimensions: spec.dims,
          modelName: spec.id,
          loadTime: Date.now() - startTime,
        };
      } catch (err) {
        if (verbose) {
          console.log(
            `ONNX model not available locally (${err instanceof Error ? err.message : String(err)}) — falling back.`,
          );
        }
      }
    }

    // No ONNX model available - use fallback
    embeddingModelState = {
      loaded: true,
      model: null, // Will use simple hash-based fallback
      tokenizer: null,
      dimensions: 128, // Smaller fallback dimensions
    };

    return {
      success: true,
      dimensions: 128,
      modelName: 'hash-fallback',
      loadTime: Date.now() - startTime,
    };
  } catch (error) {
    return {
      success: false,
      dimensions: 0,
      modelName: 'none',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Generate real embedding for text
 * Uses ONNX model if available, falls back to deterministic hash
 */
export async function generateEmbedding(
  text: string,
  options?: { kind?: EmbedKind },
): Promise<{
  embedding: number[];
  dimensions: number;
  model: string;
}> {
  const kind: EmbedKind = options?.kind ?? 'document';
  // Cap input text — caller may pass arbitrarily large content. Without this
  // cap, the hash-fallback below burns O(text.length × dimension) sin() calls
  // per call, and ONNX tokenization can saturate memory on multi-MB inputs.
  if (typeof text !== 'string') text = String(text ?? '');
  if (text.length > 16 * 1024) text = text.slice(0, 16 * 1024);

  // ADR-053: Try SQLite-backed memory bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeGenerateEmbedding(text, undefined, kind);
    if (bridgeResult) return bridgeResult;
  }

  // Ensure model is loaded
  if (!embeddingModelState?.loaded) {
    await loadEmbeddingModel();
  }

  // Defensive: loadEmbeddingModel() is expected to always set
  // embeddingModelState (even on failure, via the hash-fallback branch), but
  // don't crash the caller if some future code path breaks that contract —
  // fall straight to the hash-based embedding instead.
  const state = embeddingModelState;

  // Use ONNX model if available
  if (state?.model && typeof (state.model as any) === 'function') {
    try {
      const inputText = formatEmbeddingInput(text, kind);
      const output = await (state.model as any)(inputText, { pooling: 'cls', normalize: true });
      // Handle both @xenova/transformers (output.data) and monovector (plain array) formats
      const embedding = output?.data
        ? Array.from(output.data as Float32Array)
        : Array.isArray(output)
          ? output
          : null;
      if (embedding) {
        return {
          embedding,
          dimensions: embedding.length,
          model: 'onnx',
        };
      }
    } catch {
      // Fall through to fallback
    }
  }

  // Deterministic hash-based fallback (for testing/demo without ONNX)
  const dimensions = state?.dimensions ?? 128;
  const embedding = generateHashEmbedding(text, dimensions);
  return {
    embedding,
    dimensions,
    model: 'hash-fallback',
  };
}

/**
 * Generate embeddings for multiple texts
 * Uses parallel execution for API-based providers (2-4x faster)
 * Note: Local ONNX inference is CPU-bound, so parallelism has limited benefit
 *
 * @param texts - Array of texts to embed
 * @param options - Batch options
 * @returns Array of embedding results with timing info
 */
export async function generateBatchEmbeddings(
  texts: string[],
  options?: {
    concurrency?: number; // Max concurrent embeddings (default: all)
    onProgress?: (completed: number, total: number) => void;
  },
): Promise<{
  results: Array<{ text: string; embedding: number[]; dimensions: number; model: string }>;
  totalTime: number;
  avgTime: number;
}> {
  const { concurrency = texts.length, onProgress } = options || {};
  const startTime = Date.now();

  // Ensure model is loaded first (prevents cold start in parallel)
  if (!embeddingModelState?.loaded) {
    await loadEmbeddingModel();
  }

  // Process in parallel with optional concurrency limit
  if (concurrency >= texts.length) {
    // Full parallelism
    const embeddings = await Promise.all(
      texts.map(async (text, i) => {
        const result = await generateEmbedding(text);
        onProgress?.(i + 1, texts.length);
        return { text, ...result };
      }),
    );

    const totalTime = Date.now() - startTime;
    return {
      results: embeddings,
      totalTime,
      avgTime: totalTime / texts.length,
    };
  }

  // Limited concurrency using chunking
  const results: Array<{ text: string; embedding: number[]; dimensions: number; model: string }> =
    [];
  let completed = 0;

  for (let i = 0; i < texts.length; i += concurrency) {
    const chunk = texts.slice(i, i + concurrency);
    const chunkResults = await Promise.all(
      chunk.map(async (text) => {
        const result = await generateEmbedding(text);
        completed++;
        onProgress?.(completed, texts.length);
        return { text, ...result };
      }),
    );
    results.push(...chunkResults);
  }

  const totalTime = Date.now() - startTime;
  return {
    results,
    totalTime,
    avgTime: totalTime / texts.length,
  };
}

/**
 * Generate deterministic hash-based embedding
 * Not semantic, but deterministic and useful for testing
 */
export function generateHashEmbedding(text: string, dimensions: number): number[] {
  const embedding: number[] = new Array(dimensions).fill(0);

  // Simple hash-based approach for reproducibility
  const words = text.toLowerCase().split(/\s+/);

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    for (let j = 0; j < word.length; j++) {
      const charCode = word.charCodeAt(j);
      const idx = (charCode * (i + 1) * (j + 1)) % dimensions;
      embedding[idx] += Math.sin(charCode * 0.1) * 0.1;
    }
  }

  // Normalize to unit vector
  const magnitude = Math.sqrt(embedding.reduce((sum, v) => sum + v * v, 0)) || 1;
  return embedding.map((v) => v / magnitude);
}
