/**
 * CLI MCP Client — core tool roster (advertised vs. discovery-only tools)
 * Split out of mcp-client.ts (file-size sweep). Pure move.
 */

import { categoryFromToolName, ensureCategory } from './mcp-client-registry.js';
import type { MCPTool } from './mcp-tools/types.js';

/**
 * Core tool roster — the tools advertised via tools/list by default.
 * Everything else remains CALLABLE (callMCPTool/hasTool lazy-load any
 * category by name) and discoverable via monomind_tool_search, but is not
 * advertised, cutting the per-call schema payload from ~270 tools to ~20.
 * Set MONOMIND_MCP_FULL=1 to advertise all, or MONOGRAPH_MCP_ADVANCED=1 to
 * also advertise every monograph_* tool (the advanced ones exist only then).
 *
 * Issue #410: the state-file tools (agent_/task_/session_/config_/system_/
 * guidance_/hooks_, mcp_status) are no longer advertised — they only read or
 * write JSON bookkeeping and cost ~20 KB of schema per session.
 */
export const FULL_ROSTER = process.env.MONOMIND_MCP_FULL === '1';

/**
 * Lean profile (MONOMIND_MCP_PROFILE=lean): advertise only code-graph navigation, picking and
 * hidden-tool discovery. Every other core tool stays callable by name and is found through
 * monomind_tool_search, exactly like the non-core ones. MONOMIND_MCP_FULL=1 wins over it.
 */
export const LEAN_ROSTER = process.env.MONOMIND_MCP_PROFILE === 'lean' && !FULL_ROSTER;

const ALL_GRAPH_TOOLS = process.env.MONOGRAPH_MCP_ADVANCED === '1';

export const LEAN_ADVERTISED_TOOLS = new Set([
  'monograph_query',
  'monograph_brief',
  'monograph_impact',
  'monograph_context',
  'pick',
  'monomind_tool_search',
]);

export const CORE_ADVERTISED_TOOLS = new Set([
  // monograph: code-graph navigation
  'monograph_build',
  'monograph_query',
  'monograph_suggest',
  'monograph_brief',
  'monograph_impact',
  'monograph_context',
  'monograph_neighbors',
  'monograph_detect_changes',
  // agent/skill picking and hidden-tool discovery
  'pick',
  'org_skill_show',
  'monomind_tool_search',
  // document knowledge base (knowledge_remove: the generated CLAUDE.md tells
  // the model to retract stale documents with it)
  'knowledge_search',
  'knowledge_ingest',
  'knowledge_remove',
  'monodesign_detect',
  'monodesign_fix',
  'monodesign_palette',
  // memory: the Memory Loop in the generated GEMINI.md/AGENTS.md names these
  // tools directly (kg_stats for its glossary), and the Stop hook's session
  // distil request names kg_ingest.
  'memory_pattern-store',
  'memory_feedback',
  'memory_kg_ingest',
  'memory_kg_search',
  'memory_kg_stats',
]);

/** Categories that hold at least one advertised tool (loaded by ensureCoreLoaded). */
export const CORE_TOOL_CATEGORIES = new Set([...CORE_ADVERTISED_TOOLS].map(categoryFromToolName));

/** Whether a server started with `env` would list this tool (`context report`). */
export function isAdvertisedUnder(name: string, env: Record<string, unknown>): boolean {
  if (env.MONOMIND_MCP_FULL === '1') return true;
  if (env.MONOGRAPH_MCP_ADVANCED === '1' && name.startsWith('monograph_')) return true;
  return (env.MONOMIND_MCP_PROFILE === 'lean' ? LEAN_ADVERTISED_TOOLS : CORE_ADVERTISED_TOOLS).has(
    name,
  );
}

export function isCoreAdvertised(tool: MCPTool): boolean {
  if (ALL_GRAPH_TOOLS && tool.name.startsWith('monograph_')) return true;
  return (LEAN_ROSTER ? LEAN_ADVERTISED_TOOLS : CORE_ADVERTISED_TOOLS).has(tool.name);
}

let _coreLoaded = false;
export async function ensureCoreLoaded(): Promise<void> {
  if (_coreLoaded) return;
  _coreLoaded = true;
  await Promise.all([...CORE_TOOL_CATEGORIES].map((cat) => ensureCategory(cat)));
}
