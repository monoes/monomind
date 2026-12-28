/**
 * CLI MCP Client — core tool roster (advertised vs. discovery-only tools)
 * Split out of mcp-client.ts (file-size sweep). Pure move.
 */

import { categoryFromToolName, ensureCategory } from './mcp-client-registry.js';
import { isQueryScriptEnabled, QUERY_SCRIPT_TOOL_NAME } from './mcp-tools/query-script-types.js';
import type { MCPTool } from './mcp-tools/types.js';

/**
 * Advertised tool roster: which tools `tools/list` offers. Everything else
 * remains CALLABLE (callMCPTool/hasTool lazy-load any category by name) and
 * discoverable via monomind_tool_search, it just costs no schema payload.
 *
 * MONOMIND_MCP_PROFILE picks the roster (read at module load):
 *   lean (default) - the tools of LEAN_ADVERTISED_TOOLS: the 6 of #892 (on 30 real tasks the
 *                    22-tool set cost 25k-27k more tokens per trial for no accuracy gain)
 *                    plus the tools the shipped instructions and hooks tell the agent to call
 *   core           - the 22 tools of CORE_ADVERTISED_TOOLS, the default before #892
 *   full           - every registered tool, same as MONOMIND_MCP_FULL=1
 * MONOMIND_MCP_FULL=1 wins over the profile. MONOGRAPH_MCP_ADVANCED=1 also
 * advertises every monograph_* tool (the advanced ones exist only then).
 *
 * Issue #410: the state-file tools (agent_/task_/session_/config_/system_/
 * guidance_/hooks_, mcp_status) are never advertised outside full — they only
 * read or write JSON bookkeeping and cost ~20 KB of schema per session.
 */
export type McpProfile = 'lean' | 'core' | 'full';

export function resolveProfile(env: Record<string, unknown>): McpProfile {
  if (env.MONOMIND_MCP_FULL === '1') return 'full';
  const profile = env.MONOMIND_MCP_PROFILE;
  return profile === 'core' || profile === 'full' ? profile : 'lean';
}

const PROFILE = resolveProfile(process.env);
export const FULL_ROSTER = PROFILE === 'full';
export const LEAN_ROSTER = PROFILE === 'lean';

const ALL_GRAPH_TOOLS = process.env.MONOGRAPH_MCP_ADVANCED === '1';
const QUERY_SCRIPT_ENABLED = isQueryScriptEnabled(process.env);

/**
 * Default roster: code-graph navigation, picking and hidden-tool discovery (the
 * 6 of #892), plus every other tool the shipped instruction text and hooks name
 * as callable. Claude Code can only call what tools/list advertises, so a tool
 * named there but hidden is a dead instruction; mcp-roster-instructions.test.ts
 * keeps the two in step.
 */
export const LEAN_ADVERTISED_TOOLS = new Set([
  'monograph_query',
  'monograph_brief',
  'monograph_impact',
  'monograph_context',
  'pick',
  'monomind_tool_search',
  // [PICK] hook line, mastermind commands, jev catalog: read an Org skill
  'org_skill_show',
  // generated CLAUDE.md Second Brain section, route-handler hint, mastermind routing
  'knowledge_search',
  'knowledge_ingest',
  'knowledge_remove',
  // Memory Loop (GEMINI.md/AGENTS.md/Kimi), Stop-hook kg-distill request,
  // and cross-host project core memory (.monomind/memory/core.md)
  'memory_core_patch',
  'memory_kg_search',
  'memory_kg_ingest',
  'memory_feedback',
  'memory_pattern-store',
  'memory_pattern-search',
]);

/** The MONOMIND_MCP_PROFILE=core roster, which was the default before #892. */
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
  'memory_core_patch',
  'memory_pattern-store',
  'memory_feedback',
  'memory_kg_ingest',
  'memory_kg_search',
  'memory_kg_stats',
]);

/** Categories that hold at least one advertised tool (loaded by ensureCoreLoaded). */
export const CORE_TOOL_CATEGORIES = new Set(
  [...(LEAN_ROSTER ? LEAN_ADVERTISED_TOOLS : CORE_ADVERTISED_TOOLS)].map(categoryFromToolName),
);

/** Whether a server started with `env` would list this tool (`context report`). */
export function isAdvertisedUnder(name: string, env: Record<string, unknown>): boolean {
  const profile = resolveProfile(env);
  if (profile === 'full') return true;
  if (env.MONOGRAPH_MCP_ADVANCED === '1' && name.startsWith('monograph_')) return true;
  if (name === QUERY_SCRIPT_TOOL_NAME && isQueryScriptEnabled(env)) return true;
  return (profile === 'core' ? CORE_ADVERTISED_TOOLS : LEAN_ADVERTISED_TOOLS).has(name);
}

export function isCoreAdvertised(tool: MCPTool): boolean {
  if (ALL_GRAPH_TOOLS && tool.name.startsWith('monograph_')) return true;
  if (tool.name === QUERY_SCRIPT_TOOL_NAME && QUERY_SCRIPT_ENABLED) return true;
  return (LEAN_ROSTER ? LEAN_ADVERTISED_TOOLS : CORE_ADVERTISED_TOOLS).has(tool.name);
}

let _coreLoaded = false;
let _coreLoading: Promise<void> | undefined;
export async function ensureCoreLoaded(): Promise<void> {
  if (_coreLoaded) return;
  if (_coreLoading) return _coreLoading;
  const promise = (async () => {
    try {
      await Promise.all([...CORE_TOOL_CATEGORIES].map((cat) => ensureCategory(cat)));
      _coreLoaded = true;
    } finally {
      _coreLoading = undefined;
    }
  })();
  _coreLoading = promise;
  return promise;
}
