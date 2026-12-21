/**
 * London-school unit tests for VercelClientPool (#929 gap 2):
 *   - Reuses provider clients when (vendor, baseUrl, apiKey, profile) match
 *   - Isolates clients across apiKey, profile, baseUrl, and vendor
 *   - Never stores raw API keys in cache keys or error messages
 *   - Evicts on close(profile), close(), LRU max, and idleMs
 *   - Caches loaded SDK modules across calls
 */

import { describe, expect, it, vi } from 'vitest';
import { VercelClientPool } from '../orgrt/vercel-client-pool.js';
import { VERCEL_PROVIDERS } from '../orgrt/vercel-providers.js';

function makeMockPool(opts: { max?: number; idleMs?: number } = {}) {
  const created: Array<{
    vendor: string;
    apiKey?: string;
    baseUrl?: string;
    instance: (modelId: string) => unknown;
  }> = [];
  const loadProvider = vi.fn(async (def, apiKey?: string, baseUrl?: string) => {
    const id = created.length + 1;
    const instance = (modelId: string) => ({ clientId: id, vendor: def.vendor, modelId });
    created.push({ vendor: def.vendor, apiKey, baseUrl, instance });
    return instance;
  });
  const loadAi = vi.fn(async () => ({ streamText: vi.fn(), tool: vi.fn(), isStepCount: vi.fn() }));
  const pool = new VercelClientPool({
    max: opts.max ?? 16,
    idleMs: opts.idleMs ?? 60_000,
    loadProvider,
    loadAi,
  });
  return { pool, created, loadProvider, loadAi };
}

describe('VercelClientPool (#929 gap 2)', () => {
  it('reuses the same provider client for identical vendor, baseUrl, key, and profile', async () => {
    const { pool, loadProvider } = makeMockPool();
    const def = VERCEL_PROVIDERS['openai-compatible'];

    const a = await pool.get(def, {
      credential: 'tok-a',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });
    const b = await pool.get(def, {
      credential: 'tok-a',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });

    expect(a).toBe(b);
    expect(loadProvider).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(1);
  });

  it('isolates clients when apiKey, profile, baseUrl, or vendor differs', async () => {
    const { pool, loadProvider } = makeMockPool();
    const oai = VERCEL_PROVIDERS['openai-compatible'];
    const ant = VERCEL_PROVIDERS.anthropic;

    const base = await pool.get(oai, {
      credential: 'tok-1',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });
    const diffKey = await pool.get(oai, {
      credential: 'tok-2',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });
    const diffProfile = await pool.get(oai, {
      credential: 'tok-1',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'bob',
    });
    const diffUrl = await pool.get(oai, {
      credential: 'tok-1',
      baseUrl: 'http://127.0.0.1:4001/v1',
      profile: 'alice',
    });
    const diffVendor = await pool.get(ant, {
      credential: 'tok-1',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });

    expect(new Set([base, diffKey, diffProfile, diffUrl, diffVendor]).size).toBe(5);
    expect(loadProvider).toHaveBeenCalledTimes(5);
    expect(pool.size).toBe(5);
  });

  it('does not retain raw API keys in its internal cache keys', async () => {
    const { pool } = makeMockPool();
    const rawCred = 'tok-never-keep-in-key-999999';
    await pool.get(VERCEL_PROVIDERS.anthropic, {
      credential: rawCred,
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });

    expect(JSON.stringify([...pool.debugKeys()])).not.toContain(rawCred);
  });

  it('evicts only the closed profile on close(profile) and all on close()', async () => {
    const { pool, loadProvider } = makeMockPool();
    const def = VERCEL_PROVIDERS['openai-compatible'];

    const alice1 = await pool.get(def, {
      credential: 'key-a',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });
    const bob1 = await pool.get(def, {
      credential: 'key-b',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'bob',
    });

    pool.close('alice');
    expect(pool.size).toBe(1);

    const bob2 = await pool.get(def, {
      credential: 'key-b',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'bob',
    });
    const alice2 = await pool.get(def, {
      credential: 'key-a',
      baseUrl: 'http://127.0.0.1:4000/v1',
      profile: 'alice',
    });

    expect(bob2).toBe(bob1);
    expect(alice2).not.toBe(alice1);
    expect(loadProvider).toHaveBeenCalledTimes(3);

    pool.close();
    expect(pool.size).toBe(0);
  });

  it('bounds cache size with LRU eviction and expires idle entries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { pool, loadProvider } = makeMockPool({ max: 2, idleMs: 50 });
      const def = VERCEL_PROVIDERS['openai-compatible'];

      const a = await pool.get(def, { credential: 'k1', profile: 'p1' });
      await pool.get(def, { credential: 'k2', profile: 'p2' });
      // Touch p1 so p2 becomes least-recently-used.
      expect(await pool.get(def, { credential: 'k1', profile: 'p1' })).toBe(a);
      await pool.get(def, { credential: 'k3', profile: 'p3' });

      expect(pool.size).toBe(2);
      // p1 is still cached; p2 was evicted.
      expect(await pool.get(def, { credential: 'k1', profile: 'p1' })).toBe(a);
      expect(loadProvider).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(60);
      expect(pool.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches the loaded ai SDK module across turns', async () => {
    const { pool, loadAi } = makeMockPool();
    const first = await pool.loadAiSdk();
    const second = await pool.loadAiSdk();
    expect(first).toBe(second);
    expect(loadAi).toHaveBeenCalledTimes(1);
  });
});
