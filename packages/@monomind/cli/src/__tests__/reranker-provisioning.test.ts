/**
 * The search reranker is fetched by the explicit download steps
 * (`download-embeddings`, `init --with-embeddings`) and by nothing else. The
 * runtime and the head download are fakes: no network.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  cacheDir: '',
  online: true,
  loads: [] as Array<{ what: string; opts: Record<string, unknown> }>,
}));

vi.mock('../utils/transformers-loader.js', async (original) => {
  const real = await original<typeof import('../utils/transformers-loader.js')>();
  const fs = await import('node:fs');
  const path = await import('node:path');
  const FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model.onnx'];
  /** As the runtime does: serve the cache, else fetch unless told not to. */
  const cached = (id: string, opts: Record<string, unknown>) => {
    for (const file of FILES) {
      const target = path.join(fake.cacheDir, id, file);
      if (fs.existsSync(target)) {
        if (fs.readFileSync(target).subarray(0, 6).toString() === 'broken')
          throw new Error(`protobuf parsing failed: ${file}`);
        continue;
      }
      if (opts.local_files_only || !fake.online) throw new Error(`cannot fetch ${file}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.alloc(1_000_001, 1));
    }
  };
  const factory = (what: string, made: unknown) => ({
    from_pretrained: async (id: string, opts: Record<string, unknown>) => {
      fake.loads.push({ what, opts });
      cached(id, opts);
      return made;
    },
  });
  const model = Object.assign(
    async () => ({ last_hidden_state: { data: new Float32Array([1, 2]) } }),
    { dispose: async () => {} },
  );
  return {
    ...real,
    transformersCacheDir: () => fake.cacheDir,
    loadTransformers: async () => ({
      env: { cacheDir: fake.cacheDir },
      AutoTokenizer: factory('tokenizer', async () => ({})),
      AutoModel: factory('model', model),
    }),
  };
});

import { checkSearchReranker } from '../commands/doctor-embedding-checks.js';
import { runEmbeddingsStep } from '../init/embeddings-step.js';
import { loadReranker, rerankerKind, shutdownBridge } from '../memory/memory-bridge.js';
import { ETTIN_HEAD_DIRNAME, ETTIN_HEAD_FILES } from '../memory/reranker-head.js';
import { missingRerankerFiles } from '../memory/reranker-scorer.js';
import { output } from '../output.js';
import { downloadReranker } from '../routing/reranker-download.js';

const ID = 'cross-encoder/ettin-reranker-32m-v1';

function safetensors(tensors: Record<string, number[]>, shapes: Record<string, number[]>) {
  let offset = 0;
  const header: Record<string, unknown> = {};
  const parts: Buffer[] = [];
  for (const [name, data] of Object.entries(tensors)) {
    const bytes = Buffer.from(new Float32Array(data).buffer);
    header[name] = {
      dtype: 'F32',
      shape: shapes[name] ?? [data.length],
      data_offsets: [offset, offset + bytes.length],
    };
    offset += bytes.length;
    parts.push(bytes);
  }
  const json = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json, ...parts]);
}

const HEAD: Record<(typeof ETTIN_HEAD_FILES)[number], Buffer> = {
  '2_Dense/model.safetensors': safetensors(
    { 'linear.weight': [1, 0, 0, 1] },
    { 'linear.weight': [2, 2] },
  ),
  '3_LayerNorm/model.safetensors': safetensors({ 'norm.weight': [1, 1], 'norm.bias': [0, 0] }, {}),
  '4_Dense/model.safetensors': safetensors(
    { 'linear.weight': [1, -1], 'linear.bias': [0] },
    { 'linear.weight': [1, 2] },
  ),
};

const fetched: string[] = [];
let home: string;
let savedHome: string | undefined;
let savedSwitch: string | undefined;
const modelsDir = () => join(home, '.monomind', 'models');
const headFile = (rel: string) => join(modelsDir(), ETTIN_HEAD_DIRNAME, rel);
const missing = () => missingRerankerFiles(fake.cacheDir, modelsDir());

beforeEach(() => {
  savedHome = process.env.HOME;
  savedSwitch = process.env.MONOMIND_RERANKER;
  delete process.env.MONOMIND_RERANKER;
  // Under the test run's own HOME, which the suite removes afterwards.
  home = mkdtempSync(join(homedir(), 'mm-rerank-'));
  process.env.HOME = home;
  fake.cacheDir = join(home, 'cache');
  fake.online = true;
  fake.loads = [];
  fetched.length = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(url);
    if (!fake.online) throw new Error('offline');
    const rel = ETTIN_HEAD_FILES.find((f) => url.endsWith(f));
    return new Response(rel ? new Uint8Array(HEAD[rel]) : 'not found', { status: rel ? 200 : 404 });
  });
  vi.spyOn(output, 'writeln').mockImplementation(() => {});
});

afterEach(async () => {
  await shutdownBridge();
  process.env.HOME = savedHome;
  if (savedSwitch === undefined) delete process.env.MONOMIND_RERANKER;
  else process.env.MONOMIND_RERANKER = savedSwitch;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('downloadReranker', () => {
  it('fetches encoder and head at revision main, proves they score, and does it once', async () => {
    expect(missing()).toHaveLength(7);
    await expect(downloadReranker()).resolves.toBe('fetched');
    expect(missing()).toEqual([]);
    expect(fetched).toEqual(
      ETTIN_HEAD_FILES.map((f) => `https://huggingface.co/${ID}/resolve/main/${f}`),
    );
    expect(fake.loads.map((l) => l.opts.revision)).toEqual(['main', 'main']);
    expect(fake.loads.find((l) => l.what === 'model')?.opts.dtype).toBe('fp32');

    fetched.length = 0;
    fake.loads = [];
    await expect(downloadReranker()).resolves.toBe('cached');
    expect(fetched).toEqual([]);
    expect(fake.loads.every((l) => l.opts.local_files_only === true)).toBe(true);
  });

  it('fetches again a reranker whose files are there and do not load', async () => {
    await downloadReranker();
    const weights = join(fake.cacheDir, ID, 'onnx', 'model.onnx');
    writeFileSync(weights, Buffer.concat([Buffer.from('broken'), Buffer.alloc(1_000_001)]));
    await expect(downloadReranker()).resolves.toBe('fetched');
    expect(readFileSync(weights).subarray(0, 6).toString()).not.toBe('broken');
    expect(existsSync(`${weights}.unusable`)).toBe(false);
  });

  it('keeps the files it had when it cannot fetch them again', async () => {
    await downloadReranker();
    const weights = join(fake.cacheDir, ID, 'onnx', 'model.onnx');
    writeFileSync(weights, Buffer.concat([Buffer.from('broken'), Buffer.alloc(1_000_001)]));
    fake.online = false;
    await expect(downloadReranker()).rejects.toThrow();
    expect(readFileSync(weights).subarray(0, 6).toString()).toBe('broken');
    expect(existsSync(headFile(ETTIN_HEAD_FILES[0]))).toBe(true);
  });

  it('replaces a cut-off head file left beside a missing encoder', async () => {
    mkdirSync(dirname(headFile(ETTIN_HEAD_FILES[0])), { recursive: true });
    writeFileSync(headFile(ETTIN_HEAD_FILES[0]), 'cut');
    await expect(downloadReranker()).resolves.toBe('fetched');
    expect(missing()).toEqual([]);
  });

  it('downloads nothing while the reranker is switched off', async () => {
    process.env.MONOMIND_RERANKER = '0';
    await expect(downloadReranker()).resolves.toBe('disabled');
    expect(fetched).toEqual([]);
    expect(fake.loads).toEqual([]);
  });
});

describe('implicit paths', () => {
  it('search never downloads a missing reranker', async () => {
    await loadReranker();
    expect(rerankerKind()).toBeNull();
    expect(fetched).toEqual([]);
    expect(fake.loads).toEqual([]);
    expect(missing()).toHaveLength(7);
  });

  it('search loads a provisioned one from disk only', async () => {
    await downloadReranker();
    fake.loads = [];
    await loadReranker();
    expect(rerankerKind()).toBe('head');
    expect(fake.loads.every((l) => l.opts.local_files_only === true)).toBe(true);
  });

  it('doctor says whether it is there, and how to get it, without fetching', async () => {
    const absent = await checkSearchReranker();
    expect(absent.status).toBe('info');
    expect(absent.message).toMatch(/Not downloaded.*monomind download-embeddings.*132 MB/);
    expect(fetched).toEqual([]);
    expect(fake.loads).toEqual([]);

    await downloadReranker();
    const present = await checkSearchReranker();
    expect(present).toMatchObject({ status: 'pass' });
    expect(present.message).toMatch(/Present/);

    process.env.MONOMIND_RERANKER = '0';
    expect((await checkSearchReranker()).message).toMatch(/MONOMIND_RERANKER=0/);
  });
});

describe('init --with-embeddings', () => {
  const deps = (model: () => Promise<void>) => ({
    writeConfig: async () => ({ success: true }),
    downloadModel: model,
    downloadReranker: vi.fn(async () => 'fetched' as const),
  });

  it('fetches the reranker after the embedding model', async () => {
    const d = deps(async () => {});
    await expect(runEmbeddingsStep('m', d)).resolves.toMatchObject({ rerankerReady: true });
    expect(d.downloadReranker).toHaveBeenCalledTimes(1);
  });

  it('does not try it when the embedding model could not be fetched', async () => {
    const d = deps(async () => {
      throw new Error('offline');
    });
    await expect(runEmbeddingsStep('m', d)).resolves.toMatchObject({ rerankerReady: false });
    expect(d.downloadReranker).not.toHaveBeenCalled();
  });

  it('warns, and still succeeds, when only the reranker fails', async () => {
    const lines: string[] = [];
    vi.mocked(output.writeln).mockImplementation((l) => void lines.push(String(l)));
    const d = {
      ...deps(async () => {}),
      downloadReranker: async (): Promise<never> => {
        throw new Error('503');
      },
    };
    await expect(runEmbeddingsStep('m', d)).resolves.toMatchObject({
      modelReady: true,
      rerankerReady: false,
    });
    expect(lines.join('\n')).toMatch(/reranker not downloaded \(503\).*download-embeddings/is);
  });
});
