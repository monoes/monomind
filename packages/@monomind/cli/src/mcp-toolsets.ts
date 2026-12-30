/**
 * Composable MCP toolsets (`--toolsets graph,memory,knowledge,orgs,mesh`) and
 * read-only mode (`--read-only`).
 *
 * Replaces the coarse `lean`/`core`/`full` env switches while keeping all old
 * env vars (`MONOMIND_MCP_PROFILE`, `MONOMIND_MCP_FULL`, `MONOGRAPH_MCP_ADVANCED`)
 * working when `--toolsets` is not specified.
 */

import {
  CATEGORY_LOADERS,
  categoryFromToolName,
  loadCategories,
  loadDisabledTools,
  TOOL_REGISTRY,
} from './mcp-client-registry.js';
import { resolveToolAnnotations, resolveToolTitle } from './mcp-tool-metadata.js';
import { isQueryScriptEnabled, QUERY_SCRIPT_TOOL_NAME } from './mcp-tools/query-script-types.js';
import type { MCPTool } from './mcp-tools/types.js';

/** Curated user-facing toolset names mapped to internal registry categories. */
export const TOOLSET_ALIASES: Record<string, string[]> = {
  graph: ['monograph'],
  memory: ['memory'],
  knowledge: ['knowledge'],
  orgs: ['org'],
  org: ['org'],
  mesh: ['mesh'],
  pick: ['pick'],
  design: ['monodesign'],
  security: ['monofence'],
  browser: ['browser'],
  github: ['github'],
  all: Object.keys(CATEGORY_LOADERS),
};

/** Toolsets that select single tools; recognised only once the tool is opted into. */
const SINGLE_TOOL_SETS: Record<string, string> = {
  'query-script': QUERY_SCRIPT_TOOL_NAME,
  codemode: QUERY_SCRIPT_TOOL_NAME,
};

export const KNOWN_TOOLSETS: readonly string[] = Array.from(
  new Set([...Object.keys(TOOLSET_ALIASES), ...Object.keys(CATEGORY_LOADERS)]),
).sort();

export interface ParsedToolsets {
  toolsets: string[];
  categories: Set<string>;
  tools: Set<string>;
  unknown: string[];
}

/**
 * Parse a comma-separated string or string array of toolset names into the
 * internal registry categories they select.
 */
export function parseToolsets(raw: string | string[] | undefined): ParsedToolsets {
  const items = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [])
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const categories = new Set<string>();
  const tools = new Set<string>();
  const unknown: string[] = [];

  for (const name of items) {
    if (Object.hasOwn(TOOLSET_ALIASES, name)) {
      for (const cat of TOOLSET_ALIASES[name]) categories.add(cat);
    } else if (Object.hasOwn(CATEGORY_LOADERS, name)) {
      categories.add(name);
    } else if (Object.hasOwn(SINGLE_TOOL_SETS, name) && isQueryScriptEnabled()) {
      tools.add(SINGLE_TOOL_SETS[name]);
    } else {
      unknown.push(name);
    }
  }

  return { toolsets: items, categories, tools, unknown };
}

/** Resolve toolsets from `MONOMIND_MCP_TOOLSETS` when no CLI flag was passed. */
export function resolveEnvToolsets(
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  const raw = env.MONOMIND_MCP_TOOLSETS;
  if (!raw?.trim()) return undefined;
  const parsed = parseToolsets(raw);
  return parsed.toolsets.length > 0 ? parsed.toolsets : undefined;
}

/** Resolve read-only mode from `MONOMIND_MCP_READ_ONLY` when no CLI flag was passed. */
export function resolveEnvReadOnly(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.MONOMIND_MCP_READ_ONLY?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** Whether `toolName` belongs to any of the requested `toolsets`. */
export function isToolInToolsets(toolName: string, toolsets: string[]): boolean {
  const { categories, tools } = parseToolsets(toolsets);
  return tools.has(toolName) || categories.has(categoryFromToolName(toolName));
}

/**
 * Load and return tool metadata for all enabled tools in the selected toolsets.
 */
export async function listToolsForToolsets(
  toolsets: string[],
): Promise<Array<Omit<MCPTool, 'handler'> & { enabled: boolean }>> {
  const { categories, tools } = parseToolsets(toolsets);
  const load = new Set([...categories, ...[...tools].map(categoryFromToolName)]);
  await loadCategories(load);
  const disabled = loadDisabledTools();

  return Array.from(TOOL_REGISTRY.values())
    .filter((tool) => {
      const cat = categoryFromToolName(tool.name);
      return (categories.has(cat) || tools.has(tool.name)) && !disabled.has(tool.name);
    })
    .map((tool) => ({
      name: tool.name,
      title: resolveToolTitle(tool),
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      annotations: resolveToolAnnotations(tool),
      ...(tool._meta ? { _meta: tool._meta } : {}),
      category: tool.category,
      tags: tool.tags,
      version: tool.version,
      cacheable: tool.cacheable,
      cacheTTL: tool.cacheTTL,
      enabled: true,
    }));
}
