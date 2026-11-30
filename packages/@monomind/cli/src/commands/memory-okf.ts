/**
 * OKF memory files — one Markdown file with frontmatter per entry, written by
 * `memory export` and read by `memory import`.
 *
 * Files marked `okf_version: 2` round-trip exactly. Files without the mark
 * (earlier exports, hand-written files) still import.
 *
 * @module v1/cli/commands/memory-okf
 */

import * as crypto from 'node:crypto';

const OKF_VERSION = '2';
const MAX_NAME_CHARS = 60;

export interface OkfEntry {
  key: string;
  namespace: string;
  content: string;
  tags: string[];
  timestamp?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
}

export interface ParsedOkf {
  key?: string;
  namespace?: string;
  content: string;
  tags: string[];
  expiresAt?: number;
  /** Written by this export format, as opposed to an older one. */
  current: boolean;
}

const hashed = (name: string, safe: string): string => {
  const digest = crypto.createHash('sha256').update(name).digest('hex').slice(0, 12);
  // Cut by code point so a surrogate pair is never split.
  return `${[...safe].slice(0, MAX_NAME_CHARS).join('')}~${digest}`;
};

/** A file name no other key can share, on a case-insensitive file system too:
 *  the key itself when it is already safe, else a readable form plus a digest
 *  of the exact key. */
export function okfFileName(key: string): string {
  const safe = key.replace(/[/\\:*?"<>|~\p{Cc}]/gu, '-');
  const plain =
    safe === key &&
    key === key.toLowerCase() &&
    key === key.normalize('NFC') &&
    Buffer.byteLength(key) <= MAX_NAME_CHARS * 2 &&
    !/[. ]$/.test(key);
  return `${plain ? key : hashed(key, safe)}.md`;
}

/** The namespace's directory: its own name unless that would leave the bundle
 *  or share a directory with a namespace differing only in case. */
export function okfDirName(namespace: string): string {
  const safe = namespace.replace(/[/\\\p{Cc}]/gu, '-');
  const plain =
    safe === namespace &&
    namespace === namespace.toLowerCase() &&
    Buffer.byteLength(namespace) <= MAX_NAME_CHARS * 2 &&
    !/^\.*$/.test(namespace);
  return plain ? namespace : hashed(namespace, safe.replace(/^\.+/, ''));
}

const ESCAPES: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r' };
const quote = (s: string): string => `"${s.replace(/[\\"\n\r]/g, (c) => ESCAPES[c])}"`;
const unquote = (s: string): string =>
  s.replace(/\\(["\\nr])/g, (_, c: string) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c));

export function formatOkf(entry: OkfEntry): string {
  const lines = [
    'type: Memory',
    `okf_version: ${OKF_VERSION}`,
    `key: ${quote(entry.key)}`,
    `namespace: ${quote(entry.namespace)}`,
  ];
  if (entry.tags.length > 0) {
    // The short form splits on commas: JSON for any tag it would mangle.
    const plain = entry.tags.every((t) => !/[,[\]"\n\r]|^\s|\s$/.test(t));
    lines.push(`tags: ${plain ? `[${entry.tags.join(', ')}]` : JSON.stringify(entry.tags)}`);
  }
  if (entry.timestamp) lines.push(`timestamp: ${entry.timestamp}`);
  if (entry.expiresAt) lines.push(`expires_at: ${entry.expiresAt}`);
  return `---\n${lines.join('\n')}\n---\n\n${entry.content}`;
}

function parseList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) return parsed;
  } catch {
    /* the short form */
  }
  return raw
    .slice(1, -1)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseOkf(raw: string): ParsedOkf {
  const end = raw.startsWith('---\n') ? raw.indexOf('\n---\n', 4) : -1;
  // Not an exported file: the text is the memory.
  if (end === -1) return { content: raw.trim(), tags: [], current: false };

  const meta = new Map<string, string>();
  for (const line of raw.slice(4, end).split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) meta.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  const text = (name: string): string | undefined => {
    const v = meta.get(name);
    if (!v) return undefined;
    return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? unquote(v.slice(1, -1)) : v;
  };
  // Only an unquoted value is a list: a quoted one is text, brackets included.
  const rawTags = meta.get('tags') ?? '';
  const scalarTag = text('tags');
  const tags =
    rawTags.startsWith('[') && rawTags.endsWith(']')
      ? parseList(rawTags)
      : scalarTag
        ? [scalarTag]
        : [];
  const expiresAt = Number(meta.get('expires_at'));
  return {
    key: text('key'),
    namespace: text('namespace'),
    // Exactly the one blank line the export puts before the content.
    content: raw.slice(end + 5).replace(/^\n/, ''),
    tags,
    ...(Number.isFinite(expiresAt) && expiresAt > 0 ? { expiresAt } : {}),
    current: meta.get('okf_version') === OKF_VERSION,
  };
}
