/**
 * #889 follow-up: the affected-test list must not grow back. On the repository
 * the measured median selection went from 52 to 145 test files while recall
 * stayed low, so the size of the answer is pinned here on a layered fixture, and
 * `limit` keeps the closest tests of a long list (omitting it shows all).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { rankAffectedTests } from '../../src/test-impact/select.js';

const LEAVES = 12;
const MIDS = 6;
const TOPS = 3;

/**
 * Median number of tests selected for a change to one leaf function, measured
 * when this test was written: the leaf's own test, its mid's and its top's.
 * Raise it only with a reason: a longer list sends the agent through more tests
 * for the same edit.
 */
const MEDIAN_BOUND = 3;
/** The largest selection of any leaf. */
const MAX_BOUND = 3;

let repo: string;
let db: Database.Database;

const write = (file: string, text: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};

const testOf = (imports: string, body: string): string =>
  `${imports}\nexport function check() {\n  ${body}\n}\n`;

/** Leaf `i` is called by mid `i % MIDS`, which top `i % TOPS` calls. */
beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-selection-size-'));
  for (let i = 0; i < LEAVES; i++) {
    write(`src/leaf${i}.ts`, `export function leaf${i}() {\n  return ${i};\n}\n`);
    write(
      `tests/leaf${i}.test.ts`,
      testOf(`import { leaf${i} } from '../src/leaf${i}.js';`, `return leaf${i}();`),
    );
  }
  for (let m = 0; m < MIDS; m++) {
    const leaves = [...Array(LEAVES).keys()].filter((i) => i % MIDS === m);
    write(
      `src/mid${m}.ts`,
      `${leaves.map((i) => `import { leaf${i} } from './leaf${i}.js';`).join('\n')}\n` +
        `export function mid${m}() {\n  return ${leaves.map((i) => `leaf${i}()`).join(' + ')};\n}\n`,
    );
    write(
      `tests/mid${m}.test.ts`,
      testOf(`import { mid${m} } from '../src/mid${m}.js';`, `return mid${m}();`),
    );
  }
  for (let t = 0; t < TOPS; t++) {
    const mids = [...Array(MIDS).keys()].filter((m) => m % TOPS === t);
    write(
      `src/top${t}.ts`,
      `${mids.map((m) => `import { mid${m} } from './mid${m}.js';`).join('\n')}\n` +
        `export function top${t}() {\n  return ${mids.map((m) => `mid${m}()`).join(' + ')};\n}\n`,
    );
    write(
      `tests/top${t}.test.ts`,
      testOf(`import { top${t} } from '../src/top${t}.js';`, `return top${t}();`),
    );
  }
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
}, 120_000);

afterAll(() => {
  closeDb(db);
  rmSync(repo, { recursive: true, force: true });
});

const leafInput = (i: number) => {
  const row = db
    .prepare("SELECT id FROM nodes WHERE name = ? AND file_path = ? AND label = 'Function'")
    .get(`leaf${i}`, `src/leaf${i}.ts`) as { id: string };
  return { targets: [row.id], files: [`src/leaf${i}.ts`] };
};

const sizes = (): number[] =>
  [...Array(LEAVES).keys()].map((i) => rankAffectedTests(db, leafInput(i)).length);

describe('the size of the affected-test selection', () => {
  it('keeps the median selection within its recorded bound', () => {
    const sorted = sizes().sort((a, b) => a - b);
    const median = (sorted[LEAVES / 2 - 1]! + sorted[LEAVES / 2]!) / 2;
    expect(median).toBeLessThanOrEqual(MEDIAN_BOUND);
    expect(sorted.at(-1)).toBeLessThanOrEqual(MAX_BOUND);
  });

  it('puts the test of the changed leaf first, then those of its callers', () => {
    const ranked = rankAffectedTests(db, leafInput(1));
    expect(ranked[0]).toMatchObject({ filePath: 'tests/leaf1.test.ts', tier: 'direct' });
    expect(ranked.map((t) => t.filePath)).toContain('tests/mid1.test.ts');
  });

  it('returns only the closest N tests with `limit`, and every test without it', () => {
    const all = rankAffectedTests(db, leafInput(1));
    expect(all.length).toBeGreaterThan(2);
    const top = rankAffectedTests(db, { ...leafInput(1), limit: 2 });
    expect(top).toEqual(all.slice(0, 2));
    expect(rankAffectedTests(db, { ...leafInput(1), limit: all.length + 5 })).toEqual(all);
    expect(rankAffectedTests(db, { ...leafInput(1), limit: 0 })).toEqual([]);
  });
});
