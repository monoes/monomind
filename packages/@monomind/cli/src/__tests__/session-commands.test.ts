import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentCommand } from '../commands/session-current.js';
import { deleteCommand } from '../commands/session-delete.js';
import { listCommand } from '../commands/session-list.js';
import { callMCPTool } from '../mcp-client.js';
import type { CommandContext, CommandResult } from '../types.js';

// Drives `session current` / `session delete` through the REAL session tool
// handlers (no callMCPTool mock) against a temp data root.

let dir: string;
let out: string;

async function run(
  cmd: {
    action?: (c: CommandContext) => Promise<CommandResult | undefined> | CommandResult | undefined;
  },
  args: string[],
  flags: Record<string, unknown> = {},
): Promise<CommandResult> {
  const c = { args, flags: { _: [], ...flags }, cwd: dir, interactive: false } as CommandContext;
  return (await cmd.action!(c)) as CommandResult;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-commands-c1-'));
  process.env.MONOMIND_CWD = dir;
  out = '';
  const capture = (chunk: unknown) => {
    out += String(chunk);
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.MONOMIND_CWD;
  rmSync(dir, { recursive: true, force: true });
});

describe('session delete', () => {
  it('exits 1 for a missing session and never prints [OK]', async () => {
    const r = await run(deleteCommand, ['nope'], { force: true });
    expect(r.exitCode).toBe(1);
    expect(out).not.toContain('[OK]');
    expect(out).toContain('Session not found');
  });
});

describe('session current', () => {
  it('exits 1 without throwing when no session is saved', async () => {
    const r = await run(currentCommand, []);
    expect(r.exitCode).toBe(1);
    expect(out).toContain('No saved sessions found');
    expect(out).not.toContain('Unexpected error');
  });

  it('exits 1 with --format json when no session is saved', async () => {
    const r = await run(currentCommand, [], { format: 'json' });
    expect(r.exitCode).toBe(1);
  });

  it('prints a saved session', async () => {
    const saved = await callMCPTool<{ sessionId: string }>('session_save', { name: 'my-c1' });
    const r = await run(currentCommand, []);
    expect(r.success).toBe(true);
    expect(out).toContain(saved.sessionId);
    expect(out).toContain('my-c1');
    expect(out).not.toContain('Unexpected error');
  });
});

describe('session list', () => {
  it('declares no --active/--all: saved sessions carry no status to filter on', () => {
    const names = (listCommand.options ?? []).map((o) => o.name);
    expect(names).not.toContain('active');
    expect(names).not.toContain('all');
  });

  it('lists a saved session', async () => {
    await callMCPTool('session_save', { name: 'list-c2' });
    const r = await run(listCommand, [], { limit: 20 });
    expect(r.success).toBe(true);
    expect(out).toContain('list-c2');
  });
});
