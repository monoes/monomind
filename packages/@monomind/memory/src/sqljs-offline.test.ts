/**
 * Verifies SqlJsBackend respects MONOMIND_OFFLINE / "offline": true:
 * - When local WASM resolves (the normal case), sql.js opens offline without error.
 * - When local WASM cannot be resolved and offline mode is on, it refuses the
 *   remote sql.js.org fallback with an error naming MONOMIND_OFFLINE.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isOffline } from './offline.js';
import { SqlJsBackend } from './sqljs-backend.js';

describe('SqlJsBackend offline mode', () => {
  const savedOffline = process.env.MONOMIND_OFFLINE;

  afterEach(() => {
    if (savedOffline === undefined) delete process.env.MONOMIND_OFFLINE;
    else process.env.MONOMIND_OFFLINE = savedOffline;
    vi.restoreAllMocks();
  });

  it('detects MONOMIND_OFFLINE=1 and true', () => {
    expect(isOffline({ env: { MONOMIND_OFFLINE: '1' } })).toBe(true);
    expect(isOffline({ env: { MONOMIND_OFFLINE: 'true' } })).toBe(true);
    expect(isOffline({ env: { MONOMIND_OFFLINE: '0' } })).toBe(false);
  });

  it('opens normally when local WASM resolves even with MONOMIND_OFFLINE=1', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    const backend = new SqlJsBackend({ databasePath: ':memory:', autoPersistInterval: 0 });
    await backend.initialize();
    await backend.shutdown();
  });

  it('refuses remote sql.js.org fallback when offline and local WASM is unavailable', async () => {
    process.env.MONOMIND_OFFLINE = '1';
    const backend = new SqlJsBackend({
      databasePath: ':memory:',
      autoPersistInterval: 0,
      wasmPath: '',
    });
    await expect(backend.initialize()).rejects.toThrow(/MONOMIND_OFFLINE/);
  });
});
