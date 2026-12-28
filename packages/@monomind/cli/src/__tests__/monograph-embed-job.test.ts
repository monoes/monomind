import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, type Embedder, getMonographBrief, openDb } from '@monoes/monograph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { embedLockPath, isEmbedJobRunning, runEmbedJob } from '../mcp-tools/monograph/embed-job.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('detached embedding job with lockfile', () => {
  it('does not start a second job while one is running and cleans up on exit', async () => {
    const dir = makeTmp('mg-embed-job-');
    const dbPath = join(dir, 'monograph.db');
    const counterFile = join(dir, 'starts.log');
    const fakeChild = join(dir, 'fake-child.mjs');
    writeFileSync(
      fakeChild,
      [
        "import { appendFileSync, readFileSync, unlinkSync } from 'node:fs';",
        'const dbPath = process.argv[2];',
        `appendFileSync(${JSON.stringify(counterFile)}, String(process.pid) + '\\n');`,
        'setTimeout(() => {',
        '  const lock = dbPath + ".embed-lock";',
        '  try {',
        '    if (readFileSync(lock, "utf8").split("\\n")[0] === String(process.pid)) unlinkSync(lock);',
        '  } catch {}',
        '  process.exit(0);',
        '}, 350);',
      ].join('\n'),
    );

    await runEmbedJob(dbPath, { childPath: fakeChild });
    expect(isEmbedJobRunning(dbPath)).toBe(true);
    // Second call while first is running must be skipped.
    await runEmbedJob(dbPath, { childPath: fakeChild });

    const deadline = Date.now() + 5_000;
    while (isEmbedJobRunning(dbPath) && Date.now() < deadline) await sleep(50);

    expect(isEmbedJobRunning(dbPath)).toBe(false);
    expect(existsSync(embedLockPath(dbPath))).toBe(false);
    const starts = readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(starts).toHaveLength(1);
  });

  it('outlives a one-shot caller process and reclaims stale locks', async () => {
    const dir = makeTmp('mg-embed-detach-');
    const dbPath = join(dir, 'monograph.db');
    const doneFile = join(dir, 'done.txt');
    const fakeChild = join(dir, 'fake-child.mjs');
    const jobModule = new URL('../mcp-tools/monograph/embed-job.ts', import.meta.url).href;

    // Write a stale lock with a dead PID — must be reclaimed.
    writeFileSync(embedLockPath(dbPath), '999999\n1000\n');
    expect(isEmbedJobRunning(dbPath)).toBe(false);

    writeFileSync(
      fakeChild,
      [
        "import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';",
        'const dbPath = process.argv[2];',
        'setTimeout(() => {',
        `  writeFileSync(${JSON.stringify(doneFile)}, 'finished');`,
        '  const lock = dbPath + ".embed-lock";',
        '  try {',
        '    if (readFileSync(lock, "utf8").split("\\n")[0] === String(process.pid)) unlinkSync(lock);',
        '  } catch {}',
        '  process.exit(0);',
        '}, 300);',
      ].join('\n'),
    );

    // One-shot parent starts the job and exits immediately.
    const parentFile = join(dir, 'parent.mts');
    writeFileSync(
      parentFile,
      [
        `import { runEmbedJob } from ${JSON.stringify(jobModule)};`,
        `await runEmbedJob(${JSON.stringify(dbPath)}, { childPath: ${JSON.stringify(fakeChild)} });`,
        'process.exit(0);',
      ].join('\n'),
    );
    const tsxBin = join(process.cwd(), 'node_modules/.bin/tsx');
    execFileSync(tsxBin, [parentFile], { stdio: 'pipe', timeout: 15_000 });

    // Child must still finish after the parent exited.
    const deadline = Date.now() + 5_000;
    while (!existsSync(doneFile) && Date.now() < deadline) await sleep(50);
    expect(existsSync(doneFile)).toBe(true);
    expect(readFileSync(doneFile, 'utf8')).toBe('finished');
  }, 20_000);
});

describe('partial embeddings do not pollute monograph_brief', () => {
  it('at 1% coverage brief equals the lexical result', async () => {
    const dir = makeTmp('mg-brief-partial-');
    const dbPath = join(dir, 'monograph.db');
    const db = openDb(dbPath);
    try {
      db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('indexed_at', 't1')").run();
      db.prepare("INSERT OR REPLACE INTO index_meta VALUES ('embedding_model', 'fake')").run();

      const insNode = db.prepare(
        'INSERT INTO nodes (id, label, name, norm_label, file_path, start_line) VALUES (?, ?, ?, ?, ?, 1)',
      );
      const insSum = db.prepare('INSERT INTO node_summaries_fts (node_id, text) VALUES (?, ?)');

      // 100 symbols total: 1 production target + 98 fillers + 1 poisoned test node.
      insNode.run('prod_auth', 'Function', 'verifyAuthToken', 'verifyauthtoken', 'src/auth.ts');
      insSum.run('prod_auth', 'verifyAuthToken validate authentication session token');
      for (let i = 0; i < 98; i++) {
        insNode.run(`n_${i}`, 'Function', `helperFn${i}`, `helperfn${i}`, `src/h${i}.ts`);
        insSum.run(`n_${i}`, `helperFn${i} misc utility`);
      }
      insNode.run(
        'test_poison',
        'Function',
        'unrelatedTestHelper',
        'unrelatedtesthelper',
        '__tests__/unrelated.test.ts',
      );
      insSum.run('test_poison', 'unrelatedTestHelper fixture setup');

      // Embed ONLY 1 of 100 nodes (1% coverage) with a vector identical to the query.
      const vec = new Float32Array([1, 0, 0, 0]);
      const quantized = Buffer.from(new Int8Array([127, 0, 0, 0]).buffer);
      db.prepare('INSERT INTO node_embeddings (node_id, text_hash, vec) VALUES (?, ?, ?)').run(
        'test_poison',
        'h1',
        quantized,
      );

      const fakeModel: Embedder = {
        model: 'fake',
        dim: 4,
        embedPassages: async (texts) => texts.map(() => vec),
        embedQuery: async () => vec,
      };

      vi.resetModules();
      vi.doMock('../mcp-tools/monograph/embed-job.js', () => ({ runEmbedJob: async () => {} }));
      vi.doMock('@monoes/monograph', async (importOriginal) => ({
        ...(await importOriginal<typeof import('@monoes/monograph')>()),
        createTransformersEmbedder: async () => fakeModel,
      }));
      const { semanticEmbedder } = await import('../mcp-tools/monograph/semantic.js');

      const lexical = await getMonographBrief(db, 'verifyAuthToken authentication token', {
        embedder: null,
      });
      const gatedEmbedder = await semanticEmbedder(db, dbPath);
      expect(gatedEmbedder).toBeNull();
      const gated = await getMonographBrief(db, 'verifyAuthToken authentication token', {
        embedder: gatedEmbedder,
      });

      expect(gated.entryPoints.map((e) => e.node.id)).toEqual(
        lexical.entryPoints.map((e) => e.node.id),
      );
      expect(gated.entryPoints[0]?.node.id).toBe('prod_auth');
    } finally {
      vi.doUnmock('../mcp-tools/monograph/embed-job.js');
      vi.doUnmock('@monoes/monograph');
      closeDb(db);
    }
  });
});
