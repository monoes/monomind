/**
 * `mcp start` regressions:
 *  - a stdio start force-killed whatever server the shared pid file named,
 *    so a second Claude Code session took down the first one's tools;
 *  - `--tools <list>` was parsed and then ignored. It now restricts the
 *    exposed tools, and an unknown name is rejected up front.
 *
 * The server manager is mocked: nothing is started and no pid is signalled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  status: { running: false } as Record<string, unknown>,
  managerOptions: [] as unknown[],
  known: new Set(['memory_store', 'pick']),
}));

vi.mock('../mcp-server.js', () => ({
  getMCPServerStatus: async () => state.status,
  getServerManager: (options?: unknown) => {
    state.managerOptions.push(options);
    return {
      on: () => {},
      start: async () => ({ running: true, pid: process.pid }),
      stop: async () => {},
      checkHealth: async () => ({ healthy: false }),
    };
  },
}));

vi.mock('../mcp-client.js', () => ({
  listMCPTools: async () => [],
  hasTool: async (name: string) => state.known.has(name),
}));

vi.mock('../mcp-pid-owner.js', () => ({
  isMonomindMcpServer: () => true,
}));

import { startCommand } from '../commands/mcp-lifecycle.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

function ctx(flags: Record<string, unknown>): CommandContext {
  return {
    args: [],
    flags: { _: [], ...flags },
    cwd: process.cwd(),
    interactive: false,
  } as CommandContext;
}

let kills: Array<[number, unknown]>;

beforeEach(() => {
  state.status = { running: false };
  state.managerOptions = [];
  kills = [];
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: unknown) => {
    kills.push([pid, sig]);
    return true;
  }) as typeof process.kill);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  output.setOutputStream(process.stdout);
});

describe('mcp start', () => {
  it('a stdio start leaves a server another session runs alone', async () => {
    state.status = { running: true, pid: 977_777, transport: 'stdio' };

    const result = await startCommand.action!(ctx({ transport: 'stdio' }));

    expect(result).toMatchObject({ success: true });
    expect(kills).toEqual([]);
  });

  it('passes --tools to the server as a list', async () => {
    const result = await startCommand.action!(
      ctx({ transport: 'stdio', tools: 'memory_store, pick' }),
    );

    expect(result).toMatchObject({ success: true });
    expect(state.managerOptions.at(-1)).toMatchObject({ tools: ['memory_store', 'pick'] });
  });

  it('rejects an unknown tool name instead of ignoring it', async () => {
    const result = await startCommand.action!(ctx({ transport: 'stdio', tools: 'pick,nope' }));

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(state.managerOptions).toEqual([]);
  });
});
