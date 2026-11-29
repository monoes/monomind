/**
 * #878: change detection compares the merge-base with the working tree (staged,
 * unstaged and untracked work included), maps hunks to symbols and reports
 * their callers and tests. Real git repositories and a real index.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detectMonographChanges } from '../../src/mcp-tools/detect-changes.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let repo: string;
let db: ReturnType<typeof openDb>;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

const write = (file: string, content: string) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
};

const edit = (file: string, from: string, to: string) => {
  const content = readFileSync(join(repo, file), 'utf8');
  if (!content.includes(from)) throw new Error(`${from} not in ${file}`);
  write(file, content.replace(from, to));
};

const MATH = `export function double(n: number): number {
  const factor = 2;
  return n * factor;
}

export function untouched(): number {
  return 7;
}
`;

const names = (list: Array<{ name: string }>) => list.map((s) => s.name).sort();

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-changes-'));
  write('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
  write('src/math.ts', MATH);
  write(
    'src/report.ts',
    "import { double } from './math.js';\nexport function report(): string {\n  return String(double(2));\n}\n",
  );
  write(
    'src/__tests__/math.test.ts',
    "import { double } from '../math.js';\nexport function checkDouble(): boolean {\n  return double(1) === 2;\n}\n",
  );
  write('README.md', '# Title\n\nText.\n');
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await buildAsync(repo, { onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  git('checkout', '-q', '-f', 'main');
  git('reset', '-q', '--hard', 'main');
  git('clean', '-qfd');
});

describe('detectMonographChanges', () => {
  it('reports an uncommitted edit on main as the edited symbol, its callers and tests', async () => {
    edit('src/math.ts', 'const factor = 2;', 'const factor = 1 + 1;');

    const result = await detectMonographChanges(db, {}, repo);

    expect(result.error).toBeUndefined();
    expect(result.changedFiles).toEqual(['src/math.ts']);
    expect(names(result.affectedSymbols)).toContain('double');
    expect(names(result.affectedSymbols)).not.toContain('untouched');
    expect(names(result.affectedCallers)).toContain('report');
    expect(result.affectedTests).toContain('src/__tests__/math.test.ts');
    expect(result.baseBranch).toBe('main');
    expect(result.mergeBase).toMatch(/^[0-9a-f]{40}$/);
    expect(result.comparison).toMatch(/main.*working tree.*staged, unstaged.*untracked/);
  });

  it('includes committed, staged and untracked work on a branch', async () => {
    git('checkout', '-q', '-b', 'feature');
    edit('src/report.ts', 'String(double(2))', 'String(double(3))');
    git('commit', '-qam', 'committed');
    edit('src/math.ts', 'return 7;', 'return 8;');
    git('add', 'src/math.ts');
    write('src/fresh.ts', 'export function brandNew(): number {\n  return 1;\n}\n');
    try {
      const result = await detectMonographChanges(db, {}, repo);

      expect(result.changedFiles.sort()).toEqual(['src/fresh.ts', 'src/math.ts', 'src/report.ts']);
      expect(result.untrackedFiles).toEqual(['src/fresh.ts']);
      expect(names(result.affectedSymbols)).toEqual(
        expect.arrayContaining(['brandNew', 'report', 'untouched']),
      );
      expect(names(result.affectedSymbols)).not.toContain('double');
      expect(result.affectedSymbols.find((s) => s.name === 'brandNew')?.indexed).toBe(false);
    } finally {
      git('checkout', '-q', '-f', 'main');
      git('branch', '-q', '-D', 'feature');
    }
  });

  it('maps removed lines to the symbol they were removed from', async () => {
    edit('src/math.ts', '\nexport function untouched(): number {\n  return 7;\n}\n', '');

    const result = await detectMonographChanges(db, {}, repo);

    expect(names(result.affectedSymbols)).toEqual(['untouched']);
  });

  it('reports the symbols and callers of a deleted file', async () => {
    rmSync(join(repo, 'src/math.ts'));

    const result = await detectMonographChanges(db, {}, repo);

    expect(names(result.affectedSymbols)).toEqual(expect.arrayContaining(['double', 'untouched']));
    expect(names(result.affectedCallers)).toContain('report');
  });

  it('maps a documentation edit through the indexed sections', async () => {
    edit('README.md', 'Text.', 'Other text.');

    const result = await detectMonographChanges(db, {}, repo);

    expect(result.changedFiles).toEqual(['README.md']);
    expect(result.affectedSymbols.every((s) => s.filePath === 'README.md')).toBe(true);
  });

  it('filters out test files when includeTests=false', async () => {
    edit('src/__tests__/math.test.ts', '=== 2', '=== 1 + 1');
    write('src/fresh.spec.ts', 'export const x = 1;\n');

    const result = await detectMonographChanges(db, { includeTests: false }, repo);

    expect(result.changedFiles).toEqual([]);
    expect(result.untrackedFiles).toEqual([]);
  });

  it('says what was compared when nothing changed', async () => {
    const result = await detectMonographChanges(db, {}, repo);

    expect(result.error).toBeUndefined();
    expect(result.changedFiles).toEqual([]);
    expect(result.affectedSymbols).toEqual([]);
    expect(result.comparison).toMatch(/main.*working tree.*untracked/);
  });

  it('reports an unknown base and an invalid branch name as errors', async () => {
    const unknown = await detectMonographChanges(db, { baseBranch: 'nope' }, repo);
    expect(unknown.error).toContain('nope');

    const invalid = await detectMonographChanges(db, { baseBranch: '--output=x' }, repo);
    expect(invalid.error).toContain('Invalid branch name');
  });
});
