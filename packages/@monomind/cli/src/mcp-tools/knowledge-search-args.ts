/**
 * Argument checks of `knowledge_search`. An unknown store used to search every
 * store, and an unknown surface searched nothing and answered "no results".
 */

import type { MCPToolResult } from './types.js';

const STORES = ['project', 'global', 'all'];
const SURFACES = ['chunks', 'kg', 'rules', 'memory'];

/** The error result for invalid `store`, `surfaces`, `paths` or `tags`, or null when valid. */
export function refusedSearchArgs(input: Record<string, unknown>): MCPToolResult | null {
  const error = argError(input);
  if (!error) return null;
  return {
    content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }],
    isError: true,
  };
}

function stringArrayError(name: string, value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return `${name} must be an array of strings`;
  const bad = value.findIndex((item) => typeof item !== 'string');
  if (bad !== -1) return `${name}[${bad}] must be a string`;
  return null;
}

/** What is wrong, naming the accepted values. */
function argError(input: Record<string, unknown>): string | null {
  const { store, surfaces, paths, tags } = input;
  if (store != null && !STORES.includes(store as string))
    return `Unknown store ${JSON.stringify(store)}. Use one of: ${STORES.join(', ')}`;
  if (surfaces != null) {
    const accepted = `Use any of: ${SURFACES.join(', ')}`;
    if (!Array.isArray(surfaces)) return `surfaces must be an array. ${accepted}`;
    const unknown = surfaces.filter((s) => !SURFACES.includes(s));
    if (unknown.length)
      return `Unknown surface(s) ${unknown.map((s) => JSON.stringify(s)).join(', ')}. ${accepted}`;
  }
  return stringArrayError('paths', paths) ?? stringArrayError('tags', tags);
}
