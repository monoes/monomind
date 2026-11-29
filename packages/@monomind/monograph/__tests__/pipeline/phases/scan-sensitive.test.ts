// #884: sensitive matching ignores the directories above the repository, the
// scan says how many files it left out, and the document pre-scan walks the
// repository with the scan's ignore rules.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { listDocumentFiles, scanPhase } from '../../../src/pipeline/phases/scan.js';
import type { PipelineContext, PipelineProgress } from '../../../src/pipeline/types.js';

let base: string;
let repo: string;

const write = (file: string, text = 'x\n'): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const rels = (paths: string[]): string[] => paths.map((p) => relative(repo, p)).sort();

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'mg-scan-sensitive-'));
  // The repository sits under directories whose names are sensitive patterns.
  repo = join(base, 'keystore', 'passwd', 'repo');
  write('src/passwd/check.ts');
  write('src/keystore/store.ts');
  write('.env');
  write('deploy/id_rsa');
  write('credentials/prod.json', '{}\n');
  write('README.md');
  write('docs/guide.pdf');
  write('node_modules/pkg/readme.md');
  write('.claude/worktrees/other/notes.md');
  write('ignored-tree/notes.md');
  write('drafts/wip.md');
  write('GRAPH_REPORT.md');
  write('.gitignore', 'ignored-tree/\n');
  write('.monographignore', 'drafts/**\n');
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('scan phase and sensitive files', () => {
  it('indexes source under such directories and reports what it skipped', async () => {
    const progress: PipelineProgress[] = [];
    const ctx = {
      repoPath: repo,
      options: { ignore: [], codeOnly: false },
      onProgress: (p: PipelineProgress) => progress.push(p),
    } as unknown as PipelineContext;

    const out = await scanPhase.execute(ctx, new Map());

    const files = rels(out.filePaths);
    expect(files).toContain('src/passwd/check.ts');
    expect(files).toContain('src/keystore/store.ts');
    expect(files).not.toContain('.env');
    expect(files).not.toContain('deploy/id_rsa');
    expect(files).not.toContain('credentials/prod.json');
    expect(out.sensitiveSkipped).toBe(3);
    expect(progress.map((p) => p.message).join(' ')).toContain('Skipped 3 sensitive files');
  });
});

describe('listDocumentFiles', () => {
  it('applies the ignore rules of the scan, PDFs included', () => {
    expect(rels(listDocumentFiles(repo))).toEqual(['README.md', 'docs/guide.pdf']);
  });

  it('takes extra directory names to ignore', () => {
    expect(rels(listDocumentFiles(repo, ['docs']))).toEqual(['README.md']);
  });
});
