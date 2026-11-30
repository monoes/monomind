/**
 * The cross-encoder reranker: which of its files are on disk, and how it is
 * loaded. Search loads it from disk only; the explicit download loads it the
 * same way with the network allowed, which is also its proof that it works.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { missingModelFiles } from '@monoes/monograph/model-weights';
import { type Transformers, transformersCacheDir } from '../utils/transformers-loader.js';
import {
  BRIDGE_RERANKER_MODEL,
  ETTIN_HEAD_DIRNAME,
  ETTIN_HEAD_FILES,
  ettinHeadLogit,
  loadEttinHead,
  type RerankerSource,
  rerankerModelsDir,
  resolveRerankerSource,
} from './reranker-head.js';

/** Approximate download size, used only for prompt/UX copy. */
export const RERANKER_SIZE_LABEL = '~132 MB';

export interface RerankerScorer {
  /** Relevance of `passage` to `query`, 0 to 1. */
  score(query: string, passage: string): Promise<number>;
  dispose(): Promise<void>;
}

/**
 * The files the reranker still needs before search can score offline; empty
 * when it can (a self-exported ONNX needs none of them).
 */
export function missingRerankerFiles(
  cacheDir: string | null = transformersCacheDir(),
  modelsDir: string = rerankerModelsDir(),
): string[] {
  if (resolveRerankerSource(modelsDir)?.kind === 'export') return [];
  return [
    ...missingModelFiles(cacheDir, BRIDGE_RERANKER_MODEL, 'fp32'),
    ...ETTIN_HEAD_FILES.filter((f) => !existsSync(join(modelsDir, ETTIN_HEAD_DIRNAME, f))),
  ];
}

/** Load tokenizer, model and (for the upstream encoder) the JS head. `opts` go
 *  to `from_pretrained`: `local_files_only`, or the revision to fetch. */
export async function loadRerankerScorer(
  hf: Transformers,
  source: RerankerSource,
  opts: Record<string, unknown>,
): Promise<RerankerScorer> {
  const head = source.kind === 'head' ? loadEttinHead(source.dir) : null;
  const name = head ? BRIDGE_RERANKER_MODEL : source.dir;
  const tokenizer = await hf.AutoTokenizer.from_pretrained(name, opts);
  const model = head
    ? await hf.AutoModel.from_pretrained(name, { ...opts, dtype: 'fp32' })
    : await hf.AutoModelForSequenceClassification.from_pretrained(name, opts);
  return {
    async score(query, passage) {
      const inputs = await tokenizer(query, {
        text_pair: passage,
        padding: true,
        truncation: true,
      });
      const output = await model(inputs);
      // The export has num_labels=1: a [1,1] regression score.
      const logit = head
        ? ettinHeadLogit(head, output.last_hidden_state.data as Float32Array)
        : (output.logits.data as Float32Array)[0];
      return 1 / (1 + Math.exp(-logit));
    },
    async dispose() {
      await model?.dispose?.();
    },
  };
}
