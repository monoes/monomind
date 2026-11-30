/**
 * A build needs an existing directory: a mistyped root used to be created, with
 * `.monomind/` inside it, and reported as built.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { recordRefreshFailure } from '../../src/staleness/refresh-status.js';

let base: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'mg-root-'));
  writeFileSync(join(base, 'notes.md'), '# Notes\n');
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('buildAsync on a root that is not a directory', () => {
  it.each(['typo', 'typo/deeper', 'notes.md'])('rejects %s and creates nothing', async (name) => {
    const root = join(base, name);
    await expect(buildAsync(root)).rejects.toThrow(`Not an existing directory: ${root}`);
    expect(readdirSync(base)).toEqual(['notes.md']);
  });

  it('records no refresh failure under a missing root', () => {
    const root = join(base, 'typo');
    recordRefreshFailure(join(root, '.monomind', 'monograph.db'), new Error('boom'));
    expect(existsSync(root)).toBe(false);
  });
});
