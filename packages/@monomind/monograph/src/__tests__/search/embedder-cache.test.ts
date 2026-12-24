import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTransformersEmbedder,
  EMBEDDING_MODEL,
  isModelCached,
} from '../../embeddings/transformers-embedder.js';

describe('createTransformersEmbedder never downloads on its own', () => {
  let cacheDir: string;
  const prev = { ...process.env };

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'model-cache-'));
    delete process.env.MONOGRAPH_ALLOW_DOWNLOAD;
    delete process.env.MONOGRAPH_EMBED;
  });

  afterEach(() => {
    process.env = { ...prev };
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const fakeHf = (pipeline: () => unknown) => async () => ({ env: { cacheDir }, pipeline });

  /** The files transformers.js opens for the model; weights are sparse. */
  const cacheModel = () => {
    const dir = join(cacheDir, EMBEDDING_MODEL);
    mkdirSync(join(dir, 'onnx'), { recursive: true });
    for (const f of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model.onnx'])
      writeFileSync(join(dir, f), '{}');
    truncateSync(join(dir, 'onnx/model.onnx'), 2_000_000);
  };

  it('reports whether the model weights are on disk', () => {
    expect(isModelCached(cacheDir)).toBe(false);
    expect(isModelCached(undefined)).toBe(false);
    mkdirSync(join(cacheDir, EMBEDDING_MODEL), { recursive: true });
    writeFileSync(join(cacheDir, EMBEDDING_MODEL, 'config.json'), '{}');
    expect(isModelCached(cacheDir)).toBe(false); // config-only: nothing to load (#894)
    cacheModel();
    expect(isModelCached(cacheDir)).toBe(true);
  });

  it('returns null without touching the network when the model is not on disk', async () => {
    const pipeline = vi.fn();
    expect(await createTransformersEmbedder(fakeHf(pipeline))).toBeNull();
    expect(pipeline).not.toHaveBeenCalled();
  });

  it('loads the model when it is cached', async () => {
    cacheModel();
    const pipeline = vi.fn(async () => async () => ({ data: new Float32Array(384) }));
    const embedder = await createTransformersEmbedder(fakeHf(pipeline));
    expect(embedder?.model).toBe(EMBEDDING_MODEL);
    expect(pipeline).toHaveBeenCalledOnce();
  });

  it('downloads only when explicitly allowed', async () => {
    process.env.MONOGRAPH_ALLOW_DOWNLOAD = '1';
    const pipeline = vi.fn(async () => async () => ({ data: new Float32Array(384) }));
    expect(await createTransformersEmbedder(fakeHf(pipeline))).not.toBeNull();
    expect(pipeline).toHaveBeenCalledOnce();
  });

  it('stays off when MONOGRAPH_EMBED=0, even with the model cached', async () => {
    cacheModel();
    process.env.MONOGRAPH_EMBED = '0';
    const pipeline = vi.fn();
    expect(await createTransformersEmbedder(fakeHf(pipeline))).toBeNull();
    expect(pipeline).not.toHaveBeenCalled();
  });

  it('never downloads when MONOMIND_OFFLINE=1 even with MONOGRAPH_ALLOW_DOWNLOAD=1', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    process.env.MONOGRAPH_ALLOW_DOWNLOAD = '1';
    const envObj: { cacheDir?: string; allowRemoteModels?: boolean } = {
      cacheDir,
      allowRemoteModels: true,
    };
    const pipeline = vi.fn();
    expect(await createTransformersEmbedder(async () => ({ env: envObj, pipeline }))).toBeNull();
    expect(envObj.allowRemoteModels).toBe(false);
    expect(pipeline).not.toHaveBeenCalled();
  });

  it('loads a cached model when MONOMIND_OFFLINE=1 with allowRemoteModels=false and local_files_only=true', async () => {
    cacheModel();
    process.env.MONOMIND_OFFLINE = '1';
    const envObj: { cacheDir?: string; allowRemoteModels?: boolean } = {
      cacheDir,
      allowRemoteModels: true,
    };
    const pipeline = vi.fn(async () => async () => ({ data: new Float32Array(384) }));
    const embedder = await createTransformersEmbedder(async () => ({ env: envObj, pipeline }));
    expect(embedder?.model).toBe(EMBEDDING_MODEL);
    expect(envObj.allowRemoteModels).toBe(false);
    expect(pipeline).toHaveBeenCalledWith('feature-extraction', EMBEDDING_MODEL, {
      dtype: 'fp32',
      local_files_only: true,
    });
  });
});
