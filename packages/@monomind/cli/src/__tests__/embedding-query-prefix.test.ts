/**
 * Commit (1): Asymmetric embedQuery vs embedDocument for the default 384d tier
 * (`Snowflake/snowflake-arctic-embed-xs`) while keeping documents unprefixed
 * (no re-index required) and the opt-in `high` tier (`gte-modernbert-base`)
 * byte-identical.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  cacheDir: '',
  inputs: [] as Array<{ model: string; text: string }>,
}));

const WEIGHTS: Record<string, string> = {
  q8: 'onnx/model_quantized.onnx',
  fp32: 'onnx/model.onnx',
};

const DIMS: Record<string, number> = {
  'Snowflake/snowflake-arctic-embed-xs': 384,
  'Alibaba-NLP/gte-modernbert-base': 768,
};

function seedModel(cacheDir: string, model: string, dtype: string): void {
  for (const rel of ['config.json', 'tokenizer.json', 'tokenizer_config.json', WEIGHTS[dtype]]) {
    const p = join(cacheDir, model, rel);
    if (existsSync(p)) continue;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{}');
    if (rel.startsWith('onnx/')) truncateSync(p, 2_000_000);
  }
}

/** Deterministic vector that differs whenever `text` differs (sensitive to prefix). */
function deterministicVec(text: string, dim: number): Float32Array {
  const vec = new Float32Array(dim);
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
    vec[i % dim] += ((h >>> 0) % 1000) / 1000;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  transformersCacheDir: () => state.cacheDir,
  loadTransformers: async () => ({
    env: { cacheDir: state.cacheDir },
    pipeline: async (_task: string, model: string) => {
      const dim = DIMS[model] ?? 384;
      return Object.assign(
        async (text: string) => {
          state.inputs.push({ model, text });
          return { data: deterministicVec(text, dim) };
        },
        { dispose: async () => {} },
      );
    },
  }),
}));

import { generateEmbedding } from '../memory/embedding-operations.js';
import {
  ARCTIC_QUERY_PREFIX,
  formatEmbeddingInput,
  loadLocalEmbedder,
} from '../memory/local-embedder.js';
import {
  bridgeEmbedDocument,
  bridgeEmbedQuery,
  bridgeSearchEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { tempStoreDir } from './temp-store.js';

const SAVED_TIER = process.env.MONOMIND_EMBEDDING_TIER;
const SAVED_MODEL = process.env.MONOMIND_EMBEDDING_MODEL;
const SAVED_NO_LOCAL = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

let cacheRoot = '';
let storeDir = '';

describe('asymmetric embedQuery vs embedDocument (384d default tier)', () => {
  beforeEach(async () => {
    await shutdownBridge();
    state.inputs.length = 0;
    process.env.MONOMIND_EMBEDDING_TIER = 'fast';
    delete process.env.MONOMIND_EMBEDDING_MODEL;
    delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    if (!cacheRoot) {
      cacheRoot = mkdtempSync(join(realpathSync(tmpdir()), 'mm-qprefix-cache-'));
      state.cacheDir = cacheRoot;
      seedModel(cacheRoot, 'Snowflake/snowflake-arctic-embed-xs', 'q8');
      seedModel(cacheRoot, 'Alibaba-NLP/gte-modernbert-base', 'q8');
    }
    if (!storeDir) storeDir = tempStoreDir('qprefix-store-');
  });

  afterAll(async () => {
    await shutdownBridge();
    if (SAVED_TIER === undefined) delete process.env.MONOMIND_EMBEDDING_TIER;
    else process.env.MONOMIND_EMBEDDING_TIER = SAVED_TIER;
    if (SAVED_MODEL === undefined) delete process.env.MONOMIND_EMBEDDING_MODEL;
    else process.env.MONOMIND_EMBEDDING_MODEL = SAVED_MODEL;
    if (SAVED_NO_LOCAL === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = SAVED_NO_LOCAL;
    if (cacheRoot) rmSync(cacheRoot, { recursive: true, force: true });
    if (storeDir) rmSync(storeDir, { recursive: true, force: true });
  });

  it('prepends ARCTIC_QUERY_PREFIX only for queries on fast tier, never for documents', async () => {
    expect(formatEmbeddingInput('hello', 'document', 'fast')).toBe('hello');
    expect(formatEmbeddingInput('hello', 'query', 'fast')).toBe(`${ARCTIC_QUERY_PREFIX}hello`);

    const emb = await loadLocalEmbedder({ install: false });
    const docVec = await emb.embedDocument('pricing funnel');
    const queryVec = await emb.embedQuery('pricing funnel');

    expect(state.inputs.map((i) => i.text)).toEqual([
      'pricing funnel',
      `${ARCTIC_QUERY_PREFIX}pricing funnel`,
    ]);
    // Query and document embeddings for the same text must never share a cache entry or vector.
    expect(Array.from(docVec)).not.toEqual(Array.from(queryVec));
  });

  it('keeps high tier (gte-modernbert-base) byte-identical for both documents and queries', async () => {
    process.env.MONOMIND_EMBEDDING_TIER = 'high';
    expect(formatEmbeddingInput('hello', 'document', 'high')).toBe('hello');
    expect(formatEmbeddingInput('hello', 'query', 'high')).toBe('hello');

    const emb = await loadLocalEmbedder({ install: false });
    const docVec = await emb.embedDocument('pricing funnel');
    const queryVec = await emb.embedQuery('pricing funnel');

    expect(state.inputs.map((i) => i.text)).toEqual(['pricing funnel', 'pricing funnel']);
    expect(Array.from(docVec)).toEqual(Array.from(queryVec));
  });

  it('stores documents unprefixed (no re-index needed) and prefixes queries in bridgeSearchEntries', async () => {
    const docText = 'Blueberries need acidic soil between pH 4.5 and 5.5';
    const queryText = 'acidic soil for blueberries';

    const stored = await bridgeStoreEntry({
      key: 'soil-note',
      value: docText,
      namespace: 'test:prefix',
      dbPath: storeDir,
      upsert: true,
    });
    expect(stored?.success).toBe(true);

    // Every stored document text passed to the model is unprefixed.
    expect(state.inputs).toEqual([{ model: 'Snowflake/snowflake-arctic-embed-xs', text: docText }]);

    state.inputs.length = 0;
    await bridgeSearchEntries({
      query: queryText,
      namespace: 'test:prefix',
      dbPath: storeDir,
      limit: 5,
    });

    // Search query is prefixed with ARCTIC_QUERY_PREFIX.
    expect(state.inputs).toEqual([
      {
        model: 'Snowflake/snowflake-arctic-embed-xs',
        text: `${ARCTIC_QUERY_PREFIX}${queryText}`,
      },
    ]);
  });

  it('exposes separate query and document helpers across bridge and embedding-operations', async () => {
    const sameText = 'same string used as both doc and query';
    const d1 = await bridgeEmbedDocument(sameText, storeDir);
    const q1 = await bridgeEmbedQuery(sameText, storeDir);
    const d2 = await generateEmbedding(sameText);
    const q2 = await generateEmbedding(sameText, { kind: 'query' });

    expect(d1?.embedding).toEqual(d2.embedding);
    expect(q1?.embedding).toEqual(q2.embedding);
    expect(d1?.embedding).not.toEqual(q1?.embedding);
    expect(state.inputs.map((i) => i.text)).toEqual([
      sameText,
      `${ARCTIC_QUERY_PREFIX}${sameText}`,
      sameText,
      `${ARCTIC_QUERY_PREFIX}${sameText}`,
    ]);
  });

  it('forwards kind=query vs document through embeddings_generate tool', async () => {
    const { embeddingsCoreTools } = await import('../mcp-tools/embeddings-tools-core.js');
    const initTool = embeddingsCoreTools.find((t) => t.name === 'embeddings_init')!;
    const genTool = embeddingsCoreTools.find((t) => t.name === 'embeddings_generate')!;
    const cwd = process.cwd();
    const proj = mkdtempSync(join(realpathSync(tmpdir()), 'mm-embtool-'));
    try {
      process.chdir(proj);
      await initTool.handler({ force: true });
      const docRes = (await genTool.handler({ text: 'alpha beta' })) as {
        success: boolean;
        embedding: number[];
      };
      const queryRes = (await genTool.handler({ text: 'alpha beta', kind: 'query' })) as {
        success: boolean;
        embedding: number[];
      };
      expect(docRes.success).toBe(true);
      expect(queryRes.success).toBe(true);
      expect(docRes.embedding).not.toEqual(queryRes.embedding);
      expect(state.inputs.map((i) => i.text)).toEqual([
        'alpha beta',
        `${ARCTIC_QUERY_PREFIX}alpha beta`,
      ]);
    } finally {
      process.chdir(cwd);
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('forwards kind=query over the embed-child JSONL protocol', async () => {
    const { childEmbedder, setEmbedChildArgv, shutdownEmbedChild } = await import(
      '../memory/embed-child-client.js'
    );
    const echoChild = join(cacheRoot, 'echo-kind-child.mjs');
    writeFileSync(
      echoChild,
      `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, kind } = JSON.parse(line);
  const v = new Float32Array([kind === 'query' ? 1 : 0, kind === 'query' ? 0 : 1]);
  process.stdout.write('__EMBED__' + JSON.stringify({ id, vector: Buffer.from(v.buffer).toString('base64') }) + '\\n');
});\n`,
    );
    try {
      setEmbedChildArgv([echoChild]);
      const d = await childEmbedder.embedDocument('same');
      const q = await childEmbedder.embedQuery('same');
      expect(Array.from(d)).toEqual([0, 1]);
      expect(Array.from(q)).toEqual([1, 0]);
    } finally {
      shutdownEmbedChild();
      setEmbedChildArgv(null);
    }
  });
});
