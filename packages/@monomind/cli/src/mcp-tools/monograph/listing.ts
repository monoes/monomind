/**
 * The shared shape of a monograph listing (#882): one bounded page with its
 * total, how to get the rest, and one line per symbol.
 */

import type { SymbolRef } from '@monoes/monograph';

/** Rows of one list a call may ask for. */
const MAX_LIMIT = 500;
/** Rows of each list in the detailed format, unless `limit` says otherwise. */
const DETAILED_LIMIT = 100;
/** About four characters make a token: no answer passes some 8,000 of them. */
export const MAX_ANSWER_CHARS = 32_000;

export interface PageArgs {
  /** The caller's limit; each list has its own default. */
  limit?: number;
  offset: number;
  /** List only this one, to page through it. */
  category?: string;
  pathFilter?: string;
  detailed: boolean;
  /** List every test to run, not the closest page of them. */
  allTests?: boolean;
}

const whole = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value.slice(0, 4096) : undefined;

export function pageArgs(input: Record<string, unknown>): PageArgs {
  const limit = whole(input.limit);
  return {
    limit: limit ? Math.min(limit, MAX_LIMIT) : undefined,
    offset: whole(input.offset) ?? 0,
    category: nonEmpty(input.category),
    pathFilter: nonEmpty(input.pathFilter),
    detailed: input.format === 'detailed',
    allTests: input.allTests === true,
  };
}

/**
 * Input schema of the paging arguments. No descriptions: every client pays for
 * the schemas up front, and each cut list says which of these to pass.
 */
export const pageProperties = {
  limit: { type: 'number' },
  offset: { type: 'number' },
  pathFilter: { type: 'string' },
  format: { enum: ['concise', 'detailed'] },
};

export const matchesPath = (page: PageArgs, path: string | null | undefined): boolean =>
  !page.pathFilter || (path ?? '').includes(page.pathFilter);

/** The line naming the lists `pathFilter` left empty, as `[total, name]` pairs. */
export function excludedByPath(page: PageArgs, lists: Array<[number, string]>): string[] {
  if (lists.length === 0) return [];
  const named = lists.map(([total, name]) => `${total} ${name}`).join(', ');
  return [`pathFilter "${page.pathFilter}" matches none of: ${named}.`];
}

/** Rows to show of a list whose default is `fallback`, shrunk by `scale` to fit. */
export function rowsFor(page: PageArgs, fallback: number, scale: number): number {
  const asked = page.limit ?? (page.detailed ? DETAILED_LIMIT : fallback);
  return Math.max(1, Math.floor(asked * scale));
}

/** Render with fewer rows until the answer fits `maxChars`. */
export function fitted(render: (scale: number) => string, maxChars = MAX_ANSWER_CHARS): string {
  let scale = 1;
  let out = render(scale);
  while (out.length > maxChars && scale > 0.01) {
    scale *= 0.8;
    out = render(scale);
  }
  return out;
}

export const clip = (source: string, max: number): string =>
  source.length > max ? `${source.slice(0, max - 1)}…` : source;

/** Said instead of a quote from a file that is not the one indexed. */
export const CHANGED_NOTE = '(file changed since the build: not quoted, lines may be off)';

const SOURCE_CHARS = 80;
const DETAILED_SOURCE_CHARS = 200;

/** `[Label] path:Qualified.Name  L1-9  > 4: the line  nodeId=…` */
export function symbolLine(
  node: { id: string; label?: string },
  ref: SymbolRef,
  page: PageArgs,
  options: { quote?: boolean; note?: string } = {},
): string {
  const parts = [`[${node.label ?? '?'}] ${ref.id}`];
  if (ref.lines) parts.push(ref.lines);
  if (options.note) parts.push(options.note);
  if (options.quote !== false && ref.changed) {
    parts.push(CHANGED_NOTE);
  } else if (options.quote !== false && ref.source) {
    const max = page.detailed ? DETAILED_SOURCE_CHARS : SOURCE_CHARS;
    const at = ref.sourceLine ? `${ref.sourceLine}: ` : '';
    parts.push(`> ${at}${clip(ref.source, max)}`);
  }
  if (page.detailed) parts.push(`nodeId=${node.id}`);
  return parts.join('  ');
}
