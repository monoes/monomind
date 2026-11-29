/**
 * Missing arguments are named in an error (#882) instead of reaching a handler,
 * which answered "Node not found: undefined".
 */

import type { MCPTool } from '../types.js';
import { text } from './shared.js';

/** Tools that identify their symbol by any one of these. */
const ANY_OF: Record<string, string[]> = {
  monograph_context: ['name', 'nodeId'],
  monograph_impact: ['name', 'nodeId'],
  monograph_neighbors: ['name', 'nodeId'],
};

const given = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

export function validateArgsTool(tool: MCPTool): MCPTool {
  const schema = tool.inputSchema as {
    required?: string[];
    properties?: Record<string, { description?: string }>;
  };
  const alternatives = ANY_OF[tool.name];
  const required = (schema.required ?? []).filter((key) => !alternatives?.includes(key));
  if (required.length === 0 && !alternatives) return tool;
  return {
    ...tool,
    handler: async (input, context) => {
      const missing = required.filter((key) => !given(input?.[key]));
      const unnamed =
        alternatives && !alternatives.some((key) => given(input?.[key])) ? alternatives : [];
      const first = unnamed[0] ?? missing[0];
      if (!first) return tool.handler(input, context);
      const wanted = [
        ...(unnamed.length > 0 ? [unnamed.map((key) => `"${key}"`).join(' or ')] : []),
        ...missing.map((key) => `"${key}"`),
      ];
      const hint = schema.properties?.[first]?.description;
      return {
        ...text(`${tool.name} needs ${wanted.join(' and ')}${hint ? ` (${first}: ${hint})` : ''}.`),
        isError: true,
      };
    },
  };
}
