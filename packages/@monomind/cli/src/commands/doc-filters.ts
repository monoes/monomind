/**
 * Library filter flags (RCL-09), shared by `doc list` and `doc search`.
 *
 * One definition of the facets, so the two surfaces cannot drift into
 * meaning different things by `--site`.
 *
 * @module v1/cli/commands/doc-filters
 */

import { hasDocumentFilter } from '../knowledge/document-filter.js';
import type { LibraryFilter } from '../knowledge/library.js';
import type { CommandContext, CommandOption } from '../types.js';

/**
 * Repeated flags arrive as arrays, a single one as a string, and `--tag a,b`
 * is the shorthand people type anyway; all three land as a list here.
 */
export const FILTER_OPTIONS: CommandOption[] = [
  {
    name: 'path',
    description: 'Filter by path prefix (repeatable; whole segments)',
    type: 'array',
  },
  {
    name: 'site',
    description: 'Filter by site — a bare domain covers its subdomains',
    type: 'array',
  },
  { name: 'tag', description: 'Filter by capture tag (repeatable)', type: 'array' },
  { name: 'collection', description: 'Filter by collection', type: 'array' },
  {
    name: 'source',
    description: 'Filter by capture source: extension | monobrowse | crawl',
    type: 'array',
  },
  {
    name: 'since',
    description: 'Captured on or after: 2026-09-01, or an age like 7d',
    type: 'string',
  },
  {
    name: 'until',
    description: 'Captured on or before: 2026-09-20, or an age like 1d',
    type: 'string',
  },
  { name: 'captured', description: 'Only pages captured from the web', type: 'boolean' },
  // A substring filter over title, URL, path and note — for finding a shelf of
  // the library by name. It is NOT a URL lookup: an exact "is this page
  // saved?" is `doc lookup`, which matches on capture identity rather than on
  // a substring, and answers with the note as well.
  { name: 'text', description: 'Substring match over title, URL, path and note', type: 'string' },
];

export function flagList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value : [value];
  return raw
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Paths may legitimately contain commas, so repeated `--path` values are never
 *  comma-split. An explicit empty value yields `[]` (fail closed). */
export function pathFlagList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value : [value];
  return raw.map((v) => (typeof v === 'string' ? v : '')).filter((v) => v.trim().length > 0);
}

export function libraryFilterFromFlags(ctx: CommandContext): LibraryFilter {
  const pathList = pathFlagList(ctx.flags.path);
  const site = flagList(ctx.flags.site);
  const tag = flagList(ctx.flags.tag);
  const collection = flagList(ctx.flags.collection);
  const source = flagList(ctx.flags.source);
  return {
    ...(pathList !== undefined ? { path: pathList } : {}),
    ...(site !== undefined ? { site } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(collection !== undefined ? { collection } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(ctx.flags.since ? { since: String(ctx.flags.since) } : {}),
    ...(ctx.flags.until ? { until: String(ctx.flags.until) } : {}),
    ...(ctx.flags.captured === true ? { capturedOnly: true } : {}),
    ...(ctx.flags.text ? { text: String(ctx.flags.text) } : {}),
  };
}

export const hasFilter = (f: LibraryFilter): boolean => hasDocumentFilter(f);
