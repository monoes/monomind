/**
 * Whether a local embedding model can actually be loaded from disk.
 *
 * A model directory is not a model: an interrupted or refused download leaves
 * one holding only `config.json`. This is the one rule for "the model is
 * cached", shared by the graph embedder here and, through the
 * `@monoes/monograph/model-weights` export, by the CLI's `doctor`,
 * `download-embeddings` and memory model loader (#894). Node built-ins only, so
 * importing it costs nothing.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';

export type ModelDtype = 'fp32' | 'q8';

/** The ONNX file transformers.js opens for each dtype. */
const WEIGHT_FILES: Record<ModelDtype, string> = {
  fp32: 'onnx/model.onnx',
  q8: 'onnx/model_quantized.onnx',
};
const SUPPORT_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json'];
/** Real weights are tens of MB; anything this small is an error page or an LFS pointer. */
const MIN_WEIGHT_BYTES = 1_000_000;

function usable(path: string, minBytes: number): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > minBytes;
  } catch {
    return false;
  }
}

/**
 * The files `model` still needs under a transformers.js cache directory before
 * it can load offline; empty when it can.
 */
export function missingModelFiles(
  cacheDir: string | null | undefined,
  model: string,
  dtype: ModelDtype,
): string[] {
  const weights = WEIGHT_FILES[dtype];
  return [...SUPPORT_FILES, weights].filter(
    (file) =>
      !cacheDir || !usable(join(cacheDir, model, file), file === weights ? MIN_WEIGHT_BYTES : 0),
  );
}
