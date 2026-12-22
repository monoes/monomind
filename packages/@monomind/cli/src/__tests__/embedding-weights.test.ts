/**
 * #894: semantic search was off while `doctor` reported it active, because a
 * model directory holding only `config.json` counted as a cached model.
 *
 * Runs the whole path against a temp model cache with a fake runtime:
 * config-only cache, doctor warns and names a command, the command runs
 * "online", doctor passes and search is semantic. Nothing is downloaded.
 *
 * A truncated weights file had no repair path: doctor said semantic search was
 * active and `download-embeddings` said "already cached". Both now load the
 * model, and a model that cannot be loaded is fetched again.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  cacheDir: '',
  online: false,
  /** Every pipeline() call the code under test made. */
  calls: [] as Array<{ model: string; dtype: string; localOnly: boolean }>,
  loads: [] as Array<{ retry?: boolean }>,
}));

const WEIGHTS: Record<string, string> = {
  q8: 'onnx/model_quantized.onnx',
  fp32: 'onnx/model.onnx',
};

/** Behaves like transformers.js: reads the cache, fetches into it only when allowed. */
async function fakePipeline(
  _task: string,
  model: string,
  opts: { dtype?: string; local_files_only?: boolean } = {},
) {
  const dtype = opts.dtype ?? 'fp32';
  runtime.calls.push({ model, dtype, localOnly: opts.local_files_only === true });
  const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', WEIGHTS[dtype]];
  for (const rel of files) {
    const path = join(runtime.cacheDir, model, rel);
    if (existsSync(path)) continue;
    if (opts.local_files_only || !runtime.online) throw new Error(`fetch failed: ${rel}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{}');
    if (rel.startsWith('onnx/')) truncateSync(path, 2_000_000);
  }
  // As onnxruntime does with a cut-off file: it is there, and does not load.
  if (statSync(join(runtime.cacheDir, model, WEIGHTS[dtype])).size !== 2_000_000)
    throw new Error('Protobuf parsing failed.');
  return Object.assign(async () => ({ data: new Float32Array([1, 0, 0, 0]) }), {
    dispose: async () => {},
  });
}

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  transformersCacheDir: () => runtime.cacheDir,
  loadTransformers: async (opts: { retry?: boolean } = {}) => {
    runtime.loads.push(opts);
    return { env: { cacheDir: runtime.cacheDir }, pipeline: fakePipeline };
  },
}));

// The reranker step of the command has its own test (reranker-provisioning).
vi.mock('../routing/reranker-download.js', () => ({
  downloadReranker: vi.fn(async () => 'cached'),
}));

import { downgradeFreshInstallWarnings } from '../commands/doctor-fresh-install.js';
import { checkSecondBrainModel } from '../commands/doctor-memory-checks.js';
import { downloadEmbeddingsCommand } from '../commands/download-embeddings.js';
import {
  BRIDGE_EMBEDDING_MODEL,
  bridgeSearchEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { isEmbeddingModelCached } from '../routing/model-download.js';
import type { CommandContext } from '../types.js';

const BRIDGE_MODEL = BRIDGE_EMBEDDING_MODEL;
const ROUTING_MODEL = 'Snowflake/snowflake-arctic-embed-xs';
const ORIGINAL_CWD = process.cwd();
const ENV = [
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_NO_AUTO_INSTALL',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-weights-'));
  runtime.cacheDir = join(root, 'models');
  // The audited state: each model directory exists and holds only config.json.
  for (const model of [BRIDGE_MODEL, ROUTING_MODEL]) {
    mkdirSync(join(runtime.cacheDir, model), { recursive: true });
    writeFileSync(join(runtime.cacheDir, model, 'config.json'), '{}');
  }
  const knowledge = join(root, '.monomind', 'knowledge');
  mkdirSync(knowledge, { recursive: true });
  writeFileSync(
    join(knowledge, 'doc-metadata.jsonl'),
    `${JSON.stringify({ filePath: 'a.md', contentHash: 'h', chunkCount: 1, indexedAt: '', scope: 'shared', size: 1 })}\n`,
  );
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
  process.env.MONOMIND_NO_AUTO_INSTALL = '1';
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  process.chdir(root);
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  runtime.calls.length = 0;
});

const search = () =>
  bridgeSearchEntries({ query: 'rollback procedure', namespace: 'knowledge:weights' });

const downloadEmbeddings = () => downloadEmbeddingsCommand.action!({} as CommandContext);

describe('a config-only model cache (#894)', () => {
  it('is not a cached model', () => {
    expect(isEmbeddingModelCached()).toBe(false);
  });

  it('makes doctor warn and name the command that fixes it', async () => {
    const r = await checkSecondBrainModel();
    expect(r.status).toBe('warn');
    expect(r.message).toContain('onnx/model_quantized.onnx');
    expect(r.fix).toContain('monomind download-embeddings');
  });

  it('is not handed to the model loader, and search says it is keyword only', async () => {
    await bridgeStoreEntry({
      key: 'k1',
      value: 'The rollback procedure is owned by the platform team',
      namespace: 'knowledge:weights',
    });
    const r = await search();
    expect(r).toMatchObject({ searchMethod: 'keyword', fallbackReason: 'no-embedding-model' });
    expect(runtime.calls).toEqual([]);
  });

  it('stays broken, and says so, when download-embeddings runs offline', async () => {
    runtime.online = false;
    const r = await downloadEmbeddings();
    expect(r?.success).toBe(false);
    expect((await checkSecondBrainModel()).status).toBe('warn');
  });

  it('is repaired by one online download-embeddings run: both models', async () => {
    runtime.online = true;
    const r = await downloadEmbeddings();
    expect(r?.success).toBe(true);
    expect(runtime.calls.map((c) => [c.model, c.dtype])).toEqual([
      [BRIDGE_MODEL, 'q8'],
      [ROUTING_MODEL, 'fp32'],
    ]);
    // An explicit download is never held back by a recent failed runtime install.
    expect(runtime.loads).toContainEqual({ retry: true });
    expect(isEmbeddingModelCached()).toBe(true);
  });

  it('then passes doctor and searches semantically', async () => {
    runtime.online = false;
    expect(await checkSecondBrainModel()).toMatchObject({ status: 'pass' });
    await shutdownBridge(); // the next command is a new process
    await bridgeStoreEntry({
      key: 'k2',
      value: 'Rollback procedure: revert the release tag',
      namespace: 'knowledge:weights',
    });
    expect((await search())?.searchMethod).toBe('semantic');
  });

  it('fetches only what is missing', async () => {
    rmSync(join(runtime.cacheDir, ROUTING_MODEL, WEIGHTS.fp32), { force: true });
    runtime.online = true;
    await downloadEmbeddings();
    expect(runtime.calls.filter((c) => !c.localOnly).map((c) => [c.model, c.dtype])).toEqual([
      [ROUTING_MODEL, 'fp32'],
    ]);
  });

  it('makes doctor warn when local embeddings are switched off', async () => {
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    try {
      const r = await checkSecondBrainModel();
      expect(r.status).toBe('warn');
      expect(r.message).toContain('MONOMIND_NO_LOCAL_EMBEDDINGS');
    } finally {
      delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    }
  });
});

describe('a truncated weights file', () => {
  const weights = () => join(runtime.cacheDir, BRIDGE_MODEL, WEIGHTS.q8);
  const leftovers = () =>
    readdirSync(join(runtime.cacheDir, BRIDGE_MODEL), { recursive: true }).filter((f) =>
      String(f).endsWith('.unusable'),
    );

  beforeAll(() => truncateSync(weights(), 1_500_000));

  it('makes doctor warn that the model cannot be loaded', async () => {
    const r = await checkSecondBrainModel();
    expect(r.status).toBe('warn');
    // A new project must not read this as expected.
    const settled = [{ ...r, component: 'second-brain' }];
    downgradeFreshInstallWarnings(settled, root);
    expect(settled[0].status).toBe('warn');
    expect(r.message).toContain('cannot be loaded');
    expect(r.message).toContain('Protobuf parsing failed');
    expect(r.fix).toContain('monomind download-embeddings');
  });

  it('is not reported as cached, and is left in place when offline', async () => {
    runtime.online = false;
    const r = await downloadEmbeddings();
    expect(r?.success).toBe(false);
    expect(r?.message).not.toBe('already cached');
    expect(statSync(weights()).size).toBe(1_500_000);
    expect(leftovers()).toEqual([]);
  });

  it('is fetched again by download-embeddings, which then passes', async () => {
    runtime.online = true;
    const r = await downloadEmbeddings();
    expect(r?.success).toBe(true);
    expect(runtime.calls.filter((c) => !c.localOnly).map((c) => c.model)).toEqual([BRIDGE_MODEL]);
    expect(statSync(weights()).size).toBe(2_000_000);
    expect(leftovers()).toEqual([]);
    expect(await checkSecondBrainModel()).toMatchObject({ status: 'pass' });
  });

  it('says a healthy cache is already cached, having loaded it', async () => {
    runtime.online = false;
    const r = await downloadEmbeddings();
    expect(r).toMatchObject({ success: true, message: 'already cached' });
    expect(runtime.calls.map((c) => [c.model, c.localOnly])).toEqual([
      [BRIDGE_MODEL, true],
      [ROUTING_MODEL, true],
    ]);
  });
});
