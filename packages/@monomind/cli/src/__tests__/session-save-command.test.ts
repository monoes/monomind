/** `session save` shows the counts session_save returns (`agents`, `tasks`). */
import { afterEach, expect, it, vi } from 'vitest';

const callMCPTool = vi.fn();
vi.mock('../mcp-client.js', () => ({
  callMCPTool: (...args: unknown[]) => callMCPTool(...args),
  MCPClientError: class MCPClientError extends Error {},
}));

import { saveCommand } from '../commands/session-save.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

afterEach(() => vi.restoreAllMocks());

function run(extra: Record<string, unknown> = {}) {
  const spinner = { start: vi.fn(), succeed: vi.fn(), fail: vi.fn() };
  vi.spyOn(output, 'createSpinner').mockReturnValue(spinner as never);
  vi.spyOn(output, 'writeln').mockImplementation(() => {});
  for (const m of ['printError', 'printSuccess', 'printInfo', 'printWarning'] as const)
    vi.spyOn(output, m).mockImplementation(() => {});
  const table = vi.spyOn(output, 'printTable').mockImplementation(() => {});
  callMCPTool.mockResolvedValue({
    sessionId: 's1',
    name: 'n',
    savedAt: '2026-12-23T00:00:00.000Z',
    stats: { agents: 3, tasks: 5, memoryEntries: 0, totalSize: 10 },
    ...extra,
  });
  const ctx = { args: [], flags: { name: 'n' }, interactive: false, cwd: process.cwd() };
  return { spinner, table, done: saveCommand.action!(ctx as unknown as CommandContext) };
}

it('shows the agent and task counts', async () => {
  const { table, done } = run();
  await done;
  const rows = (
    table.mock.calls[0]![0] as unknown as { data: { property: string; value: unknown }[] }
  ).data;
  expect(rows).toContainEqual({ property: 'Agents', value: 3 });
  expect(rows).toContainEqual({ property: 'Tasks', value: 5 });
});

it('does not say "Session saved" when a store could not be saved', async () => {
  const { spinner, done } = run({ success: false, error: 'tasks store not saved: bad JSON' });
  expect(await done).toMatchObject({ success: false, exitCode: 1 });
  expect(spinner.succeed).not.toHaveBeenCalled();
});
