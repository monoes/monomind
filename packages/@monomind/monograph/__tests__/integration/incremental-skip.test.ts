/**
 * #912: `incremental: true` skips the build when the index already holds what a
 * build would produce. The staleness check used to see the build's own lock and
 * report `building`, so it never skipped.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readManifest } from '../../src/pipeline/manifest.js';
import { type BuildOptions, buildAsync } from '../../src/pipeline/orchestrator.js';
import { recordRefreshFailure } from '../../src/staleness/refresh-status.js';
import { dbPathOf, makeRepo, removeRepo, withDb, writeFiles } from './rebuild-fixture.js';

let repo: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

const commitAll = () => {
  git('add', '-A');
  git('commit', '-qm', 'change');
};

const build = (options: BuildOptions = {}) =>
  buildAsync(repo, { onProgress: () => {}, ...options });

const incremental = (options: BuildOptions = {}) => build({ ...options, incremental: true });

const manifest = () => withDb(repo, (db) => readManifest(db));

beforeEach(() => {
  repo = makeRepo({
    '.gitignore': '.monomind/\n',
    'src/a.ts': 'export function a(): number { return 1; }\n',
    'docs/guide.md': '# Guide\n\nAbout `a`.\n',
  });
  commitAll();
});

afterEach(() => removeRepo(repo));

describe('buildAsync with incremental: true', () => {
  it('skips a fresh index and leaves it untouched', async () => {
    await build();
    const before = manifest();

    const result = await incremental();

    expect(result).toMatchObject({ status: 'skipped', reason: 'fresh' });
    expect(manifest()).toEqual(before);
  }, 60_000);

  it('builds when there is no index yet', async () => {
    expect((await incremental()).status).toBe('built');
  }, 60_000);

  it('builds an index written by another extractor', async () => {
    await build();
    const current = manifest()?.extractor;
    withDb(repo, (db) =>
      db
        .prepare("UPDATE index_meta SET value = ? WHERE key = 'manifest'")
        .run(JSON.stringify({ ...readManifest(db), extractor: '0.0.0+old' })),
    );

    expect((await incremental()).status).toBe('built');
    expect(manifest()?.extractor).toBe(current);
  }, 60_000);

  it('builds an index that records no extractor', async () => {
    await build();
    withDb(repo, (db) => db.exec("DELETE FROM index_meta WHERE key = 'manifest'"));

    expect((await incremental()).status).toBe('built');
  }, 60_000);

  it('skips an index whose only problem is parser warnings', async () => {
    writeFiles(repo, { 'src/big.ts': `// ${'x'.repeat(400)}\n` });
    commitAll();
    await build({ maxFileSizeBytes: 200 });
    expect(manifest()?.parseWarnings.count).toBeGreaterThan(0);

    const result = await incremental();

    expect(result).toMatchObject({ status: 'skipped', reason: 'fresh' });
    expect(result).toHaveProperty('message', expect.stringContaining('parser warning'));
  }, 60_000);

  it('builds after a refresh that failed', async () => {
    await build();
    await new Promise((r) => setTimeout(r, 5));
    recordRefreshFailure(dbPathOf(repo), new Error('boom'));

    expect((await incremental()).status).toBe('built');
  }, 60_000);

  it('builds when the worktree has uncommitted edits', async () => {
    await build();
    writeFileSync(join(repo, 'src/a.ts'), 'export function b(): number { return 2; }\n');

    expect((await incremental()).status).toBe('built');
  }, 60_000);

  it('builds when HEAD has moved', async () => {
    await build();
    writeFiles(repo, { 'src/c.ts': 'export const c = 1;\n' });
    commitAll();

    expect((await incremental()).status).toBe('built');
  }, 60_000);

  it('builds when force is set', async () => {
    await build();

    expect((await incremental({ force: true })).status).toBe('built');
  }, 60_000);

  it('builds when the requested scope differs from the stored one', async () => {
    await build();

    expect((await incremental({ codeOnly: false })).status).toBe('skipped');
    expect((await incremental({ codeOnly: true })).status).toBe('built');
    expect(manifest()?.scope).toBe('code');
    expect((await incremental()).status).toBe('skipped');
  }, 60_000);

  it('builds when the requested tool-asset setting differs from the stored one', async () => {
    await build();

    expect((await incremental({ includeToolAssets: false })).status).toBe('skipped');
    expect((await incremental({ includeToolAssets: true })).status).toBe('built');
    expect(manifest()?.toolAssets).toBe(true);
  }, 60_000);
});
