/**
 * #880: the server checks freshness with `checkStalenessAsync`, which must say
 * exactly what the synchronous check says. Real git repositories.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireBuildLock } from '../../src/pipeline/build-lock.js';
import { checkStaleness, checkStalenessAsync } from '../../src/staleness/git-staleness.js';
import {
  BUILD_WORKTREE_KEY,
  captureBuildWorktree,
} from '../../src/staleness/worktree-state.js';
import { dbPathOf, makeRepo, removeRepo, withDb, writeFiles } from '../integration/rebuild-fixture.js';

let repo: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

function record(key: string, value: string, root = repo) {
  withDb(root, (db) =>
    db.prepare('INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)').run(key, value),
  );
}

/** Both reports for `root`, after checking they agree. */
async function bothAgree(root = repo) {
  const [sync, async] = await withDb(root, async (db) => [
    checkStaleness(db, root),
    await checkStalenessAsync(db, root),
  ]);
  expect(async).toEqual(sync);
  return sync;
}

beforeEach(() => {
  repo = makeRepo({ '.gitignore': '.monomind/\n', 'src/a.ts': 'export const a = 1;\n' });
  git('add', '-A');
  git('commit', '-qm', 'init');
  record('last_commit_hash', git('rev-parse', 'HEAD'));
  record(BUILD_WORKTREE_KEY, JSON.stringify(captureBuildWorktree(repo)));
});

afterEach(() => removeRepo(repo));

describe('checkStalenessAsync agrees with checkStaleness', () => {
  it('on a fresh index', async () => {
    expect((await bothAgree()).state).toBe('fresh');
  });

  it('on uncommitted edits the index did not read', async () => {
    writeFiles(repo, { 'src/a.ts': 'export const a = 2;\n', 'src/b.ts': 'export const b = 1;\n' });
    expect(await bothAgree()).toMatchObject({ state: 'stale', unreflectedFileCount: 2 });
  });

  it('on uncommitted edits the index did read', async () => {
    writeFiles(repo, { 'src/a.ts': 'export const a = 2;\n' });
    record(BUILD_WORKTREE_KEY, JSON.stringify(captureBuildWorktree(repo)));
    expect(await bothAgree()).toMatchObject({ state: 'fresh', dirtyFileCount: 1 });
  });

  it('on an index behind HEAD', async () => {
    writeFiles(repo, { 'src/b.ts': 'export const b = 1;\n' });
    git('add', '-A');
    git('commit', '-qm', 'next');
    const report = await bothAgree();
    expect(report).toMatchObject({ state: 'stale', changedSince: ['src/b.ts'] });
    expect(report.staleSince).not.toBeNull();
  });

  it('while a build holds the lock', async () => {
    const lock = acquireBuildLock(dbPathOf(repo));
    try {
      expect((await bothAgree()).state).toBe('building');
    } finally {
      if (lock.acquired) lock.release();
    }
  });

  it('before the first commit', async () => {
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    git('init', '-q');
    expect((await bothAgree()).state).toBe('unknown');
  });

  it('outside a git repository', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'mg-no-git-'));
    try {
      record('last_commit_hash', 'abc1234def5678', plain);
      const report = await bothAgree(plain);
      expect(report).toMatchObject({ state: 'unknown', currentCommit: null });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
