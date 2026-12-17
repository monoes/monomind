/**
 * #880: the MCP server keeps answering while the graph is being built, and a
 * build that dies is reported by the next tool call.
 */

import { execFileSync } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

const state = vi.hoisted(() => ({ watcher: undefined as unknown }));

// Neither mock reaches the build's own process. No embedding model: the job's
// commits can wait seconds for the disk on a loaded machine, and how it meets a
// build's lock is covered by monograph-embed-lock.test.ts.
vi.mock('@monoes/monograph', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    ...(await importOriginal<typeof import('@monoes/monograph')>()),
    createTransformersEmbedder: async () => null,
    MonographWatcher: function FakeWatcher() {
      state.watcher = Object.assign(new Emitter(), {
        start: async () => {},
        stop: async () => {},
      });
      return state.watcher;
    },
  };
});

/** Rows the slowed build counts inside its transaction: a few seconds of synchronous SQLite. */
const SLOW_ROWS = 40_000_000;
/**
 * The targets of #880 (500 ms, 1 s). Twelve runs on an Apple M4 at load 5-12 saw
 * at most 31 ms stalled and 151 ms for one query (opening the database while a
 * build writes has waited up to 243 ms on its own, and the loop below opens it
 * three times per query). The stall bound is the target itself, so a CI runner
 * several times slower still passes; the first query of a process, which starts
 * the read worker and is what passed 1 s in #918, is asked before the build.
 */
const MAX_STALL_MS = 500;
const MAX_QUERY_MS = 1_000;

let repo: string;
let dbPath: string;
let prevCwd: string | undefined;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

async function call(name: string, input: Record<string, unknown> = {}) {
  const tool = allMonographTools.find((t) => t.name === name);
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  return {
    isError: result.isError === true,
    out: result.content.map((c) => (c as { text?: string }).text ?? '').join('\n'),
  };
}

async function withDb<T>(use: (db: any) => T): Promise<T> {
  const { openDb, closeDb } = await import('@monoes/monograph');
  const db = openDb(dbPath, { fileMustExist: true });
  try {
    return use(db);
  } finally {
    closeDb(db);
  }
}

const meta = (key: string) =>
  withDb((db) => db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key).value as string);

/** Whether another connection is inside a write transaction. */
const writeLocked = () =>
  withDb((db) => {
    db.pragma('busy_timeout = 0');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      return false;
    } catch {
      return true;
    }
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(done: () => boolean | Promise<boolean>, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(50);
  }
}

const idle = () => waitFor(() => !existsSync(`${dbPath}.build-lock`));

function commit(name: string) {
  writeFileSync(join(repo, 'src', `${name}.ts`), `export function ${name}() {}\n`);
  git('add', '-A');
  git('commit', '-qm', name);
  return git('rev-parse', 'HEAD');
}

/**
 * Query the server until `done`, measuring the longest event-loop stall and the
 * queries answered while the build held the write lock.
 */
async function queryUntil(done: () => Promise<boolean>) {
  let last = performance.now();
  let maxStallMs = 0;
  const tick = () => {
    const now = performance.now();
    maxStallMs = Math.max(maxStallMs, now - last);
    last = now;
  };
  const timer = setInterval(tick, 20);
  let answeredWhileLocked = 0;
  let slowestQueryMs = 0;
  try {
    const end = Date.now() + 60_000;
    while (!(await done())) {
      if (Date.now() > end) throw new Error('timed out');
      const locked = await writeLocked();
      const started = performance.now();
      const { out } = await call('monograph_query', { query: 'helper' });
      slowestQueryMs = Math.max(slowestQueryMs, performance.now() - started);
      expect(out).toContain('helper');
      if (locked && (await writeLocked())) answeredWhileLocked++;
      await sleep(30);
    }
    tick();
  } finally {
    clearInterval(timer);
  }
  return { maxStallMs, slowestQueryMs, answeredWhileLocked };
}

function expectResponsive(seen: Awaited<ReturnType<typeof queryUntil>>) {
  expect(seen.answeredWhileLocked).toBeGreaterThan(3);
  expect(seen.slowestQueryMs).toBeLessThan(MAX_QUERY_MS);
  expect(seen.maxStallMs).toBeLessThan(MAX_STALL_MS);
}

/** Make every build spend seconds in SQLite while it holds the write lock. */
const slowBuilds = () =>
  withDb((db) =>
    db.exec(
      `CREATE VIEW slow_rows AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${SLOW_ROWS}) SELECT x FROM c;
       CREATE TRIGGER slow_build BEFORE INSERT ON index_meta WHEN new.key = 'indexed_at' BEGIN SELECT count(*) FROM slow_rows; END`,
    ),
  );

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  repo = mkdtempSync(join(tmpdir(), 'mg-responsive-'));
  dbPath = join(repo, '.monomind', 'monograph.db');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'src/util.ts'), 'export function helper() {}\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'one');
  process.env.MONOMIND_CWD = repo;
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  // The first query of a process also starts the read worker, under tsx here,
  // which takes several times as long as a later query and passed 1 s on a CI
  // runner: not what a build does to a query (#918). Asked while the index is
  // fresh, so it starts no refresh.
  await call('monograph_query', { query: 'helper' });
  await slowBuilds();
}, 120_000);

afterAll(async () => {
  await idle();
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(repo, { recursive: true, force: true });
});

describe('the server stays responsive while the graph builds', () => {
  it('during a background refresh', async () => {
    const head = commit('refreshed');

    const seen = await queryUntil(async () => (await meta('last_commit_hash')) === head);

    expectResponsive(seen);
  }, 120_000);

  it('during monograph_build, which still reports the outcome and progress', async () => {
    await idle();
    let result: { isError: boolean; out: string } | undefined;
    void call('monograph_build', { force: true }).then((r) => {
      result = r;
    });

    const seen = await queryUntil(async () => result !== undefined);

    expectResponsive(seen);
    // Together, so a failed build shows what it said.
    expect(result).toMatchObject({ isError: false });
    expect(result?.out).toContain('Monograph build complete');
    expect(result?.out).toContain('[scope] Index scope: code');
  }, 120_000);

  it('during a rebuild by monograph_watch', async () => {
    await idle();
    const before = await meta('indexed_at');
    await call('monograph_watch');
    try {
      // A batch that changed nothing is skipped as fresh (#881).
      appendFileSync(join(repo, 'src/util.ts'), 'export const watched = 1;\n');
      (state.watcher as EventEmitter).emit('monograph:updated', [join(repo, 'src/util.ts')]);

      const seen = await queryUntil(async () => (await meta('indexed_at')) !== before);

      expectResponsive(seen);
    } finally {
      await call('monograph_watch_stop');
    }
  }, 120_000);
});

describe('a build process that dies', () => {
  it('is reported by the next tool call', async () => {
    await idle();
    const indexed = await meta('last_commit_hash');
    commit('doomed');
    expect((await call('monograph_query', { query: 'helper' })).out).toContain('refresh triggered');
    // Inside its transaction: the previous build's checkpoint locks the database too.
    await waitFor(async () => existsSync(`${dbPath}.build-lock`) && (await writeLocked()));
    const pid = Number.parseInt(readFileSync(`${dbPath}.build-lock`, 'utf8'), 10);
    expect(pid).not.toBe(process.pid);

    process.kill(pid, 'SIGKILL');

    await waitFor(async () =>
      (await call('monograph_query', { query: 'helper' })).out.includes('last refresh failed'),
    );
    const { out } = await call('monograph_query', { query: 'helper' });
    expect(out).toContain('SIGKILL');
    expect(await meta('last_commit_hash')).toBe(indexed);
    // The dead build's lock is left behind; the next build takes it over.
    rmSync(`${dbPath}.build-lock`, { force: true });
  }, 120_000);
});
