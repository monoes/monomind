/**
 * A listing quotes a source line only while the file is the one the graph was
 * built from: the indexed line numbers mean nothing in an edited one.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { symbolRefs } from '../../src/mcp-tools/symbol-ref.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { filesDifferingFromBuild } from '../../src/staleness/worktree-state.js';
import { makeRepo, removeRepo, withDb, writeFiles } from '../integration/rebuild-fixture.js';

const A = 'export function a(): number { return 1; }\n';
const B = 'export function b(): number { return 2; }\n';

let repo: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

const build = () => buildAsync(repo, { onProgress: () => {} });

/** What a listing says about the function of that name, quoted from the repository. */
const refOf = (name: string) =>
  withDb(repo, (db) => {
    const row = db
      .prepare(
        `SELECT id, name, label, file_path AS filePath, start_line AS startLine,
         end_line AS endLine FROM nodes WHERE name = ? AND label = 'Function'`,
      )
      .get(name) as Parameters<ReturnType<typeof symbolRefs>>[0];
    return symbolRefs(db, repo)(row);
  });

const commitAll = (message: string) => {
  git('add', '-A');
  git('commit', '-qm', message);
};

afterEach(() => removeRepo(repo));

describe('symbolRefs', () => {
  const setUp = async () => {
    repo = makeRepo({ '.gitignore': '.monomind/\n', 'src/a.ts': A, 'src/b.ts': B });
    commitAll('init');
    await build();
  };

  it('quotes an unchanged file and says an edited one changed', async () => {
    await setUp();
    writeFiles(repo, { 'src/a.ts': `// shifted\n${A}` });

    expect(refOf('a')).toMatchObject({ source: '', changed: true });
    expect(refOf('b')).toMatchObject({ source: B.trim(), sourceLine: 1 });
  }, 60_000);

  it('says a file committed after the build changed', async () => {
    await setUp();
    writeFiles(repo, { 'src/a.ts': `// shifted\n${A}` });
    commitAll('shift');

    expect(refOf('a')).toMatchObject({ source: '', changed: true });
    expect(refOf('b').source).toBe(B.trim());
  }, 60_000);

  it('quotes uncommitted content the build read, until it is reverted', async () => {
    await setUp();
    writeFiles(repo, { 'src/a.ts': `// shifted\n${A}` });
    await build();
    expect(refOf('a')).toMatchObject({ source: A.trim(), sourceLine: 2 });

    git('checkout', '-q', '--', 'src/a.ts');

    expect(refOf('a')).toMatchObject({ source: '', changed: true });
    withDb(repo, (db) => expect([...(filesDifferingFromBuild(db, repo) ?? [])]).toEqual(['src/a.ts']));
  }, 60_000);

  it('goes by modification time without git', async () => {
    repo = mkdtempSync(join(tmpdir(), 'monograph-nogit-'));
    writeFiles(repo, { 'src/a.ts': A, 'src/b.ts': B });
    await build();
    const later = new Date(Date.now() + 5000);
    utimesSync(join(repo, 'src/a.ts'), later, later);

    expect(refOf('a')).toMatchObject({ source: '', changed: true });
    expect(refOf('b').source).toBe(B.trim());
  }, 60_000);
});
