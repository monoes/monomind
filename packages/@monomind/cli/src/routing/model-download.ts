/**
 * Opt-in download of the local embedding models.
 *
 * Memory and document search embed with one model, semantic routing and graph
 * search with another (see `utils/embedding-models.ts`). On a fresh install
 * both are absent and everything falls back to keyword matching. Nothing may
 * download them implicitly — this module exists so `monomind init` can ASK
 * first, and so users can fetch them via `monomind download-embeddings` (or
 * `scripts/download-embedding-model.mjs`).
 *
 * Kept dependency-light and free of CLI I/O so it is unit-testable: the
 * prompt/TTY decisions live in `embeddingDownloadDecision()`, the actual
 * download in `downloadEmbeddingModels()`.
 */

import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type EmbeddingTier, rerankerDisabled } from '../memory/memory-bridge.js';
import { missingRerankerFiles, RERANKER_SIZE_LABEL } from '../memory/reranker-scorer.js';
import {
  embeddingModelLoadError,
  embeddingModelsForTier,
  missingEmbeddingFiles,
} from '../utils/embedding-models.js';
import { isOffline, offlineErrorMessage } from '../utils/offline.mjs';
import { loadTransformers, transformersCacheDir } from '../utils/transformers-loader.js';

/** Progress of a file is reported each time it advances by this much. */
const PROGRESS_STEP = 25;

/** Approximate download size of the default models, used only for prompt/UX copy. */
export const EMBEDDING_MODELS_SIZE_LABEL = '~245 MB';
/** The same for `--tier fast`. */
export const FAST_EMBEDDING_MODELS_SIZE_LABEL = '~110 MB';

/**
 * Locate the cache directory `@huggingface/transformers` writes model weights
 * into (`~/.monomind/models` for the runtime installed in the deps dir, the
 * package's own `.cache` in a checkout), or null when the runtime is not
 * installed.
 */
export function findTransformersCacheDir(): string | null {
  return transformersCacheDir();
}

/** True when the weights of every embedding model for `tier` are already on disk. */
export function isEmbeddingModelCached(tier?: EmbeddingTier): boolean {
  const cache = findTransformersCacheDir();
  return embeddingModelsForTier(tier).every((m) => missingEmbeddingFiles(m, cache).length === 0);
}

/** What a setup run that downloads nothing says about what is missing. */
export function notDownloadedNotice(): string {
  const cache = findTransformersCacheDir();
  const missing = cache ? [] : ['the embedding runtime (@huggingface/transformers, about 500 MB)'];
  for (const model of embeddingModelsForTier()) {
    if (missingEmbeddingFiles(model, cache).length)
      missing.push(`the model for ${model.use} (${model.id})`);
  }
  if (!rerankerDisabled() && missingRerankerFiles(cache).length)
    missing.push(`the search reranker (${RERANKER_SIZE_LABEL})`);
  return (
    `◈ Embedding models not downloaded (non-interactive run). Missing: ${missing.join(', ')}. ` +
    'Setup does not install these on its own — run `monomind download-embeddings` ' +
    '(or `monomind init --with-embeddings` for memory search) to enable semantic search and routing'
  );
}

export type EmbeddingDownloadReason =
  | 'already-cached' // weights on disk — never prompt, never download
  | 'non-interactive' // no TTY or CI — skip silently apart from a hint
  | 'prompt'; // interactive and missing — ask the user

/**
 * Pure decision for the init-time download prompt, kept separate from I/O so
 * tests can drive it with stubbed TTY/CI values.
 */
export function embeddingDownloadDecision(input: {
  cached: boolean;
  stdinTTY: boolean;
  stdoutTTY: boolean;
  ci: boolean;
}): EmbeddingDownloadReason {
  if (input.cached) return 'already-cached';
  if (!input.stdinTTY || !input.stdoutTTY || input.ci) return 'non-interactive';
  return 'prompt';
}

const UNUSABLE = '.unusable';

/** Moves a model's cached files out of the way, so the runtime fetches them
 *  again; they come back if it cannot. */
export function setAside(modelDir: string, files: string[]) {
  const moved = files.map((file) => join(modelDir, file)).filter((file) => existsSync(file));
  for (const file of moved) renameSync(file, `${file}${UNUSABLE}`);
  return {
    restore: () => {
      for (const file of moved) renameSync(`${file}${UNUSABLE}`, file);
    },
    discard: () => {
      for (const file of moved) rmSync(`${file}${UNUSABLE}`, { force: true });
    },
  };
}

/** The runtime's `progress_callback`, as readable lines. */
export function progressReporter(onProgress?: (line: string) => void) {
  const seen = new Set<string>();
  // The runtime reports every received block: one line each filled the log.
  const reported = new Map<string, number>();
  return (p: { status?: string; file?: string; progress?: number }): void => {
    if (!onProgress || !p) return;
    if (p.status === 'downloading' && p.file && !seen.has(p.file)) {
      seen.add(p.file);
      onProgress(`Downloading ${p.file}...`);
    } else if (p.status === 'progress' && p.file && typeof p.progress === 'number') {
      const step = Math.floor(p.progress / PROGRESS_STEP) * PROGRESS_STEP;
      if (step <= (reported.get(p.file) ?? 0)) return;
      reported.set(p.file, step);
      onProgress(`Downloading ${p.file}... ${step}%`);
    } else if (p.status === 'done' && p.file) {
      onProgress(`Downloaded ${p.file}`);
    }
  };
}

/**
 * Make every embedding model loadable from the cache: fetch what is not on disk
 * (installing the runtime first when it is missing), and fetch again a model
 * whose files are there and do not load. Each is verified by loading its
 * feature-extraction pipeline. Progress is reported via the optional
 * `onProgress` callback (human-readable lines). Returns the models fetched.
 *
 * Throws when the runtime is unavailable, a download fails, or a model's files
 * are still missing afterwards — callers decide how to present that. A model
 * that could not be fetched again keeps the files it had.
 */
export async function downloadEmbeddingModels(
  onProgress?: (line: string) => void,
  options?: { tier?: EmbeddingTier },
): Promise<{ fetched: string[] }> {
  if (isOffline()) {
    throw new Error(offlineErrorMessage('download embedding models'));
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let hf: any;
  try {
    hf = await loadTransformers({ retry: true });
  } catch (err) {
    throw new Error(
      `The embedding runtime (@huggingface/transformers) is not available: ${(err as Error).message}`,
    );
  }

  const cacheDir: string | null = hf.env?.cacheDir ?? findTransformersCacheDir();
  const fetched: string[] = [];
  for (const model of embeddingModelsForTier(options?.tier)) {
    let aside: ReturnType<typeof setAside> | undefined;
    if (cacheDir && missingEmbeddingFiles(model, cacheDir).length === 0) {
      const broken = await embeddingModelLoadError(hf, model);
      if (!broken) continue;
      onProgress?.(`${model.id} is on disk but cannot be loaded (${broken})`);
      // With no cache dir every file the model needs counts as missing.
      aside = setAside(join(cacheDir, model.id), missingEmbeddingFiles(model, null));
    }
    onProgress?.(`Fetching ${model.id} (${model.use})...`);
    try {
      const pipe = await hf.pipeline('feature-extraction', model.id, {
        revision: 'main',
        dtype: model.dtype,
        progress_callback: progressReporter(onProgress),
      });
      await pipe?.dispose?.();
      const missing = missingEmbeddingFiles(model, cacheDir);
      if (missing.length)
        throw new Error(`${model.id} is still missing ${missing.join(', ')} under ${cacheDir}`);
    } catch (e) {
      aside?.restore();
      throw e;
    }
    aside?.discard();
    fetched.push(model.id);
  }
  return { fetched };
}
