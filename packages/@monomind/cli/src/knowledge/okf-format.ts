/**
 * Open Knowledge Format 0.3 — what both bundle writers share (documents:
 * okf-bundle.ts, memory entries: commands/memory-okf.ts): reading and extending
 * frontmatter, writing values, and touching only files inside a bundle.
 *
 * Frontmatter is read line by line, as blocks under top-level keys, so that a
 * key nothing here understands is carried over exactly as it was written. It is
 * not a YAML parser: only `type`, `status` and a bundle's version are read.
 *
 * Spec: github.com/open-knowledge-format/open-knowledge-format, SPEC.md.
 *
 * @module v1/cli/knowledge/okf-format
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const OKF_VERSION = '0.3';
/** File names that are never concepts (§3.1). */
export const RESERVED_FILES = new Set(['index.md', 'log.md']);

export interface FrontmatterEntry {
  key: string;
  /** What follows the colon on the key's own line, trimmed. */
  inline: string;
  /** The key's line and everything under it, as written. */
  lines: string[];
}

export interface Frontmatter {
  entries: FrontmatterEntry[];
  /** Everything after the closing `---` line. */
  body: string;
  /** Offset of the closing `---`, where further keys go. */
  closeAt: number;
  /** A `{...}` mapping, which no key can be appended to. */
  flow: boolean;
}

const OPEN = /^\uFEFF?---\r?\n/;
/** A line at column 0 that starts a key: not indented, a comment or a list item. */
const KEY_LINE =
  /^(?!\s|#|-\s|[{[])("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?!["']).+?):(?=\s|$)([\s\S]*)$/;

const unquote = (s: string): string => {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'"))
    return s.slice(1, -1).replace(/''/g, "'");
  return s;
};

function blockEntries(lines: string[]): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = [];
  for (const line of lines) {
    const m = KEY_LINE.exec(line);
    if (m) entries.push({ key: unquote(m[1].trim()), inline: m[2].trim(), lines: [line] });
    else entries.at(-1)?.lines.push(line);
  }
  return entries;
}

/** A JSON mapping as entries, so that it reads like any other frontmatter. */
function flowEntries(block: string): FrontmatterEntry[] {
  try {
    return Object.entries(JSON.parse(block) as Record<string, unknown>).map(([key, value]) => {
      const inline = JSON.stringify(value);
      return { key, inline, lines: [`${JSON.stringify(key)}: ${inline}`] };
    });
  } catch {
    return [];
  }
}

/** The frontmatter of a Markdown file, or null when it has none. */
export function readFrontmatter(raw: string): Frontmatter | null {
  const open = OPEN.exec(raw);
  if (!open) return null;
  // Only `\n` ends a line here: in YAML, U+2028 is an ordinary character.
  const closing = /(?<![^\n])---\r?(?![^\n])/g;
  closing.lastIndex = open[0].length;
  const close = closing.exec(raw);
  if (!close) return null;
  const block = raw.slice(open[0].length, close.index);
  const lines = block.split(/\r?\n/).slice(0, -1);
  const flow = lines.find((l) => l.trim() && !l.startsWith('#'))?.startsWith('{') ?? false;
  return {
    entries: flow ? flowEntries(block) : blockEntries(lines),
    body: raw.slice(close.index + close[0].length).replace(/^\n/, ''),
    closeAt: close.index,
    flow,
  };
}

export const hasKey = (fm: Frontmatter, key: string): boolean =>
  fm.entries.some((e) => e.key === key);

/** An entry's value as text: unquoted, without a trailing comment. */
function scalar(entry: FrontmatterEntry): string {
  const block = entry.inline === '' || /^[|>][0-9+-]*$/.test(entry.inline);
  const text = block
    ? entry.lines
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .join(' ')
    : entry.inline;
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.exec(text);
  if (quoted) return unquote(quoted[1]);
  const comment = text.search(/(?:^|\s)#/);
  return (comment === -1 ? text : text.slice(0, comment)).trim();
}

const ABSENT = new Set(['', '~', 'null', 'Null', 'NULL', '[]']);

/** The `type` that makes a file a concept (§3.2). */
export function conceptType(fm: Frontmatter): string | undefined {
  const entry = fm.entries.find((e) => e.key === 'type');
  const type = entry && scalar(entry);
  return type && !ABSENT.has(type) ? type : undefined;
}

/** The raw status of a concept that is not current knowledge (§5.4):
 *  `deprecated`, or a value the spec does not define. Undefined otherwise. It
 *  only ever hides a concept; no frontmatter value raises its trust. */
export function notCurrentStatus(fm: Frontmatter): string | undefined {
  if (!conceptType(fm)) return undefined;
  return fm.entries
    .filter((e) => e.key === 'status')
    .map(scalar)
    .find((s) => !ABSENT.has(s) && s !== 'draft' && s !== 'stable');
}

/** `raw` with `lines` added at the end of its frontmatter. */
export function addKeys(raw: string, fm: Frontmatter, lines: string[]): string {
  if (fm.flow || lines.length === 0) return raw;
  return `${raw.slice(0, fm.closeAt)}${lines.join('\n')}\n${raw.slice(fm.closeAt)}`;
}

/** A YAML 1.2 double-quoted scalar. */
export function yamlString(value: string): string {
  // Through UTF-8, which has no lone surrogates.
  return JSON.stringify(Buffer.from(value, 'utf-8').toString('utf-8')).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** A `/`-separated path as a URI reference (§6). */
export function uriPath(relative: string): string {
  return relative
    .split('/')
    .map((part) => encodeURIComponent(Buffer.from(part, 'utf-8').toString('utf-8')))
    .join('/');
}

/** A time in the spec's date-time form, or undefined when it is not a time. */
export function isoTime(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Text safe as a Markdown link's label. */
export const linkText = (s: string): string =>
  s.replace(/[\r\n]+/g, ' ').replace(/[[\]\\]/g, '\\$&');

// ── Files inside a bundle ──────────────────────────────────────────

function isWithin(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** True when `file` is, after every link, a regular file under `bundleDir`
 *  (§3.2: no link that leaves the bundle is followed). */
export function insideBundle(bundleDir: string, file: string): boolean {
  try {
    const real = fs.realpathSync(file);
    return isWithin(fs.realpathSync(bundleDir), real) && fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

/** True when the bundle's root index declares an OKF version. */
export function declaresVersion(bundleDir: string): boolean {
  const index = path.join(bundleDir, 'index.md');
  if (!insideBundle(bundleDir, index)) return false;
  const fm = readFrontmatter(fs.readFileSync(index, 'utf-8'));
  return fm !== null && hasKey(fm, 'okf_version');
}

/** An existing bundle file's text. A link, or a file reached through a linked
 *  directory that leaves the bundle, is not read. */
export function readOwnFile(bundleDir: string, relative: string): string | undefined {
  const file = path.join(bundleDir, relative);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  return insideBundle(bundleDir, file) ? fs.readFileSync(file, 'utf-8') : undefined;
}

/** Write one bundle file. A new file is renamed over the target, so a link
 *  there is replaced rather than written through, and a directory that leads
 *  outside the bundle is refused. */
export function writeBundleFile(bundleDir: string, relative: string, content: string): void {
  const file = path.join(bundleDir, relative);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  if (!isWithin(fs.realpathSync(bundleDir), fs.realpathSync(dir)))
    throw new Error(`${dir} leads outside the bundle`);
  const old = fs.lstatSync(file, { throwIfNoEntry: false });
  const tmp = path.join(dir, `.okf-${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  try {
    if (old?.isFile()) fs.chmodSync(tmp, old.mode & 0o777);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.unlinkSync(tmp);
    throw error;
  }
}

/** Write the root `index.md`, keeping the keys an existing one has (§8.1). */
export function writeBundleIndex(
  bundleDir: string,
  metadata: { title: string; description: string },
  body: string,
): void {
  const old = readOwnFile(bundleDir, 'index.md');
  const kept = (old === undefined ? null : readFrontmatter(old))?.entries ?? [];
  const lines = [
    `okf_version: ${yamlString(OKF_VERSION)}`,
    ...Object.entries(metadata)
      .filter(([key]) => !kept.some((e) => e.key === key))
      .map(([key, value]) => `${key}: ${yamlString(value)}`),
    ...kept.filter((e) => e.key !== 'okf_version').flatMap((e) => e.lines),
  ];
  writeBundleFile(bundleDir, 'index.md', `---\n${lines.join('\n')}\n---\n\n${body}`);
}
