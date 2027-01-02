// The bridge used to fall back to sql.js after ANY failure to initialise the native
// backend. A locked or corrupt database is not an engine problem: sql.js would load a
// stale in-memory copy of the same file and later write it back over the other
// processes' data. It may only take over when better-sqlite3 itself cannot be loaded.

import { describe, expect, it, vi } from 'vitest';
import { openBackendWithFallback } from '../memory/memory-bridge-backend.js';

function fakeModule(nativeError: unknown, sqlJsError?: unknown) {
  const sqlJs = vi.fn();
  class SQLiteBackend {
    async initialize() {
      if (nativeError) throw nativeError;
    }
  }
  class SqlJsBackend {
    constructor() {
      sqlJs();
    }
    async initialize() {
      if (sqlJsError) throw sqlJsError;
    }
  }
  return { mod: { SQLiteBackend, SqlJsBackend }, sqlJs };
}

describe('openBackendWithFallback', () => {
  it('uses the native backend when it initialises', async () => {
    const { mod, sqlJs } = fakeModule(null);
    const backend = await openBackendWithFallback(mod, {});
    expect(backend).toBeInstanceOf(mod.SQLiteBackend);
    expect(sqlJs).not.toHaveBeenCalled();
  });

  it('falls back to sql.js when better-sqlite3 cannot be loaded', async () => {
    const { mod, sqlJs } = fakeModule(
      Object.assign(new Error('no native'), { code: 'MEMORY_NATIVE_UNAVAILABLE' }),
    );
    const backend = await openBackendWithFallback(mod, {});
    expect(backend).toBeInstanceOf(mod.SqlJsBackend);
    expect(sqlJs).toHaveBeenCalledTimes(1);
  });

  it('surfaces the Node.js reason when native failed on unsupported Node and sql.js refuses a WAL store (#959)', async () => {
    const nativeErr = Object.assign(
      new Error(
        'SQLiteBackend cannot load better-sqlite3: Node.js >=22.22.0 (Node-API >=10) is required for better-sqlite3 (current: v22.12.0, Node-API 9)',
      ),
      { code: 'MEMORY_NATIVE_UNAVAILABLE', reason: 'node-version' },
    );
    const walErr = Object.assign(
      new Error(
        'SqlJsBackend cannot safely open /tmp/memory.db: it is in WAL journal mode. Opening it with sql.js would lose data written by the native backend; install better-sqlite3 (or rebuild it) instead.',
      ),
      { code: 'SQLJS_UNSAFE_DATABASE' },
    );
    const { mod } = fakeModule(nativeErr, walErr);
    await expect(openBackendWithFallback(mod, {})).rejects.toMatchObject({
      code: 'SQLJS_UNSAFE_DATABASE',
      message: expect.stringMatching(/Node\.js.*22\.22\.0.*v22\.12\.0/),
    });
    await expect(openBackendWithFallback(mod, {})).rejects.not.toThrow(
      /install better-sqlite3 \(or rebuild it\)/i,
    );
  });

  it.each([
    ['a locked database', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })],
    ['a corrupt database', Object.assign(new Error('malformed'), { code: 'SQLITE_CORRUPT' })],
    ['an unexpected failure', new Error('boom')],
  ])('surfaces %s instead of opening sql.js', async (_name, error) => {
    const { mod, sqlJs } = fakeModule(error);
    await expect(openBackendWithFallback(mod, {})).rejects.toBe(error);
    expect(sqlJs).not.toHaveBeenCalled();
  });
});
