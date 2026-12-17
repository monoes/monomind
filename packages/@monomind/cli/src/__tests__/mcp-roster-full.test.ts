import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * MONOMIND_MCP_FULL=1 is read at module load, so set it before importing
 * the client (fresh module graph via vi.resetModules).
 */
/** Graph tools docs and shipped prompts name that the default list leaves out. */
const HIDDEN_GRAPH_TOOLS = [
  'monograph_god_nodes',
  'monograph_shortest_path',
  'monograph_community',
  'monograph_cypher',
];

describe('MCP roster with MONOMIND_MCP_FULL=1', () => {
  const prev = process.env.MONOMIND_MCP_FULL;
  afterAll(() => {
    if (prev === undefined) delete process.env.MONOMIND_MCP_FULL;
    else process.env.MONOMIND_MCP_FULL = prev;
  });

  it('advertises every registered tool, including the ones hidden by default', async () => {
    process.env.MONOMIND_MCP_FULL = '1';
    vi.resetModules();
    const { listMCPTools, getAllMCPTools } = await import('../mcp-client.js');
    const names = new Set((await listMCPTools()).map((t) => t.name));
    for (const n of [
      'agent_spawn',
      'task_create',
      'system_status',
      'hooks_route',
      'browser_open',
      ...HIDDEN_GRAPH_TOOLS,
    ]) {
      expect(names.has(n), n).toBe(true);
    }
    expect(names.size).toBe((await getAllMCPTools()).length);
  });
});

describe('MCP roster with MONOGRAPH_MCP_ADVANCED=1', () => {
  afterAll(() => vi.unstubAllEnvs());

  it('advertises every graph tool beside the default roster', async () => {
    vi.stubEnv('MONOMIND_MCP_FULL', '');
    vi.stubEnv('MONOGRAPH_MCP_ADVANCED', '1');
    vi.resetModules();
    const { listMCPTools, hasTool } = await import('../mcp-client.js');
    const names = new Set((await listMCPTools()).map((t) => t.name));
    for (const n of [...HIDDEN_GRAPH_TOOLS, 'monograph_query', 'monograph_neighbors', 'pick']) {
      expect(names.has(n), n).toBe(true);
    }
    expect(names.has('browser_open')).toBe(false);
    expect(names.has('knowledge_search')).toBe(false);
    expect(await hasTool('monograph_shortest_path')).toBe(true);
  });
});
