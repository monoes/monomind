/**
 * `@monoes/monograph` had grown 249 source files and hundreds of public
 * exports that nothing used (#885). scripts/ci/check-monograph-unused.mjs
 * keeps that from coming back; this runs it on the repository and on small
 * fixtures that break each of its rules.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'check-monograph-unused.mjs');
const PKG = 'packages/@monomind/monograph';

const run = (...args: string[]) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' });

/** One temp directory for every fixture; the suite's TMPDIR teardown removes it. */
let scratch = '';
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'mg-unused-'));
});

const BASE: Record<string, string> = {
  [`${PKG}/package.json`]: JSON.stringify({
    exports: {
      '.': { import: './dist/src/index.js' },
      './lsp': { import: './dist/src/lsp.js' },
    },
  }),
  [`${PKG}/src/index.ts`]: [
    '// export * from "./commented-out.js";',
    "export { used } from './used.js';",
    "export type { Shape } from './used.js';",
    '',
  ].join('\n'),
  [`${PKG}/src/used.ts`]:
    "export { inner as used } from './inner.js';\nexport type Shape = number;\n",
  [`${PKG}/src/inner.ts`]: 'export const inner = 1;\n',
  [`${PKG}/src/lsp.ts`]: 'export const start = 1;\n',
  [`${PKG}/src/by-path.ts`]: 'export const byPath = 1;\n',
  'packages/app/src/consumer.mjs': [
    "import { used } from '@monoes/monograph';",
    "await import(new URL('../../@monomind/monograph/dist/src/by-path.js', import.meta.url).href);",
    '',
  ].join('\n'),
};

let fixtures = 0;
function check(files: Record<string, string>, allow: object = {}) {
  const root = join(scratch, `case-${fixtures++}`);
  const all = { ...BASE, ...files, 'allow.json': JSON.stringify(allow) };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return run('--root', root, '--allowlist', join(root, 'allow.json'));
}

const withIndex = (...extra: string[]) => ({
  [`${PKG}/src/index.ts`]: `${BASE[`${PKG}/src/index.ts`]}${extra.join('\n')}\n`,
});

describe('check-monograph-unused', () => {
  it('passes on this repository', () => {
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('passes when every export is used and every file is reachable', () => {
    const result = check({});
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('rejects an unused value published through export * or declared in the index', () => {
    const result = check({
      ...withIndex("export * from './barrel.js';", 'export const extra = 1;'),
      [`${PKG}/src/barrel.ts`]: [
        "export * from './deep.js';",
        'export async function load() {}',
        'export class Store {}',
        'export interface Options {}',
        '',
      ].join('\n'),
      [`${PKG}/src/deep.ts`]: 'export const LIMIT = 1;\nexport type Limit = number;\n',
    });
    expect(result.status).toBe(1);
    for (const name of ['extra', 'load', 'Store', 'LIMIT']) {
      expect(result.stderr).toContain(`unused export: ${name} `);
    }
    expect(result.stderr).not.toMatch(/unused export: (?:Options|Limit) /);
  });

  it('accepts a held public export until something uses it or it is gone', () => {
    const held = {
      heldForMajor: { groups: [{ group: 'core', reason: 'public in 3.0', names: ['inner'] }] },
    };
    const result = check(withIndex("export { inner } from './inner.js';"), held);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(check({}, held).stderr).toContain('stale allowlist export: inner is not exported');
  });

  it('rejects export * in the index, which hides what the package publishes', () => {
    const result = check(withIndex("export * from './inner.js';"), {
      exports: { inner: 'documented' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index uses export *: export * from './inner.js'");
  });

  it('accepts a held group only with a reason, and rejects a stale name in a group', () => {
    const group = (reason: string, names: string[]) => ({
      heldForMajor: { groups: [{ reason, names }] },
    });
    const index = withIndex("export { inner } from './inner.js';");
    const ok = check(index, group('public in 3.0', ['inner']));
    expect(ok.stderr).toBe('');
    expect(ok.status).toBe(0);
    expect(check(index, group('', ['inner'])).stderr).toContain('held group without a reason');
    expect(check({}, group('public in 3.0', ['inner'])).stderr).toContain(
      'stale allowlist export: inner is not exported',
    );
  });

  it('rejects a value export no consumer names, and ignores a mention in a test or comment', () => {
    const result = check({
      ...withIndex("export { inner, type Other } from './inner.js';"),
      'packages/app/src/__tests__/a.test.ts': "import { inner } from '@monoes/monograph';\n",
      'packages/app/src/note.ts': "// inner\nimport '@monoes/monograph';\n",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unused export: inner');
    expect(result.stderr).not.toContain('unused export: Other');
  });

  it('rejects a file no entry point reaches', () => {
    const result = check({
      [`${PKG}/src/orphan.ts`]: 'export const orphan = 1;\n',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unreachable file: src/orphan.ts');
  });

  it('accepts allowlisted exports and files, with what an allowlisted file imports', () => {
    const result = check(
      {
        ...withIndex("export { inner } from './inner.js';"),
        [`${PKG}/src/tool.ts`]: "import './tool-helper.js';\n",
        [`${PKG}/src/tool-helper.ts`]: 'export const helper = 1;\n',
      },
      {
        exports: { inner: 'documented' },
        files: { 'src/tool.ts': 'dev tool' },
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('rejects allowlist entries that are no longer needed', () => {
    const result = check(
      {},
      {
        exports: { used: 'x', gone: 'x' },
        files: { 'src/inner.ts': 'x', 'src/gone.ts': 'x' },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('stale allowlist export: used is now used');
    expect(result.stderr).toContain('stale allowlist export: gone is not exported');
    expect(result.stderr).toContain('stale allowlist file: src/inner.ts is reachable');
    expect(result.stderr).toContain('stale allowlist file: src/gone.ts does not exist');
  });
});
