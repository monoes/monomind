/**
 * #880: the server keeps its own connections to the index while a build runs in
 * another process. A write from one of them must not be able to fail the build.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';

const state = vi.hoisted(() => ({
  duringBuild: undefined as ((build: { prepare(sql: string): any }) => void) | undefined,
}));

vi.mock('../../src/pipeline/graph-reset.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/pipeline/graph-reset.js')>();
  return {
    resetGraph: (...args: Parameters<typeof real.resetGraph>) => {
      state.duringBuild?.(args[0]);
      return real.resetGraph(...args);
    },
  };
});

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'mg-write-lock-'));
  writeFileSync(join(repo, 'a.ts'), 'export function a() {}\n');
});

afterEach(() => {
  state.duringBuild = undefined;
  rmSync(repo, { recursive: true, force: true });
});

describe('a build and another writer', () => {
  it("keeps other writes out between the build's first read and first write", async () => {
    await buildAsync(repo, { onProgress: () => {} });
    const { openDb, closeDb } = await import('../../src/storage/db.js');
    const other = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
    other.pragma('busy_timeout = 0');
    let refused: string | undefined;
    state.duringBuild = (build) => {
      build.prepare('SELECT COUNT(*) FROM nodes').get();
      try {
        other.prepare("INSERT OR REPLACE INTO index_meta VALUES ('other_writer', '1')").run();
      } catch (e) {
        refused = (e as { code?: string }).code;
      }
    };

    try {
      const result = await buildAsync(repo, { onProgress: () => {} });

      expect(result.status).toBe('built');
      expect(refused).toBe('SQLITE_BUSY');
    } finally {
      closeDb(other);
    }
  });
});
