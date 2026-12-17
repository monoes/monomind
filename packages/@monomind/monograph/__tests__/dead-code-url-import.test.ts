/**
 * #882: a file loaded through `import(new URL('<relative path>', import.meta.url).href)`
 * is not an orphan. The path often names the built file of another package
 * (`../../../lib/dist/src/x.js`), which is not where the source sits, so it is
 * matched by the package and the path inside it.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeDeadCode } from '../src/graph/dead-code-report.js';
import { buildAsync } from '../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../src/storage/db.js';

let repo: string;

const put = (rel: string, text: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), text);
};

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'mg-dead-url-'));
  put('.gitignore', '.monomind/\n');
  for (const name of ['cached', 'sibling', 'plain']) {
    put(`packages/lib/src/storage/${name}.ts`, `import { base } from './base.js';\nexport const ${name} = base;\n`);
  }
  put('packages/lib/src/storage/base.ts', 'export const base = 1;\n');
  put('packages/lib/src/storage/truly-orphan.ts', "import { base } from './base.js';\nexport const lonely = base;\n");
  put(
    'packages/app/src/ui/loader.mjs',
    [
      'export async function load() {',
      '  const { cached } = await import(',
      "    new URL('../../../lib/dist/src/storage/cached.js', import.meta.url).href",
      '  );',
      "  const { sibling } = await import(new URL('../../../lib/src/storage/sibling.js', import.meta.url).href);",
      '  return [cached, sibling];',
      '}',
      '',
    ].join('\n'),
  );
  put('packages/app/src/index.ts', "import { load } from './ui/loader.mjs';\nexport const main = load;\n");
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await buildAsync(repo, { codeOnly: true, onProgress: () => {} });
}, 120_000);

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('orphan files and a URL-string import', () => {
  it('does not list files loaded through import(new URL(...))', () => {
    const db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
    try {
      const report = analyzeDeadCode(db, repo);
      const listed = [...report.orphanFiles, ...report.isolatedFiles].map((f) => f.filePath);
      // the control: a file nothing loads is still listed
      expect(listed).toContain('packages/lib/src/storage/truly-orphan.ts');
      expect(listed).not.toContain('packages/lib/src/storage/cached.ts');
      expect(listed).not.toContain('packages/lib/src/storage/sibling.ts');
    } finally {
      closeDb(db);
    }
  });
});
