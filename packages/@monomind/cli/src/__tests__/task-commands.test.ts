import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assignCommand } from '../commands/task-assign.js';
import { cancelCommand } from '../commands/task-cancel.js';
import { createCommand } from '../commands/task-create.js';
import { listCommand } from '../commands/task-list.js';
import { statusCommand } from '../commands/task-status.js';
import { callMCPTool } from '../mcp-client.js';
import type { CommandContext, CommandResult } from '../types.js';

// These tests drive the CLI commands through the REAL task tool handlers
// (callMCPTool, no mock) against a temp store. The bugs they cover survived
// because earlier tests mocked callMCPTool with shapes the tools never return.

let dir: string;
let out: string;

function ctx(args: string[], flags: Record<string, unknown> = {}): CommandContext {
  return { args, flags: { _: [], ...flags }, cwd: dir, interactive: false } as CommandContext;
}

async function run(
  cmd: { action?: (c: CommandContext) => Promise<CommandResult | undefined> | CommandResult | undefined },
  args: string[],
  flags: Record<string, unknown> = {},
): Promise<CommandResult> {
  return (await cmd.action!(ctx(args, flags))) as CommandResult;
}

async function createTask(description = 'test task'): Promise<string> {
  const r = await callMCPTool<{ taskId: string }>('task_create', { type: 'feature', description });
  return r.taskId;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'task-commands-c1-'));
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

describe('task status', () => {
  it('prints a real task without throwing', async () => {
    const id = await createTask('status me');
    const r = await run(statusCommand, [id]);
    expect(r.success).toBe(true);
    expect(out).toContain(id);
    expect(out).toContain('status me');
    expect(out).not.toContain('Unexpected error');
  });

  it('exits 1 for a missing task', async () => {
    const r = await run(statusCommand, ['nope']);
    expect(r.exitCode).toBe(1);
    expect(out).toContain('Task not found');
  });
});

describe('not-found paths exit 1 and never print [OK]', () => {
  it('task cancel', async () => {
    const r = await run(cancelCommand, ['nope'], { force: true });
    expect(r.exitCode).toBe(1);
    expect(out).not.toContain('[OK]');
    expect(out).toContain('Task not found');
  });

  it('task assign', async () => {
    const r = await run(assignCommand, ['nope'], { agent: 'agent-1' });
    expect(r.exitCode).toBe(1);
    expect(out).not.toContain('[OK]');
    expect(out).toContain('Task not found');
  });
});

describe('task cancel of a real task', () => {
  it('reports the previous status', async () => {
    const id = await createTask();
    const r = await run(cancelCommand, [id], { force: true });
    expect(r.success).toBe(true);
    expect(out).toContain('Previous status: pending');
  });
});

describe('task status names', () => {
  it('default list includes a task after assign (in_progress)', async () => {
    const id = await createTask();
    const a = await run(assignCommand, [id], { agent: 'agent-1' });
    expect(a.success).toBe(true);
    const r = await run(listCommand, []);
    expect(r.success).toBe(true);
    const data = r.data as { tasks: Array<{ taskId: string; status: string }> };
    expect(data.tasks.map((t) => t.taskId)).toContain(id);
  });

  it('accepts --status in_progress and the running alias', async () => {
    const id = await createTask();
    await run(assignCommand, [id], { agent: 'agent-1' });
    for (const status of ['in_progress', 'running']) {
      const r = await run(listCommand, [], { status });
      const data = r.data as { tasks: Array<{ taskId: string }> };
      expect(data.tasks.map((t) => t.taskId)).toEqual([id]);
    }
    expect(listCommand.options?.find((o) => o.name === 'status')?.choices).toContain('in_progress');
  });
});
