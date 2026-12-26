import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as memoryMod from '@monoes/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fakeEmbedderSpy } = vi.hoisted(() => ({
  fakeEmbedderSpy: vi.fn(async () => {
    const raw = async (_text: string) => new Float32Array([0.25, 0.5, 0.75, 1.0]);
    const fn = Object.assign((text: string) => raw(text), {
      embedDocument: (text: string) => raw(text),
      embedQuery: (text: string) => raw(text),
      tier: 'high' as const,
    });
    return fn;
  }),
}));

vi.mock('../memory/local-embedder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../memory/local-embedder.js')>();
  return {
    ...actual,
    loadLocalEmbedder: fakeEmbedderSpy,
  };
});

import {
  bridgeCountEntries,
  bridgeGetEntry,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';

describe('memory-bridge: single backend instance per db dir (native & sql.js)', () => {
  let root: string;
  let proj: string;
  let home: string;
  let originalCwd: string;

  beforeEach(() => {
    fakeEmbedderSpy.mockClear();
    originalCwd = process.cwd();
    root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-single-slot-'));
    proj = join(root, 'proj');
    home = join(root, 'home');
    mkdirSync(join(proj, '.monomind'), { recursive: true });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('MONOMIND_HOME', join(home, '.monomind'));
    vi.stubEnv('MONOMIND_GLOBAL_BRAIN_DIR', join(home, 'global-brain'));
    vi.stubEnv('MONOMIND_CWD', proj);
    vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '');
    process.chdir(proj);
  });

  afterEach(async () => {
    await shutdownBridge();
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('concurrent count + store opens only one instance and saves with a vector', async () => {
    const initSpy = vi.spyOn(memoryMod.SQLiteBackend.prototype, 'initialize');

    const [, stored] = await Promise.all([
      bridgeCountEntries('default'),
      bridgeStoreEntry({
        key: 'k-conc',
        value: 'concurrent vector entry',
        generateEmbeddingFlag: true,
      }),
    ]);
    expect(stored?.success).toBe(true);
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(fakeEmbedderSpy).toHaveBeenCalledTimes(1);

    const fetched = await bridgeGetEntry({ key: 'k-conc' });
    expect(fetched?.found).toBe(true);
    expect(fetched?.entry?.hasEmbedding).toBe(true);
  });

  it('get then store then restart keeps the entry with the native driver and opens one instance', async () => {
    await bridgeStoreEntry({ key: 'seed', value: 'initial', upsert: true });
    await shutdownBridge();

    const initSpy = vi.spyOn(memoryMod.SQLiteBackend.prototype, 'initialize');
    const got = await bridgeGetEntry({ key: 'seed' });
    expect(got?.found).toBe(true);

    const stored = await bridgeStoreEntry({
      key: 'after-get-native',
      value: 'persisted-native',
      upsert: true,
    });
    expect(stored?.success).toBe(true);
    expect(initSpy).toHaveBeenCalledTimes(1);

    await shutdownBridge();

    const afterRestart = await bridgeGetEntry({ key: 'after-get-native' });
    expect(afterRestart?.found).toBe(true);
    expect(afterRestart?.entry?.content).toBe('persisted-native');
  });

  it('get then store then restart keeps the entry with the sql.js fallback forced and opens one instance', async () => {
    const nativeUnavailable = Object.assign(new Error('forced sql.js fallback'), {
      code: 'MEMORY_NATIVE_UNAVAILABLE',
    });
    vi.spyOn(memoryMod.SQLiteBackend.prototype, 'initialize').mockRejectedValue(nativeUnavailable);

    await bridgeStoreEntry({ key: 'seed', value: 'initial-sqljs', upsert: true });
    await shutdownBridge();

    const sqlJsInitSpy = vi.spyOn(memoryMod.SqlJsBackend.prototype, 'initialize');

    // Read-only open via get (updates accessCount on the sql.js instance)
    const got = await bridgeGetEntry({ key: 'seed' });
    expect(got?.found).toBe(true);

    // Subsequent store in the same process
    const stored = await bridgeStoreEntry({
      key: 'after-get-sqljs',
      value: 'persisted-sqljs',
      upsert: true,
    });
    expect(stored?.success).toBe(true);
    expect(sqlJsInitSpy).toHaveBeenCalledTimes(1);

    await shutdownBridge();

    const afterRestart = await bridgeGetEntry({ key: 'after-get-sqljs' });
    expect(afterRestart?.found).toBe(true);
    expect(afterRestart?.entry?.content).toBe('persisted-sqljs');
  });

  it('does not retry a failed embedder load for every entry', async () => {
    fakeEmbedderSpy.mockRejectedValueOnce(new Error('no model'));
    for (const key of ['a', 'b', 'c']) {
      const stored = await bridgeStoreEntry({ key, value: key, generateEmbeddingFlag: true });
      expect(stored?.success).toBe(true);
    }
    expect(fakeEmbedderSpy).toHaveBeenCalledTimes(1);
  });
});
