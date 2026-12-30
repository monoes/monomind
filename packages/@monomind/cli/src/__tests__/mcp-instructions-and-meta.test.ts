import { describe, expect, it } from 'vitest';
import { handleMCPMessage } from '../mcp-stdio-handler.js';

describe('DEF-10: MCP server instructions and alwaysLoad tool metadata', () => {
  it('initialize returns non-empty instructions under 4096 characters', async () => {
    const res = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test' } },
      },
      'def10-init',
      { onInitialize: () => {} },
    );
    const instructions = (res?.result as { instructions?: unknown } | undefined)?.instructions;
    expect(typeof instructions).toBe('string');
    expect((instructions as string).trim().length).toBeGreaterThan(0);
    expect((instructions as string).length).toBeLessThan(4096);
  });

  it('server/discover returns non-empty instructions under 4096 characters', async () => {
    const res = await handleMCPMessage(
      { jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} },
      'def10-discover',
    );
    const instructions = (res?.result as { instructions?: unknown } | undefined)?.instructions;
    expect(typeof instructions).toBe('string');
    expect((instructions as string).trim().length).toBeGreaterThan(0);
    expect((instructions as string).length).toBeLessThan(4096);
  });

  it('tools/list sets anthropic/alwaysLoad on exactly monograph_brief, monograph_impact, and pick', async () => {
    const res = await handleMCPMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      'def10-list',
    );
    const tools = (
      res?.result as { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> }
    )?.tools;
    expect(Array.isArray(tools)).toBe(true);

    const alwaysLoaded = (tools ?? [])
      .filter((t) => t._meta?.['anthropic/alwaysLoad'] === true)
      .map((t) => t.name)
      .sort();
    expect(alwaysLoaded).toEqual(['monograph_brief', 'monograph_impact', 'pick']);
  });

  it('tools/list preserves _meta through allowlist and toolsets paths', async () => {
    const allowRes = await handleMCPMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
      'def10-allow',
      { tools: ['monograph_brief', 'monograph_query'] },
    );
    const allowTools = (
      allowRes?.result as { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> }
    )?.tools;
    expect(allowTools?.find((t) => t.name === 'monograph_brief')?._meta).toEqual({
      'anthropic/alwaysLoad': true,
    });
    expect(allowTools?.find((t) => t.name === 'monograph_query')?._meta).toBeUndefined();

    const tsRes = await handleMCPMessage(
      { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} },
      'def10-toolsets',
      { toolsets: ['graph', 'pick'] },
    );
    const tsTools = (
      tsRes?.result as { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> }
    )?.tools;
    const tsAlways = (tsTools ?? [])
      .filter((t) => t._meta?.['anthropic/alwaysLoad'] === true)
      .map((t) => t.name)
      .sort();
    expect(tsAlways).toEqual(['monograph_brief', 'monograph_impact', 'pick']);
  });
});
