// `memory_kg_rollback` is not in the default MCP tool list, so a client cannot
// call it by name. The text that sends a user to it names the CLI command that
// runs it, and that command works.

import { afterAll, describe, expect, it, vi } from 'vitest';
import { execCommand } from '../commands/mcp-tool-commands.js';
import { listMCPTools } from '../mcp-client.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

const COMMAND = 'monomind mcp exec -t memory_kg_rollback';

afterAll(() => vi.restoreAllMocks());

describe('pointer to memory_kg_rollback', () => {
  it('is a command in the advertised memory_kg_ingest text', async () => {
    const tools = await listMCPTools();
    expect(tools.map((t) => t.name)).not.toContain('memory_kg_rollback');
    const ingest = tools.find((t) => t.name === 'memory_kg_ingest');
    const properties = ingest?.inputSchema.properties as Record<string, { description: string }>;
    expect(properties.originRef.description).toContain(COMMAND);
  });

  it('runs through mcp exec', async () => {
    vi.spyOn(output, 'writeln').mockImplementation(() => {});
    vi.spyOn(output, 'printJson').mockImplementation(() => {});
    const result = await execCommand.action?.({
      args: [],
      flags: { _: [], tool: 'memory_kg_rollback', params: '{"originRef":"never-written"}' },
      cwd: process.cwd(),
      interactive: false,
    } as unknown as CommandContext);

    expect(result).toMatchObject({
      success: true,
      data: { result: { success: true, deleted: 0 } },
    });
  });
});
