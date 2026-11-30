/**
 * Arguments are checked before a handler sees them. A missing one is named in
 * an error (#882) instead of reaching a handler, which answered "Node not
 * found: undefined"; an unknown filter value or an impossible number is refused
 * instead of silently answering about nothing, or about the default.
 */

import type { MCPTool } from '../types.js';
import { _isValidDb, getDbPath, text } from './shared.js';

/** Tools that identify their symbol by any one of these. */
const ANY_OF: Record<string, string[]> = {
  monograph_context: ['name', 'nodeId'],
  monograph_impact: ['name', 'nodeId'],
  monograph_neighbors: ['name', 'nodeId'],
};

/** Arguments naming a kind of node or edge: too many values to list in a schema. */
const GRAPH_VALUES: Record<string, Record<string, 'label' | 'relation'>> = {
  monograph_query: { label: 'label' },
  monograph_neighbors: { relationFilter: 'relation' },
  monograph_shortest_path: { relations: 'relation' },
};

/** The smallest value of the numeric arguments that have one. */
const MINIMUM: Record<string, number> = {
  limit: 1,
  offset: 0,
  depth: 1,
  maxDepth: 1,
  topK: 1,
  entryPoints: 1,
  docs: 1,
};

interface Property {
  type?: string;
  description?: string;
  enum?: string[];
  items?: { enum?: string[] };
}

const given = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

class Refused extends Error {}

/** The accepted value spelled like `value` in any case. */
function oneOf(key: string, value: unknown, accepted: readonly string[]): string {
  const wanted = String(value).toLowerCase();
  const found = accepted.find((candidate) => candidate.toLowerCase() === wanted);
  if (found !== undefined) return found;
  throw new Refused(
    `"${key}" must be one of ${accepted.join(', ')} (got ${JSON.stringify(value)})`,
  );
}

/** A number, also when sent as a string. */
function numberOf(key: string, value: unknown): number {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  const minimum = MINIMUM[key] ?? Number.NEGATIVE_INFINITY;
  if (typeof number === 'number' && Number.isFinite(number) && number >= minimum) return number;
  const least = key in MINIMUM ? ` of at least ${minimum}` : '';
  throw new Refused(`"${key}" must be a number${least} (got ${JSON.stringify(value)})`);
}

/** The node labels or edge relations a filter may name, any only this graph has included. */
async function graphValues(kind: 'label' | 'relation', value: unknown): Promise<string[]> {
  const { NODE_LABELS, EDGE_RELATIONS, openDb, closeDb } = await import('@monoes/monograph');
  const known: string[] = [...(kind === 'label' ? NODE_LABELS : EDGE_RELATIONS)];
  const wanted = String(value).toLowerCase();
  if (known.some((v) => v.toLowerCase() === wanted) || !_isValidDb(getDbPath())) return known;
  const [column, table] = kind === 'label' ? ['label', 'nodes'] : ['relation', 'edges'];
  const db = openDb(getDbPath(), { fileMustExist: true });
  try {
    const rows = db.prepare(`SELECT DISTINCT ${column} AS v FROM ${table}`).all() as {
      v: string;
    }[];
    return [...new Set([...known, ...rows.map((r) => r.v)])];
  } finally {
    closeDb(db);
  }
}

/** `input` with every checked argument in its canonical form; throws {@link Refused}. */
async function checked(
  tool: string,
  properties: Record<string, Property>,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out = { ...input };
  for (const [key, property] of Object.entries(properties)) {
    const value = input[key];
    if (!given(value)) continue;
    const kind = GRAPH_VALUES[tool]?.[key];
    const list = Array.isArray(value) ? value : [value];
    if (kind) {
      const named: string[] = [];
      for (const item of list) named.push(oneOf(key, item, await graphValues(kind, item)));
      out[key] = property.type === 'array' ? named : named[0];
    } else if (property.enum) {
      out[key] = oneOf(key, value, property.enum);
    } else if (property.items?.enum) {
      const accepted = property.items.enum;
      out[key] = list.map((item) => oneOf(key, item, accepted));
    } else if (property.type === 'number') {
      out[key] = numberOf(key, value);
    } else if (property.type === 'string' && typeof value !== 'string') {
      throw new Refused(`"${key}" must be a string (got ${JSON.stringify(value)})`);
    }
  }
  return out;
}

const refusal = (message: string) => ({ ...text(message), isError: true });

export function validateArgsTool(tool: MCPTool): MCPTool {
  const schema = tool.inputSchema as {
    required?: string[];
    properties?: Record<string, Property>;
  };
  const alternatives = ANY_OF[tool.name];
  const required = (schema.required ?? []).filter((key) => !alternatives?.includes(key));
  const properties = schema.properties ?? {};
  return {
    ...tool,
    handler: async (input, context) => {
      const missing = required.filter((key) => !given(input?.[key]));
      const unnamed =
        alternatives && !alternatives.some((key) => given(input?.[key])) ? alternatives : [];
      const first = unnamed[0] ?? missing[0];
      if (first) {
        const wanted = [
          ...(unnamed.length > 0 ? [unnamed.map((key) => `"${key}"`).join(' or ')] : []),
          ...missing.map((key) => `"${key}"`),
        ];
        const hint = properties[first]?.description;
        return refusal(
          `${tool.name} needs ${wanted.join(' and ')}${hint ? ` (${first}: ${hint})` : ''}.`,
        );
      }
      let accepted: Record<string, unknown>;
      try {
        accepted = await checked(tool.name, properties, input ?? {});
      } catch (err) {
        if (err instanceof Refused) return refusal(`${tool.name}: ${err.message}.`);
        throw err;
      }
      return tool.handler(accepted, context);
    },
  };
}
