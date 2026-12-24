/**
 * Distant tests (reached only by a longer import chain or type reference) are
 * excluded by default to keep affected-test precision high, with their count
 * exposed so tools can report how many were omitted and how to include them.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMonographBrief } from '../../mcp-tools/brief.js';
import { detectMonographChanges } from '../../mcp-tools/detect-changes.js';
import { getMonographImpact } from '../../mcp-tools/impact.js';
import { buildAsync } from '../../pipeline/orchestrator.js';
import { closeDb, openDb } from '../../storage/db.js';
import { rankAffectedTests, selectAffectedTests } from '../../test-impact/select.js';

const FILES: Record<string, string> = {
  '.gitignore': '.monomind/\nGRAPH_REPORT.md\n',
  'package.json': '{"devDependencies":{"vitest":"^4"}}',
  'src/core.ts': 'export function helper(): number {\n  return 1;\n}\n',
  'src/mid.ts':
    "import { helper } from './core.js';\nexport const MID = 1;\nexport function useMid(): number {\n  return helper();\n}\n",
  'src/far.ts': "import { MID } from './mid.js';\nexport const FAR = MID + 1;\n",
  'tests/direct.test.ts':
    "import { helper } from '../src/core.js';\nexport function checkDirect(): number {\n  return helper();\n}\n",
  'tests/distant.test.ts':
    "import { FAR } from '../src/far.js';\nexport function checkDistant(): number {\n  return FAR;\n}\n",
};

let root: string;
let db: ReturnType<typeof openDb>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'distant-default-'));
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: root,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await buildAsync(root, { codeOnly: true, onProgress: () => {} });
  db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  writeFileSync(join(root, 'src/core.ts'), 'export function helper(): number {\n  return 2;\n}\n');
}, 60_000);

afterAll(() => {
  if (db) closeDb(db);
  rmSync(root, { recursive: true, force: true });
});

describe('distant affected tests off by default', () => {
  it('excludes distant tests from rankAffectedTests and selectAffectedTests by default', () => {
    const helper = db
      .prepare("SELECT id FROM nodes WHERE name = 'helper' AND file_path = 'src/core.ts'")
      .get() as { id: string };

    const defaultSel = selectAffectedTests(db, {
      targets: [helper.id],
      files: ['src/core.ts'],
      root,
    });
    expect(defaultSel.tests.map((t) => t.filePath)).toEqual(['tests/direct.test.ts']);
    expect(defaultSel.omittedDistant).toBe(1);

    const defaultRanked = rankAffectedTests(db, {
      targets: [helper.id],
      files: ['src/core.ts'],
      root,
    });
    expect(defaultRanked.map((t) => t.filePath)).toEqual(['tests/direct.test.ts']);

    const withDistant = selectAffectedTests(db, {
      targets: [helper.id],
      files: ['src/core.ts'],
      root,
      includeDistant: true,
    });
    expect(withDistant.omittedDistant).toBe(0);
    expect(withDistant.tests.map((t) => [t.filePath, t.tier])).toEqual([
      ['tests/direct.test.ts', 'direct'],
      ['tests/distant.test.ts', 'distant'],
    ]);
  });

  it('excludes distant tests in getMonographImpact by default and includes them on request', () => {
    const def = getMonographImpact(db, { name: 'helper', filePath: 'src/core.ts' });
    expect(def.affectedTests).toEqual(['tests/direct.test.ts']);
    expect(def.omittedDistantTests).toBe(1);

    const all = getMonographImpact(db, {
      name: 'helper',
      filePath: 'src/core.ts',
      includeDistant: true,
    });
    expect(all.affectedTests).toEqual(['tests/direct.test.ts', 'tests/distant.test.ts']);
    expect(all.omittedDistantTests).toBe(0);
  });

  it('excludes distant tests in detectMonographChanges by default and includes them on request', async () => {
    const def = await detectMonographChanges(db, {}, root);
    expect(def.affectedTests).toEqual(['tests/direct.test.ts']);
    expect(def.omittedDistantTests).toBe(1);

    const all = await detectMonographChanges(db, { includeDistant: true }, root);
    expect(all.affectedTests).toEqual(['tests/direct.test.ts', 'tests/distant.test.ts']);
    expect(all.omittedDistantTests).toBe(0);
  });

  it('reports omittedDistantTests on getMonographBrief impact', async () => {
    const brief = await getMonographBrief(db, 'helper', { embedder: null });
    expect(brief.impact?.affectedTests).toEqual(['tests/direct.test.ts']);
    expect(brief.impact?.omittedDistantTests).toBe(1);
  });
});
