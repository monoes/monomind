/**
 * #872: the agent is told when the index it is answered from failed to refresh,
 * is not at HEAD, or when a requested build did not happen.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCommand } from '../commands/monograph-build.js';
import { buildInChild } from '../mcp-tools/monograph/build-process.js';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import { closeReadWorker } from '../mcp-tools/monograph/read-client.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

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

const indexedCommit = () =>
  withDb(
    (db) =>
      db.prepare("SELECT value FROM index_meta WHERE key = 'last_commit_hash'").get()
        .value as string,
  );

/** Make every build fail at the point it records its metadata. */
const breakBuilds = () =>
  withDb((db) =>
    db.exec(
      "CREATE TRIGGER forced_failure BEFORE INSERT ON index_meta BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
    ),
  );
const repairBuilds = () => withDb((db) => db.exec('DROP TRIGGER forced_failure'));

async function waitFor(done: () => Promise<boolean>) {
  const end = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A refresh's commit shows a moment before its process has ended: ask until the next one starts. */
const untilRefreshTriggered = (name: string, input: Record<string, unknown>) =>
  waitFor(async () => (await call(name, input)).out.includes('refresh triggered'));

const READS: Array<[string, Record<string, unknown>]> = [
  ['monograph_query', { query: 'helper' }],
  ['monograph_impact', { name: 'helper' }],
  ['monograph_context', { name: 'helper' }],
  ['monograph_neighbors', { name: 'helper' }],
];

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  repo = mkdtempSync(join(tmpdir(), 'mg-fresh-'));
  dbPath = join(repo, '.monomind', 'monograph.db');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\nGRAPH_REPORT.md\n');
  writeFileSync(join(repo, 'src/util.ts'), 'export function helper() {}\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'one');
  writeFileSync(join(repo, 'src/more.ts'), 'export function more() {}\n');
  git('add', '-A');
  git('commit', '-qm', 'two');
  process.env.MONOMIND_CWD = repo;
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
}, 120_000);

afterAll(() => {
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(repo, { recursive: true, force: true });
});

describe('freshness line', () => {
  it.each(READS)('is absent from %s when the index is fresh', async (name, input) => {
    expect((await call(name, input)).out).not.toContain('Index not fresh');
  });

  it('names a forced build failure and the indexed commit', async () => {
    await breakBuilds();
    try {
      const build = await call('monograph_build', { force: true });
      expect(build.isError).toBe(true);
      const short = git('rev-parse', 'HEAD').slice(0, 7);
      for (const [name, input] of READS) {
        const { out } = await call(name, input);
        expect(out).toContain('Index not fresh');
        expect(out).toContain('forced failure');
        expect(out).toContain(short);
      }
      const staleness = JSON.parse((await call('monograph_staleness')).out.split('\n')[0]);
      expect(staleness.lastRefreshError).toContain('forced failure');
    } finally {
      await repairBuilds();
    }
    await new Promise((r) => setTimeout(r, 5));
    expect((await call('monograph_build', { force: true })).isError).toBe(false);
    expect((await call('monograph_query', { query: 'helper' })).out).not.toContain(
      'Index not fresh',
    );
  });

  it('warns and refreshes after checking out an ancestor', async () => {
    const indexed = await indexedCommit();
    git('checkout', '-q', 'HEAD~1');
    const head = git('rev-parse', 'HEAD');
    try {
      const { out } = await call('monograph_query', { query: 'helper' });
      expect(out).toContain(`built at ${indexed.slice(0, 7)}`);
      expect(out).toContain(`HEAD is ${head.slice(0, 7)}`);
      expect(out).toContain('refresh triggered');
      await waitFor(async () => (await indexedCommit()) === head);
    } finally {
      git('checkout', '-q', 'main');
    }
    // Moving forward by one commit refreshes too: freshness is commit equality.
    await untilRefreshTriggered('monograph_impact', { name: 'helper' });
    await waitFor(async () => (await indexedCommit()) === git('rev-parse', 'HEAD'));
  }, 90_000);

  it('records a failed background refresh and does not keep claiming one', async () => {
    await breakBuilds();
    git('checkout', '-q', 'HEAD~1');
    try {
      await untilRefreshTriggered('monograph_query', { query: 'helper' });
      await waitFor(async () =>
        (await call('monograph_context', { name: 'helper' })).out.includes('forced failure'),
      );
      const { out } = await call('monograph_query', { query: 'helper' });
      expect(out).toContain('forced failure');
      expect(out).not.toContain('refresh triggered');
    } finally {
      git('checkout', '-q', 'main');
      await repairBuilds();
    }
  }, 90_000);
});

describe('an index built from an edit that was reverted', () => {
  it('is reported stale by answers, health and an incremental build', async () => {
    writeFileSync(join(repo, 'src/more.ts'), 'export function onlyInEdit() {}\n');
    try {
      expect((await call('monograph_build', { force: true })).isError).toBe(false);
    } finally {
      git('checkout', '-q', '--', 'src/more.ts');
    }

    const answer = (await call('monograph_context', { name: 'onlyInEdit' })).out;
    expect(answer).toContain('Index not fresh (stale)');
    expect(answer).toContain('1 path(s) changed since the build');
    const health = (await call('monograph_health')).out;
    expect(health).toContain('Index status: STALE');
    expect(health).toContain('not reflected in the graph — src/more.ts');
    expect(health).not.toContain('Working tree: clean');
    const rebuilt = (await call('monograph_build', { incremental: true })).out;
    expect(rebuilt).toContain('build complete');
    expect((await call('monograph_context', { name: 'onlyInEdit' })).out).toContain(
      'No symbol found',
    );
  }, 90_000);
});

describe('parser warnings', () => {
  it('are listed by health, not appended to answers, and no reason to distrust them', async () => {
    writeFileSync(join(repo, 'src/broken.ts'), 'export function broken( {\n');
    git('add', '-A');
    git('commit', '-qm', 'broken');
    expect((await call('monograph_build', { force: true })).isError).toBe(false);

    for (const [name, input] of READS) {
      const { out } = await call(name, input);
      expect(out).not.toContain('Index not fresh');
      expect(out).not.toContain('parser warning');
    }
    const health = (await call('monograph_health')).out;
    expect(health).toContain('Index status: FRESH');
    expect(health).toContain('Parser warnings from the last build: 1');
    expect(health).toContain('src/broken.ts');
    expect(health).not.toContain('grep');
  }, 90_000);
});

// reason: root reads a file whatever its mode, so none can be made unreadable.
describe.skipIf(process.getuid?.() === 0)('source missing from the graph', () => {
  it('is named by answers and health, as partial', async () => {
    const locked = join(repo, 'src/locked.ts');
    writeFileSync(locked, 'export function locked() {}\n');
    chmodSync(locked, 0o000);
    try {
      expect((await call('monograph_build', { force: true })).isError).toBe(false);
      const { out } = await call('monograph_query', { query: 'helper' });
      expect(out).toContain('Index not fresh (partial)');
      expect(out).toContain('1 source file(s) not indexed (e.g. src/locked.ts: unreadable');
      const health = (await call('monograph_health')).out;
      expect(health).toContain('Index status: PARTIAL');
      expect(health).toContain('Source files not indexed: 1 — src/locked.ts');
      const staleness = JSON.parse((await call('monograph_staleness')).out.split('\n')[0]);
      expect(staleness).toMatchObject({ status: 'partial', missingSourceCount: 1 });
    } finally {
      rmSync(locked, { force: true });
    }
  }, 90_000);
});

describe('a build that did not happen', () => {
  const lock = () => writeFileSync(`${dbPath}.build-lock`, `${process.pid}\n${Date.now()}\n\n\n`);
  const unlock = () => rmSync(`${dbPath}.build-lock`, { force: true });

  it('is an error from monograph_build', async () => {
    lock();
    try {
      const { out, isError } = await call('monograph_build', { force: true });
      expect(isError).toBe(true);
      expect(out).toContain('not built');
      expect(out).toContain('in progress');
      expect(out).not.toContain('build complete');
    } finally {
      unlock();
    }
  });

  // #880: a server read that is the database's last connection checkpoints the
  // build's whole WAL when it closes, on the server's thread, and locks the
  // build out meanwhile. SQLite deletes the WAL file when the last one closes.
  it('leaves no server read the last connection while a build runs', async () => {
    lock();
    let walOutlivedTheRead: boolean | undefined;
    const { openDb, closeDb } = await import('@monoes/monograph');
    try {
      await buildInChild(repo, {}, () => {
        const db = openDb(dbPath, { fileMustExist: true });
        db.exec("INSERT OR REPLACE INTO index_meta VALUES ('probe', '1')");
        closeDb(db);
        walOutlivedTheRead = existsSync(`${dbPath}-wal`);
      });
    } finally {
      unlock();
    }
    expect(walOutlivedTheRead).toBe(true);
    // The read worker holds the index open for the server (#880); closed, it
    // leaves no connection either.
    await closeReadWorker();
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
  });

  it('exits non-zero from monomind monograph build', async () => {
    lock();
    try {
      const result = await buildCommand.action?.({
        flags: { path: repo, force: true },
        args: [],
      } as never);
      expect(result).toMatchObject({ success: false, exitCode: 1 });
    } finally {
      unlock();
    }
  });
});
