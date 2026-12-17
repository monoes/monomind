/**
 * #912: `incremental: true` skips the build when the index already holds what a
 * build would produce. The staleness check used to see the build's own lock and
 * report `building`, so it never skipped.
 */
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    const result = await incremental({ maxFileSizeBytes: 200 });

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

describe('buildAsync skips a fresh index by default (#881)', () => {
  const marker = () =>
    withDb(repo, (db) =>
      db.prepare("SELECT value FROM index_meta WHERE key = 'build_in_progress'").get(),
    );

  it('returns without writing when nothing changed, and force rebuilds', async () => {
    await build();
    const before = manifest();

    expect(await build()).toMatchObject({ status: 'skipped', reason: 'fresh' });
    expect(manifest()).toEqual(before);
    expect((await build({ force: true })).status).toBe('built');
  }, 60_000);

  it('rebuilds for an untracked file, then skips it', async () => {
    await build();
    writeFiles(repo, { 'src/new.ts': 'export const n = 1;\n' });

    expect((await build()).status).toBe('built');
    expect((await build()).status).toBe('skipped');
  }, 60_000);

  it('rebuilds for a deleted file', async () => {
    await build();
    rmSync(join(repo, 'src/a.ts'));

    expect((await build()).status).toBe('built');
  }, 60_000);

  it.each([
    ['maxFileSizeBytes', { maxFileSizeBytes: 200 }],
    ['ignore', { ignore: ['docs'] }],
    ['llmMaxSections', { llmMaxSections: 1 }],
    ['reportPath', { reportPath: '.monomind/other.md' }],
  ])('rebuilds when %s changes', async (_name, options) => {
    // No LLM is run: the section cap alone is what changes.
    vi.stubEnv('PATH_TO_CLAUDE_CODE_EXECUTABLE', '/nonexistent');
    await build();

    expect((await build(options)).status).toBe('built');
  }, 60_000);

  it('rebuilds when the requested report is gone', async () => {
    await build({ reportPath: '.monomind/r.md' });
    rmSync(join(repo, '.monomind/r.md'));

    expect((await build({ reportPath: '.monomind/r.md' })).status).toBe('built');
  }, 60_000);

  it('rebuilds when a gitignored file it indexes changes', async () => {
    writeFiles(repo, {
      '.gitignore': '.monomind/\ngen/\n',
      '.monographignore': '!gen/**\n',
      'gen/g.ts': 'export const g = 1;\n',
    });
    commitAll();
    await build();
    expect((await build()).status).toBe('skipped');

    writeFiles(repo, { 'gen/g.ts': 'export const gee = 22;\n' });

    expect((await build()).status).toBe('built');
  }, 60_000);

  it('rebuilds after a build that never finished', async () => {
    await build();
    expect(marker()).toBeUndefined();
    withDb(repo, (db) =>
      db.prepare("INSERT INTO index_meta VALUES ('build_in_progress', '1')").run(),
    );

    expect((await build()).status).toBe('built');
    expect(marker()).toBeUndefined();
  }, 60_000);
});
