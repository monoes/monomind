/**
 * #889 follow-up: a long list of affected tests shows its closest tests first,
 * says how many more there are and of which tiers, and names how to list all.
 */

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

/** Tests that call the symbol (direct), and tests that call a caller of it (transitive). */
const DIRECT = 22;
const TRANSITIVE = 3;

let root: string;

function write(file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

async function call(name: string, input: Record<string, unknown> = {}): Promise<string> {
  const tool = allMonographTools.find((t) => t.name === name);
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  expect(result.isError).not.toBe(true);
  return (result.content[0] as { text: string }).text;
}

const testLines = (out: string): string[] =>
  out.split('\n').filter((l) => /^\s+tests\/[\w-]+\.test\.ts\s+\[/.test(l));

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-test-display-'));
  vi.stubEnv('MONOMIND_CWD', root);
  write('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
  write('package.json', '{"devDependencies":{"vitest":"^4"}}');
  write('src/util.ts', 'export function helper(): number {\n  return 1;\n}\n');
  write(
    'src/user.ts',
    "import { helper } from './util.js';\nexport function useHelper(): number {\n  return helper();\n}\n",
  );
  for (let i = 0; i < DIRECT; i++) {
    write(
      `tests/direct-${i}.test.ts`,
      `import { helper } from '../src/util.js';\nexport function checkDirect${i}(): number {\n  return helper();\n}\n`,
    );
  }
  for (let i = 0; i < TRANSITIVE; i++) {
    write(
      `tests/user-${i}.test.ts`,
      `import { useHelper } from '../src/user.js';\nexport function checkUser${i}(): number {\n  return useHelper();\n}\n`,
    );
  }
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
  write('src/util.ts', 'export function helper(): number {\n  return 2;\n}\n');
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const ALL = DIRECT + TRANSITIVE;

describe('top tests by tier, with the rest counted', () => {
  it('detect_changes shows the first page, then the tiers of the rest and how to list all', async () => {
    const out = await call('monograph_detect_changes');
    expect(out).toContain(`Tests to run (${ALL}):`);
    const shown = testLines(out);
    expect(shown).toHaveLength(20);
    // The closest tier comes first: no transitive test before the direct ones are out.
    expect(shown.every((l) => l.includes('[direct]'))).toBe(true);
    expect(out).toContain('… 5 more (2 direct, 3 transitive)');
    expect(out).toContain('allTests=true');
    expect(out).toContain(`By tier: ${DIRECT} direct, ${TRANSITIVE} transitive`);
  });

  it('detect_changes lists every test with allTests', async () => {
    const out = await call('monograph_detect_changes', { allTests: true });
    expect(testLines(out)).toHaveLength(ALL);
    expect(out).not.toMatch(/… \d+ more \(\d+ direct/);
    expect(out).toContain('tests/user-0.test.ts');
  });

  it('impact says the tiers of the rest and lists every test with allTests', async () => {
    const out = await call('monograph_impact', { name: 'helper' });
    expect(testLines(out)).toHaveLength(15);
    expect(out).toContain(`… ${ALL - 15} more (7 direct, 3 transitive)`);
    expect(out).toContain('allTests=true');
    const everything = await call('monograph_impact', { name: 'helper', allTests: true });
    expect(testLines(everything)).toHaveLength(ALL);
    expect(everything).toContain('tests/user-2.test.ts');
  });

  it('brief counts the tests it leaves out by tier and names the call that lists them', async () => {
    const out = await call('monograph_brief', { task: 'change what the helper returns' });
    expect(out).toContain(`tests to run (${ALL}:`);
    expect(out).toMatch(/… 17 more \(\d+ direct, 3 transitive\)/);
    expect(out).toContain('monograph_impact');
    expect(out).toContain('allTests=true');
  });
});
