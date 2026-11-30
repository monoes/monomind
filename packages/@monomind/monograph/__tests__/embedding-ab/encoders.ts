/**
 * Every candidate behind one interface: texts in, one or more unit vectors out.
 * `dense` and `static` give one vector per text; `late` gives one per token.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTransformers } from '../../../cli/src/utils/transformers-loader.js';
import { type ModelSpec, modelDir, SESSION_OPTIONS } from './models.js';

/** `vectors` rows of `dim` values each, for every pooling the spec keeps. */
export interface Encoded {
  vectors: number;
  pooled: Record<string, Float32Array>;
}

export interface Encoder {
  documents(texts: string[]): Promise<Encoded[]>;
  /** `prompt` is one of the spec's query prompts. */
  query(text: string, prompt: string): Promise<Encoded>;
}

function normalize(v: Float32Array, from = 0, to = v.length): Float32Array {
  let sum = 0;
  for (let i = from; i < to; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum) || 1;
  for (let i = from; i < to; i++) v[i] /= norm;
  return v;
}

type Tensor = { data: Float32Array; dims: number[] };

async function runtime() {
  const hf = await loadTransformers({ install: false });
  hf.env.allowRemoteModels = false;
  return hf;
}

async function dense(s: ModelSpec): Promise<Encoder> {
  const hf = await runtime();
  const dir = modelDir(s);
  const from = { local_files_only: true };
  let config: Record<string, unknown> | undefined;
  if (s.textOnly) {
    // As the model card says for text only: the vision and audio encoders are not loaded.
    config = await hf.AutoConfig.from_pretrained(dir, from);
    config!.vision_config = null;
    config!.audio_config = null;
  }
  const tokenizer = await hf.AutoTokenizer.from_pretrained(dir, from);
  const model = await hf.AutoModel.from_pretrained(dir, {
    ...from,
    dtype: s.dtype,
    session_options: SESSION_OPTIONS,
    ...(s.rootOnnx ? { subfolder: '' } : {}),
    ...(config ? { config } : {}),
  });

  const run = async (texts: string[]): Promise<Encoded[]> => {
    const inputs = await tokenizer(texts, { padding: true, truncation: true });
    const output = (await model(inputs)) as Record<string, Tensor>;
    const mask = inputs.attention_mask.data as BigInt64Array;
    const length = mask.length / texts.length;
    return texts.map((_, row) => {
      const pooled: Record<string, Float32Array> = {};
      for (const pooling of s.pooling!) {
        if (pooling === 'sentence') {
          const t = output.sentence_embedding;
          const dim = t.dims.at(-1)!;
          pooled[pooling] = normalize(t.data.slice(row * dim, (row + 1) * dim));
          continue;
        }
        const t = (output.last_hidden_state ?? Object.values(output)[0]) as Tensor;
        const [, tokens, dim] = t.dims;
        const start = row * tokens * dim;
        if (pooling === 'cls') {
          pooled[pooling] = normalize(t.data.slice(start, start + dim));
          continue;
        }
        const mean = new Float32Array(dim);
        for (let i = 0; i < tokens; i++) {
          if (!mask[row * length + i]) continue;
          for (let d = 0; d < dim; d++) mean[d] += t.data[start + i * dim + d];
        }
        pooled[pooling] = normalize(mean);
      }
      return { vectors: 1, pooled };
    });
  };
  return {
    documents: (texts) => run(texts.map((t) => s.documentPrefix + t)),
    query: async (text, prompt) => (await run([prompt + text]))[0],
  };
}

/** The `F16`/`F32`/`I64` tensors of a safetensors file. */
function safetensors(file: string): Map<string, { dtype: string; shape: number[]; bytes: Buffer }> {
  const buffer = readFileSync(file);
  const headerBytes = Number(buffer.readBigUInt64LE(0));
  const header = JSON.parse(buffer.subarray(8, 8 + headerBytes).toString('utf8')) as Record<
    string,
    { dtype: string; shape: number[]; data_offsets: [number, number] }
  >;
  const data = 8 + headerBytes;
  return new Map(
    Object.entries(header)
      .filter(([name]) => name !== '__metadata__')
      .map(([name, t]) => [
        name,
        { ...t, bytes: buffer.subarray(data + t.data_offsets[0], data + t.data_offsets[1]) },
      ]),
  );
}

function numbers(t: { dtype: string; bytes: Buffer }): ArrayLike<number> {
  const copy = new Uint8Array(t.bytes).buffer;
  if (t.dtype === 'F16') return new Float16Array(copy);
  if (t.dtype === 'F32') return new Float32Array(copy);
  if (t.dtype === 'F64') return new Float64Array(copy);
  if (t.dtype === 'I64') return Array.from(new BigInt64Array(copy), Number);
  if (t.dtype === 'I32') return new Int32Array(copy);
  throw new Error(`unsupported safetensors dtype ${t.dtype}`);
}

/**
 * model2vec inference: token ids without special or unknown tokens, at most 512
 * of them, each row looked up (through `mapping`) and scaled by `weights` when
 * the file has those, then the mean, normalised.
 */
async function staticModel(s: ModelSpec): Promise<Encoder> {
  const hf = await runtime();
  const dir = modelDir(s);
  const json = JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8'));
  const tokenizer = new hf.PreTrainedTokenizer(json, {});
  const tensors = safetensors(join(dir, 'model.safetensors'));
  const table = tensors.get('embeddings')!;
  const [rows, dim] = table.shape;
  const matrix = Float32Array.from(numbers(table));
  const weights = tensors.has('weights') ? numbers(tensors.get('weights')!) : null;
  const mapping = tensors.has('mapping') ? numbers(tensors.get('mapping')!) : null;
  const unknown = json.model.unk_token ? json.model.vocab[json.model.unk_token] : json.model.unk_id;

  const one = (text: string): Encoded => {
    const ids = (tokenizer.encode(text, { add_special_tokens: false }) as number[])
      .filter((id) => id !== unknown)
      .slice(0, 512);
    const mean = new Float32Array(dim);
    for (const id of ids) {
      const row = mapping ? mapping[id] : id;
      if (row >= rows) throw new Error(`token ${id} has no row`);
      const weight = weights ? weights[id] : 1;
      for (let d = 0; d < dim; d++) mean[d] += weight * matrix[row * dim + d];
    }
    return { vectors: 1, pooled: { default: normalize(mean) } };
  };
  console.log('static tensors', [...tensors].map(([n, t]) => `${n} ${t.dtype} ${t.shape}`));
  return {
    documents: async (texts) => texts.map(one),
    query: async (text) => one(text),
  };
}

/**
 * ColBERT inference as PyLate does it: lower-cased text, the `[Q]`/`[D]` marker
 * token after `[CLS]`, no query expansion, punctuation dropped from documents,
 * every token vector normalised.
 */
async function late(s: ModelSpec): Promise<Encoder> {
  const hf = await runtime();
  const dir = modelDir(s);
  const settings = JSON.parse(readFileSync(join(dir, 'onnx_config.json'), 'utf8')) as {
    query_length: number;
    document_length: number;
    query_prefix_id: number;
    document_prefix_id: number;
    pad_token_id: number;
    skiplist_words: string[];
    embedding_dim: number;
  };
  const from = { local_files_only: true };
  const tokenizer = await hf.AutoTokenizer.from_pretrained(dir, from);
  const model = await hf.AutoModel.from_pretrained(dir, {
    ...from,
    subfolder: '',
    model_file_name: s.modelFile,
    dtype: 'fp32',
    session_options: SESSION_OPTIONS,
  });
  const skip = new Set(
    settings.skiplist_words.flatMap((w) =>
      tokenizer.encode(w, { add_special_tokens: false }),
    ) as number[],
  );

  const run = async (texts: string[], query: boolean): Promise<Encoded[]> => {
    const limit = query ? settings.query_length : settings.document_length;
    const marker = query ? settings.query_prefix_id : settings.document_prefix_id;
    const sequences = texts.map((t) => {
      const ids = tokenizer.encode(t.toLowerCase()) as number[];
      // One slot is kept for the marker; the closing token survives truncation.
      const cut = ids.length > limit - 1 ? [...ids.slice(0, limit - 2), ids.at(-1)!] : ids;
      return [cut[0], marker, ...cut.slice(1)];
    });
    const length = Math.max(...sequences.map((x) => x.length));
    const ids = new BigInt64Array(texts.length * length).fill(BigInt(settings.pad_token_id));
    const mask = new BigInt64Array(texts.length * length);
    sequences.forEach((seq, row) =>
      seq.forEach((id, i) => {
        ids[row * length + i] = BigInt(id);
        mask[row * length + i] = 1n;
      }),
    );
    const dims = [texts.length, length];
    const output = (await model({
      input_ids: new hf.Tensor('int64', ids, dims),
      attention_mask: new hf.Tensor('int64', mask, dims),
    })) as Record<string, Tensor>;
    const t = Object.values(output)[0];
    const dim = t.dims.at(-1)!;
    if (dim !== settings.embedding_dim) throw new Error(`token vectors have ${dim} values`);
    return sequences.map((seq, row) => {
      const kept = seq.map((_, i) => i).filter((i) => query || !skip.has(seq[i]));
      const data = new Float32Array(kept.length * dim);
      kept.forEach((i, n) => {
        const start = (row * length + i) * dim;
        data.set(t.data.subarray(start, start + dim), n * dim);
        normalize(data, n * dim, (n + 1) * dim);
      });
      return { vectors: kept.length, pooled: { default: data } };
    });
  };
  return {
    documents: (texts) => run(texts, false),
    query: async (text) => (await run([text], true))[0],
  };
}

export function loadEncoder(s: ModelSpec): Promise<Encoder> {
  if (s.kind === 'static') return staticModel(s);
  return s.kind === 'late' ? late(s) : dense(s);
}

/** The pooled outputs a spec stores, documented one first. */
export const poolings = (s: ModelSpec): string[] => s.pooling ?? ['default'];
