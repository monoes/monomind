import { describe, expect, it } from 'vitest';
import { callMCPTool, hasTool, listMCPTools, searchNonCoreTools } from '../mcp-client.js';

/**
 * The default `tools/list` advertises the lean roster (#892; issue #410 started
 * the shrink): the 6 graph, pick and discovery tools plus the 9 tools the shipped
 * instructions and hooks tell the agent to call. Every other tool stays callable by name and
 * discoverable via monomind_tool_search. MONOMIND_MCP_PROFILE=core restores the
 * previous 22-tool roster and MONOMIND_MCP_FULL=1 (or PROFILE=full) the whole
 * registry, but those env vars are read at module load: these tests run in the
 * default mode; mcp-roster-core.test.ts, mcp-roster-full.test.ts and
 * mcp-roster-lean.test.ts cover the others.
 */
const DEFAULT_ROSTER = [
  'monograph_brief',
  'monograph_context',
  'monograph_impact',
  'monograph_query',
  'monomind_tool_search',
  'pick',
  'knowledge_ingest',
  'knowledge_remove',
  'knowledge_search',
  'memory_core_patch',
  'memory_feedback',
  'memory_kg_ingest',
  'memory_kg_search',
  'memory_pattern-search',
  'memory_pattern-store',
  'org_skill_show',
].sort();

/** Tools the 22-tool roster advertised that the default no longer does. */
const NOW_HIDDEN = [
  'monograph_build',
  'monograph_suggest',
  'monograph_neighbors',
  'monograph_detect_changes',
  'monodesign_detect',
  'monodesign_fix',
  'monodesign_palette',
  'memory_kg_stats',
  'memory_kg_rollback',
];

const PLACEBO_PREFIXES = [
  'agent_',
  'task_',
  'session_',
  'config_',
  'system_',
  'guidance_',
  'hooks_',
];

describe('MCP core-roster filter', () => {
  it('advertises exactly the lean roster by default', async () => {
    const names = (await listMCPTools()).map((t) => t.name).sort();
    expect(names).toEqual(DEFAULT_ROSTER);
  });

  it('keeps the other monograph and monodesign tools callable by name', async () => {
    const names = new Set((await listMCPTools()).map((t) => t.name));
    for (const name of NOW_HIDDEN) {
      expect(names.has(name), name).toBe(false);
      expect(await hasTool(name), name).toBe(true);
    }
  });

  it('finds the hidden monograph tools through monomind_tool_search', async () => {
    const hits = await searchNonCoreTools('monograph neighbors', undefined, 5);
    expect(hits.some((t) => t.name === 'monograph_neighbors')).toBe(true);
  });

  it('does not advertise state-file tools (agent_/task_/session_/config_/system_/guidance_/hooks_, mcp_status)', async () => {
    const names = (await listMCPTools()).map((t) => t.name);
    const leaked = names.filter((n) => PLACEBO_PREFIXES.some((p) => n.startsWith(p)));
    expect(leaked).toEqual([]);
    expect(names).not.toContain('mcp_status');
    // Non-core categories stay unadvertised too.
    expect(names).not.toContain('browser_open');
    expect(names).not.toContain('github_pr_manage');
  });

  it('keeps the advertised schema payload under a byte budget', async () => {
    const tools = await listMCPTools();
    const payload = JSON.stringify({
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    });
    expect(tools.length).toBe(DEFAULT_ROSTER.length);
    expect(Buffer.byteLength(payload)).toBeLessThan(12_000);
  });

  it('keeps hidden tools callable by name', async () => {
    expect(await hasTool('system_info')).toBe(true);
    const result = await callMCPTool<Record<string, unknown>>('system_info', {});
    expect(result).toBeDefined();
  });

  it('makes non-core tools discoverable via searchNonCoreTools', async () => {
    const browserHits = await searchNonCoreTools('browser open page navigate', undefined, 5);
    expect(browserHits.some((t) => t.name === 'browser_open')).toBe(true);
    for (const t of browserHits) {
      expect(t.inputSchema).toBeDefined();
      expect(t.category).toBe('browser');
    }
    // Newly hidden state-file tools are discoverable as well.
    const agentHits = await searchNonCoreTools('spawn agent', 'agent', 5);
    expect(agentHits.some((t) => t.name === 'agent_spawn')).toBe(true);
  });
});
