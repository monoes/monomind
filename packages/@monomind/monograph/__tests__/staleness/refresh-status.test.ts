/**
 * #872: failed refreshes and parser warnings are recorded where checkStaleness
 * reads them. Real git repository and real builds.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { checkStaleness } from '../../src/staleness/git-staleness.js';
import { recordRefreshFailure } from '../../src/staleness/refresh-status.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let repo: string;
let dbPath: string;
let statusPath: string;
const quiet = { onProgress: () => {} };

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

function withDb<T>(use: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(dbPath, { fileMustExist: true });
  try {
    return use(db);
  } finally {
    closeDb(db);
  }
}

const report = () => withDb((db) => checkStaleness(db, repo));
const status = () => JSON.parse(readFileSync(statusPath, 'utf8'));

/** Make every build fail at the point it records its metadata. */
const breakBuilds = () =>
  withDb((db) =>
    db.exec(
      "CREATE TRIGGER forced_failure BEFORE INSERT ON index_meta BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
    ),
  );
const repairBuilds = () => withDb((db) => db.exec('DROP TRIGGER forced_failure'));

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-refresh-'));
  dbPath = join(repo, '.monomind', 'monograph.db');
  statusPath = join(repo, '.monomind', 'graph', 'rebuild-status.json');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'src/a.ts'), 'export function a() {}\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await buildAsync(repo, quiet);
}, 120_000);

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('refresh failures', () => {
  it('are reported with the indexed commit until a later build succeeds', async () => {
    expect(report().state).toBe('fresh');
    breakBuilds();
    await expect(buildAsync(repo, { ...quiet, force: true })).rejects.toThrow('forced failure');

    const failed = report();
    expect(failed.lastRefreshError).toContain('forced failure');
    expect(failed.state).toBe('partial');
    expect(failed.reason).toContain('forced failure');
    expect(failed.indexedCommit).toMatch(/^[0-9a-f]{7}$/);

    repairBuilds();
    await new Promise((r) => setTimeout(r, 5));
    await buildAsync(repo, { ...quiet, force: true });
    expect(report().lastRefreshError).toBeNull();
    expect(report().state).toBe('fresh');
  });

  it('are still reported when the index is also behind', async () => {
    recordRefreshFailure(dbPath, new Error('disk full'));
    git('commit', '-q', '--allow-empty', '-m', 'next');

    const behind = report();
    expect(behind.state).toBe('stale');
    expect(behind.lastRefreshError).toBe('disk full');
    await buildAsync(repo, quiet);
  });

  it("keep what the hooks recorded about the same failure", () => {
    const hooks = {
      ok: false,
      reason: 'build',
      message: 'disk full',
      line: '[monograph] rebuild failed (build): disk full',
      at: 1,
      since: 1,
      repeats: 3,
    };
    writeFileSync(statusPath, JSON.stringify(hooks));

    recordRefreshFailure(dbPath, new Error('disk full\n    at somewhere'));

    expect(status()).toMatchObject({ line: hooks.line, since: 1, repeats: 3 });
    expect(status().at).toBeGreaterThan(1);
    writeFileSync(statusPath, JSON.stringify({ ok: true, at: Date.now() }));
    expect(report().lastRefreshError).toBeNull();
  });
});

describe('parser warnings', () => {
  it('from the last build are reported without making the index less than fresh', async () => {
    writeFileSync(join(repo, 'src/broken.ts'), 'export function broken( {\n');
    git('add', '-A');
    git('commit', '-qm', 'broken');
    await buildAsync(repo, quiet);

    const warned = report();
    expect(warned.state).toBe('fresh');
    expect(warned.parserWarningCount).toBeGreaterThan(0);
    expect(warned.parserWarnings?.[0]).toContain('src/broken.ts');
    expect(warned.reason).toContain('parser warning');
  });

  it('leave out files too large to parse that the parser would never read', async () => {
    writeFileSync(join(repo, 'src/engine.wasm'), 'x'.repeat(400));
    writeFileSync(join(repo, 'src/huge.ts'), `// ${'x'.repeat(400)}\n`);
    git('add', '-A');
    git('commit', '-qm', 'big');
    await buildAsync(repo, { ...quiet, maxFileSizeBytes: 200 });

    const listed = report().parserWarnings ?? [];
    expect(listed).toContain('src/huge.ts: skipped (too large)');
    expect(listed.join()).not.toContain('engine.wasm');
  });
});
