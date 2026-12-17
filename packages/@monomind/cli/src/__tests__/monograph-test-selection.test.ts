/** #889: the tools name each test's tier, print a command and list unedited dependents. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

let root: string;

function write(file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

const helper = (params: string) => `export function helper(${params}): number {\n  return 1;\n}\n`;

async function call(name: string, input: Record<string, unknown> = {}): Promise<string> {
  const tool = allMonographTools.find((t) => t.name === name);
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  expect(result.isError).not.toBe(true);
  return (result.content[0] as { text: string }).text;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-tiers-'));
  vi.stubEnv('MONOMIND_CWD', root);
  write('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
  write('package.json', '{"devDependencies":{"vitest":"^4"}}');
  write('src/util.ts', helper(''));
  write(
    'src/user.ts',
    "import { helper } from './util.js';\nexport function useHelper(): number {\n  return helper();\n}\n",
  );
  write(
    'tests/direct.test.ts',
    "import { helper } from '../src/util.js';\nexport function checkHelper(): number {\n  return helper();\n}\n",
  );
  write(
    'tests/indirect.test.ts',
    "import { useHelper } from '../src/user.js';\nexport function checkUser(): number {\n  return useHelper();\n}\n",
  );
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: root,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(root, { codeOnly: true, onProgress: () => {} });
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const COMMAND = 'npx --no-install vitest run tests/direct.test.ts tests/indirect.test.ts';

describe('test tiers and commands in monograph tool answers', () => {
  it('impact', async () => {
    const out = await call('monograph_impact', { name: 'helper' });
    expect(out).toMatch(
      /Tests to run \(2, closest first\):\s+tests\/direct\.test\.ts {2}\[direct\]\s+tests\/indirect\.test\.ts {2}\[transitive, 2 hops\]/,
    );
    expect(out).toContain(`Run those listed:\n  ${COMMAND}`);
    expect(out).toContain('By tier: 1 direct, 1 transitive');
  });

  it('impact pages the tests, and the command follows the page', async () => {
    const out = await call('monograph_impact', { name: 'helper', category: 'tests', limit: 1 });
    expect(out).toContain(
      '… 1 more (1 transitive): category=tests offset=1, or allTests=true for all',
    );
    expect(out).toContain('Run those listed:\n  npx --no-install vitest run tests/direct.test.ts');
    expect(out).not.toContain('indirect.test.ts');
  });

  it('brief', async () => {
    const out = await call('monograph_brief', { task: 'change what the helper returns' });
    expect(out).toContain('tests/direct.test.ts [direct]');
    expect(out).toMatch(/run: npx --no-install vitest run tests\//);
  });

  it('detect_changes, with the unedited dependents of a changed signature', async () => {
    writeFileSync(join(root, 'src/util.ts'), helper('scale = 1'));
    const out = await call('monograph_detect_changes');
    expect(out).toContain('tests/direct.test.ts  [direct]');
    expect(out).toContain(`Run those listed:\n  ${COMMAND}`);
    expect(out).toContain('Unedited dependents of changed signatures (1):');
    expect(out).toContain('helper  src/util.ts:1  (signature changed)');
    expect(out).toContain('callers (1): src/user.ts:useHelper');
    expect(out).toContain('tests (1): tests/direct.test.ts');
  });
});
