/**
 * readCoverage() on nyc's .nyc_output/out.json, which is a raw Istanbul
 * coverage map ({path: {statementMap, s, f, b}}), not a coverage summary.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCoverage } from '../monovector/coverage-router.js';

describe('readCoverage — nyc raw coverage map', () => {
  let cwd = '';
  afterEach(() => {
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  it('computes percentages from the s, f and b hit counts', () => {
    cwd = mkdtempSync(join(tmpdir(), 'coverage-nyc-'));
    mkdirSync(join(cwd, '.nyc_output'));
    writeFileSync(
      join(cwd, '.nyc_output', 'out.json'),
      JSON.stringify({
        '/src/a.js': {
          path: '/src/a.js',
          statementMap: {},
          fnMap: {},
          branchMap: {},
          s: { 0: 1, 1: 0, 2: 3, 3: 0 },
          f: { 0: 1, 1: 0 },
          b: { 0: [1, 0], 1: [0, 0] },
        },
      }),
    );

    const data = readCoverage(cwd);

    expect(data.found).toBe(true);
    expect(data.source).toBe('.nyc_output/out.json');
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toEqual({
      filePath: '/src/a.js',
      lines: 50,
      statements: 50,
      functions: 50,
      branches: 25,
    });
    expect(data.summary.overallLineCoverage).toBe(50);
    expect(data.summary.overallBranchCoverage).toBe(25);
  });
});
