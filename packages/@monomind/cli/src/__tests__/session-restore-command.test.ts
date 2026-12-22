/**
 * `session restore` maps the session_restore tool result: a missing session
 * fails (exit 1) before the success spinner, a real restore shows each
 * component's status and count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const callMCPTool = vi.fn();
vi.mock('../mcp-client.js', () => ({
  callMCPTool: (...args: unknown[]) => callMCPTool(...args),
  MCPClientError: class MCPClientError extends Error {},
}));

import { restoreCommand } from '../commands/session-restore.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const ctx = (flags: Record<string, unknown> = {}): CommandContext =>
  ({
    args: ['sess-1'],
    flags: { force: true, ...flags },
    interactive: false,
    cwd: process.cwd(),
  }) as unknown as CommandContext;

describe('session restore command', () => {
  let succeed: ReturnType<typeof vi.fn>;
  let errors: string[];
  let table: unknown;

  beforeEach(() => {
    succeed = vi.fn();
    errors = [];
    table = undefined;
    vi.spyOn(output, 'createSpinner').mockReturnValue({
      start: vi.fn(),
      succeed,
      fail: vi.fn(),
    } as never);
    vi.spyOn(output, 'printError').mockImplementation((m: string) => {
      errors.push(m);
    });
    vi.spyOn(output, 'printTable').mockImplementation((t: unknown) => {
      table = t;
    });
    vi.spyOn(output, 'writeln').mockImplementation(() => {});
    vi.spyOn(output, 'printSuccess').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    callMCPTool.mockReset();
  });

  it('fails with "Session not found" when the tool reports restored:false', async () => {
    callMCPTool.mockResolvedValue({
      sessionId: 'sess-1',
      restored: false,
      error: 'Session not found',
    });
    const result = await restoreCommand.action!(ctx());
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(succeed).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('Session not found: sess-1');
  });

  it('shows per-component status and counts from the tool result', async () => {
    callMCPTool.mockResolvedValue({
      sessionId: 'sess-1',
      restored: true,
      restoredAt: '2026-01-01T00:00:00.000Z',
      components: { memory: true, agents: false, tasks: false },
      stats: { tasks: 3, agents: 2, memoryEntries: 5, totalSize: 10 },
    });
    const result = await restoreCommand.action!(ctx({ 'memory-only': true }));
    expect(result?.success).toBe(true);
    expect(succeed).toHaveBeenCalledWith('Session restored');
    expect(callMCPTool).toHaveBeenCalledWith('session_restore', {
      sessionId: 'sess-1',
      restoreMemory: true,
      restoreAgents: false,
      restoreTasks: false,
    });
    const rows = (table as { data: Array<{ component: string; status: string; count: number }> })
      .data;
    const byName = Object.fromEntries(rows.map((r) => [r.component, r]));
    expect(byName.Memory.status).toContain('Restored');
    expect(byName.Memory.count).toBe(5);
    expect(byName.Agents.status).toContain('Skipped');
    expect(byName.Tasks.status).toContain('Skipped');
  });

  it('exits non-zero when part of the session was not restored', async () => {
    callMCPTool.mockResolvedValue({
      sessionId: 'sess-1',
      restored: true,
      success: false,
      error: '1 of 1 memory entries were not written: disk full',
      components: { memory: false, agents: true, tasks: true },
      stats: { tasks: 1, agents: 1, memoryEntries: 1, totalSize: 10 },
    });
    const result = await restoreCommand.action!(ctx());
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(succeed).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('disk full');
  });
});
