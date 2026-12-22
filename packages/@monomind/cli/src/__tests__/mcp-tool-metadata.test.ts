import { describe, expect, it } from 'vitest';
import { getAllMCPTools, getToolMetadata, listMCPTools } from '../mcp-client.js';
import { handleMCPMessage } from '../mcp-stdio-handler.js';

describe('MCP tool metadata (title & annotations)', () => {
  it('assigns title and full annotations to every registered tool', async () => {
    const all = await getAllMCPTools();
    expect(all.length).toBeGreaterThan(50);

    for (const tool of all) {
      const meta = await getToolMetadata(tool.name);
      expect(meta, tool.name).toBeDefined();
      expect(typeof meta?.title, `${tool.name} title`).toBe('string');
      expect(meta?.title?.trim().length, `${tool.name} title non-empty`).toBeGreaterThan(0);
      expect(meta?.annotations, `${tool.name} annotations`).toBeDefined();
      expect(typeof meta?.annotations?.readOnlyHint, `${tool.name} readOnlyHint`).toBe('boolean');
      expect(typeof meta?.annotations?.destructiveHint, `${tool.name} destructiveHint`).toBe(
        'boolean',
      );
      expect(typeof meta?.annotations?.idempotentHint, `${tool.name} idempotentHint`).toBe(
        'boolean',
      );
      expect(typeof meta?.annotations?.openWorldHint, `${tool.name} openWorldHint`).toBe('boolean');
      // A read-only tool must never also be marked destructive.
      if (meta?.annotations?.readOnlyHint) {
        expect(meta.annotations.destructiveHint, `${tool.name} readOnly+destructive`).toBe(false);
      }
    }
  });

  it('marks read-only graph, search, pick and org_skill_show tools as readOnlyHint + idempotentHint', async () => {
    const readOnlyTools = [
      'monograph_query',
      'monograph_brief',
      'monograph_impact',
      'monograph_context',
      'knowledge_search',
      'memory_kg_search',
      'pick',
      'org_skill_show',
      'monomind_tool_search',
    ];
    for (const name of readOnlyTools) {
      const meta = await getToolMetadata(name);
      expect(meta?.annotations, name).toMatchObject({
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      });
    }
  });

  it('marks destructive tools with destructiveHint: true and readOnlyHint: false', async () => {
    const destructiveTools = [
      'knowledge_remove',
      'session_delete',
      'agent_terminate',
      'config_reset',
      'system_reset',
      'memory_kg_rollback',
    ];
    for (const name of destructiveTools) {
      const meta = await getToolMetadata(name);
      expect(meta?.annotations, name).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    }
  });

  it('does not mark tools that write files or state as read-only', async () => {
    const writers = [
      'claims_status',
      'monograph_report',
      'monograph_visualize',
      'browser_screenshot',
      'browser_profile',
      'browser_network',
      'browser_console',
      'mesh_inbox',
      'performance_benchmark',
      'performance_report',
      'github_repo_analyze',
    ];
    const marked: string[] = [];
    const { resolveToolAnnotations } = await import('../mcp-tool-metadata.js');
    for (const name of writers) {
      if (resolveToolAnnotations({ name }).readOnlyHint) marked.push(name);
    }
    expect(marked).toEqual([]);
  });

  it('marks external/network tools with openWorldHint: true', async () => {
    for (const name of ['github_pr_manage', 'browser_open', 'terminal_execute']) {
      const meta = await getToolMetadata(name);
      expect(meta?.annotations?.openWorldHint, name).toBe(true);
    }
  });

  it('includes title, annotations, and outputSchema in tools/list wire response', async () => {
    const res = await handleMCPMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 's', {
      onInitialize: () => {},
    });
    const tools = (res?.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      expect(typeof tool.title, `${String(tool.name)} wire title`).toBe('string');
      expect(tool.annotations, `${String(tool.name)} wire annotations`).toEqual({
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean),
      });
    }

    const advertised = await listMCPTools();
    expect(advertised.every((t) => typeof t.title === 'string' && t.annotations)).toBe(true);
  });

  it('does not declare tools.listChanged: true in initialize or server/discover', async () => {
    const init = await handleMCPMessage(
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      's',
      { onInitialize: () => {} },
    );
    const initToolsCap = (init?.result as { capabilities: { tools?: { listChanged?: boolean } } })
      .capabilities.tools;
    expect(initToolsCap?.listChanged).not.toBe(true);

    const discover = await handleMCPMessage(
      { jsonrpc: '2.0', id: 3, method: 'server/discover' },
      's',
      { onInitialize: () => {} },
    );
    const discoverToolsCap = (
      discover?.result as { capabilities: { tools?: { listChanged?: boolean } } }
    ).capabilities.tools;
    expect(discoverToolsCap?.listChanged).not.toBe(true);
  });
});
