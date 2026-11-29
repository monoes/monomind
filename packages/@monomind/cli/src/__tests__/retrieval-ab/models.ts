/**
 * The local models the retrieval A/B compares (#908), pinned by revision.
 * All run on CPU from files on disk; `provision.ab.ts` is the only step that
 * downloads them.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ETTIN_HEAD_FILES } from '../../memory/reranker-head.js';
import { modelsDir } from './env.js';

export type Dtype = 'fp32' | 'q8' | 'q4' | 'int8' | 'uint8';

export interface ModelSpec {
  id: string;
  revision: string;
  dtype: Dtype;
  /** ONNX base name when it is not `model` (the dtype then adds no suffix). */
  modelFile?: string;
  license: string;
}

export interface EmbedderSpec extends ModelSpec {
  pooling: 'cls' | 'mean';
  /** A multimodal model of which only the text encoder is loaded. */
  textOnly?: boolean;
  /** Instruction prefixes the model card asks for. */
  queryPrefix: string;
  documentPrefix: string;
}

export interface RerankerSpec extends ModelSpec {
  /** `ettin-head`: encoder plus the JS head the product ships; `classifier`:
   *  an ONNX export that returns a logit itself. */
  kind: 'ettin-head' | 'classifier';
}

const EMBEDDING_GEMMA = {
  id: 'onnx-community/embeddinggemma-2-ONNX',
  revision: 'daa72c51243991dfcaf9f9137d2c573d8f7790c0',
  license: 'Apache-2.0',
  pooling: 'mean',
  textOnly: true,
  queryPrefix: 'task: search result | query: ',
  documentPrefix: 'title: none | text: ',
} as const;

export const EMBEDDERS: Record<string, EmbedderSpec> = {
  /** The shipped model, as the product loads it. */
  gte: {
    id: 'Alibaba-NLP/gte-modernbert-base',
    revision: 'e7f32e3c00f91d699e8c43b53106206bcc72bb22',
    dtype: 'q8',
    license: 'Apache-2.0',
    pooling: 'cls',
    queryPrefix: '',
    documentPrefix: '',
  },
  granite: {
    id: 'ibm-granite/granite-embedding-97m-multilingual-r2',
    revision: '835ad14087e140460703cf0fae09f97d469d65c2',
    dtype: 'fp32',
    modelFile: 'model_quint8_avx2',
    license: 'Apache-2.0',
    pooling: 'cls',
    queryPrefix: '',
    documentPrefix: '',
  },
  'gemma-q4': { ...EMBEDDING_GEMMA, dtype: 'q4' },
  'gemma-q8': { ...EMBEDDING_GEMMA, dtype: 'q8' },
};

const ETTIN = {
  id: 'cross-encoder/ettin-reranker-32m-v1',
  revision: 'b33e5ceb5110773ea9cf5e00c9bedc83a8c2afdd',
  license: 'Apache-2.0',
  kind: 'ettin-head',
  dtype: 'fp32',
} as const;

export const RERANKERS: Record<string, RerankerSpec> = {
  /** The shipped reranker. */
  'ettin-fp32': { ...ETTIN },
  'ettin-int8': { ...ETTIN, modelFile: 'model_qint8_avx512_vnni' },
  'rerank-mini': {
    id: 'christianengel/rerank-mini-32m',
    revision: 'fd56083720395487e5d53c23a1aad61f7738bba8',
    dtype: 'fp32',
    license: 'Apache-2.0',
    kind: 'classifier',
  },
  'horizon-q8': {
    id: 'Horizon-Labs/multilingual-reranker-small',
    revision: '23139fec6f1f448cdf89a5ac2d2c6bf5e8c7b398',
    dtype: 'q8',
    license: 'Apache-2.0',
    kind: 'classifier',
  },
};

/** Both thread pools the runs are limited to. */
export const SESSION_OPTIONS = { intraOpNumThreads: 4, interOpNumThreads: 1 };

/** What to hand `from_pretrained`: the pinned revision to download, or the
 *  directory it was downloaded into (transformers.js 4.3.2 does not find a
 *  cached pinned revision when told to use local files only). */
export function modelSource(spec: ModelSpec, download = false) {
  return download
    ? { name: spec.id, from: { revision: spec.revision } }
    : {
        name: join(modelsDir(), spec.id, spec.revision),
        from: { local_files_only: true },
      };
}

/** Session and weight options of a spec. */
export const loadOptions = (spec: ModelSpec) => ({
  dtype: spec.dtype,
  ...(spec.modelFile ? { model_file_name: spec.modelFile } : {}),
  session_options: SESSION_OPTIONS,
});

const SUFFIX: Record<Dtype, string> = {
  fp32: '',
  q8: '_quantized',
  q4: '_q4',
  int8: '_int8',
  uint8: '_uint8',
};

/** Bytes a user of this spec downloads: the files beside the weights (config,
 *  tokenizer), the one ONNX model with its data file, and the Ettin head. */
export function downloadBytes(spec: EmbedderSpec | RerankerSpec): number {
  const dir = join(modelsDir(), spec.id, spec.revision);
  const onnx = `${spec.modelFile ?? 'model'}${SUFFIX[spec.dtype]}.onnx`;
  const files = [
    ...readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(dir, e.name)),
    join(dir, 'onnx', onnx),
    join(dir, 'onnx', `${onnx}_data`),
    ...('kind' in spec && spec.kind === 'ettin-head'
      ? ETTIN_HEAD_FILES.map((f) => join(modelsDir(), 'ettin-head', f))
      : []),
  ];
  return files.filter((f) => existsSync(f)).reduce((n, f) => n + statSync(f).size, 0);
}

export function pick<T>(table: Record<string, T>, key: string): T {
  const spec = table[key];
  if (!spec) throw new Error(`unknown model "${key}"; one of ${Object.keys(table).join(', ')}`);
  return spec;
}
