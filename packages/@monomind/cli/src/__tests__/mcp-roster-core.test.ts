import { afterAll, describe, expect, it, vi } from 'vitest';

/** MONOMIND_MCP_PROFILE is read at module load, so set it before importing the client. */
describe('MCP roster with MONOMIND_MCP_PROFILE=core', () => {
  const prev = process.env.MONOMIND_MCP_PROFILE;
  afterAll(() => {
    if (prev === undefined) delete process.env.MONOMIND_MCP_PROFILE;
    else process.env.MONOMIND_MCP_PROFILE = prev;
  });

  it('advertises the 22-tool core roster that was the default before #892', async () => {
    process.env.MONOMIND_MCP_PROFILE = 'core';
    vi.resetModules();
    const { listMCPTools } = await import('../mcp-client.js');
    const { CORE_ADVERTISED_TOOLS } = await import('../mcp-client-roster.js');
    const names = new Set((await listMCPTools()).map((t) => t.name));
    expect([...names].sort()).toEqual([...CORE_ADVERTISED_TOOLS].sort());
    expect(names.has('monograph_build')).toBe(true);
    expect(names.has('memory_kg_search')).toBe(true);
    expect(names.has('browser_open')).toBe(false);
  });

  it('advertises everything with MONOMIND_MCP_PROFILE=full, like MONOMIND_MCP_FULL=1', async () => {
    process.env.MONOMIND_MCP_PROFILE = 'full';
    vi.resetModules();
    const { listMCPTools, getAllMCPTools } = await import('../mcp-client.js');
    const names = new Set((await listMCPTools()).map((t) => t.name));
    expect(names.has('browser_open')).toBe(true);
    expect(names.size).toBe((await getAllMCPTools()).length);
  });
});
