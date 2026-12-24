import { describe, expect, it, vi } from 'vitest';
import { startCommand } from '../commands/mcp-lifecycle.js';
import { handleMCPMessage } from '../mcp-stdio-handler.js';
import { parseToolsets } from '../mcp-toolsets.js';

describe('MCP composable --toolsets and --read-only', () => {
  it('declares --toolsets and --read-only options on `mcp start`', () => {
    const names = (startCommand.options ?? []).map((o) => o.name);
    expect(names).toContain('toolsets');
    expect(names).toContain('read-only');
  });

  it('filters tools/list to the requested toolsets (graph, knowledge)', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 's', {
      toolsets: ['graph', 'knowledge'],
      onInitialize: () => {},
    });
    const tools = (res?.result as { tools: Array<{ name: string }> }).tools;
    const names = tools.map((t) => t.name);

    expect(names).toContain('monograph_brief');
    expect(names).toContain('monograph_impact');
    expect(names).toContain('knowledge_search');
    expect(names).toContain('knowledge_remove');
    expect(names.some((n) => n.startsWith('memory_'))).toBe(false);
    expect(names.some((n) => n.startsWith('mesh_'))).toBe(false);
  });

  it('supports orgs and mesh toolsets', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 's', {
      toolsets: ['orgs', 'mesh'],
      onInitialize: () => {},
    });
    const names = (res?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

    expect(names).toContain('org_skill_show');
    expect(names).toContain('mesh_inbox');
    expect(names).toContain('mesh_send');
    expect(names.some((n) => n.startsWith('monograph_'))).toBe(false);
  });

  it('blocks tools/call outside the configured toolsets', async () => {
    const res = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mesh_who', arguments: {} },
      },
      's',
      { toolsets: ['graph'], onInitialize: () => {} },
    );
    expect(res?.error?.code).toBe(-32601);
  });

  it('filters tools/list to read-only tools when readOnly is true', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, 's', {
      readOnly: true,
      onInitialize: () => {},
    });
    const tools = (
      res?.result as {
        tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
      }
    ).tools;
    const names = tools.map((t) => t.name);

    expect(names).toContain('monograph_brief');
    expect(names).toContain('knowledge_search');
    expect(names).toContain('pick');
    expect(names).not.toContain('knowledge_ingest');
    expect(names).not.toContain('knowledge_remove');
    expect(names).not.toContain('memory_kg_ingest');
    expect(names).not.toContain('memory_pattern-store');
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
    }
  });

  it('composes toolsets and readOnly together', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, 's', {
      toolsets: ['graph', 'knowledge'],
      readOnly: true,
      onInitialize: () => {},
    });
    const names = (res?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

    expect(names).toContain('monograph_brief');
    expect(names).toContain('monograph_impact');
    expect(names).toContain('knowledge_search');
    expect(names).not.toContain('monograph_build');
    expect(names).not.toContain('knowledge_ingest');
    expect(names).not.toContain('knowledge_remove');
  });

  it('refuses non-read-only tools/call when readOnly is true', async () => {
    const res = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'knowledge_remove', arguments: { path: 'x' } },
      },
      's',
      { readOnly: true, onInitialize: () => {} },
    );
    expect(res?.error).toBeDefined();
    expect(res?.error?.message).toMatch(/read-only/i);
  });

  it('honours MONOMIND_MCP_READ_ONLY when the server passes readOnly: false', async () => {
    vi.stubEnv('MONOMIND_MCP_READ_ONLY', '1');
    try {
      const res = await handleMCPMessage({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, 's', {
        readOnly: false,
        onInitialize: () => {},
      });
      const names = (res?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(names).toContain('monograph_brief');
      expect(names).not.toContain('knowledge_remove');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports Object.prototype member names as unknown toolsets', () => {
    expect(parseToolsets('constructor,toString').unknown).toEqual(['constructor', 'tostring']);
  });

  it('lists only the --tools entries that are also in --toolsets', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, 's', {
      tools: ['pick', 'monograph_brief'],
      toolsets: ['graph'],
      onInitialize: () => {},
    });
    const names = (res?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toEqual(['monograph_brief']);
  });
});
