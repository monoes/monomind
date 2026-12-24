/**
 * Excerpts — the part of a chunk that is returned or injected for a query (#899).
 *
 * A stored chunk is an enrichment prefix (section line, document summary) in
 * front of the raw text of its span, and the matched passage can sit anywhere
 * in about 3,200 characters of it. So the excerpt is cut from the raw text, with
 * frontmatter and HTML removed, as the window that covers the query best.
 *
 * Pure string work apart from `excerptForHit`, which reads the full stored
 * chunk (search results carry only its capped head).
 *
 * @module v1/cli/knowledge/excerpt
 */

import * as path from 'node:path';
import { parseSpanTag } from './citation.js';
import { STALE_NOTICE, STALE_TAG } from './document-stale.js';

/** What search has always served per hit: the bridge caps result content here. */
export const SEARCH_EXCERPT_CHARS = 500;
const SECTION_MAX_CHARS = 160;
/** Context kept in front of the first matched word. */
const LEAD_MAX_CHARS = 80;
const ELLIPSIS = '…';

const SECTION_LINE_RE = /^§ ([^\n]*)\n?/;
const FRONTMATTER_RE = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

const HTML_TAGS =
  'a|abbr|article|aside|audio|b|big|blockquote|body|br|button|caption|center|cite|code|col|colgroup|' +
  'dd|del|details|dfn|div|dl|dt|em|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|' +
  'i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|noscript|ol|p|picture|pre|q|s|' +
  'samp|section|small|source|span|strong|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|title|' +
  'tr|u|ul|var|video|path|g|defs|rect|circle';

/** Alternatives are tried at each position, so code (kept) hides markup in it. */
const MARKUP_RE = new RegExp(
  [
    // 1: fenced code block, 2: its fence
    '(^[ \\t]{0,3}(`{3,}|~{3,})[^\\n]*(?:\\n[\\s\\S]*?(?:^[ \\t]{0,3}\\2[`~]*[ \\t]*$|(?![\\s\\S]))))',
    // 3: inline code
    '(`[^`\\n]+`)',
    '<!--[\\s\\S]*?(?:-->|(?![\\s\\S]))',
    '<(script|style)\\b[\\s\\S]*?(?:</\\4\\s*>|(?![\\s\\S]))',
    `</?(?:${HTML_TAGS})(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`,
    '<![A-Za-z][^<>]*>',
  ].join('|'),
  'gm',
);

/** `text` without HTML markup and comments; code is left as written. */
export function stripHtml(text: string): string {
  return text.replace(MARKUP_RE, (_m, fence, _mark, inline) => fence ?? inline ?? ' ');
}

/** `text` without a leading YAML frontmatter block. */
export function stripFrontmatter(text: string): string {
  const m = FRONTMATTER_RE.exec(text);
  return m && /^[\w.-]+\s*:/m.test(m[1]) ? text.slice(m[0].length) : text;
}

function tidy(text: string): string {
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]*(?:\n[ \t]*)+/g, '\n\n')
    .trim();
}

/**
 * A stored chunk as its section path and its raw text. The span tag says how
 * long the raw text is, so whatever precedes it is enrichment; chunks without
 * one lose their section line only.
 */
function splitChunk(content: string, tags: readonly string[] | undefined) {
  const text = content.replace(/\r\n/g, '\n');
  const section = SECTION_LINE_RE.exec(text);
  const span = parseSpanTag(tags);
  const rawLength = span ? span.endChar - span.startChar : 0;
  let raw = section ? text.slice(section[0].length) : text;
  if (section && rawLength > 0 && rawLength <= raw.length) raw = text.slice(-rawLength);
  if (!span || span.startChar === 0) raw = stripFrontmatter(raw);
  return {
    section: section ? stripHtml(section[1]).replace(/\s+/g, ' ').trim() : '',
    raw: tidy(stripHtml(raw)),
  };
}

// ── Window selection ───────────────────────────────────────────────

const STOP_WORDS = new Set(
  (
    'a about an and any are as at be been but by can could did do does for from had has have how ' +
    'i if in into is it its me my of on or our should so than that the their them then there ' +
    'these they this those to us was we were what when where which who whom why will with would ' +
    'you your please'
  ).split(' '),
);
const WORD_RE = /[\p{L}\p{N}]+/gu;

const stem = (word: string): string =>
  word.length > 4 ? word.replace(/(?:ing|ed|es|s)$/, '') : word;

interface Match {
  start: number;
  end: number;
  term: string;
}

function matchesIn(text: string, query: string): Match[] {
  const terms = [...new Set(query.toLowerCase().match(WORD_RE) ?? [])]
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t))
    .map((term) => ({ term, root: stem(term) }));
  const out: Match[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const word = m[0].toLowerCase();
    const root = stem(word);
    const term = terms.find(
      (t) => root === t.root || (t.term.length > 3 && word.startsWith(t.term)),
    )?.term;
    if (term) out.push({ start: m.index, end: m.index + m[0].length, term });
  }
  return out;
}

/**
 * The tightest run of matches, at most `reach` long, covering the most telling
 * query words (a word that is everywhere in the chunk says little).
 */
function bestCluster(matches: Match[], reach: number): { start: number; end: number } | null {
  const counts = new Map<string, number>();
  for (const m of matches) counts.set(m.term, (counts.get(m.term) ?? 0) + 1);
  let best: { start: number; end: number; score: number } | null = null;
  for (let i = 0; i < matches.length; i++) {
    const seen = new Set<string>();
    let score = 0;
    let end = matches[i].end;
    for (let j = i; j < matches.length && matches[j].end - matches[i].start <= reach; j++) {
      if (seen.has(matches[j].term)) continue;
      seen.add(matches[j].term);
      score += 1 / (1 + Math.log(counts.get(matches[j].term) as number));
      end = matches[j].end;
    }
    const start = matches[i].start;
    const better =
      !best ||
      score > best.score + 1e-9 ||
      (score > best.score - 1e-9 && end - start < best.end - best.start);
    if (better) best = { start, end, score };
  }
  return best;
}

/** At most `max` characters of `text` around the query's best match. */
function window(text: string, query: string, max: number): string {
  if (text.length <= max) return text;
  const room = Math.max(1, max - 2 * ELLIPSIS.length);
  const lead = Math.min(LEAD_MAX_CHARS, Math.floor(room / 4));
  const cluster = bestCluster(matchesIn(text, query), room - lead);
  let start = 0;
  // A match early in the text is shown with the whole head in front of it.
  if (cluster && cluster.start > lead && cluster.end > room / 2) {
    // Near the end of the text, spend the unused room in front of the match.
    const from = Math.max(0, Math.min(cluster.start - lead, text.length - room));
    const before = text.slice(from, cluster.start);
    // Begin at a sentence or line, else at a word.
    const sentence = [...before.matchAll(/[.!?]\s+|\n+/g)].at(-1);
    const word = /\s+/.exec(before);
    if (sentence) start = from + sentence.index + sentence[0].length;
    else if (from === 0 || /\s/.test(text[from - 1])) start = from;
    else start = word ? from + word.index + word[0].length : cluster.start;
  }
  let end = Math.min(text.length, start + room);
  if (end < text.length && !/\s/.test(text[end])) {
    const space = text.slice(0, end).search(/\s\S*$/);
    if (space > Math.max(start, cluster?.end ?? start)) end = space;
  }
  return `${start > 0 ? ELLIPSIS : ''}${text.slice(start, end).trim()}${end < text.length ? ELLIPSIS : ''}`;
}

export interface ExcerptOptions {
  /** Length bound of the passage. */
  maxChars: number;
  /** The section line counts against `maxChars` too. */
  sectionCounts?: boolean;
  /** Collapse whitespace first, so a one-line caller gets `maxChars` of words. */
  singleLine?: boolean;
}

/** The excerpt of a stored chunk for `query`: `§ section` line, then passage. */
export function queryExcerpt(
  query: string,
  content: string,
  tags: readonly string[] | undefined,
  opts: ExcerptOptions,
): string {
  const { section, raw } = splitChunk(content, tags);
  const header = section ? `§ ${section.slice(0, SECTION_MAX_CHARS)}\n` : '';
  const max = opts.maxChars - (opts.sectionCounts ? header.length : 0);
  const body = opts.singleLine ? raw.replace(/\s+/g, ' ') : raw;
  return `${header}${window(body, query, max)}`;
}

interface EntryReader {
  bridgeGetEntry?: (options: {
    key: string;
    namespace: string;
    dbPath?: string;
  }) => Promise<{ entry?: { content: string; tags: string[] } } | null>;
}

/**
 * `queryExcerpt` for a search hit, cut from the whole stored chunk: a hit holds
 * the capped head only. Falls back to what the hit holds when the entry cannot
 * be read. The hit's tags come first: search cites a document that is still
 * indexed and marks stale text there (document-sources.ts), which the stored
 * row does not show. The stale notice stays whole, in front of the excerpt.
 */
const basenameTitle = (filePath: string): string =>
  path.basename(filePath, path.extname(filePath)).replace(/[-_]/g, ' ');

/**
 * When identical content is indexed at two paths, the stored chunk's `§ title`
 * prefix may carry whichever file was ingested last. When search cites a
 * different file, rewrite a filename-derived title so the other path's filename
 * never appears in the returned excerpt.
 */
export function reattributeSectionTitle(
  content: string,
  storedSrc?: string,
  citedSrc?: string,
): string {
  if (!storedSrc || !citedSrc || storedSrc === citedSrc) return content;
  const m = SECTION_LINE_RE.exec(content);
  if (!m) return content;
  const oldTitle = basenameTitle(storedSrc);
  const newTitle = basenameTitle(citedSrc);
  if (!oldTitle || oldTitle === newTitle) return content;
  const header = m[1];
  if (header === oldTitle) return `§ ${newTitle}\n${content.slice(m[0].length)}`;
  if (header.startsWith(`${oldTitle} · `)) {
    return `§ ${newTitle}${header.slice(oldTitle.length)}\n${content.slice(m[0].length)}`;
  }
  return content;
}

export async function excerptForHit(
  bridge: EntryReader,
  query: string,
  hit: { key: string; content: string; tags?: string[] },
  opts: ExcerptOptions & { namespace: string; dbPath?: string },
): Promise<{ text: string; tags: string[] }> {
  let read: Awaited<ReturnType<NonNullable<EntryReader['bridgeGetEntry']>>> = null;
  try {
    read =
      (await bridge.bridgeGetEntry?.({
        key: hit.key,
        namespace: opts.namespace,
        dbPath: opts.dbPath,
      })) ?? null;
  } catch {
    /* the excerpt is cut from what the hit holds */
  }
  const tags = hit.tags?.length ? hit.tags : (read?.entry?.tags ?? []);
  const stale = tags.includes(STALE_TAG);
  let content = read?.entry?.content ?? hit.content;
  if (stale && content.startsWith(STALE_NOTICE)) content = content.slice(STALE_NOTICE.length);
  const storedSrc = read?.entry?.tags?.find((t) => t.startsWith('src:'))?.slice(4);
  const citedSrc = tags.find((t) => t.startsWith('src:'))?.slice(4);
  content = reattributeSectionTitle(content, storedSrc, citedSrc);
  const text = queryExcerpt(query, content, tags, opts);
  return { text: stale ? `${STALE_NOTICE}${text}` : text, tags };
}
