import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, type Embedder, getMonographBrief, openDb } from '@monoes/monograph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimEmbedLock,
  embedLockPath,
  isEmbedJobRunning,
  releaseEmbedLock,
  runEmbedJob,
} from '../mcp-tools/monograph/embed-job.js';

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

  it('reclaims a stale lock safely across 4 processes over 1000 rounds without two winners', async () => {
    const dir = makeTmp('mg-embed-race-');
    const dbPath = join(dir, 'monograph.db');
    const jobModule = new URL('../mcp-tools/monograph/embed-job.ts', import.meta.url).href;
    const workerFile = join(dir, 'reclaim-worker.mts');
    writeFileSync(
      workerFile,
      [
        `import { claimEmbedLock } from ${JSON.stringify(jobModule)};`,
        `const dbPath = ${JSON.stringify(dbPath)};`,
        'process.on("message", (round) => {',
        '  if (round === "quit") process.exit(0);',
        '  const won = claimEmbedLock(dbPath);',
        '  process.send?.({ round, won });',
        '});',
        'process.send?.("ready");',
      ].join('\n'),
    );

    const tsxBin = join(process.cwd(), 'node_modules/.bin/tsx');
    const workers = Array.from({ length: 4 }, () =>
      spawn(tsxBin, [workerFile], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }),
    );
    try {
      await Promise.all(
        workers.map(
          (w) =>
            new Promise<void>((resolve, reject) => {
              w.once('error', reject);
              w.once('message', (m) => (m === 'ready' ? resolve() : reject(new Error(String(m)))));
            }),
        ),
      );

      const ROUNDS = 1000;
      let doubleWins = 0;
      let zeroWins = 0;
      for (let r = 0; r < ROUNDS; r++) {
        writeFileSync(embedLockPath(dbPath), `999999\n${1000 + r}\n`);
        const replies = Promise.all(
          workers.map(
            (w) =>
              new Promise<boolean>((resolve, reject) => {
                const onExit = () => {
                  w.off('message', onMsg);
                  reject(new Error('worker exited early'));
                };
                const onMsg = (m: { round?: number; won?: boolean }) => {
                  if (m.round === r) {
                    w.off('message', onMsg);
                    w.off('exit', onExit);
                    resolve(Boolean(m.won));
                  }
                };
                w.on('message', onMsg);
                w.once('exit', onExit);
              }),
          ),
        );
        for (const w of workers) w.send(r);
        const results = await replies;
        const winners = results.filter(Boolean).length;
        if (winners > 1) doubleWins++;
        if (winners === 0) zeroWins++;
      }
      expect(doubleWins).toBe(0);
      expect(zeroWins).toBe(0);
    } finally {
      for (const w of workers) {
        try {
          w.send('quit');
        } catch {}
        w.kill();
      }
    }
  }, 60_000);

  it.each(['ENOTSUP', 'EISDIR'])(
    'falls back to exclusive create (wx) when hard links fail with %s',
    async (code) => {
      const dir = makeTmp(`mg-embed-${code.toLowerCase()}-`);
      const dbPath = join(dir, 'monograph.db');
      const embedJob = (await import(
        '../mcp-tools/monograph/embed-job.js'
      )) as typeof import('../mcp-tools/monograph/embed-job.js') & {
        setEmbedLinkImplForTest?: (fn: ((a: string, b: string) => void) | null) => void;
      };
      const failLink = () => {
        const err = new Error(`link failed: ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      };
      embedJob.setEmbedLinkImplForTest?.(failLink);
      try {
        expect(embedJob.setEmbedLinkImplForTest).toBeTypeOf('function');
        expect(claimEmbedLock(dbPath)).toBe(true);
        // While held by our live PID, a second claim must still fail (EEXIST).
        expect(claimEmbedLock(dbPath)).toBe(false);
        releaseEmbedLock(dbPath);
        expect(existsSync(embedLockPath(dbPath))).toBe(false);

        // Reclaiming a stale lock also works when hard links fail with this error.
        writeFileSync(embedLockPath(dbPath), '999999\n1000\n');
        expect(claimEmbedLock(dbPath)).toBe(true);
        releaseEmbedLock(dbPath);
      } finally {
        embedJob.setEmbedLinkImplForTest?.(null);
      }
    },
  );

  it.each(['monomind.config.json', '.monomind/config.json'])(
    'runs child with project root as cwd and passes MONOMIND_OFFLINE=1 from %s',
    async (configRel) => {
      const projectRoot = makeTmp('mg-embed-offline-');
      const dbDir = join(projectRoot, '.monomind');
      mkdirSync(dbDir, { recursive: true });
      writeFileSync(join(projectRoot, configRel), JSON.stringify({ offline: true }));
      const dbPath = join(dbDir, 'monograph.db');
      const outFile = join(projectRoot, 'child-env.json');
      const fakeChild = join(projectRoot, 'env-child.mjs');
      writeFileSync(
        fakeChild,
        [
          "import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';",
          'const dbPath = process.argv[2];',
          `writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ cwd: process.cwd(), offline: process.env.MONOMIND_OFFLINE }));`,
          'const lock = dbPath + ".embed-lock";',
          'try { if (readFileSync(lock, "utf8").split("\\n")[0] === String(process.pid)) unlinkSync(lock); } catch {}',
          'process.exit(0);',
        ].join('\n'),
      );

      const prevOffline = process.env.MONOMIND_OFFLINE;
      delete process.env.MONOMIND_OFFLINE;
      try {
        await runEmbedJob(dbPath, { childPath: fakeChild });
        const deadline = Date.now() + 5_000;
        while (!existsSync(outFile) && Date.now() < deadline) await sleep(25);
        expect(existsSync(outFile)).toBe(true);
        const info = JSON.parse(readFileSync(outFile, 'utf8')) as {
          cwd: string;
          offline?: string;
        };
        expect(realpathSync(info.cwd)).toBe(realpathSync(projectRoot));
        expect(info.offline).toBe('1');
      } finally {
        if (prevOffline === undefined) delete process.env.MONOMIND_OFFLINE;
        else process.env.MONOMIND_OFFLINE = prevOffline;
      }
    },
  );

  it('treats a .reclaim guard older than two minutes as stale even when its PID is alive', () => {
    const dir = makeTmp('mg-embed-old-reclaim-');
    const dbPath = join(dir, 'monograph.db');
    const lockPath = embedLockPath(dbPath);
    const reclaimPath = `${lockPath}.reclaim`;

    // Stale lock (dead PID) blocked by an old .reclaim guard naming our live PID.
    writeFileSync(lockPath, '999999\n1000\n');
    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);
    writeFileSync(reclaimPath, `${process.pid}\n${threeMinutesAgo.getTime()}\n`);
    utimesSync(reclaimPath, threeMinutesAgo, threeMinutesAgo);

    expect(claimEmbedLock(dbPath)).toBe(true);
    expect(existsSync(reclaimPath)).toBe(false);
    releaseEmbedLock(dbPath);
  });

  it('treats an empty lock or guard file younger than 10 seconds as held', () => {
    const dir = makeTmp('mg-embed-empty-');
    const dbPath = join(dir, 'monograph.db');
    const lockPath = embedLockPath(dbPath);
    const reclaimPath = `${lockPath}.reclaim`;

    // Fresh 0-byte lock file (writer between open(wx) and write) must count as held.
    writeFileSync(lockPath, '');
    expect(isEmbedJobRunning(dbPath)).toBe(true);
    expect(claimEmbedLock(dbPath)).toBe(false);

    // Stale lock + fresh 0-byte .reclaim guard must also count as held.
    writeFileSync(lockPath, '999999\n1000\n');
    writeFileSync(reclaimPath, '');
    expect(claimEmbedLock(dbPath)).toBe(false);
  });

  it('has zero double wins on free lock without hard links and on leftover .reclaim guard across 4 processes', async () => {
    const dir = makeTmp('mg-embed-stress2-');
    const dbPath = join(dir, 'monograph.db');
    const lockPath = embedLockPath(dbPath);
    const reclaimPath = `${lockPath}.reclaim`;
    const jobModule = new URL('../mcp-tools/monograph/embed-job.ts', import.meta.url).href;
    const workerFile = join(dir, 'stress2-worker.mts');
    writeFileSync(
      workerFile,
      [
        `import { claimEmbedLock, setEmbedLinkImplForTest } from ${JSON.stringify(jobModule)};`,
        `const dbPath = ${JSON.stringify(dbPath)};`,
        'process.on("message", (msg) => {',
        '  if (msg === "quit") process.exit(0);',
        '  if (msg.noHardLinks) {',
        '    setEmbedLinkImplForTest(() => { const e = new Error("ENOTSUP"); e.code = "ENOTSUP"; throw e; });',
        '  } else {',
        '    setEmbedLinkImplForTest(null);',
        '  }',
        '  const won = claimEmbedLock(dbPath);',
        '  process.send?.({ round: msg.round, won });',
        '});',
        'process.send?.("ready");',
      ].join('\n'),
    );

    const tsxBin = join(process.cwd(), 'node_modules/.bin/tsx');
    const workers = Array.from({ length: 4 }, () =>
      spawn(tsxBin, [workerFile], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }),
    );
    try {
      await Promise.all(
        workers.map(
          (w) =>
            new Promise<void>((resolve, reject) => {
              w.once('error', reject);
              w.once('message', (m) => (m === 'ready' ? resolve() : reject(new Error(String(m)))));
            }),
        ),
      );

      const runRound = async (round: number, noHardLinks: boolean): Promise<number> => {
        const replies = Promise.all(
          workers.map(
            (w) =>
              new Promise<boolean>((resolve, reject) => {
                const onExit = () => {
                  w.off('message', onMsg);
                  reject(new Error('worker exited early'));
                };
                const onMsg = (m: { round?: number; won?: boolean }) => {
                  if (m.round === round) {
                    w.off('message', onMsg);
                    w.off('exit', onExit);
                    resolve(Boolean(m.won));
                  }
                };
                w.on('message', onMsg);
                w.once('exit', onExit);
              }),
          ),
        );
        for (const w of workers) w.send({ round, noHardLinks });
        return (await replies).filter(Boolean).length;
      };

      // Phase A: free lock without hard links (wx fallback) — 200 rounds.
      let freeDouble = 0;
      for (let r = 0; r < 200; r++) {
        rmSync(lockPath, { force: true });
        rmSync(reclaimPath, { force: true });
        if ((await runRound(r, true)) > 1) freeDouble++;
      }
      expect(freeDouble).toBe(0);

      // Phase B: stale lock + leftover >2m .reclaim guard — 300 rounds.
      let guardDouble = 0;
      const old = new Date(Date.now() - 3 * 60 * 1000);
      for (let r = 0; r < 300; r++) {
        writeFileSync(lockPath, `999999\n${1000 + r}\n`);
        writeFileSync(reclaimPath, `999998\n${old.getTime()}\n`);
        utimesSync(reclaimPath, old, old);
        if ((await runRound(1000 + r, false)) > 1) guardDouble++;
      }
      expect(guardDouble).toBe(0);
    } finally {
      for (const w of workers) {
        try {
          w.send('quit');
        } catch {}
        w.kill();
      }
    }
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
