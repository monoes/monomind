/**
 * The local models the code-embedding A/B compares (#887), pinned by revision.
 * All run on CPU from files on disk; `provision.ab.ts` is the only step that
 * uses the network.
 */

import { join } from 'node:path';
import { abDir } from '../../../cli/src/__tests__/retrieval-ab/env.js';

/** How a model turns text into something comparable. */
export type Kind =
  /** One vector from a transformers.js ONNX model. */
  | 'dense'
  /** One vector as the mean of per-token table rows (model2vec). */
  | 'static'
  /** One vector per token, compared with MaxSim (ColBERT). */
  | 'late';

export interface ModelSpec {
  id: string;
  revision: string;
  kind: Kind;
  /** From the repository's licence metadata (or its README where it has none). */
  license: string;
  /** What one configuration downloads. */
  files: string[];
  /** Stored vector length (per token for `late`). */
  dim: number;
  /** Pooled outputs to keep from one forward pass; the first is the documented one. */
  pooling?: ('cls' | 'mean' | 'sentence')[];
  dtype?: 'fp32' | 'q4' | 'q8';
  modelFile?: string;
  /** The ONNX file sits at the repository root, not under `onnx/`. */
  rootOnnx?: boolean;
  /** A multimodal model of which only the text encoder is loaded. */
  textOnly?: boolean;
  /** Query prompts to compare on dev; the first is the model card's default. */
  queryPrompts: Record<string, string>;
  documentPrefix: string;
}

const TOKENIZER = ['config.json', 'tokenizer.json', 'tokenizer_config.json'];
const BERT_FILES = [...TOKENIZER, 'special_tokens_map.json', 'vocab.txt'];
const CODERANK_PROMPT = 'Represent this query for searching relevant code: ';

export const MODELS: Record<string, ModelSpec> = {
  /** The shipped model, loaded as `createTransformersEmbedder` loads it. */
  arctic: {
    id: 'Snowflake/snowflake-arctic-embed-xs',
    revision: 'd8c86521100d3556476a063fc2342036d45c106f',
    kind: 'dense',
    license: 'Apache-2.0 (README; no licence field in the metadata)',
    files: [...BERT_FILES, 'onnx/model.onnx'],
    dim: 384,
    pooling: ['cls'],
    dtype: 'fp32',
    queryPrompts: { default: 'Represent this sentence for searching relevant passages: ' },
    documentPrefix: '',
  },
  gemma: {
    id: 'onnx-community/embeddinggemma-2-ONNX',
    revision: 'daa72c51243991dfcaf9f9137d2c573d8f7790c0',
    kind: 'dense',
    license: 'Apache-2.0',
    files: [
      'config.json',
      'tokenizer.json',
      'tokenizer_config.json',
      'onnx/model_q4.onnx',
      'onnx/model_q4.onnx_data',
    ],
    dim: 768,
    pooling: ['sentence'],
    dtype: 'q4',
    textOnly: true,
    queryPrompts: {
      search: 'task: search result | query: ',
      code: 'task: code retrieval | query: ',
    },
    documentPrefix: 'title: none | text: ',
  },
  coderank: {
    // A third party's int8 export of nomic-ai/CodeRankEmbed, which ships no ONNX.
    id: 'mrsladoje/CodeRankEmbed-onnx-int8',
    revision: 'e74f446dc6e67e29fcee77213472c142f73a6bbb',
    kind: 'dense',
    license: 'MIT',
    files: [...BERT_FILES, 'onnx/model.onnx'],
    dim: 768,
    // Upstream's pooling config says CLS; several exports say mean.
    pooling: ['cls', 'mean'],
    dtype: 'fp32',
    queryPrompts: { default: CODERANK_PROMPT },
    documentPrefix: '',
  },
  /** Not a candidate: a second author's fp32 export, to check the int8 one against. */
  'coderank-fp32': {
    id: 'zuliaio/coderankembed-onnx',
    revision: '72d8b338380c0b83d02b1e38b40b7b778c1c8703',
    kind: 'dense',
    license: 'MIT',
    files: [...BERT_FILES, 'model.onnx'],
    dim: 768,
    pooling: ['cls', 'mean'],
    dtype: 'fp32',
    rootOnnx: true,
    queryPrompts: { default: CODERANK_PROMPT },
    documentPrefix: '',
  },
  potion: {
    id: 'minishlab/potion-code-16M-v2',
    revision: 'e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b',
    kind: 'static',
    license: 'MIT',
    files: ['config.json', 'tokenizer.json', 'model.safetensors'],
    dim: 256,
    queryPrompts: { default: '' },
    documentPrefix: '',
  },
  lateon: {
    id: 'lightonai/LateOn-Code-edge',
    revision: '4bcdf5ed93f791259eb130b577a240f753d68dd8',
    kind: 'late',
    license: 'Apache-2.0',
    files: [
      ...TOKENIZER,
      'special_tokens_map.json',
      'onnx_config.json',
      'model_int8.onnx',
    ],
    dim: 48,
    modelFile: 'model_int8',
    rootOnnx: true,
    queryPrompts: { default: '' },
    documentPrefix: '',
  },
};

export function spec(key: string): ModelSpec {
  const found = MODELS[key];
  if (!found) throw new Error(`unknown model "${key}"; one of ${Object.keys(MODELS).join(', ')}`);
  return found;
}

export const modelDir = (s: ModelSpec): string => join(abDir(), 'models', s.id, s.revision);

/** Both thread pools the runs are limited to. */
export const SESSION_OPTIONS = { intraOpNumThreads: 4, interOpNumThreads: 1 };
