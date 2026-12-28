/**
 * Real detached embedding child + real SQLite write lock + fake model:
 * - A locked-out child exits cleanly, backs off with a growing pause (no tight
 *   restart loop), and retries once the pause elapses so embedding finishes.
 * - The detached child runs with cwd = dirname(dbPath), not the caller's cwd.
 * - Once an index has completed a full embedding pass, adding new symbols
 *   keeps existing vectors active even below 90% and triggers background catch-up.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, embeddingStatus, isEmbeddingComplete, openDb } from '@monoes/monograph';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embedLockPath, isEmbedJobRunning } from '../mcp-tools/monograph/embed-job.js';

const MONOGRAPH_DIST = fileURLToPath(
  new URL('../../../monograph/dist/src/index.js', import.meta.url),
);

vi.mock('@monoes/monograph', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@monoes/monograph')>()),
  createTransformersEmbedder: async () => ({
    model: 'fake-model',
    dim: 4,
    embedPassages: async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])),
    embedQuery: async () => new Float32Array([1, 0, 0, 0]),
  }),
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Write a real detached child script that runs real embedPending with a fake model. */
function writeFakeModelChild(dir: string, logFile: string): string {
  const script = join(dir, 'fake-model-child.mjs');
  writeFileSync(
    script,
    [
      "import { appendFileSync, readFileSync, unlinkSync } from 'node:fs';",
      `import { closeDb, embedPending, openDb } from ${JSON.stringify(MONOGRAPH_DIST)};`,
      'const dbPath = process.argv[2];',
      'const lockPath = dbPath + ".embed-lock";',
      'const release = () => {',
      '  try {',
      '    if (readFileSync(lockPath, "utf8").split("\\n")[0] === String(process.pid)) unlinkSync(lockPath);',
      '  } catch {}',
      '};',
      'process.on("exit", release);',
      `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), at: Date.now() }) + "\\n");`,
      'const embedder = {',
      '  model: "fake-model",',
      '  dim: 4,',
      '  embedPassages: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),',
      '  embedQuery: async () => new Float32Array([1, 0, 0, 0]),',
      '};',
      'const db = openDb(dbPath, { fileMustExist: true });',
      'try {',
      '  db.pragma("busy_timeout = 0");',
      '  await embedPending(db, embedder, { batchSize: 32, maxMs: 30_000 });',
      '} catch {',
      '  process.exitCode = 1;',
      '} finally {',
      '  closeDb(db);',
      '  release();',
      '}',
    ].join('\n'),
  );
  return script;
}

function seedSummaries(dbPath: string, count: number, indexedAt: string, startIdx = 0): void {
  const db = openDb(dbPath);
  try {
    const insNode = db.prepare(
      'INSERT OR REPLACE INTO nodes (id, label, name, norm_label, file_path, start_line) VALUES (?, ?, ?, ?, ?, 1)',
    );
    const insSum = db.prepare('INSERT INTO node_summaries_fts (node_id, text) VALUES (?, ?)');
    for (let i = startIdx; i < startIdx + count; i++) {
      insNode.run(`fn_${i}`, 'Function', `fn${i}`, `fn${i}`, `src/f${i}.ts`);
      insSum.run(`fn_${i}`, `fn${i} production helper`);
    }
    db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('indexed_at', ?)").run(indexedAt);
  } finally {
    closeDb(db);
  }
}

function readLog(logFile: string): Array<{ pid: number; cwd: string; at: number }> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await sleep(30);
}

beforeEach(() => {
  delete process.env.MONOGRAPH_EMBED;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('background embedding retries, backoff, cwd, and catch-up', () => {
  it('retries after a real SQLite write lock with a growing pause and sets cwd to the DB folder', async () => {
    const dir = makeTemp('mg-embed-retry-');
    const dbDir = join(dir, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');
    const logFile = join(dir, 'child.log');
    const childPath = writeFakeModelChild(dir, logFile);
    seedSummaries(dbPath, 10, 't1');

    vi.resetModules();
    const semantic = await import('../mcp-tools/monograph/semantic.js');
    semantic.setEmbedTestOptions?.({ childPath, retryBackoffMs: [150, 400, 800] });

    const build = openDb(dbPath, { fileMustExist: true });
    const query = openDb(dbPath, { fileMustExist: true });
    try {
      // Hold a real SQLite write lock so the first detached child fails with SQLITE_BUSY.
      build.exec('BEGIN IMMEDIATE');
      expect(await semantic.semanticEmbedder(query, dbPath)).toBeNull();
      await waitUntil(() => readLog(logFile).length >= 1 && !isEmbedJobRunning(dbPath));
      expect(readLog(logFile)).toHaveLength(1);
      // Detached child must run with cwd = project root.
      expect(realpathSync(readLog(logFile)[0]!.cwd)).toBe(realpathSync(dir));
      expect(embeddingStatus(query).embedded).toBe(0);

      // Querying immediately during the backoff pause must NOT restart in a tight loop.
      await semantic.semanticEmbedder(query, dbPath);
      await sleep(50);
      expect(readLog(logFile)).toHaveLength(1);

      // After first pause (150ms) with lock still held, second try runs and fails -> pause grows to 400ms.
      await sleep(140);
      await semantic.semanticEmbedder(query, dbPath);
      await waitUntil(() => readLog(logFile).length >= 2 && !isEmbedJobRunning(dbPath));
      expect(readLog(logFile)).toHaveLength(2);

      // Release the lock, but query before the grown 400ms pause expires -> still waits.
      build.exec('ROLLBACK');
      await sleep(160);
      await semantic.semanticEmbedder(query, dbPath);
      await sleep(50);
      expect(readLog(logFile)).toHaveLength(2);

      // Once the 400ms pause elapses, third try runs and embeds all 10 summaries.
      await sleep(250);
      await semantic.semanticEmbedder(query, dbPath);
      await waitUntil(() => embeddingStatus(query).embedded === 10 && !isEmbedJobRunning(dbPath));
      expect(embeddingStatus(query).embedded).toBe(10);
      expect(existsSync(embedLockPath(dbPath))).toBe(false);
      expect(await semantic.semanticEmbedder(query, dbPath)).not.toBeNull();
    } finally {
      semantic.setEmbedTestOptions?.(null);
      closeDb(query);
      closeDb(build);
    }
  }, 30_000);

  it('keeps using vectors when a complete index drops below 90% after new code and catches up', async () => {
    const dir = makeTemp('mg-embed-catchup-');
    const dbDir = join(dir, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');
    const logFile = join(dir, 'child.log');
    const childPath = writeFakeModelChild(dir, logFile);
    seedSummaries(dbPath, 90, 't1');

    vi.resetModules();
    const semantic = await import('../mcp-tools/monograph/semantic.js');
    semantic.setEmbedTestOptions?.({ childPath, retryBackoffMs: [150, 400, 800] });

    const query = openDb(dbPath, { fileMustExist: true });
    try {
      // First build: gated below 90% until initial job completes 90/90.
      expect(await semantic.semanticEmbedder(query, dbPath)).toBeNull();
      await waitUntil(() => embeddingStatus(query).embedded === 90 && !isEmbedJobRunning(dbPath));
      expect(embeddingStatus(query).embedded).toBe(90);
      expect(await semantic.semanticEmbedder(query, dbPath)).not.toBeNull();

      // Add 60 new functions outside the server (90/150 = 60% < 90%) and bump indexed_at.
      seedSummaries(dbPath, 60, 't2', 90);
      expect(embeddingStatus(query)).toMatchObject({ total: 150, embedded: 90 });

      // Must KEEP returning the embedder (not keyword-only!) AND start background catch-up.
      const embedder = await semantic.semanticEmbedder(query, dbPath);
      expect(embedder).not.toBeNull();

      await waitUntil(() => embeddingStatus(query).embedded === 150 && !isEmbedJobRunning(dbPath));
      expect(embeddingStatus(query)).toMatchObject({ total: 150, embedded: 150 });
    } finally {
      semantic.setEmbedTestOptions?.(null);
      closeDb(query);
    }
  }, 30_000);

  it('respects MONOGRAPH_EMBED=0 and spawns no background job', async () => {
    const dir = makeTemp('mg-embed-off-');
    const dbDir = join(dir, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');
    const logFile = join(dir, 'child.log');
    const childPath = writeFakeModelChild(dir, logFile);
    seedSummaries(dbPath, 10, 't1');

    process.env.MONOGRAPH_EMBED = '0';
    vi.resetModules();
    const semantic = await import('../mcp-tools/monograph/semantic.js');
    semantic.setEmbedTestOptions?.({ childPath, retryBackoffMs: [50] });

    const query = openDb(dbPath, { fileMustExist: true });
    try {
      expect(await semantic.semanticEmbedder(query, dbPath)).toBeNull();
      await sleep(100);
      expect(readLog(logFile)).toHaveLength(0);
    } finally {
      semantic.setEmbedTestOptions?.(null);
      delete process.env.MONOGRAPH_EMBED;
      closeDb(query);
    }
  });

  it('stops only automatic background jobs on MONOMIND_NO_LOCAL_EMBEDDINGS=1 while keeping existing vectors searchable', async () => {
    const dir = makeTemp('mg-embed-nolocal-');
    const dbDir = join(dir, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');
    const logFile = join(dir, 'child.log');
    const childPath = writeFakeModelChild(dir, logFile);
    seedSummaries(dbPath, 10, 't1');

    const prev = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
    vi.resetModules();
    const semantic = await import('../mcp-tools/monograph/semantic.js');
    semantic.setEmbedTestOptions?.({ childPath, retryBackoffMs: [50] });

    const query = openDb(dbPath, { fileMustExist: true });
    try {
      // Unbuilt index: no automatic background job starts.
      expect(await semantic.semanticEmbedder(query, dbPath)).toBeNull();
      expect(semantic.triggerBackgroundEmbed(dbPath)).toBe(false);
      await sleep(120);
      expect(readLog(logFile)).toHaveLength(0);

      // Existing vectors remain searchable and explicit getEmbedder still works as in 2.36.0.
      const vec = Buffer.from(new Int8Array([127, 0, 0, 0]).buffer);
      const ins = query.prepare(
        'INSERT INTO node_embeddings (node_id, text_hash, vec) VALUES (?, ?, ?)',
      );
      for (let i = 0; i < 10; i++) ins.run(`fn_${i}`, 'h', vec);
      query
        .prepare("INSERT OR REPLACE INTO index_meta VALUES ('embedding_model', 'fake-model')")
        .run();
      query.prepare("INSERT OR REPLACE INTO index_meta VALUES ('indexed_at', 't2')").run();

      expect(await semantic.getEmbedder()).not.toBeNull();
      expect(await semantic.semanticEmbedder(query, dbPath)).not.toBeNull();
      expect(readLog(logFile)).toHaveLength(0);
    } finally {
      semantic.setEmbedTestOptions?.(null);
      if (prev === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
      else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = prev;
      closeDb(query);
    }
  });

  it('marks an upgraded 100% index complete directly (and via writer path when read-only) without starting a job', async () => {
    const dir = makeTemp('mg-embed-upgrade-');
    const dbDir = join(dir, '.monomind');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'monograph.db');
    const logFile = join(dir, 'child.log');
    const childPath = writeFakeModelChild(dir, logFile);

    // Seed a 100%-embedded index WITHOUT embedding_complete (as from 2.36.0).
    seedSummaries(dbPath, 90, 't1');
    const seed = openDb(dbPath, { fileMustExist: true });
    try {
      const vec = Buffer.from(new Int8Array([127, 0, 0, 0]).buffer);
      const ins = seed.prepare(
        'INSERT INTO node_embeddings (node_id, text_hash, vec) VALUES (?, ?, ?)',
      );
      for (let i = 0; i < 90; i++) ins.run(`fn_${i}`, 'h', vec);
      seed
        .prepare("INSERT OR REPLACE INTO index_meta VALUES ('embedding_model', 'fake-model')")
        .run();
      expect(isEmbeddingComplete(seed)).toBe(false);
    } finally {
      closeDb(seed);
    }

    // 1. Read-only EmbeddingReads path (like read worker): must persist mark without starting a job.
    vi.resetModules();
    let semantic = await import('../mcp-tools/monograph/semantic.js');
    semantic.setEmbedTestOptions?.({ childPath, retryBackoffMs: [150] });
    const roView = openDb(dbPath, { fileMustExist: true });
    try {
      const reads = {
        indexedAt: async () => 't1',
        status: async () => embeddingStatus(roView),
        complete: async () => isEmbeddingComplete(roView),
      };
      expect(await semantic.semanticEmbedder(reads, dbPath)).not.toBeNull();
      expect(readLog(logFile)).toHaveLength(0);
      expect(isEmbeddingComplete(roView)).toBe(true);
    } finally {
      semantic.setEmbedTestOptions?.(null);
      closeDb(roView);
    }

    // 2. Add 60 new functions (90/150 = 60%) and query from a fresh process: vectors stay enabled.
    seedSummaries(dbPath, 60, 't2', 90);
    vi.resetModules();
    semantic = await import('../mcp-tools/monograph/semantic.js');
    semantic.setEmbedTestOptions?.({ childPath, retryBackoffMs: [150] });
    const fresh = openDb(dbPath, { fileMustExist: true });
    try {
      expect(await semantic.semanticEmbedder(fresh, dbPath)).not.toBeNull();
      await waitUntil(() => embeddingStatus(fresh).embedded === 150 && !isEmbedJobRunning(dbPath));
      expect(embeddingStatus(fresh)).toMatchObject({ total: 150, embedded: 150 });
    } finally {
      semantic.setEmbedTestOptions?.(null);
      closeDb(fresh);
    }
  }, 30_000);
});
