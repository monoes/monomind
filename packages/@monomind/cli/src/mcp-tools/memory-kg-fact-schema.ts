/**
 * Input contract for the fact fields of the memory_kg_* tools: supersession
 * (#905: `singleValued`, `qualifier`, `supersedes`, `invalidate`, and the
 * `includeHistory` / `asOf` search options) and source chunks (#907:
 * `chunkIds`).
 */

import { MAX_CHUNKS_PER_CLAIM } from '../memory/memory-kg-model.js';
import { validateMcpString as validateString } from '../utils/input-guards.js';

const MAX_NAME = 500;
const MAX_REFS = 100;

// Terse on purpose: these ship in the core tool list, which has a byte budget.
const factRefSchema = {
  type: 'object',
  properties: {
    source: { type: 'string' },
    relation: { type: 'string' },
    target: { type: 'string' },
  },
  required: ['source', 'relation', 'target'],
};

export const edgeFactProperties = {
  singleValued: {
    type: 'boolean',
    description: 'One current target per source+relation: a new one closes the old',
  },
  qualifier: { type: 'string' },
  supersedes: { type: 'array', items: factRefSchema, description: 'Facts this replaces' },
  chunkIds: { type: 'array', items: { type: 'string' } },
};

export const invalidateSchema = {
  type: 'array',
  items: factRefSchema,
  description: 'Facts no longer true',
};

export const searchHistoryProperties = {
  includeHistory: { type: 'boolean', description: 'Include closed facts' },
  asOf: { type: 'string', description: 'Facts holding at this ISO time' },
};

const text = (v: unknown): boolean => Boolean(validateString(v, 'value', MAX_NAME));
const absent = (v: unknown): boolean => v === undefined || v === null || v === '';

/** Why `item` is not a usable fact reference, or null. `relation` is checked
 *  by the caller's label rule. */
export function checkFactRef(item: unknown, relationOk: (r: string) => boolean): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'must be an object';
  const o = item as Record<string, unknown>;
  for (const field of ['source', 'relation', 'target'])
    if (!text(o[field])) return `${field} must be a non-empty string`;
  if (!relationOk(String(o.relation).trim()))
    return 'relation must be a label such as "uses" or "owned_by"';
  for (const field of ['qualifier', 'sourceType', 'targetType'])
    if (!absent(o[field]) && !text(o[field])) return `${field} must be a string`;
  return null;
}

/** Why an edge's fact fields are unusable, or null. */
export function checkEdgeFactFields(
  edge: Record<string, unknown>,
  relationOk: (r: string) => boolean,
): string | null {
  const { singleValued, qualifier, supersedes, chunkIds } = edge;
  if (
    chunkIds !== undefined &&
    chunkIds !== null &&
    !(Array.isArray(chunkIds) && chunkIds.length <= MAX_CHUNKS_PER_CLAIM && chunkIds.every(text))
  )
    return `chunkIds must be an array of at most ${MAX_CHUNKS_PER_CLAIM} search result ids or chunk keys`;
  if (singleValued !== undefined && typeof singleValued !== 'boolean')
    return 'singleValued must be a boolean';
  if (!absent(qualifier) && !text(qualifier)) return 'qualifier must be a string';
  if (supersedes === undefined || supersedes === null) return null;
  if (!Array.isArray(supersedes) || supersedes.length > MAX_REFS)
    return `supersedes must be an array of at most ${MAX_REFS} fact references`;
  for (const ref of supersedes) {
    const reason = checkFactRef(ref, relationOk);
    if (reason) return `supersedes: ${reason}`;
  }
  return null;
}

/** `asOf` as ms since epoch: undefined when not given, null when unreadable. */
export function parseAsOf(value: unknown): number | undefined | null {
  if (absent(value)) return undefined;
  const time =
    typeof value === 'number' || /^\d+$/.test(String(value))
      ? Number(value)
      : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}
