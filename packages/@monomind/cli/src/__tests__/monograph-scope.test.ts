/**
 * #871: a build that states no scope keeps the stored one, in every CLI and MCP
 * caller. A scope of `code` removes documents from the index, so no caller may
 * set it, or undo it, unless the user did.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAsync, closeDb, openDb } from '@monoes/monograph';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAllCommands } from '../commands/index.js';
import { buildCommand } from '../commands/monograph-build.js';
import { wikiCommand } from '../commands/monograph-wiki.js';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { output } from '../output.js';
import { CommandParser } from '../parser.js';

let repo: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });

function stored(): { scope: string; documents: number } {
  const db = openDb(join(repo, '.monomind', 'monograph.db'), { fileMustExist: true });
  try {
    const one = (sql: string) => (db.prepare(sql).get() as { v: string | number }).v;
    return {
      scope: String(one("SELECT value AS v FROM index_meta WHERE key = 'source_scope'")),
      documents: Number(one("SELECT COUNT(*) AS v FROM nodes WHERE file_path = 'docs/guide.md'")),
    };
  } finally {
    closeDb(db);
  }
}

const buildScope = (codeOnly: boolean) => buildAsync(repo, { codeOnly, onProgress: () => {} });

async function mcpBuild(input: Record<string, unknown> = {}): Promise<string> {
  const tool = allMonographTools.find((t) => t.name === 'monograph_build');
  const result = (await tool?.handler({ path: repo, ...input }, undefined)) as MCPToolResult;
  expect(result.isError).not.toBe(true);
  return result.content.map((c) => (c as { text?: string }).text ?? '').join('\n');
}

const flags = (extra: Record<string, unknown> = {}) =>
  ({ flags: { path: repo, ...extra }, args: [] }) as never;

/** Everything the command printed. */
async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const spies = (['writeln', 'printError', 'printWarning'] as const).map((method) =>
    vi.spyOn(output, method).mockImplementation((line?: string) => {
      lines.push(line ?? '');
    }),
  );
  try {
    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines.join('\n');
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'mg-scope-'));
  mkdirSync(join(repo, 'src'));
  mkdirSync(join(repo, 'docs'));
  writeFileSync(join(repo, '.gitignore'), '.monomind/\n');
  writeFileSync(join(repo, 'src/util.ts'), 'export function helper() {}\n');
  writeFileSync(join(repo, 'docs/guide.md'), '# Guide\n\nAbout `helper`.\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'one');
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('monograph_build', () => {
  it('keeps a code-only index code-only when no scope is stated', async () => {
    await buildScope(true);

    await mcpBuild({ force: true });

    expect(stored()).toEqual({ scope: 'code', documents: 0 });
  }, 60_000);

  it('applies a stated scope', async () => {
    await buildScope(true);

    await mcpBuild({ codeOnly: false });
    expect(stored().scope).toBe('all');
    expect(stored().documents).toBeGreaterThan(0);

    await mcpBuild({ codeOnly: true });
    expect(stored()).toEqual({ scope: 'code', documents: 0 });
  }, 60_000);

  it('skips a fresh index with incremental: true (#912)', async () => {
    await mcpBuild();

    expect(await mcpBuild({ incremental: true })).toContain('already fresh');
  }, 60_000);
});

describe('monomind monograph build', () => {
  it('keeps a code-only index code-only without --code-only', async () => {
    await buildScope(true);

    const out = await printed(async () => buildCommand.action?.(flags()));

    expect(stored()).toEqual({ scope: 'code', documents: 0 });
    expect(out).toContain('Code only');
    expect(out).not.toContain('document files');
  }, 60_000);

  it('indexes documents again with --no-code-only', async () => {
    await buildScope(true);
    const parser = new CommandParser({ allowUnknownFlags: true });
    for (const cmd of await loadAllCommands()) parser.registerCommand(cmd);
    const parsed = parser.parse(['monograph', 'build', '--no-code-only']);
    expect(parsed.flags['code-only']).toBe(false);

    await printed(async () => buildCommand.action?.(flags({ 'code-only': false })));

    expect(stored().scope).toBe('all');
    expect(stored().documents).toBeGreaterThan(0);
  }, 60_000);

  it('leaves the scope unstated when the flag is absent', async () => {
    const parser = new CommandParser({ allowUnknownFlags: true });
    for (const cmd of await loadAllCommands()) parser.registerCommand(cmd);

    expect(parser.parse(['monograph', 'build']).flags['code-only']).toBeUndefined();
  });
});

describe('monomind monograph wiki', () => {
  it('indexes documents in a new project', async () => {
    await printed(async () => wikiCommand.action?.(flags()));

    expect(stored().scope).toBe('all');
    expect(stored().documents).toBeGreaterThan(0);
  }, 60_000);

  it('exits non-zero when another build holds the lock', async () => {
    mkdirSync(join(repo, '.monomind'));
    writeFileSync(
      join(repo, '.monomind', 'monograph.db.build-lock'),
      `${process.pid}\n${Date.now()}\n\n\n`,
    );
    let result: unknown;

    const out = await printed(async () => {
      result = await wikiCommand.action?.(flags());
    });

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(out).toContain('was not built');
    expect(out).not.toContain('Next steps');
  }, 60_000);

  it('leaves a code-only index alone and says how to include documents', async () => {
    await buildScope(true);
    let result: unknown;

    const out = await printed(async () => {
      result = await wikiCommand.action?.(flags());
    });

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(out).toContain('monomind monograph build --no-code-only');
    expect(stored()).toEqual({ scope: 'code', documents: 0 });
  }, 60_000);
});
