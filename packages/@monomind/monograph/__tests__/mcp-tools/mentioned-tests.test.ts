import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectMonographChanges } from '../../src/mcp-tools/detect-changes.js';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let root: string;
let db: ReturnType<typeof openDb>;

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-mentioned-tests-'));
  write('package.json', '{"devDependencies":{"vitest":"^4"}}');
  write(
    'src/monograph-resolve.cjs',
    [
      'function claimRebuildLock(lockPath) { return Boolean(lockPath); }',
      'function onlyByFileName() { return 1; }',
      'module.exports = { claimRebuildLock, onlyByFileName };',
    ].join('\n'),
  );
  write('src/lonely.ts', 'export function unmentionedTarget() { return 42; }\n');
  write('src/a.ts', 'export function tiny() { return 1; }\n');
  write('src/traced.ts', 'export function tracedHelper() { return 99; }\n');
  write('src/popular-service.ts', 'export function popularSymbol() { return 0; }\n');

  // Dynamic require — not statically traced, but mentions claimRebuildLock and monograph-resolve.cjs
  write(
    'tests/hooks/monograph-resolve.test.mjs',
    [
      "import path from 'node:path';",
      "import { createRequire } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "const MOD = path.resolve('src/monograph-resolve.cjs');",
      'function loadMod() { return require(MOD); }',
      "describe('claimRebuildLock', () => {",
      "  it('works', () => { loadMod().claimRebuildLock('/tmp/x'); });",
      '});',
    ].join('\n'),
  );
  // Support fixture mentioning claimRebuildLock — must NOT be listed as a test to run
  write(
    'tests/fixtures/resolve-helper.ts',
    'export const note = "claimRebuildLock fixture";\n',
  );
  // Mentions short symbol name "tiny" — skipped because <5 chars
  write(
    'tests/short-name.test.ts',
    "describe('tiny', () => { it('mentions tiny', () => { expect('tiny').toBe('tiny'); }); });\n",
  );
  // Statically traced test for tracedHelper
  write(
    'tests/traced.test.ts',
    "import { tracedHelper } from '../src/traced.js';\nexport function run() { return tracedHelper(); }\n",
  );
  // 12 untraced tests: 6 mention popularSymbol directly, 6 mention only popular-service (file base name)
  for (let i = 0; i < 6; i++) {
    write(
      `tests/sym-${i}.test.ts`,
      `describe('popularSymbol ${i}', () => { it('runs', () => { const s = 'popularSymbol'; }); });\n`,
    );
    write(
      `tests/base-${i}.test.ts`,
      `describe('popular-service ${i}', () => { it('runs', () => { const s = 'popular-service'; }); });\n`,
    );
  }

  await buildAsync(root, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  if (db) closeDb(db);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('mentionedTests fallback in getMonographImpact', () => {
  it('finds untraced tests mentioning a symbol and marks possiblyIncomplete', () => {
    const res = getMonographImpact(db, { name: 'claimRebuildLock' });
    expect(res.rankedTests).toEqual([]);
    expect(res.mentionedTests).toEqual(['tests/hooks/monograph-resolve.test.mjs']);
    expect(res.possiblyIncomplete).toBe(true);
  });

  it('finds untraced tests mentioning the source file base name when symbol is not mentioned', () => {
    const res = getMonographImpact(db, { name: 'onlyByFileName' });
    expect(res.rankedTests).toEqual([]);
    expect(res.mentionedTests).toEqual(['tests/hooks/monograph-resolve.test.mjs']);
    expect(res.possiblyIncomplete).toBe(true);
  });

  it('returns empty mentionedTests when nobody mentions the symbol', () => {
    const res = getMonographImpact(db, { name: 'unmentionedTarget' });
    expect(res.rankedTests).toEqual([]);
    expect(res.mentionedTests).toEqual([]);
    expect(res.possiblyIncomplete).toBe(false);
  });

  it('skips symbol and file names under 5 characters', () => {
    const res = getMonographImpact(db, { name: 'tiny' });
    expect(res.rankedTests).toEqual([]);
    expect(res.mentionedTests).toEqual([]);
  });

  it('does not populate mentionedTests when static rankedTests are found', () => {
    const res = getMonographImpact(db, { name: 'tracedHelper' });
    expect(res.rankedTests.map((t) => t.filePath)).toContain('tests/traced.test.ts');
    expect(res.mentionedTests).toEqual([]);
  });

  it('caps mentionedTests at 10 with symbol matches before file-basename matches', () => {
    const res = getMonographImpact(db, { name: 'popularSymbol' });
    expect(res.rankedTests).toEqual([]);
    expect(res.mentionedTests).toHaveLength(10);
    // First 6 must be the symbol matches, followed by 4 file-basename matches.
    expect(res.mentionedTests.slice(0, 6).every((p) => p.startsWith('tests/sym-'))).toBe(true);
    expect(res.mentionedTests.slice(6).every((p) => p.startsWith('tests/base-'))).toBe(true);
  });

  it('detectMonographChanges does not report mentionedTests for document heading edits', async () => {
    const docRepo = mkdtempSync(join(tmpdir(), 'mg-doc-mention-'));
    try {
      const put = (rel: string, content: string) => {
        mkdirSync(dirname(join(docRepo, rel)), { recursive: true });
        writeFileSync(join(docRepo, rel), content);
      };
      put('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
      put('package.json', '{"devDependencies":{"vitest":"^4"}}');
      put('README.md', '# Guide\n\n## Installation\n\nRun npm install.\n');
      put(
        'tests/unrelated.test.ts',
        '// Verify installation environment setup\ndescribe("env", () => { it("ok", () => {}); });\n',
      );
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
          cwd: docRepo,
          stdio: 'ignore',
        });
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      git('commit', '-qm', 'init');

      await buildAsync(docRepo, { codeOnly: false, onProgress: () => {} });
      put('README.md', '# Guide\n\n## Installation\n\nRun pnpm install.\n');

      const docDb = openDb(join(docRepo, '.monomind', 'monograph.db'), { fileMustExist: true });
      try {
        const res = await detectMonographChanges(docDb, {}, docRepo);
        expect(res.changedFiles).toEqual(['README.md']);
        expect(res.rankedTests).toEqual([]);
        expect(res.mentionedTests).toEqual([]);
      } finally {
        closeDb(docDb);
      }
    } finally {
      rmSync(docRepo, { recursive: true, force: true });
    }
  });
});
