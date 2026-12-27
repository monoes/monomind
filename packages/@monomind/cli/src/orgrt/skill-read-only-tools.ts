/**
 * Fail-closed allow list of read-only monomind MCP tools that an org role may
 * receive from a skill's `tools:` frontmatter: the read-only tools declared by
 * bundled org skills (excluding `monodesign_fix`) plus the read-only tools from
 * the default advertised MCP roster (`LEAN_ADVERTISED_TOOLS`).
 */
export const SKILL_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'knowledge_search',
  'memory_kg_search',
  'memory_pattern-search',
  'monodesign_detect',
  'monodesign_palette',
  'monograph_brief',
  'monograph_context',
  'monograph_impact',
  'monograph_neighbors',
  'monograph_query',
  'monograph_suggest',
  'monomind_tool_search',
  'org_skill_show',
  'pick',
]);
