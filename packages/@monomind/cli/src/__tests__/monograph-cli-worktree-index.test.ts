/**
 * #879: `monomind monograph stats` and `search` printed "No knowledge graph
 * found" inside a linked git worktree while the MCP read tools answered from
 * the main checkout's index. The CLI resolves the index the same way and says
 * where the answer came from.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

let base: string;
let main: string;
let worktree: string;
let bare: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    stdio: 'ignore',
  });

function initRepo(dir: string) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.monomind/\nGRAPH_REPORT.md\n');
  writeFileSync(
    join(dir, 'src/util.ts'),
    'export function helper(n: string): string { return `hi ${n}`; }\n',
  );
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
}

const ctx = (cwd: string, flags: Record<string, string | boolean | number>): CommandContext => ({
  args: [],
  flags: { _: [], ...flags },
  cwd,
  interactive: false,
});

async function sub(name: string) {
  const { default: monographCommand } = await import('../commands/monograph.js');
  const cmd = monographCommand.subcommands?.find((c) => c.name === name);
  if (!cmd?.action) throw new Error(`${name} subcommand not found`);
  return cmd.action;
}

/** Everything the command wrote, through any output channel. */
function capture() {
  const lines: string[] = [];
  const take = (...a: unknown[]) => {
    lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  };
  const spies = [
    vi.spyOn(output, 'writeln').mockImplementation(take),
    vi.spyOn(output, 'printWarning').mockImplementation(take),
    vi.spyOn(output, 'printError').mockImplementation(take),
    vi.spyOn(output, 'printInfo').mockImplementation(take),
    vi.spyOn(output, 'printTable').mockImplementation(take),
    vi.spyOn(output, 'printJson').mockImplementation(take),
  ];
  return { text: () => lines.join('\n'), restore: () => spies.forEach((s) => s.mockRestore()) };
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'mg-cli-wt-'));
  main = join(base, 'main');
  worktree = join(base, 'wt');
  bare = join(base, 'bare');
  initRepo(main);
  initRepo(bare);
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(main, { codeOnly: true, onProgress: () => {} });
  git(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
}, 120_000);

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('monograph CLI in a linked worktree', () => {
  it('stats answers from the main checkout index and names it', async () => {
    const out = capture();
    try {
      const result = await (await sub('stats'))(ctx(worktree, { path: worktree }));
      expect(result?.success).toBe(true);
      expect(out.text()).not.toMatch(/No knowledge graph found/);
      expect(out.text()).toContain('shared index of the main checkout');
    } finally {
      out.restore();
    }
    expect(existsSync(join(worktree, '.monomind', 'monograph.db'))).toBe(false);
  });

  it('search answers from the main checkout index and names it', async () => {
    const out = capture();
    try {
      const result = await (await sub('search'))(
        ctx(worktree, { query: 'helper', path: worktree }),
      );
      expect(result?.success).toBe(true);
      expect(out.text()).not.toMatch(/No knowledge graph found/);
      expect(out.text()).toContain('shared index of the main checkout');
      expect(JSON.stringify(result?.data)).toContain('helper');
    } finally {
      out.restore();
    }
    expect(existsSync(join(worktree, '.monomind', 'monograph.db'))).toBe(false);
  });

  it('search --format json keeps stdout JSON and carries the note inside it', async () => {
    const out = capture();
    try {
      const run = await sub('search');
      const result = await run(ctx(worktree, { query: 'helper', path: worktree, format: 'json' }));
      expect(result?.success).toBe(true);
      expect(output.printJson).toHaveBeenCalledTimes(1);
      const emitted = vi.mocked(output.printJson).mock.calls[0][0] as {
        note?: string;
        count: number;
      };
      expect(emitted.note).toContain('shared index of the main checkout');
      expect(emitted.count).toBeGreaterThan(0);
      expect(output.writeln).not.toHaveBeenCalled();
    } finally {
      out.restore();
    }
  });

  it('says there is no knowledge graph when no checkout has an index', async () => {
    for (const name of ['stats', 'search']) {
      const out = capture();
      try {
        const run = await sub(name);
        const result = await run(ctx(bare, { query: 'helper', path: bare }));
        expect(result?.success).toBe(false);
        expect(out.text()).toMatch(/No knowledge graph found/);
      } finally {
        out.restore();
      }
    }
    expect(existsSync(join(bare, '.monomind', 'monograph.db'))).toBe(false);
  });
});
