/**
 * Cases where an incremental sync used to differ from a clean full build: each
 * one builds, changes files, syncs, and compares against a forced build of a copy.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAsync,
  buildIncrementalAsync,
  discoverDirtyFiles,
} from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import type { PipelineProgress } from '../../src/types.js';

type Files = Record<string, string | null>;

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mg-gaps-'));
  tmpDirs.push(dir);
  return dir;
}

function put(repo: string, files: Files): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    if (content === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function gitRepo(files: Files): string {
  const repo = tempDir();
  execFileSync('git', ['init', '-q', repo]);
  put(repo, files);
  execFileSync('git', ['-C', repo, 'add', '-Af', '.']);
  return repo;
}

function snapshot(repo: string): string[] {
  const db = openDb(join(repo, '.monomind', 'monograph.db'));
  try {
    const rows = (sql: string) =>
      (db.prepare(sql).all() as Array<Record<string, unknown>>).map((row) => {
        delete row.community_id;
        return JSON.stringify(row);
      });
    return [...rows('SELECT * FROM nodes'), ...rows('SELECT * FROM edges')].sort();
  } finally {
    closeDb(db);
  }
}

/** A forced build of a copy, which keeps the file times and coverage reports. */
async function cleanSnapshot(repo: string): Promise<string[]> {
  const copy = tempDir();
  cpSync(repo, copy, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => !/(^|\/)(monograph\.db[^/]*|parse-cache)$/.test(relative(repo, src)),
  });
  await buildAsync(copy, { force: true, onProgress: () => {} });
  return snapshot(copy);
}

const BASE = {
  'src/a.ts': 'export function a(): number { return 1; }\n',
  'src/b.ts': "import { a } from './a.js';\nexport const b = () => a();\n",
};

const CASES: Array<[string, Files, Files]> = [
  [
    'keeps a tracked file that .gitignore names',
    { ...BASE, '.gitignore': 'gen/\n', 'gen/keep.ts': 'export const k = 1;\n' },
    { 'src/b.ts': `${BASE['src/b.ts']}export const z = 1;\n` },
  ],
  [
    'leaves out a file .git/info/exclude names',
    BASE,
    {
      '.git/info/exclude': 'scratch/\n',
      'scratch/s.ts': 'export const s = 1;\n',
      'src/b.ts': `${BASE['src/b.ts']}export const z = 1;\n`,
    },
  ],
  [
    'relinks an import that an added file now takes over from an index file',
    {
      'src/a.ts': "import { f } from './m';\nexport const g = () => f();\n",
      'src/m/index.ts': 'export const f = () => 1;\n',
    },
    { 'src/m.ts': 'export const f = () => 2;\n' },
  ],
  [
    'relinks a Python import of an added module',
    { 'pkg/__init__.py': '', 'pkg/a.py': 'from pkg.b import f\ndef g():\n  return f()\n' },
    { 'pkg/b.py': 'def f():\n  return 1\n' },
  ],
  [
    'relinks Go packages when go.mod renames the module',
    {
      'go.mod': 'module x\n',
      'main.go': 'package main\nimport "x/u"\nfunc main(){ u.F() }\n',
      'u/u.go': 'package u\nfunc F(){}\n',
    },
    { 'go.mod': 'module y\n' },
  ],
  [
    'keeps per-test coverage edges',
    {
      'src/a.ts': 'export function a() {\n  return 1;\n}\n',
      'src/a.test.ts': "it('x', () => 1);\n",
      '.monomind/test-coverage/src/a.test.ts/lcov.info': 'SF:src/a.ts\nDA:2,1\nend_of_record\n',
    },
    { 'src/a.ts': 'export function a() {\n  return 2;\n}\n' },
  ],
];

describe('incremental sync equals a clean build', () => {
  it.each(CASES)('%s', async (_name, initial, change) => {
    const repo = gitRepo(initial);
    await buildAsync(repo, { onProgress: () => {} });
    put(repo, change);
    await buildIncrementalAsync(repo, undefined, { onProgress: () => {} });
    expect(snapshot(repo)).toEqual(await cleanSnapshot(repo));
  });

  it('notices a file edited while the full build was running', async () => {
    const repo = gitRepo(BASE);
    let edited = false;
    await buildAsync(repo, {
      onProgress: (p) => {
        if (p.phase !== 'communities' || edited) return;
        edited = true;
        put(repo, { 'src/a.ts': 'export function late(): number { return 2; }\n' });
        const later = new Date(Date.now() + 1000);
        utimesSync(join(repo, 'src/a.ts'), later, later);
      },
    });
    expect(edited).toBe(true);
    expect(discoverDirtyFiles(repo).modified).toEqual(['src/a.ts']);
  });

  it('runs the LLM request of a build that follows a sync', async () => {
    const repo = gitRepo(BASE);
    await buildAsync(repo, { onProgress: () => {} });
    put(repo, { 'src/a.ts': 'export function a(): number { return 3; }\n' });
    await buildIncrementalAsync(repo, undefined, { onProgress: () => {} });
    const phases: PipelineProgress[] = [];
    await buildAsync(repo, { llmMaxSections: 1, onProgress: (p) => phases.push(p) });
    expect(phases.some((p) => p.phase === 'parse')).toBe(true);
  });

  it('keeps LLM-inferred concept relations when a document changes', async () => {
    const repo = gitRepo({ 'docs/x.md': '# X\n\ntext #alpha #beta\n' });
    await buildAsync(repo, { onProgress: () => {} });
    const inferred = () => {
      const db = openDb(join(repo, '.monomind', 'monograph.db'));
      try {
        db.prepare(
          `INSERT OR IGNORE INTO edges (id, source_id, target_id, relation, confidence, confidence_score)
           SELECT 'llm', a.id, b.id, 'CAUSES', 'INFERRED', 0.5 FROM nodes a, nodes b
           WHERE a.label = 'Concept' AND b.label = 'Concept' AND a.id < b.id LIMIT 1`,
        ).run();
        return db.prepare("SELECT COUNT(*) AS n FROM edges WHERE id = 'llm'").get() as { n: number };
      } finally {
        closeDb(db);
      }
    };
    expect(inferred().n).toBe(1);
    put(repo, { 'docs/x.md': '# X\n\nnew text #alpha #beta\n' });
    await buildIncrementalAsync(repo, undefined, { onProgress: () => {} });
    expect(snapshot(repo).some((row) => row.includes('"id":"llm"'))).toBe(true);
  });
});
