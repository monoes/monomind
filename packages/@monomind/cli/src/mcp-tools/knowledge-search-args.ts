/**
 * Argument checks of `knowledge_search`. An unknown store used to search every
 * store, and an unknown surface searched nothing and answered "no results".
 */

import type { MCPToolResult } from './types.js';

const STORES = ['project', 'global', 'all'];
const SURFACES = ['chunks', 'kg', 'rules', 'memory'];

/** The error result for a bad `store` or `surfaces`, or null when both are fine. */
export function refusedSearchArgs(input: Record<string, unknown>): MCPToolResult | null {
  const error = argError(input);
  if (!error) return null;
  return {
    content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }],
    isError: true,
  };
}

/** What is wrong, naming the accepted values. */
function argError(input: Record<string, unknown>): string | null {
  const { store, surfaces } = input;
  if (store != null && !STORES.includes(store as string))
    return `Unknown store ${JSON.stringify(store)}. Use one of: ${STORES.join(', ')}`;
  if (surfaces == null) return null;
  const accepted = `Use any of: ${SURFACES.join(', ')}`;
  if (!Array.isArray(surfaces)) return `surfaces must be an array. ${accepted}`;
  const unknown = surfaces.filter((s) => !SURFACES.includes(s));
  return unknown.length
    ? `Unknown surface(s) ${unknown.map((s) => JSON.stringify(s)).join(', ')}. ${accepted}`
    : null;
}
