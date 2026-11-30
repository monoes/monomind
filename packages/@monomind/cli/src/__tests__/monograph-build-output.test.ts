/**
 * The monograph_build answer is a summary: it used to be every progress line,
 * empty ones included, and every warning (about 16,700 characters on this
 * repository). A root that is not a directory is refused. Real builds.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({ triggerBackgroundEmbed: () => false }));

const BROKEN_FILES = 40;

let base: string;
let repo: string;

async function build(input: Record<string, unknown>) {
  const tool = allMonographTools.find((t) => t.name === 'monograph_build');
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  return {
    isError: result.isError === true,
    out: result.content.map((c) => (c as { text?: string }).text ?? '').join('\n'),
  };
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'mg-build-out-'));
  repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  for (let i = 0; i < BROKEN_FILES; i++) {
    writeFileSync(join(repo, `src/broken${i}.ts`), `export function broken${i}( {{{ \n`);
  }
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('monograph_build answer', () => {
  it('summarises the build: counts, a few warnings and no progress lines', async () => {
    const { out, isError } = await build({ path: repo, codeOnly: true });
    expect(isError).toBe(false);
    expect(out).toContain(`Monograph build complete for ${repo}`);
    expect(out).toContain('[scope] Index scope: code');
    expect(out).toMatch(/Graph: \d+ nodes, \d+ edges \(before: 0 nodes, 0 edges\)/);
    expect(out).not.toContain('done in');
    expect(out.split('\n').filter((l) => /^\[[a-z-]+\]\s*$/.test(l))).toEqual([]);
    const total = Number(/(\d+) warning\(s\)/.exec(out)?.[1]);
    expect(total).toBeGreaterThanOrEqual(BROKEN_FILES);
    expect(out.split('\n').filter((l) => l.startsWith('  - '))).toHaveLength(5);
    expect(out).toContain(`${total - 5} more`);
    expect(out.length).toBeLessThan(1_500);
  }, 120_000);

  it('says a current index was not rebuilt', async () => {
    const { out } = await build({ path: repo, incremental: true });
    expect(out).toContain('no rebuild needed');
    expect(out).toContain('[skip]');
    expect(out).not.toContain('Graph:');
  }, 120_000);

  it('refuses a mistyped root under a writable parent and creates nothing', async () => {
    const typo = join(base, 'repp');
    const { out, isError } = await build({ path: typo });
    expect(isError).toBe(true);
    expect(out).toContain(`Not an existing directory: ${typo}`);
    expect(existsSync(typo)).toBe(false);
    expect(readdirSync(base)).toEqual(['repo']);
  }, 120_000);

  it('names a nonexistent root instead of a raw EACCES', async () => {
    const { out, isError } = await build({ path: '/nonexistent/dir' });
    expect(isError).toBe(true);
    expect(out).toContain('Not an existing directory: /nonexistent/dir');
    expect(out).not.toContain('EACCES');
  }, 120_000);
});
