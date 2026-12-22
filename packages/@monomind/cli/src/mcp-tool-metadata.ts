/**
 * MCP Tool Metadata Resolver — human-readable `title` and MCP 2025-11-25+
 * `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
 * `openWorldHint`) for every registered MCP tool.
 *
 * Tools may declare `title` and/or `annotations` directly on their `MCPTool`
 * definition; anything omitted is filled from explicit overrides or derived
 * deterministically from the tool's name and category so `tools/list` always
 * emits complete, consistent metadata.
 */

import type { MCPTool, MCPToolAnnotations } from './mcp-tools/types.js';

export type ResolvedToolAnnotations = Required<
  Pick<MCPToolAnnotations, 'readOnlyHint' | 'destructiveHint' | 'idempotentHint' | 'openWorldHint'>
>;

const ACRONYMS: Record<string, string> = {
  api: 'API',
  kg: 'KG',
  mcp: 'MCP',
  pii: 'PII',
  pr: 'PR',
  url: 'URL',
};

/** Explicit human-readable titles for high-frequency tools. */
const EXPLICIT_TITLES: Record<string, string> = {
  monograph_brief: 'Monograph Task Brief',
  monograph_impact: 'Monograph Blast Radius',
  monograph_query: 'Monograph Query',
  monograph_context: 'Monograph Symbol Context',
  monograph_neighbors: 'Monograph Neighbors',
  monograph_suggest: 'Monograph Entry-Point Suggest',
  monograph_build: 'Monograph Build Index',
  knowledge_search: 'Second Brain Search',
  knowledge_ingest: 'Second Brain Ingest',
  knowledge_remove: 'Second Brain Remove Document',
  memory_kg_search: 'Knowledge Graph Search',
  memory_kg_ingest: 'Knowledge Graph Ingest',
  memory_kg_rollback: 'Knowledge Graph Rollback',
  memory_pattern_store: 'Store Memory Pattern',
  'memory_pattern-store': 'Store Memory Pattern',
  'memory_pattern-search': 'Search Memory Patterns',
  memory_feedback: 'Memory Feedback',
  pick: 'Pick Agent or Skill',
  org_skill_show: 'Show Org Skill',
  monomind_tool_search: 'Search Hidden MCP Tools',
};

/** Explicit annotation overrides where name heuristics alone are ambiguous. */
const EXPLICIT_ANNOTATIONS: Record<string, Partial<ResolvedToolAnnotations>> = {
  // Core read-only tools
  monograph_query: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_brief: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_impact: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_context: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_neighbors: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_suggest: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_detect_changes: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  knowledge_search: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  memory_kg_search: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  'memory_pattern-search': {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  pick: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  org_skill_show: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monomind_tool_search: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  // Read-sounding names that write files or state, so --read-only must block them
  claims_status: { readOnlyHint: false },
  monograph_report: { readOnlyHint: false },
  monograph_visualize: { readOnlyHint: false },
  browser_screenshot: { readOnlyHint: false },
  browser_profile: { readOnlyHint: false },
  browser_network: { readOnlyHint: false },
  browser_console: { readOnlyHint: false },
  mesh_inbox: { readOnlyHint: false },
  performance_benchmark: { readOnlyHint: false },
  performance_report: { readOnlyHint: false },
  github_repo_analyze: { readOnlyHint: false },
  // Destructive tools
  knowledge_remove: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  memory_kg_rollback: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  session_delete: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  agent_terminate: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  config_reset: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  system_reset: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  'hooks_intelligence-reset': {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_rename: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  monodesign_fix: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  // Non-destructive writes
  knowledge_ingest: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  memory_kg_ingest: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  memory_feedback: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  'memory_pattern-store': {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  monograph_build: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_watch: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  monograph_watch_stop: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  // Open-world tools
  terminal_execute: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  browser_open: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  browser_eval: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  github_pr_manage: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

const DESTRUCTIVE_TOKEN_RE =
  /(^|[_-])(delete|remove|reset|rollback|terminate|cancel|close|kill|drop|clear|purge|steal|fix|rename)($|[_-])/;

const WRITE_TOKEN_RE =
  /(^|[_-])(create|update|set|put|post|add|store|save|ingest|import|write|build|watch|spawn|assign|complete|claim|release|handoff|rebalance|mark|send|join|leave|learn|pretrain|consolidate|optimize|init|generate|install|inject|record|serve|click|fill|type|press|check|uncheck|select|scroll|hover|back|forward|reload|emulate|open|eval|execute|feedback|batch|causal|session-start|session-end|trajectory-start|trajectory-step|trajectory-end|model-outcome|transfer|manage|workflow|track|restore|wiki_build|snapshot|export)($|[_-])/;

const READ_ONLY_TOKEN_RE =
  /(^|[_-])(get|list|search|query|read|show|info|status|health|stats|metrics|brief|impact|context|neighbors|suggest|pick|detect|analyze|scan|check|doctor|staleness|dead_code|god_nodes|route_map|api_impact|shape_check|tool_map|diff|report|visualize|wiki|community|surprises|shortest_path|cypher|augment|contracts|repos|history|patterns|who|inbox|captures|board|load|stealable|gaps|route|compare|hyperbolic|capabilities|discover|quickref|recommend|explain|palette|has_pii|is_safe|benchmark|bottleneck|profile|prioritize|console|network|screenshot|vitals|wait|title|text|url|value|controllers|recall|synthesize|tool_search)($|[_-])/;

const IDEMPOTENT_WRITE_TOKEN_RE =
  /(^|[_-])(set|put|save|build|watch|watch_stop|delete|remove|reset|terminate|cancel|close|leave|init|restore|export|consolidate)($|[_-])/;

const OPEN_WORLD_PREFIXES = ['github_', 'browser_', 'terminal_'];

/** Turn a snake_case / kebab-case tool name into a readable title. */
export function resolveToolTitle(tool: Pick<MCPTool, 'name' | 'title'>): string {
  if (tool.title && tool.title.trim().length > 0) return tool.title.trim();
  const explicit = EXPLICIT_TITLES[tool.name];
  if (explicit) return explicit;
  return tool.name
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      return ACRONYMS[lower] ?? lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

/** Resolve complete MCP tool annotations for any registered tool. */
export function resolveToolAnnotations(
  tool: Pick<MCPTool, 'name' | 'annotations'>,
): ResolvedToolAnnotations {
  const name = tool.name.toLowerCase();
  const openWorldDefault =
    OPEN_WORLD_PREFIXES.some((p) => name.startsWith(p)) ||
    name === 'platforms_doctor' ||
    name === 'agent_spawn';

  let readOnlyDefault: boolean;
  let destructiveDefault: boolean;
  let idempotentDefault: boolean;

  if (DESTRUCTIVE_TOKEN_RE.test(name)) {
    readOnlyDefault = false;
    destructiveDefault = true;
    idempotentDefault = IDEMPOTENT_WRITE_TOKEN_RE.test(name);
  } else if (WRITE_TOKEN_RE.test(name)) {
    readOnlyDefault = false;
    destructiveDefault = false;
    idempotentDefault = IDEMPOTENT_WRITE_TOKEN_RE.test(name);
  } else if (READ_ONLY_TOKEN_RE.test(name)) {
    readOnlyDefault = true;
    destructiveDefault = false;
    idempotentDefault = true;
  } else {
    // Conservative fallback: unknown tools are not assumed read-only.
    readOnlyDefault = false;
    destructiveDefault = false;
    idempotentDefault = false;
  }

  const override = EXPLICIT_ANNOTATIONS[tool.name];
  const declared = tool.annotations;

  const readOnlyHint = declared?.readOnlyHint ?? override?.readOnlyHint ?? readOnlyDefault;
  const destructiveHint = readOnlyHint
    ? false
    : (declared?.destructiveHint ?? override?.destructiveHint ?? destructiveDefault);
  const idempotentHint = declared?.idempotentHint ?? override?.idempotentHint ?? idempotentDefault;
  const openWorldHint = declared?.openWorldHint ?? override?.openWorldHint ?? openWorldDefault;

  return {
    readOnlyHint,
    destructiveHint,
    idempotentHint,
    openWorldHint,
  };
}
