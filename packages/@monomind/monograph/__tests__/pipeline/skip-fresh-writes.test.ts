/**
 * #881: a build of a tree nothing changed in returns before it opens a write
 * transaction. The index file is byte for byte the same afterwards, no
 * write-ahead log is left, the name index still checks out, and it takes a
 * fraction of the build it replaces.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { dbPathOf, makeRepo, removeRepo, withDb } from '../integration/rebuild-fixture.js';

/** Milliseconds, for the slowest CI runner; the skip itself takes a few hundred ms. */
const SKIP_BOUND_MS = 3_000;

let repo: string;

const modules = (): Record<string, string> => ({
  '.gitignore': '.monomind/\n',
  ...Object.fromEntries(
    Array.from({ length: 40 }, (_, f) => [
      `src/module${f}.ts`,
      `${Array.from(
        { length: 15 },
        (_, i) => `export function handler${f}x${i}() { return handler${f}x${(i + 1) % 15}(); }`,
      ).join('\n')}\n`,
    ]),
  ),
});

const build = async () => {
  const started = performance.now();
  const result = await buildAsync(repo, { onProgress: () => {} });
  return { result, ms: performance.now() - started };
};

const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

beforeEach(() => {
  repo = makeRepo(modules());
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('add', '-A');
  git('commit', '-qm', 'modules');
});

afterEach(() => removeRepo(repo));

describe('a build of an unchanged tree', () => {
  it('writes nothing and finishes within its time bound', async () => {
    const fresh = await build();
    expect(fresh.result.status).toBe('built');
    const file = dbPathOf(repo);
    const before = { sha: sha(file), mtime: statSync(file).mtimeMs };

    const again = await build();

    expect(again.result).toMatchObject({ status: 'skipped', reason: 'fresh' });
    expect(sha(file)).toBe(before.sha);
    expect(statSync(file).mtimeMs).toBe(before.mtime);
    expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0);
    expect(again.ms).toBeLessThan(SKIP_BOUND_MS);
    expect(again.ms).toBeLessThan(fresh.ms);
  }, 120_000);

  it('leaves a name index that passes the integrity check', async () => {
    await build();
    await build();

    withDb(repo, (db) => {
      db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)");
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM nodes_fts WHERE nodes_fts MATCH 'handler7x3'").get(),
      ).toEqual({ n: 1 });
    });
  }, 120_000);
});
