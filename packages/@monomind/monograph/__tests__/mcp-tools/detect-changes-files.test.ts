/**
 * Change detection in a repository `monomind init` has just written to: the
 * base is the repository's default branch, the user's source comes first, and
 * the untracked agent assets the index never reads are left out.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectMonographChanges } from '../../src/mcp-tools/detect-changes.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let base: string;
let repo: string;
let db: ReturnType<typeof openDb> | undefined;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

const write = (file: string, content = 'x\n') => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
};

const fn = (name: string) => `export function ${name}(): number {\n  return 1;\n}\n`;

/** A committed repository on `branch`, indexed. */
async function repository(branch: string) {
  repo = join(base, 'repo');
  mkdirSync(repo);
  write('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
  write('src/math.ts', fn('double'));
  write('docs/guide.md', '# Guide\n');
  git('init', '-q', '-b', branch);
  git('add', '-A');
  git('commit', '-qm', 'init');
  await buildAsync(repo, { onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}

const detect = (input: { baseBranch?: string } = {}) => detectMonographChanges(db!, input, repo);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'mg-changes-files-'));
});

afterEach(() => {
  if (db) closeDb(db);
  db = undefined;
  rmSync(base, { recursive: true, force: true });
});

describe('the default base', () => {
  it('is master where there is no main', async () => {
    await repository('master');
    write('src/math.ts', fn('triple'));

    const result = await detect();

    expect(result.error).toBeUndefined();
    expect(result.baseBranch).toBe('master');
    expect(result.changedFiles).toEqual(['src/math.ts']);
  }, 120_000);

  it("is the remote's default branch, from its local branch", async () => {
    await repository('trunk');
    git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    git('branch', 'main');
    git('checkout', '-q', '-b', 'feature');

    expect((await detect()).baseBranch).toBe('trunk');
    git('branch', '-q', '-D', 'trunk');
    expect((await detect()).baseBranch).toBe('origin/trunk');
  }, 120_000);

  it('is the configured init.defaultBranch where neither main nor master exists', async () => {
    await repository('develop');
    git('config', 'init.defaultBranch', 'develop');

    expect((await detect()).baseBranch).toBe('develop');
  }, 120_000);

  it('asks for baseBranch and names the branches where none can be told', async () => {
    await repository('work');
    git('config', 'init.defaultBranch', 'absent');

    const result = await detect();

    expect(result.error).toContain('pass baseBranch');
    expect(result.error).toContain('work');
  }, 120_000);
});

describe('the changed files', () => {
  it('leaves out untracked agent assets and puts new source first', async () => {
    await repository('main');
    for (let i = 0; i < 210; i++) write(`.claude/agents/agent${i}.md`);
    write('.agents/skills/a/SKILL.md');
    write('.gemini/helpers/h.cjs', fn('helper'));
    write('.mcp.json', '{}\n');
    write('CLAUDE.md');
    write('zz/new.ts', fn('brandNew'));
    write('aa/notes.txt');
    write('src/math.test.ts', fn('checkDouble'));
    write('docs/guide.md', '# Guide\n\nMore.\n');

    const result = await detect();

    expect(result.changedFiles).toEqual([
      'zz/new.ts',
      'src/math.test.ts',
      'docs/guide.md',
      'aa/notes.txt',
    ]);
    expect(result.untrackedFiles).toEqual(['zz/new.ts', 'src/math.test.ts', 'aa/notes.txt']);
    expect(result.assetFiles).toHaveLength(214);
    expect(result.omittedFiles).toBe(0);
    expect(result.affectedSymbols.map((s) => s.name)).toContain('brandNew');
    expect(result.affectedSymbols.map((s) => s.name)).not.toContain('helper');
  }, 120_000);

  it('keeps a changed asset that is tracked, after the source', async () => {
    await repository('main');
    write('.claude/helpers/mine.cjs', fn('mine'));
    git('add', '-A');
    git('commit', '-qm', 'helper');
    git('checkout', '-q', '-b', 'feature', 'HEAD');
    write('.claude/helpers/mine.cjs', fn('changed'));
    write('src/new.ts', fn('added'));

    const result = await detect({ baseBranch: 'feature' });

    expect(result.changedFiles).toEqual(['src/new.ts', '.claude/helpers/mine.cjs']);
    expect(result.assetFiles).toEqual([]);
  }, 120_000);

  it('puts agent instruction files last, and their sections after other symbols', async () => {
    await repository('main');
    write('AGENTS.md', '# Agents\n\n## Rules\n');
    write('CLAUDE.md', '# Claude\n\n## Rules\n');
    git('add', '-A');
    git('commit', '-qm', 'instructions');
    git('checkout', '-q', '-b', 'feature', 'HEAD');
    await buildAsync(repo, { onProgress: () => {} });
    write('AGENTS.md', '# Agents\n\n## Rules\n\nMore.\n');
    write('CLAUDE.md', '# Claude\n\n## Rules\n\nMore.\n');
    write('docs/guide.md', '# Guide\n\nMore.\n');
    write('zz/new.ts', fn('brandNew'));

    const result = await detect({ baseBranch: 'feature' });

    expect(result.changedFiles).toEqual(['zz/new.ts', 'docs/guide.md', 'AGENTS.md', 'CLAUDE.md']);
    const files = result.affectedSymbols.map((s) => s.filePath);
    expect(files.indexOf('zz/new.ts')).toBe(0);
    expect(files.lastIndexOf('docs/guide.md')).toBeLessThan(files.indexOf('AGENTS.md'));
  }, 120_000);

  it('analyses the user source first when there are too many files', async () => {
    await repository('main');
    for (let i = 0; i < 230; i++) write(`data/row${String(i).padStart(3, '0')}.txt`);
    write('zz/new.ts', fn('brandNew'));

    const result = await detect();

    expect(result.changedFiles).toHaveLength(200);
    expect(result.changedFiles[0]).toBe('zz/new.ts');
    expect(result.omittedFiles).toBe(31);
    expect(result.unanalysedFiles).toHaveLength(31);
    expect(result.unanalysedFiles.at(-1)).toBe('data/row229.txt');
  }, 120_000);
});
