/**
 * #880: the server's embedding job meets the write lock of a build running in
 * another process without stalling the server, and is started again later.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAsync, closeDb, embeddingStatus, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { semanticEmbedder } from '../mcp-tools/monograph/semantic.js';

vi.mock('@monoes/monograph', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@monoes/monograph')>()),
  createTransformersEmbedder: async () => ({
    model: 'test-model',
    dim: 4,
    embedPassages: async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])),
    embedQuery: async () => new Float32Array([1, 0, 0, 0]),
  }),
}));

// The job's own process cannot see this test's model: run its body here.
vi.mock('../mcp-tools/monograph/embed-job.js', async () => ({
  runEmbedJob: async (dbPath: string) =>
    (await import('../mcp-tools/monograph/semantic.js')).embedIndex(dbPath),
}));

let repo: string;
let dbPath: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-embed-lock-'));
  dbPath = join(repo, '.monomind', 'monograph.db');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/util.ts'), 'export function helper() {}\n');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
}, 120_000);

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('the embedding job while the index is locked', () => {
  it('gives up without waiting, and a later query starts it again', async () => {
    const build = openDb(dbPath, { fileMustExist: true });
    const query = openDb(dbPath, { fileMustExist: true });
    try {
      build.exec('BEGIN IMMEDIATE');
      const started = performance.now();

      await semanticEmbedder(query, dbPath);
      await sleep(500);

      // Waiting inside SQLite for the lock would take its 10 s busy timeout.
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(embeddingStatus(query).embedded).toBe(0);

      build.exec('ROLLBACK');
      const end = Date.now() + 30_000;
      while (embeddingStatus(query).embedded === 0 && Date.now() < end) {
        await semanticEmbedder(query, dbPath);
        await sleep(50);
      }
      expect(embeddingStatus(query).embedded).toBeGreaterThan(0);
    } finally {
      closeDb(query);
      closeDb(build);
    }
  }, 60_000);
});
