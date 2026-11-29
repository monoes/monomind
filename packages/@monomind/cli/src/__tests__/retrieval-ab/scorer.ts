/** A cross-encoder as one function: query and passage to a score in 0..1. */

import { join } from 'node:path';
import { ettinHeadLogit, loadEttinHead } from '../../memory/reranker-head.js';
import type { Transformers } from '../../utils/transformers-loader.js';
import { modelsDir } from './env.js';
import { loadOptions, modelSource, type RerankerSpec } from './models.js';

export type Scorer = (query: string, passage: string) => Promise<number>;

export const ettinHeadDir = (): string => join(modelsDir(), 'ettin-head');

/** Tokenisation and scoring as `loadReranker` does them in the product. */
export async function loadScorer(
  hf: Transformers,
  spec: RerankerSpec,
  download = false,
): Promise<Scorer> {
  const { name, from } = modelSource(spec, download);
  const tokenizer = await hf.AutoTokenizer.from_pretrained(name, from);
  const head = spec.kind === 'ettin-head' ? loadEttinHead(ettinHeadDir()) : null;
  const factory = head ? hf.AutoModel : hf.AutoModelForSequenceClassification;
  const model = await factory.from_pretrained(name, { ...from, ...loadOptions(spec) });
  return async (query, passage) => {
    const inputs = await tokenizer(query, { text_pair: passage, padding: true, truncation: true });
    const output = await model(inputs);
    const logit = head
      ? ettinHeadLogit(head, output.last_hidden_state.data as Float32Array)
      : (output.logits.data as Float32Array)[0];
    return 1 / (1 + Math.exp(-logit));
  };
}
