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

function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

async function call(name: string, input: Record<string, unknown> = {}): Promise<string> {
  const tool = allMonographTools.find((t) => t.name === name);
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  expect(result.isError).not.toBe(true);
  return (result.content[0] as { text: string }).text;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-mentioned-render-'));
  vi.stubEnv('MONOMIND_CWD', root);
  write('.gitignore', '.monomind/\nGRAPH_REPORT.md\n');
  write('package.json', '{"devDependencies":{"vitest":"^4"}}');
  write(
    'src/monograph-resolve.cjs',
    [
      '/** Claim the rebuild lock for monograph background refresh. */',
      'function claimRebuildLock(lockPath) { return Boolean(lockPath); }',
      'module.exports = { claimRebuildLock };',
    ].join('\n'),
  );
  write('src/lonely.ts', 'export function unmentionedTarget() { return 42; }\n');
  write(
    'tests/hooks/monograph-resolve.test.mjs',
    [
      "import path from 'node:path';",
      "import { createRequire } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "const MOD = path.resolve('src/monograph-resolve.cjs');",
      'function loadMod() { return require(MOD); }',
      "describe('claimRebuildLock', () => {",
      "  it('works', () => { loadMod().claimRebuildLock('/tmp/x'); });",
      '});',
    ].join('\n'),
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

  // Edit claimRebuildLock so monograph_detect_changes sees it as changed.
  write(
    'src/monograph-resolve.cjs',
    [
      '/** Claim the rebuild lock for monograph background refresh. */',
      'function claimRebuildLock(lockPath) { return Boolean(lockPath && lockPath.length > 0); }',
      'module.exports = { claimRebuildLock };',
    ].join('\n'),
  );
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('renderers report text-match mentioned tests when static analysis finds none', () => {
  it('monograph_impact lists mentioned tests under the text-match heading', async () => {
    const out = await call('monograph_impact', { name: 'claimRebuildLock' });
    expect(out).toContain('Tests that mention it (text match, not traced):');
    expect(out).toContain('tests/hooks/monograph-resolve.test.mjs');
    expect(out).toContain('possibly incomplete');
    expect(out).not.toContain('Tests to run: none found by static analysis.');
  });

  it('monograph_impact still says none found for a symbol nobody mentions', async () => {
    const out = await call('monograph_impact', { name: 'unmentionedTarget' });
    expect(out).toContain('Tests to run: none found by static analysis.');
    expect(out).not.toContain('Tests that mention it (text match, not traced):');
  });

  it('monograph_brief lists mentioned tests under the text-match heading', async () => {
    const out = await call('monograph_brief', { task: 'claimRebuildLock rebuild lock' });
    expect(out).toContain('Tests that mention it (text match, not traced):');
    expect(out).toContain('tests/hooks/monograph-resolve.test.mjs');
    expect(out).toContain('possibly incomplete');
  });

  it('monograph_detect_changes lists mentioned tests under the text-match heading', async () => {
    const out = await call('monograph_detect_changes');
    expect(out).toContain('Tests that mention it (text match, not traced):');
    expect(out).toContain('tests/hooks/monograph-resolve.test.mjs');
    expect(out).not.toContain('Tests to run: none found by static analysis.');
  });
});
