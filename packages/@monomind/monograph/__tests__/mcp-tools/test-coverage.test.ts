/** #889: per-test coverage under .monomind/test-coverage becomes TESTS edges. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

let repo: string;

function write(file: string, text: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

const report = (file: string, text: string): void =>
  write(`.monomind/test-coverage/${file}`, text);

interface Edge {
  test: string;
  target: string;
  label: string;
  reason: string;
  score: number;
}

function coverageEdges(db: Database.Database): Edge[] {
  return db
    .prepare(
      `SELECT s.file_path AS test, t.name AS target, t.label AS label, e.reason AS reason,
         e.confidence_score AS score
       FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE e.relation = 'TESTS' AND e.reason LIKE 'coverage%' ORDER BY 1, 3, 2`,
    )
    .all() as Edge[];
}

async function build(): Promise<Database.Database> {
  await buildAsync(repo, { codeOnly: true, incremental: true, onProgress: () => {} });
  return openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}

/** Two functions; the tests reach them only by a dynamic import, so only coverage links them. */
const LIB =
  'export function used() {\n  return 1;\n}\n\nexport function idle() {\n  return 2;\n}\n';
const dynamicTest = "const lib = '../src/lib.js';\nexport const run = () => import(lib);\n";

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'mg-coverage-'));
  write('src/lib.ts', LIB);
  write('packages/p/src/pkg.ts', 'export function packaged() {\n  return 3;\n}\n');
  write(
    'src/plain.js',
    'export function plain() {\n  return 5;\n}\nexport function skipped() {\n  return 6;\n}\n',
  );
  for (const name of ['by-dir', 'by-name', 'v8']) write(`tests/${name}.test.ts`, dynamicTest);
  write('packages/p/tests/pkg.test.ts', dynamicTest);
  write('.gitignore', '.monomind/\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('per-test coverage', () => {
  it('has no coverage edges without reports', async () => {
    const db = await build();
    expect(coverageEdges(db)).toEqual([]);
    closeDb(db);
  }, 60_000);

  it('links a test to the functions its lcov or V8 report says ran', async () => {
    // lcov in a directory named after the test, with an absolute source path.
    report(
      'tests/by-dir.test.ts/lcov.info',
      `TN:\nSF:${join(repo, 'src/lib.ts')}\nFN:1,used\nFN:5,idle\nFNDA:2,used\nFNDA:0,idle\nDA:1,1\nDA:2,2\nDA:5,1\nDA:6,0\nend_of_record\n`,
    );
    // lcov naming the test in TN, with no function records.
    report('named.info', 'TN:tests/by-name.test.ts\nSF:src/lib.ts\nDA:5,1\nDA:6,4\nend_of_record\n');
    // A package's own report: SF is relative to the package.
    report(
      'packages/p/tests/pkg.test.ts/lcov.info',
      'TN:\nSF:src/pkg.ts\nFN:1,packaged\nFNDA:1,packaged\nend_of_record\n',
    );
    // A V8 report of a plain JS file: function ranges are byte offsets.
    const source = 'export function plain() {\n  return 5;\n}\nexport function skipped() {\n';
    report(
      'tests/v8.test.ts/coverage-1.json',
      JSON.stringify({
        result: [
          {
            url: pathToFileURL(join(repo, 'src/plain.js')).href,
            functions: [
              {
                functionName: '',
                ranges: [{ startOffset: 0, endOffset: 200, count: 1 }],
              },
              {
                functionName: 'plain',
                ranges: [{ startOffset: 7, endOffset: 40, count: 1 }],
              },
              {
                functionName: 'skipped',
                ranges: [
                  { startOffset: source.indexOf('function skipped'), endOffset: 90, count: 0 },
                ],
              },
            ],
          },
        ],
      }),
    );
    // Says nothing about which test it came from.
    report('lcov.info', 'TN:\nSF:src/lib.ts\nFN:5,idle\nFNDA:1,idle\nend_of_record\n');

    const db = await build();
    const edges = coverageEdges(db);
    expect(edges.map((e) => `${e.test} > ${e.label} ${e.target}`)).toEqual([
      'packages/p/tests/pkg.test.ts > File pkg.ts',
      'packages/p/tests/pkg.test.ts > Function packaged',
      'tests/by-dir.test.ts > File lib.ts',
      'tests/by-dir.test.ts > Function used',
      'tests/by-name.test.ts > File lib.ts',
      'tests/by-name.test.ts > Function idle',
      'tests/v8.test.ts > File plain.js',
      'tests/v8.test.ts > Function plain',
    ]);
    expect(new Set(edges.map((e) => e.reason))).toEqual(new Set(['coverage']));
    expect(edges[0]!.score).toBeGreaterThanOrEqual(0.95);

    const impact = getMonographImpact(db, { name: 'used', filePath: 'src/lib.ts' });
    expect(impact.rankedTests).toMatchObject([
      { filePath: 'tests/by-dir.test.ts', tier: 'coverage', score: 0.8 },
    ]);
    const meta = db
      .prepare("SELECT value FROM index_meta WHERE key = 'test_coverage'")
      .get() as { value: string };
    expect(JSON.parse(meta.value)).toMatchObject({ reports: 5, tests: 4, stale: 0, unmatched: 1 });
    closeDb(db);
  }, 60_000);

  it('marks coverage older than the source stale, and trusts only its function names', async () => {
    const later = new Date(Date.now() + 60_000);
    // Lines move: `used` now starts where `idle` was.
    write('src/lib.ts', `// one\n// two\n// three\n// four\n${LIB}`);
    utimesSync(join(repo, 'src/lib.ts'), later, later);
    const db = await build();
    const edges = coverageEdges(db).filter((e) => e.test.startsWith('tests/by'));
    expect(edges.map((e) => `${e.test} > ${e.target} (${e.reason})`)).toEqual([
      'tests/by-dir.test.ts > lib.ts (coverage stale)',
      'tests/by-dir.test.ts > used (coverage stale)',
      'tests/by-name.test.ts > lib.ts (coverage stale)',
    ]);
    const impact = getMonographImpact(db, { name: 'used', filePath: 'src/lib.ts' });
    expect(impact.rankedTests[0]).toMatchObject({
      filePath: 'tests/by-dir.test.ts',
      tier: 'coverage',
      stale: true,
    });
    closeDb(db);
  }, 60_000);
});
