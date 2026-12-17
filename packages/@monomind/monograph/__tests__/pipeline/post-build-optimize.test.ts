/**
 * #881: after a build that changed many nodes the full-text indexes are merged
 * into one segment, and every build ends with PRAGMA optimize, so that the
 * planner has statistics. A build that changed little pays for neither.
 */
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import {
  FTS_OPTIMIZE_MIN_CHANGED_ROWS,
  FTS_TABLES,
  optimizeAfterBuild,
  trackNodeChanges,
} from '../../src/pipeline/post-build-optimize.js';
import { makeRepo, removeRepo, withDb, writeFiles } from '../integration/rebuild-fixture.js';

const fakeDb = () => {
  const exec = vi.fn<(sql: string) => void>();
  const pragma = vi.fn<(sql: string) => unknown>();
  return { db: { exec, pragma } as never, exec, pragma };
};

const optimizes = (exec: ReturnType<typeof vi.fn>): string[] =>
  exec.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.includes("'optimize'"));

describe('optimizeAfterBuild', () => {
  it('merges the full-text indexes only above the changed-row threshold', () => {
    const below = fakeDb();
    const result = optimizeAfterBuild(below.db, FTS_OPTIMIZE_MIN_CHANGED_ROWS - 1);
    expect(optimizes(below.exec)).toEqual([]);
    expect(result.ftsOptimized).toBe(false);

    const above = fakeDb();
    expect(optimizeAfterBuild(above.db, FTS_OPTIMIZE_MIN_CHANGED_ROWS).ftsOptimized).toBe(true);
    expect(optimizes(above.exec)).toEqual(
      FTS_TABLES.map((t) => `INSERT INTO ${t}(${t}) VALUES ('optimize')`),
    );
  });

  it('runs PRAGMA optimize after a build, whatever it changed', () => {
    const { db, pragma } = fakeDb();
    optimizeAfterBuild(db, 0);
    expect(pragma.mock.calls.map(([p]) => p)).toContain('optimize(0x10002)');
  });

  it('does not fail the build when an index cannot be optimized', () => {
    const { db, exec } = fakeDb();
    exec.mockImplementation(() => {
      throw new Error('no such table');
    });
    expect(() => optimizeAfterBuild(db, FTS_OPTIMIZE_MIN_CHANGED_ROWS)).not.toThrow();
  });
});

describe('on a real build', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });

  beforeEach(() => {
    repo = makeRepo({
      '.gitignore': '.monomind/\n',
      'src/a.ts':
        'export function alpha() { return 1; }\nexport function beta() { return alpha(); }\n',
    });
    git('add', '-A');
    git('commit', '-qm', 'one');
  });
  afterEach(() => removeRepo(repo));

  it('counts the nodes added and removed since it was asked to track them', async () => {
    await buildAsync(repo, { onProgress: () => {} });
    withDb(repo, (db) => {
      db.pragma('foreign_keys = OFF');
      const changes = trackNodeChanges(db);
      expect(changes.count()).toBe(0);
      db.prepare("DELETE FROM nodes WHERE name = 'beta' AND label = 'Function'").run();
      db.prepare(
        "INSERT INTO nodes (id, label, name, norm_label, file_path) VALUES ('x', 'Function', 'gamma', 'gamma', 'src/a.ts')",
      ).run();
      expect(changes.count()).toBe(2);
      // A node that came and went since is no change.
      db.prepare("DELETE FROM nodes WHERE id = 'x'").run();
      expect(changes.count()).toBe(1);
    });
  }, 60_000);

  it('leaves statistics for the planner and a name index that checks out', async () => {
    await buildAsync(repo, { onProgress: () => {} });
    writeFiles(repo, { 'src/b.ts': 'export function delta() { return 2; }\n' });
    await buildAsync(repo, { onProgress: () => {} });

    withDb(repo, (db) => {
      db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM sqlite_stat1').get() as { n: number }).n,
      ).toBeGreaterThan(0);
    });
  }, 60_000);
});
