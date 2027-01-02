import { beforeEach, describe, expect, it, vi } from 'vitest';

// Callers (the CLI memory bridge) fall back to sql.js only when better-sqlite3 itself
// cannot be loaded, which SQLiteBackend signals with code MEMORY_NATIVE_UNAVAILABLE.
// Failures about the database (busy, corrupt) must not carry that code.

let constructorCalls = 0;
let constructorError: Error;
vi.mock('better-sqlite3', () => ({
  default: class {
    constructor() {
      constructorCalls++;
      throw constructorError;
    }
  },
}));

import { SQLiteBackend } from './sqlite-backend.js';

describe('SQLiteBackend native availability signal', () => {
  beforeEach(() => {
    constructorCalls = 0;
    constructorError = new Error('unset');
  });

  it('refuses to load better-sqlite3 when N-API < 10 (v22.12.0, v23.5.0) and signals MEMORY_NATIVE_UNAVAILABLE (#959)', async () => {
    const realVersion = process.version;
    const realNapi = process.versions.napi;
    try {
      for (const ver of ['v22.12.0', 'v23.5.0']) {
        Object.defineProperty(process, 'version', { value: ver, configurable: true });
        Object.defineProperty(process.versions, 'napi', { value: '9', configurable: true });
        await expect(
          new SQLiteBackend({ databasePath: ':memory:' }).initialize(),
        ).rejects.toMatchObject({
          code: 'MEMORY_NATIVE_UNAVAILABLE',
          reason: 'node-version',
          message: expect.stringMatching(new RegExp(`22\\.22\\.0.*${ver.replace(/\./g, '\\.')}`)),
        });
      }
      expect(constructorCalls).toBe(0);
    } finally {
      Object.defineProperty(process, 'version', { value: realVersion, configurable: true });
      Object.defineProperty(process.versions, 'napi', { value: realNapi, configurable: true });
    }
  });

  it('allows better-sqlite3 to load on Node v22.20.0 when N-API >= 10 (#959)', async () => {
    const realVersion = process.version;
    const realNapi = process.versions.napi;
    constructorError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    Object.defineProperty(process, 'version', { value: 'v22.20.0', configurable: true });
    Object.defineProperty(process.versions, 'napi', { value: '10', configurable: true });
    try {
      await expect(new SQLiteBackend({ databasePath: ':memory:' }).initialize()).rejects.toBe(
        constructorError,
      );
      expect(constructorCalls).toBe(1);
    } finally {
      Object.defineProperty(process, 'version', { value: realVersion, configurable: true });
      Object.defineProperty(process.versions, 'napi', { value: realNapi, configurable: true });
    }
  });

  it('tags a missing native binding', async () => {
    constructorError = new Error('Could not locate the bindings file. Tried: ...');
    await expect(
      new SQLiteBackend({ databasePath: ':memory:' }).initialize(),
    ).rejects.toMatchObject({
      code: 'MEMORY_NATIVE_UNAVAILABLE',
    });
  });

  it('tags an ABI-mismatched binding', async () => {
    constructorError = Object.assign(new Error('was compiled against NODE_MODULE_VERSION 115'), {
      code: 'ERR_DLOPEN_FAILED',
    });
    await expect(
      new SQLiteBackend({ databasePath: ':memory:' }).initialize(),
    ).rejects.toMatchObject({
      code: 'MEMORY_NATIVE_UNAVAILABLE',
    });
  });

  it('does not tag a database-level failure', async () => {
    constructorError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    await expect(new SQLiteBackend({ databasePath: ':memory:' }).initialize()).rejects.toBe(
      constructorError,
    );
  });
});
