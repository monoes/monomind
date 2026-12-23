/**
 * Commit (3): model-presence.ts checks and provisions the active embedding model
 * (`activeBridgeEmbeddingSpec()`), not a hardcoded `gte-modernbert-base`.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertModelProvisioned, checkModelPresence } from '../knowledge/eval/model-presence.js';
import { FAST_EMBEDDING_MODEL, HIGH_EMBEDDING_MODEL } from '../memory/memory-bridge-core.js';

const SAVED_ENV = {
  MONOMIND_EMBEDDING_TIER: process.env.MONOMIND_EMBEDDING_TIER,
  MONOMIND_EMBEDDING_MODEL: process.env.MONOMIND_EMBEDDING_MODEL,
  TRANSFORMERS_CACHE: process.env.TRANSFORMERS_CACHE,
  MONOMIND_MODEL_CACHE: process.env.MONOMIND_MODEL_CACHE,
};

const dirs: string[] = [];

function makeCacheWith(modelId: string, weightRel = 'onnx/model_quantized.onnx'): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mm-mpres-'));
  dirs.push(dir);
  const p = join(dir, modelId, weightRel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '');
  truncateSync(p, 2_000_000);
  return dir;
}

afterEach(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('model-presence checks the active embedding tier', () => {
  it('checks the default 384d arctic-embed-xs model when no tier override is set', () => {
    delete process.env.MONOMIND_EMBEDDING_TIER;
    delete process.env.MONOMIND_EMBEDDING_MODEL;
    const cache = makeCacheWith(FAST_EMBEDDING_MODEL);
    process.env.TRANSFORMERS_CACHE = cache;
    delete process.env.MONOMIND_MODEL_CACHE;

    const p = checkModelPresence([]);
    expect(p.model).toBe(FAST_EMBEDDING_MODEL);
    expect(p.present).toBe(true);
    expect(p.resolvedPath).toContain(FAST_EMBEDDING_MODEL);
    expect(() => assertModelProvisioned([])).not.toThrow();
  });

  it('checks gte-modernbert-base when MONOMIND_EMBEDDING_TIER=high', () => {
    process.env.MONOMIND_EMBEDDING_TIER = 'high';
    const cache = makeCacheWith(FAST_EMBEDDING_MODEL);
    process.env.TRANSFORMERS_CACHE = cache;
    delete process.env.MONOMIND_MODEL_CACHE;

    // Only fast weights are cached, so high tier must report absent and throw.
    const missing = checkModelPresence([]);
    expect(missing.model).toBe(HIGH_EMBEDDING_MODEL);
    expect(missing.present).toBe(false);
    expect(() => assertModelProvisioned([])).toThrow(new RegExp(HIGH_EMBEDDING_MODEL));

    // Once high weights are present, it succeeds.
    const highCache = makeCacheWith(HIGH_EMBEDDING_MODEL);
    process.env.TRANSFORMERS_CACHE = highCache;
    const present = checkModelPresence([]);
    expect(present.model).toBe(HIGH_EMBEDDING_MODEL);
    expect(present.present).toBe(true);
  });
});
