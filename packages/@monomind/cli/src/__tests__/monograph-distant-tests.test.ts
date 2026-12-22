/**
 * Distant affected tests (longer import chains or type references) are omitted
 * by default across monograph_detect_changes, monograph_impact and monograph_brief,
 * with the omitted count and how to include them printed.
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

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-distant-'));
  vi.stubEnv('MONOMIND_CWD', root);
  write('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
  write('package.json', '{"devDependencies":{"vitest":"^4"}}');
  write('src/core.ts', 'export function helper(): number {\n  return 1;\n}\n');
  write(
    'src/mid.ts',
    "import { helper } from './core.js';\nexport const MID = 1;\nexport function useMid(): number {\n  return helper();\n}\n",
  );
  write('src/far.ts', "import { MID } from './mid.js';\nexport const FAR = MID + 1;\n");
  write(
    'tests/direct.test.ts',
    "import { helper } from '../src/core.js';\nexport function checkDirect(): number {\n  return helper();\n}\n",
  );
  write(
    'tests/distant.test.ts',
    "import { FAR } from '../src/far.js';\nexport function checkDistant(): number {\n  return FAR;\n}\n",
  );
  write('src/solo.ts', 'export function lonely(): number {\n  return 1;\n}\n');
  write('src/solo-mid.ts', "import { lonely } from './solo.js';\nexport const SOLO = 1;\n");
  write(
    'tests/solo-distant.test.ts',
    "import { SOLO } from '../src/solo-mid.js';\nexport function checkSolo(): number {\n  return SOLO;\n}\n",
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
  write('src/core.ts', 'export function helper(): number {\n  return 2;\n}\n');
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('distant tests off by default in CLI monograph tools', () => {
  it('monograph_detect_changes omits distant tests by default, shows count, and includes them with includeDistant=true', async () => {
    const def = await call('monograph_detect_changes');
    expect(def).toContain('tests/direct.test.ts');
    expect(def).not.toContain('tests/distant.test.ts');
    expect(def).toContain('1 distant');
    expect(def).toContain('includeDistant=true');

    const withDistant = await call('monograph_detect_changes', { includeDistant: true });
    expect(withDistant).toContain('tests/direct.test.ts');
    expect(withDistant).toContain('tests/distant.test.ts  [distant]');
    expect(withDistant).not.toContain('includeDistant=true');
  });

  it('monograph_impact omits distant tests by default (even when only distant tests exist) and includes them with includeDistant=true', async () => {
    const def = await call('monograph_impact', { name: 'helper' });
    expect(def).toContain('tests/direct.test.ts');
    expect(def).not.toContain('tests/distant.test.ts');
    expect(def).toContain('1 distant');
    expect(def).toContain('includeDistant=true');

    const withDistant = await call('monograph_impact', { name: 'helper', includeDistant: true });
    expect(withDistant).toContain('tests/distant.test.ts  [distant]');

    const soloDef = await call('monograph_impact', { name: 'lonely' });
    expect(soloDef).not.toContain('tests/solo-distant.test.ts');
    expect(soloDef).toContain('1 distant');
    expect(soloDef).toContain('includeDistant=true');

    const soloWithDistant = await call('monograph_impact', {
      name: 'lonely',
      includeDistant: true,
    });
    expect(soloWithDistant).toContain('tests/solo-distant.test.ts  [distant]');
  });

  it('monograph_brief omits distant tests and reports the omitted count with how to include them', async () => {
    const out = await call('monograph_brief', { task: 'change what the helper returns' });
    expect(out).toContain('tests/direct.test.ts [direct]');
    expect(out).not.toContain('tests/distant.test.ts');
    expect(out).toContain('1 distant');
    expect(out).toContain('includeDistant=true');
  });
});
