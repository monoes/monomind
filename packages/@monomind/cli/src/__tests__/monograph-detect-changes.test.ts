/** #878: what the monograph_detect_changes tool tells the agent. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

let base: string;
let main: string;
let worktree: string;
let prevCwd: string | undefined;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    stdio: 'ignore',
  });

async function detect(cwd: string, input: Record<string, unknown> = {}) {
  process.env.MONOMIND_CWD = cwd;
  const tool = allMonographTools.find((t) => t.name === 'monograph_detect_changes');
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  return {
    isError: result.isError === true,
    out: (result.content[0] as { text: string }).text,
  };
}

const source = (value: number) => `export function helper(): number {\n  return ${value};\n}\n`;

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  base = mkdtempSync(join(tmpdir(), 'mg-detect-'));
  main = join(base, 'main');
  worktree = join(base, 'wt');
  mkdirSync(join(main, 'src/__tests__'), { recursive: true });
  writeFileSync(join(main, '.gitignore'), '.monomind/\nGRAPH_REPORT.md\n');
  writeFileSync(join(main, 'src/util.ts'), source(1));
  writeFileSync(
    join(main, 'src/__tests__/util.test.ts'),
    "import { helper } from '../util.js';\nexport function checkHelper(): number {\n  return helper();\n}\n",
  );
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'init');
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(main, { codeOnly: true, onProgress: () => {} });
  git(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
}, 120_000);

afterAll(() => {
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(base, { recursive: true, force: true });
});

describe('monograph_detect_changes', () => {
  it('states the comparison when there is nothing to report', async () => {
    const { out, isError } = await detect(main);
    expect(isError).toBe(false);
    expect(out).toContain('No changes');
    expect(out).toContain('merge-base of main and HEAD');
    expect(out).toContain('working tree');
    expect(out).toContain('untracked');
  });

  it('lists the edited symbol, its tests and untracked files', async () => {
    writeFileSync(join(main, 'src/util.ts'), source(2));
    writeFileSync(join(main, 'src/new.ts'), 'export function added() {}\n');
    try {
      const { out } = await detect(main);
      expect(out).toContain('[Function] helper  src/util.ts:1');
      expect(out).toContain('src/new.ts  (untracked)');
      expect(out).toContain('added');
      expect(out).toMatch(/Tests to run \(1\):\s+src\/__tests__\/util\.test\.ts/);
      expect(out).toContain('checkHelper');
    } finally {
      git(main, 'checkout', '-q', '--', 'src/util.ts');
      rmSync(join(main, 'src/new.ts'));
    }
  });

  it('compares the worktree asked about, using the shared index', async () => {
    writeFileSync(join(worktree, 'src/util.ts'), source(3));
    const { out } = await detect(worktree);
    expect(out).toContain('[Function] helper');
    expect(out).toContain('shared index of the main checkout');
  });

  it('pages long listings with offset and says which assets it left out', async () => {
    const names = Array.from({ length: 45 }, (_, i) => `part${String(i).padStart(2, '0')}`);
    mkdirSync(join(main, '.claude/agents'), { recursive: true });
    writeFileSync(join(main, '.claude/agents/coder.md'), '# coder\n');
    for (const name of names) {
      writeFileSync(join(main, `src/${name}.ts`), `export function ${name}() {}\n`);
    }
    try {
      const first = (await detect(main)).out;
      expect(first).toContain('Changed files (45):');
      expect(first).toContain('… 15 more (offset=30)');
      expect(first).toContain('1 untracked agent/tool asset file(s) not in the index are left out');
      expect(first).not.toContain('coder.md');
      expect(first).not.toContain('src/part30.ts  (untracked)');
      const second = (await detect(main, { offset: 30 })).out;
      expect(second).toContain('Changed files (45, from 31):');
      expect(second).toContain('src/part30.ts  (untracked)');
      expect(second).toContain('src/part44.ts  (untracked)');
      expect(second).not.toContain('src/part29.ts');
      expect(second).toContain('[Function] part44');
      expect((await detect(main, { offset: 100 })).out).toContain(
        'Changed files (45): none from offset 100.',
      );
    } finally {
      for (const name of names) rmSync(join(main, `src/${name}.ts`));
      rmSync(join(main, '.claude'), { recursive: true });
    }
  });

  it('gives each agent instruction file one symbol row, after the code', async () => {
    const sections = Array.from({ length: 12 }, (_, i) => `## Rule ${i}\n\nText.\n`).join('\n');
    writeFileSync(join(main, 'AGENTS.md'), `# Agents\n\n${sections}`);
    writeFileSync(join(main, 'src/util.ts'), source(4));
    const { buildAsync } = await import('@monoes/monograph');
    await buildAsync(main, { codeOnly: false, onProgress: () => {} });
    try {
      const { out } = await detect(main);
      expect(out).toMatch(
        /\[Function\] helper {2}src\/util\.ts:1\n {2}AGENTS\.md {2}\(\d+ sections of an agent instruction file\)/,
      );
      expect(out).not.toContain('Rule 3');
      expect(out).toContain('Affected symbols (2):');
    } finally {
      git(main, 'checkout', '-q', '--', 'src/util.ts');
      rmSync(join(main, 'AGENTS.md'));
    }
  });

  it('reports a base that does not exist as an error', async () => {
    const { out, isError } = await detect(main, { baseBranch: 'nope' });
    expect(isError).toBe(true);
    expect(out).toContain('nope');
  });
});
