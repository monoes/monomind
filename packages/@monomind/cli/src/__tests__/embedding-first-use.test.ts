/**
 * Tests for Opportunity 9 (Part 1):
 * - Default 384d quantized embedding model (Snowflake/snowflake-arctic-embed-xs, q8)
 * - Opt-in high-accuracy tier (Alibaba-NLP/gte-modernbert-base, 768d, q8)
 * - First-use auto-provisioning behind MONOMIND_NO_AUTO_INSTALL=1, never blocking
 *   CI or org runs, failing soft to FTS5 / keyword search with cooldown.
 *
 * Uses mocked transformers pipeline — never downloads real weights.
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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  cacheDir: '',
  online: true,
  calls: [] as Array<{ model: string; dtype: string; localOnly: boolean }>,
  failLoad: false,
}));

const WEIGHTS: Record<string, string> = {
  q8: 'onnx/model_quantized.onnx',
  fp32: 'onnx/model.onnx',
};

const DIMS: Record<string, number> = {
  'Snowflake/snowflake-arctic-embed-xs': 384,
  'Alibaba-NLP/gte-modernbert-base': 768,
};

async function fakePipeline(
  _task: string,
  model: string,
  opts: { dtype?: string; local_files_only?: boolean } = {},
) {
  const dtype = opts.dtype ?? 'fp32';
  runtime.calls.push({ model, dtype, localOnly: opts.local_files_only === true });
  const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', WEIGHTS[dtype]];
  for (const rel of files) {
    const p = join(runtime.cacheDir, model, rel);
    if (existsSync(p)) continue;
    if (opts.local_files_only || !runtime.online) throw new Error(`fetch failed: ${rel}`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{}');
    if (rel.startsWith('onnx/')) truncateSync(p, 2_000_000);
  }
  const dim = DIMS[model] ?? 384;
  return Object.assign(
    async () => {
      const vec = new Float32Array(dim);
      vec[0] = 1;
      return { data: vec };
    },
    { dispose: async () => {} },
  );
}

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  transformersCacheDir: () => runtime.cacheDir,
  loadTransformers: async () => {
    if (runtime.failLoad) throw new Error('runtime unavailable');
    return { env: { cacheDir: runtime.cacheDir }, pipeline: fakePipeline };
  },
}));

import {
  canAutoProvisionEmbeddingModel,
  loadLocalEmbedder,
  resetAutoProvisionCooldown,
} from '../memory/local-embedder.js';
import {
  bridgeSearchEntries,
  bridgeStoreEntry,
  disableLocalModels,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import {
  activeBridgeEmbeddingSpec,
  BRIDGE_EMBEDDING_DIMS,
  BRIDGE_EMBEDDING_MODEL,
  FAST_EMBEDDING_DIMS,
  FAST_EMBEDDING_MODEL,
  HIGH_EMBEDDING_DIMS,
  HIGH_EMBEDDING_MODEL,
  resolveEmbeddingTier,
} from '../memory/memory-bridge-core.js';
import { downloadEmbeddingModels } from '../routing/model-download.js';
import { activeMemoryEmbeddingModel, MEMORY_EMBEDDING_MODEL } from '../utils/embedding-models.js';

const ORIGINAL_CWD = process.cwd();
const SAVED_ENV_KEYS = [
  'MONOMIND_HOME',
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_AUTO_INSTALL',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_EMBEDDING_TIER',
  'MONOMIND_EMBEDDING_MODEL',
  'MONOMIND_ORG_RUN',
  'MONOMIND_ORG_ROLE',
  'CI',
  'GITHUB_ACTIONS',
  'VITEST',
] as const;
const savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((k) => [k, process.env[k]]));

let root = '';

function resetTestEnv(): void {
  for (const k of SAVED_ENV_KEYS) delete process.env[k];
  process.env.MONOMIND_HOME = join(root, 'home');
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mm-first-use-')));
  process.chdir(root);
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  for (const k of SAVED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await shutdownBridge();
  resetTestEnv();
  runtime.cacheDir = mkdtempSync(join(root, 'cache-'));
  runtime.online = true;
  runtime.failLoad = false;
  runtime.calls.length = 0;
  resetAutoProvisionCooldown(process.env);
});

afterEach(async () => {
  await shutdownBridge();
});

describe('default 768d quantized embedding model and tier resolution', () => {
  it('defaults to Alibaba-NLP/gte-modernbert-base (768d, q8)', () => {
    expect(BRIDGE_EMBEDDING_MODEL).toBe(HIGH_EMBEDDING_MODEL);
    expect(BRIDGE_EMBEDDING_DIMS).toBe(HIGH_EMBEDDING_DIMS);
    expect(FAST_EMBEDDING_MODEL).toBe('Snowflake/snowflake-arctic-embed-xs');
    expect(FAST_EMBEDDING_DIMS).toBe(384);
    expect(MEMORY_EMBEDDING_MODEL).toMatchObject({
      id: 'Alibaba-NLP/gte-modernbert-base',
      dtype: 'q8',
    });
  });

  it('keeps Snowflake/snowflake-arctic-embed-xs (384d, q8) as the opt-in fast tier', () => {
    expect(HIGH_EMBEDDING_MODEL).toBe('Alibaba-NLP/gte-modernbert-base');
    expect(HIGH_EMBEDDING_DIMS).toBe(768);
    expect(resolveEmbeddingTier({})).toBe('high');
    expect(resolveEmbeddingTier({ MONOMIND_EMBEDDING_TIER: 'fast' })).toBe('fast');
    expect(
      resolveEmbeddingTier({ MONOMIND_EMBEDDING_MODEL: 'Snowflake/snowflake-arctic-embed-xs' }),
    ).toBe('fast');
    expect(activeBridgeEmbeddingSpec({ MONOMIND_EMBEDDING_TIER: 'fast' })).toEqual({
      tier: 'fast',
      id: 'Snowflake/snowflake-arctic-embed-xs',
      dims: 384,
      dtype: 'q8',
    });
    expect(activeMemoryEmbeddingModel({ MONOMIND_EMBEDDING_TIER: 'fast' })).toMatchObject({
      id: 'Snowflake/snowflake-arctic-embed-xs',
      dtype: 'q8',
    });
  });
});

describe('canAutoProvisionEmbeddingModel guards', () => {
  it('allows auto-provisioning in a normal interactive/local env', () => {
    expect(canAutoProvisionEmbeddingModel({ env: {} })).toBe(true);
  });

  it('blocks auto-provisioning in offline mode', () => {
    expect(canAutoProvisionEmbeddingModel({ env: { MONOMIND_OFFLINE: '1' } })).toBe(false);
  });

  it('blocks auto-provisioning when MONOMIND_NO_AUTO_INSTALL=1', () => {
    expect(canAutoProvisionEmbeddingModel({ env: { MONOMIND_NO_AUTO_INSTALL: '1' } })).toBe(false);
  });

  it('blocks auto-provisioning in CI environments', () => {
    expect(canAutoProvisionEmbeddingModel({ env: { CI: 'true' } })).toBe(false);
    expect(canAutoProvisionEmbeddingModel({ env: { GITHUB_ACTIONS: 'true' } })).toBe(false);
  });

  it('blocks auto-provisioning under a test runner, so suites never fetch weights', () => {
    expect(canAutoProvisionEmbeddingModel({ env: { VITEST: 'true' } })).toBe(false);
  });

  it('blocks auto-provisioning in org runs', () => {
    expect(canAutoProvisionEmbeddingModel({ env: { MONOMIND_ORG_RUN: '1' } })).toBe(false);
    expect(canAutoProvisionEmbeddingModel({ env: { MONOMIND_ORG_ROLE: 'coder' } })).toBe(false);
  });
});

describe('first-use provisioning behavior', () => {
  it('auto-provisions the default 768d q8 model on first use and enables semantic search', async () => {
    const dbDir = join(root, 'db-auto');
    const stored = await bridgeStoreEntry({
      key: 'k1',
      value: 'Monomind uses SQLite with local 768d embeddings by default',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(stored?.success).toBe(true);
    expect(stored?.embedding).toEqual({
      dimensions: 768,
      model: HIGH_EMBEDDING_MODEL,
    });
    expect(runtime.calls).toEqual([{ model: HIGH_EMBEDDING_MODEL, dtype: 'q8', localOnly: false }]);

    const searched = await bridgeSearchEntries({
      query: 'local 768d embeddings',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(searched?.searchMethod).toBe('semantic');
  });

  it('respects MONOMIND_NO_AUTO_INSTALL=1 and fails soft to FTS5 / keyword search', async () => {
    process.env.MONOMIND_NO_AUTO_INSTALL = '1';
    const dbDir = join(root, 'db-no-auto');
    const stored = await bridgeStoreEntry({
      key: 'k1',
      value: 'Rollback runbook for database failover',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(stored?.success).toBe(true);
    expect(stored?.embedding).toBeUndefined();
    expect(runtime.calls).toEqual([]);

    const searched = await bridgeSearchEntries({
      query: 'database failover',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(searched?.searchMethod).toBe('keyword');
    expect(searched?.fallbackReason).toBe('no-embedding-model');
    expect(searched?.results.length).toBeGreaterThan(0);
  });

  it('never auto-provisions under CI=true and fails soft to FTS5', async () => {
    process.env.CI = 'true';
    const dbDir = join(root, 'db-ci');
    const stored = await bridgeStoreEntry({
      key: 'k1',
      value: 'CI pipeline verification notes',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(stored?.success).toBe(true);
    expect(stored?.embedding).toBeUndefined();
    expect(runtime.calls).toEqual([]);
  });

  it('fails soft to FTS5 when offline and honors cooldown on retry', async () => {
    runtime.online = false;
    const dbDir = join(root, 'db-offline');
    const stored = await bridgeStoreEntry({
      key: 'k1',
      value: 'Offline resilience note for FTS5 fallback',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(stored?.success).toBe(true);
    expect(stored?.embedding).toBeUndefined();
    expect(runtime.calls.length).toBe(1);

    // Second attempt in a fresh bridge should hit cooldown and NOT attempt network again
    await shutdownBridge();
    runtime.calls.length = 0;
    await expect(loadLocalEmbedder()).rejects.toThrow(/cooldown|not on disk/i);
    expect(runtime.calls).toEqual([]);
  });

  it('loads the model offline when it is cached', async () => {
    process.env.MONOMIND_NO_AUTO_INSTALL = '1';
    await expect(loadLocalEmbedder()).rejects.toThrow(/not on disk/);
    expect(runtime.calls).toEqual([]);

    // Populate the cache by hand
    for (const rel of [
      'config.json',
      'tokenizer.json',
      'tokenizer_config.json',
      'onnx/model_quantized.onnx',
    ]) {
      const p = join(runtime.cacheDir, HIGH_EMBEDDING_MODEL, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, '{}');
      if (rel.startsWith('onnx/')) truncateSync(p, 2_000_000);
    }

    const embed = await loadLocalEmbedder();
    const vec = await embed('hello world');
    expect(vec.length).toBe(768);
    expect(runtime.calls).toEqual([{ model: HIGH_EMBEDDING_MODEL, dtype: 'q8', localOnly: true }]);
  });

  it('auto-provisions the fast tier when it is chosen', async () => {
    process.env.MONOMIND_EMBEDDING_TIER = 'fast';
    expect((await (await loadLocalEmbedder())('hello')).length).toBe(FAST_EMBEDDING_DIMS);
    expect(runtime.calls).toEqual([{ model: FAST_EMBEDDING_MODEL, dtype: 'q8', localOnly: false }]);
  });

  it('downloadEmbeddingModels({ tier: "high" }) explicitly fetches gte-modernbert-base', async () => {
    runtime.online = true;
    const { fetched } = await downloadEmbeddingModels(undefined, { tier: 'high' });
    expect(fetched).toContain(HIGH_EMBEDDING_MODEL);
    expect(runtime.calls.some((c) => c.model === HIGH_EMBEDDING_MODEL && c.dtype === 'q8')).toBe(
      true,
    );
  });

  it('never blocks or auto-provisions when disableLocalModels() is active (org runs)', async () => {
    disableLocalModels();
    const dbDir = join(root, 'db-org');
    const stored = await bridgeStoreEntry({
      key: 'k1',
      value: 'Org run memory entry stored without blocking on downloads',
      namespace: 'default',
      dbPath: dbDir,
    });
    expect(stored?.success).toBe(true);
    expect(stored?.embedding).toBeUndefined();
    expect(runtime.calls).toEqual([]);
  });
});
