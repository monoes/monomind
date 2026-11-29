/**
 * #870: a node left behind by an earlier build (deleted file, or a start line
 * past the end of its file) failed the `summaries` phase, rolled the atomic
 * build back, and so failed every later build too.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { extractLeadingComment, summariesPhase } from '../../src/pipeline/phases/summaries.js';
import type { PipelineContext } from '../../src/pipeline/types.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { insertNodes } from '../../src/storage/node-store.js';
import type { MonographNode, PipelineProgress } from '../../src/types.js';

/** Thirty comment lines, so `oldFn` starts on line 31. */
const LONG_SOURCE = `${'// filler\n'.repeat(30)}export function oldFn(){}\n`;
const SHORT_SOURCE = 'export function newFn(){}\n';

let repo: string;

const write = (rel: string, content: string) => writeFileSync(join(repo, rel), content);
const dbPath = () => join(repo, '.monomind', 'monograph.db');

function query<T>(sql: string, ...params: unknown[]): T[] {
  const db = openDb(dbPath());
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    closeDb(db);
  }
}

const namesIn = (file: string): string[] =>
  query<{ name: string }>('SELECT name FROM nodes WHERE file_path = ?', file).map((r) => r.name);

function seed(nodes: MonographNode[]): void {
  const db = openDb(dbPath());
  try {
    insertNodes(db, nodes);
  } finally {
    closeDb(db);
  }
}

const node = (
  name: string,
  filePath: string,
  startLine: number,
  label: MonographNode['label'] = 'Variable',
): MonographNode => ({
  id: `seed:${filePath}:${name}`,
  label,
  name,
  normLabel: name.toLowerCase(),
  filePath,
  startLine,
  isExported: false,
});

/** Nodes pointing at a file that is gone, or at a line past the end of their file. */
function brokenRows(): string[] {
  const rows = query<{ id: string; file_path: string; start_line: number | null }>(
    'SELECT id, file_path, start_line FROM nodes WHERE file_path IS NOT NULL',
  );
  return rows
    .filter((r) => {
      const abs = join(repo, r.file_path);
      if (!existsSync(abs)) return true;
      if (!r.start_line || r.start_line <= 1) return false;
      return r.start_line > readFileSync(abs, 'utf8').split('\n').length;
    })
    .map((r) => `${r.id} @ ${r.file_path}:${r.start_line}`);
}

async function expectCleanBuild(options: Parameters<typeof buildAsync>[1] = {}): Promise<void> {
  await expect(buildAsync(repo, options)).resolves.toMatchObject({ status: 'built' });
  expect(brokenRows()).toEqual([]);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'monograph-stale-rows-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('rows left behind by earlier builds (#870)', () => {
  it('drops the rows of a deleted file that a narrowed build never scans', async () => {
    write('a.ts', 'export function a(){}\n');
    write('page.html', '<script>\n\n\n\nconst s = 1;\n</script>\n');
    write('notes.md', '# Notes\n\ntext\n');
    await buildAsync(repo);
    await buildAsync(repo, { codeOnly: true });
    unlinkSync(join(repo, 'page.html'));
    unlinkSync(join(repo, 'notes.md'));

    await expectCleanBuild();
    expect(namesIn('notes.md')).toEqual([]);
    await expectCleanBuild({ force: true });
  });

  it('drops rows past the end of a file after an interrupted build', async () => {
    write('a.ts', LONG_SOURCE);
    await buildAsync(repo);
    write('a.ts', SHORT_SOURCE);
    await expect(
      buildAsync(repo, {
        onProgress: (p) => {
          if (p.message?.startsWith('inserted')) throw new Error('interrupted');
        },
      }),
    ).rejects.toThrow('interrupted');

    await expectCleanBuild();
    expect(namesIn('a.ts')).toContain('newFn');
    expect(namesIn('a.ts')).not.toContain('oldFn');
    await expectCleanBuild();
    await expectCleanBuild({ force: true });
  });

  it('drops rows past the end of a file that grew past the size limit', async () => {
    const maxFileSizeBytes = 2000;
    write('a.ts', LONG_SOURCE);
    await buildAsync(repo, { maxFileSizeBytes });
    write('a.ts', `export const big = '${'x'.repeat(maxFileSizeBytes)}';\n`);

    await expectCleanBuild({ maxFileSizeBytes });
    expect(namesIn('a.ts')).not.toContain('oldFn');
    await expectCleanBuild({ maxFileSizeBytes });
  });

  it('drops rows past the end of a file outside the build scope', async () => {
    write('a.ts', 'export function a(){}\n');
    write('notes.md', `# Top\n${'\n'.repeat(20)}## Far down\n\ntext\n`);
    await buildAsync(repo);
    write('notes.md', '# Top\n');

    await expectCleanBuild({ codeOnly: true });
    expect(namesIn('notes.md')).toContain('Top');
    expect(namesIn('notes.md')).not.toContain('Far down');
  });

  it.each([true, false])('recovers an already broken index (codeOnly: %s)', async (codeOnly) => {
    write('a.ts', 'export function a(){}\n');
    await buildAsync(repo, { codeOnly });
    seed([node('s', 'gone.html', 5), node('ghost', 'a.ts', 999)]);

    await expectCleanBuild();
    expect(namesIn('a.ts')).toContain('a');
  });

  it('keeps PDF chunks, whose start_line is a character offset', async () => {
    write('a.ts', 'export function a(){}\n');
    write('paper.pdf', '%PDF-1.4\n');
    await buildAsync(repo, { codeOnly: true });
    seed([node('chunk', 'paper.pdf', 1350, 'Section')]);

    await buildAsync(repo);
    expect(namesIn('paper.pdf')).toEqual(['chunk']);
  });

  it('extracts regex variables from JavaScript and TypeScript files only', async () => {
    write('page.html', '<script>\nconst inPage = 1;\n</script>\n');
    write('tool.mjs', 'const inModule = 1;\n');
    await buildAsync(repo);

    expect(namesIn('page.html')).not.toContain('inPage');
    expect(namesIn('tool.mjs')).toContain('inModule');
  });
});

describe('summaries phase tolerates bad nodes (#870)', () => {
  it.each([
    ['past the end of the file', ['one'], 9],
    ['in a file that could not be read', [], 5],
    ['fractional', ['// c', 'x', 'y'], 2.5],
  ])('returns no comment for a start line %s', (_label, lines, startLine) => {
    expect(extractLeadingComment(lines, startLine)).toBe('');
  });

  it('skips a node it cannot summarize and indexes the others', async () => {
    const db = openDb(dbPath());
    try {
      insertNodes(db, [
        { id: 'bad', label: 'Skill', name: 'bad', normLabel: 'bad', isExported: false },
        node('good', 'a.ts', 1, 'Function'),
      ]);
      db.prepare("UPDATE nodes SET properties = 'null' WHERE id = 'bad'").run();
      const warnings: PipelineProgress[] = [];
      const ctx = {
        repoPath: repo,
        db,
        onProgress: (p: PipelineProgress) => warnings.push(p),
      } as unknown as PipelineContext;

      await expect(summariesPhase.execute(ctx, new Map())).resolves.toEqual({ summarized: 1 });
      expect(warnings).toEqual([
        { phase: 'warning', message: expect.stringContaining('bad') },
      ]);
    } finally {
      closeDb(db);
    }
  });
});
