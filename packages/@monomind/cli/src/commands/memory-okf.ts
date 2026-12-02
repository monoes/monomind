/**
 * OKF memory files — one Open Knowledge Format 0.3 concept per entry, written
 * by `memory export` and read by `memory import`.
 *
 * Files in the current format round-trip exactly. Earlier exports and
 * hand-written files still import. Frontmatter keys this module does not write
 * are kept on the entry as text, and written back on export: nothing reads
 * them, so an imported `verified` or `status` gives an entry no trust.
 *
 * @module v1/cli/commands/memory-okf
 */

import * as crypto from 'node:crypto';
import {
  addKeys,
  type Frontmatter,
  type FrontmatterEntry,
  hasKey,
  isoTime,
  notCurrentStatus,
  RESERVED_FILES,
  readFrontmatter,
  readOwnFile,
  uriPath,
  writeBundleFile,
  yamlString,
} from '../knowledge/okf-format.js';
import { KG_EDGES_NS, KG_NODES_NS, RULES_NS } from '../memory/memory-kg-model.js';
import { isClosedFactRow } from '../memory/memory-kg-validity.js';

const MEMORY_FORMAT = 3;
const MAX_NAME_CHARS = 60;
const MAX_KEPT_CHARS = 16 * 1024;
const EXPORTER = 'process:monomind-memory-export';
/** The metadata key holding an imported file's other frontmatter. */
export const KEPT_FRONTMATTER = 'okf_frontmatter';
/** Keys the export writes itself (or that earlier formats wrote). */
const OWN_KEYS = new Set([
  'key',
  'namespace',
  'tags',
  'expires_at',
  'timestamp',
  'okf_version',
  'generated',
  'superseded_by',
  'x-monomind-memory-format',
  'x-monomind-relation',
]);

export interface OkfEntry {
  key: string;
  namespace: string;
  content: string;
  tags: string[];
  /** When the content last changed. */
  timestamp?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  metadata?: Record<string, unknown>;
}

export interface ParsedOkf {
  key?: string;
  namespace?: string;
  content: string;
  tags: string[];
  expiresAt?: number;
  /** 3: this export format; 2: the one before it; 0: older or hand-written. */
  format: number;
  /** The `status` of a concept that is not current knowledge. */
  notCurrent?: string;
  /** Frontmatter lines to keep with the entry. */
  kept?: string;
}

const hashed = (name: string, safe: string): string => {
  const digest = crypto.createHash('sha256').update(name).digest('hex').slice(0, 12);
  // Cut by code point so a surrogate pair is never split.
  return `${[...safe].slice(0, MAX_NAME_CHARS).join('')}~${digest}`;
};

/** A file name no other key can share, on a case-insensitive file system too:
 *  the key itself when it is already safe, else a readable form plus a digest
 *  of the exact key. Never a dot file or a name the spec reserves. */
export function okfFileName(key: string): string {
  const safe = key.replace(/[/\\:*?"<>|~\p{Cc}]/gu, '-').replace(/^\.+/, '');
  const plain =
    safe === key &&
    key === key.toLowerCase() &&
    key === key.normalize('NFC') &&
    Buffer.byteLength(key) <= MAX_NAME_CHARS * 2 &&
    !/[. ]$/.test(key) &&
    key !== 'index' &&
    key !== 'log';
  return `${plain ? key : hashed(key, safe)}.md`;
}

/** The namespace's directory: its own name unless that would leave the bundle,
 *  be a dot directory, or share a directory with a namespace differing only in
 *  case. */
export function okfDirName(namespace: string): string {
  const safe = namespace.replace(/[/\\\p{Cc}]/gu, '-');
  const plain =
    safe === namespace &&
    namespace === namespace.toLowerCase() &&
    Buffer.byteLength(namespace) <= MAX_NAME_CHARS * 2 &&
    namespace !== '' &&
    !namespace.startsWith('.') &&
    !RESERVED_FILES.has(namespace);
  return plain ? namespace : hashed(namespace, safe.replace(/^\.+/, ''));
}

/** Strings JSON may escape; earlier exports escaped only `\ " \n \r`. */
function unquote(s: string): string {
  try {
    return JSON.parse(s) as string;
  } catch {
    return s
      .slice(1, -1)
      .replace(/\\(["\\nr])/g, (_, c: string) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c));
  }
}

const PLAIN_TAG = /^[A-Za-z_][\w./-]*(?: [\w./-]+)*$/;
const NOT_A_STRING = /^(?:true|false|null)$/i;

/** A typed relation, from a knowledge-graph edge's metadata. */
function relationLine(md: Record<string, unknown>): string {
  const fields = {
    source: md.source_name,
    relation: md.relation,
    target: md.target_name,
    qualifier: md.qualifier,
    method: md.method,
    valid_from: isoTime(md.valid_from),
    valid_to: isoTime(md.valid_to),
  };
  const pairs = Object.entries(fields).flatMap(([name, value]) =>
    typeof value === 'string' ? [`${name}: ${yamlString(value)}`] : [],
  );
  return `x-monomind-relation: { ${pairs.join(', ')} }`;
}

const keptEntries = (kept: unknown): FrontmatterEntry[] =>
  typeof kept === 'string' ? (readFrontmatter(`---\n${kept}\n---\n`)?.entries ?? []) : [];

export function formatOkf(entry: OkfEntry): string {
  const md = entry.metadata ?? {};
  const closed = isClosedFactRow(entry.namespace, md);
  const kept = keptEntries(md[KEPT_FRONTMATTER]).filter(
    (e) => !OWN_KEYS.has(e.key) && !(closed && e.key === 'status'),
  );
  const lines = [
    ...(kept.some((e) => e.key === 'type') ? [] : ['type: Memory']),
    `x-monomind-memory-format: ${MEMORY_FORMAT}`,
    `key: ${yamlString(entry.key)}`,
    `namespace: ${yamlString(entry.namespace)}`,
  ];
  if (entry.tags.length > 0) {
    // The short form only for tags YAML reads back as these same strings.
    const plain = entry.tags.every((t) => PLAIN_TAG.test(t) && !NOT_A_STRING.test(t));
    lines.push(
      `tags: ${plain ? `[${entry.tags.join(', ')}]` : `[${entry.tags.map(yamlString).join(',')}]`}`,
    );
  }
  const at = isoTime(entry.timestamp);
  lines.push(`generated: { by: ${yamlString(EXPORTER)}${at ? `, at: ${yamlString(at)}` : ''} }`);
  if (entry.expiresAt) lines.push(`expires_at: ${entry.expiresAt}`);
  if (closed) {
    lines.push('status: deprecated');
    if (typeof md.superseded_by === 'string') {
      const target = `${okfDirName(entry.namespace)}/${okfFileName(md.superseded_by)}`;
      lines.push(`superseded_by: ${yamlString(`/${uriPath(target)}`)}`);
    }
  }
  if (entry.namespace.startsWith(KG_EDGES_NS) && md.kg === 'edge') lines.push(relationLine(md));
  lines.push(...kept.flatMap((e) => e.lines));
  return `---\n${lines.join('\n')}\n---\n\n${entry.content}`;
}

function parseTags(entry: FrontmatterEntry): string[] {
  const raw = entry.inline;
  // Only an unquoted value is a list: a quoted one is text, brackets included.
  if (raw.startsWith('[') && raw.endsWith(']')) {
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
  const text = (v: string) => (v.length >= 2 && /^".*"$/.test(v) ? unquote(v) : v);
  if (raw) return [text(raw)];
  return entry.lines.flatMap((line) => {
    const item = /^\s*-\s+(\S.*)$/.exec(line);
    return item ? [text(item[1].trim())] : [];
  });
}

/** The frontmatter that stays with the entry: every key the export does not
 *  write, and a `type` other than its own. */
function keptLines(fm: Frontmatter): string | undefined {
  const lines = fm.entries
    .filter((e) => !OWN_KEYS.has(e.key) && !(e.key === 'type' && e.inline === 'Memory'))
    .flatMap((e) => e.lines);
  return lines.length > 0 ? lines.join('\n').trimEnd() : undefined;
}

export function parseOkf(raw: string): ParsedOkf {
  const fm = readFrontmatter(raw);
  // Not an exported file: the text is the memory.
  if (!fm) return { content: raw.trim(), tags: [], format: 0 };

  const meta = new Map(fm.entries.map((e) => [e.key, e]));
  const text = (name: string): string | undefined => {
    const v = meta.get(name)?.inline;
    if (!v) return undefined;
    return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? unquote(v) : v;
  };
  const tags = meta.get('tags');
  const expiresAt = Number(text('expires_at'));
  const notCurrent = notCurrentStatus(fm);
  const kept = keptLines(fm);
  if (kept && kept.length > MAX_KEPT_CHARS)
    throw new Error(`frontmatter keys to keep exceed ${MAX_KEPT_CHARS} characters`);
  return {
    key: text('key'),
    namespace: text('namespace'),
    // Exactly the one blank line the export puts before the content.
    content: fm.body.replace(/^\r?\n/, ''),
    tags: tags ? parseTags(tags) : [],
    ...(Number.isFinite(expiresAt) && expiresAt > 0 ? { expiresAt } : {}),
    format:
      text('x-monomind-memory-format') === String(MEMORY_FORMAT)
        ? MEMORY_FORMAT
        : text('okf_version') === '2'
          ? 2
          : 0,
    ...(notCurrent ? { notCurrent } : {}),
    ...(kept ? { kept } : {}),
  };
}

/** Mark an earlier export of a fact that has closed since as deprecated, so
 *  that importing the bundle does not bring it back. */
export function deprecateExported(bundleDir: string, namespace: string, key: string): boolean {
  const relative = `${okfDirName(namespace)}/${okfFileName(key)}`;
  const raw = readOwnFile(bundleDir, relative);
  const fm = raw === undefined ? null : readFrontmatter(raw);
  if (raw === undefined || !fm || fm.flow) return false;
  const parsed = parseOkf(raw);
  if (parsed.key !== key || parsed.namespace !== namespace || parsed.notCurrent) return false;
  const next = hasKey(fm, 'status')
    ? // Within the frontmatter only: the body may have such a line too.
      raw.slice(0, fm.closeAt).replace(/^status:.*$/m, 'status: deprecated') + raw.slice(fm.closeAt)
    : addKeys(raw, fm, ['status: deprecated']);
  writeBundleFile(bundleDir, relative, next);
  return true;
}

/** The rules namespace, and the per-org ones under it (`rules:org:<name>`). */
export function isRulesNamespace(namespace: string): boolean {
  return namespace === RULES_NS || namespace.startsWith(`${RULES_NS}:`);
}

/** A stored knowledge-graph fact (an entity or a relation) that was asserted
 *  or whose standing was never recorded. Only a fact every claim of which is
 *  inferred (heuristic or consolidated) can be reworded by an import. */
export function isStatedFact(namespace: string, metadata: Record<string, unknown> | undefined) {
  if (!namespace.startsWith(KG_NODES_NS) && !namespace.startsWith(KG_EDGES_NS)) return false;
  const claims = metadata?.claims;
  if (!Array.isArray(claims) || claims.length === 0) return false;
  const method = metadata?.method;
  return method !== 'heuristic' && method !== 'consolidated';
}
