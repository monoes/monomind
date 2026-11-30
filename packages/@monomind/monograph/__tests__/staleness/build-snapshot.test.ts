/**
 * An index built from uncommitted edits is current only while the files it read
 * keep that content: reverting, stashing or deleting them leaves HEAD and the
 * worktree's dirtiness saying nothing about it. Real git repository and builds.
 */
import { execFileSync } from 'node:child_process';
import { renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type BuildOptions, buildAsync } from '../../src/pipeline/orchestrator.js';
import { checkStaleness } from '../../src/staleness/git-staleness.js';
import { makeRepo, removeRepo, withDb, writeFiles } from '../integration/rebuild-fixture.js';

const COMMITTED = 'export function a(): number { return 1; }\n';
const EDITED = `${COMMITTED}export function onlyInEdit(): number { return 2; }\n`;

let repo: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

const build = (options: BuildOptions = {}, root = repo) =>
  buildAsync(root, { onProgress: () => {}, ...options });

const report = (root = repo) => withDb(root, (db) => checkStaleness(db, root));

const symbol = (name: string, root = repo) =>
  withDb(root, (db) => db.prepare('SELECT 1 FROM nodes WHERE name = ?').get(name) !== undefined);

beforeEach(() => {
  repo = makeRepo({ '.gitignore': '.monomind/\n', 'src/a.ts': COMMITTED });
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterEach(() => removeRepo(repo));

describe('an index built from uncommitted edits', () => {
  beforeEach(async () => {
    writeFiles(repo, { 'src/a.ts': EDITED });
    await build();
  }, 60_000);

  it('is fresh while the files keep the content it read', async () => {
    expect(report()).toMatchObject({
      state: 'fresh',
      dirtyWorktree: true,
      dirtyFileCount: 1,
      unreflectedFileCount: 0,
    });
    expect(await build({ incremental: true })).toMatchObject({ status: 'skipped' });
  }, 60_000);

  it('is stale once the edit is reverted, and an incremental build rebuilds it', async () => {
    git('checkout', '-q', '--', 'src/a.ts');

    expect(report()).toMatchObject({
      state: 'stale',
      dirtyWorktree: false,
      unreflectedPaths: ['src/a.ts'],
      unreflectedFileCount: 1,
    });
    expect(await build({ incremental: true })).toMatchObject({ status: 'built' });
    expect(symbol('onlyInEdit')).toBe(false);
    expect(report().state).toBe('fresh');
  }, 60_000);

  it('is stale once the edit is stashed', () => {
    git('stash', 'push', '-q');

    expect(report()).toMatchObject({ state: 'stale', unreflectedPaths: ['src/a.ts'] });
  });

  it('is stale on a branch switch to the same commit that drops the edit', () => {
    git('checkout', '-q', '-f', '-b', 'other');

    expect(report()).toMatchObject({ state: 'stale', unreflectedPaths: ['src/a.ts'] });
  });

  it('is stale after a further edit of an already dirty file', () => {
    writeFiles(repo, { 'src/a.ts': EDITED.replace('return 2', 'return 3') });

    expect(report()).toMatchObject({ state: 'stale', unreflectedPaths: ['src/a.ts'] });
  });

  it('stays fresh when a dirty file is only touched', () => {
    const later = new Date(Date.now() + 5000);
    utimesSync(join(repo, 'src/a.ts'), later, later);

    expect(report().state).toBe('fresh');
  });
});

describe('untracked files', () => {
  it('make the index stale when one it read is deleted', async () => {
    writeFiles(repo, { 'src/new.ts': 'export const added = 1;\n' });
    await build();
    expect(report().state).toBe('fresh');

    rmSync(join(repo, 'src/new.ts'));

    expect(report()).toMatchObject({ state: 'stale', unreflectedPaths: ['src/new.ts'] });
  }, 60_000);

  it('are followed inside an untracked directory, spaces and all', async () => {
    const file = 'new dir/with space.ts';
    writeFiles(repo, { [file]: 'export const added = 1;\n' });
    await build();
    expect(report().state).toBe('fresh');

    writeFileSync(join(repo, file), 'export const changed = 2;\n');

    expect(report()).toMatchObject({ state: 'stale', unreflectedPaths: [file] });
  }, 60_000);

  it('make the index stale when added after the build', async () => {
    await build();
    writeFiles(repo, { 'src/later.ts': 'export const later = 1;\n' });

    expect(report()).toMatchObject({ state: 'stale', unreflectedPaths: ['src/later.ts'] });
  }, 60_000);

  it('are ignored where the indexer never reads', async () => {
    writeFiles(repo, { '.gitignore': '' });
    git('commit', '-qam', 'track nothing');
    writeFiles(repo, { 'node_modules/x/index.js': 'module.exports = 1;\n' });
    await build();
    writeFiles(repo, { 'node_modules/x/index.js': 'module.exports = 2;\n' });

    expect(report()).toMatchObject({ state: 'fresh', dirtyFileCount: 0 });
  }, 60_000);

  it('do not include a report the build writes into the repository', async () => {
    await build({ reportPath: 'docs/graph.md' });

    expect(report().state).toBe('fresh');
  }, 60_000);
});

describe('an index of a subdirectory', () => {
  it('compares paths relative to the indexed directory', async () => {
    const root = join(repo, 'src');
    writeFiles(repo, { 'src/a.ts': EDITED, 'outside.ts': 'export const o = 1;\n' });
    await build({}, root);
    expect(report(root)).toMatchObject({ state: 'fresh', dirtyFileCount: 1 });

    renameSync(join(root, 'a.ts'), join(root, 'b.ts'));

    expect(report(root).unreflectedPaths).toEqual(['a.ts', 'b.ts']);
  }, 60_000);
});
