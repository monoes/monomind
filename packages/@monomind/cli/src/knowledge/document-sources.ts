/**
 * Which document a chunk hit is cited as (#901).
 *
 * Chunk rows are keyed by content hash, so identical files share them and their
 * `src:` tag names whichever was ingested last. The metadata log lists every
 * document that holds the content; a citation names one that is still indexed,
 * preferring one that could be read and whose file is there. Text that only
 * unreadable files hold says it is stale (document-stale.ts).
 *
 * @module v1/cli/knowledge/document-sources
 */

import * as fs from 'node:fs';
import { readMetadata } from './document-metadata-log.js';
import { STALE_NOTICE, STALE_TAG, unreadableDocuments } from './document-stale.js';
import type { DocumentMeta } from './document-types.js';
import { indexedRecords } from './document-versions.js';
import { reattributeSectionTitle } from './excerpt.js';

/** Mirrors the tag length limit of the store (see document-chunk-store.ts). */
const MAX_TAG_LENGTH = 512;

/** The record to cite among those that hold one content, `tagged` being the
 *  path the stored row names. */
function citedRecord(records: DocumentMeta[], tagged?: string): DocumentMeta {
  if (records.length === 1) return records[0];
  const present = (m: DocumentMeta) => fs.existsSync(m.filePath);
  const own = records.find((m) => m.filePath === tagged);
  if (own && present(own)) return own;
  const newest = [...records].sort((a, b) => b.indexedAt.localeCompare(a.indexedAt));
  return newest.find(present) ?? own ?? newest[0];
}

function groupByHash(
  records: DocumentMeta[],
  scope: string,
  predicate?: (meta: DocumentMeta) => boolean,
): Map<string, DocumentMeta[]> {
  const byHash = new Map<string, DocumentMeta[]>();
  for (const m of records) {
    if (m.scope !== scope || !m.contentHash) continue;
    if (predicate && !predicate(m)) continue;
    byHash.set(m.contentHash, [...(byHash.get(m.contentHash) ?? []), m]);
  }
  return byHash;
}

/**
 * Point the `src:` and `url:` tags of each chunk hit at a document indexed in
 * `scope` under `rootDir`, and mark the text of a stale one. When `predicate`
 * is set, only records matching it may be cited and hits with no matching
 * record are dropped (fail closed).
 */
export function citeLiveSources<T extends { key: string; tags: string[]; content?: string }>(
  hits: T[],
  rootDir: string,
  scope: string,
  opts?: {
    predicate?: (meta: DocumentMeta) => boolean;
    includeSuperseded?: boolean;
  },
): T[] {
  const predicate = opts?.predicate;
  if (!predicate && !hits.some((h) => h.key?.startsWith('doc:'))) return hits;
  const byHash = groupByHash(readMetadata(rootDir), scope, predicate);
  const byHistory = opts?.includeSuperseded
    ? groupByHash(indexedRecords(rootDir), scope, predicate)
    : null;
  const marked = new Set(
    unreadableDocuments(rootDir)
      .filter((u) => u.scope === scope)
      .map((u) => u.filePath),
  );
  const out: T[] = [];
  for (const found of hits) {
    const key = found.key ?? '';
    const isDoc = key.startsWith('doc:');
    const isHighlight = key.startsWith('highlight:');
    if (!isDoc) {
      if (!predicate) {
        out.push(found);
        continue;
      }
      if (!isHighlight) continue;
      const hash = key.split(':')[1] ?? '';
      const records = byHash.get(hash) ?? byHistory?.get(hash);
      const parentPrefix = `parent:${scope}:`;
      const parentPath = found.tags
        .find((t) => t.startsWith(parentPrefix))
        ?.slice(parentPrefix.length);
      const tagged = parentPath ?? found.tags.find((t) => t.startsWith('src:'))?.slice(4);
      if (records && tagged && records.some((m) => m.filePath === tagged)) out.push(found);
      continue;
    }
    const hash = key.split(':')[1] ?? '';
    const records = byHash.get(hash) ?? byHistory?.get(hash);
    if (!records) {
      if (!predicate) out.push(found);
      continue;
    }
    const current = records.filter((m) => !marked.has(m.filePath));
    const stale = current.length === 0;
    const tagged = found.tags.find((t) => t.startsWith('src:'))?.slice(4);
    const record = citedRecord(current.length ? current : records, tagged);
    const reattributed = record.filePath !== tagged;
    let content = found.content;
    if (reattributed && content !== undefined) {
      content = reattributeSectionTitle(content, tagged, record.filePath);
    }
    if (stale) {
      content = `${STALE_NOTICE}${content ?? ''}`;
    }
    if (!reattributed && !stale) {
      out.push(found);
      continue;
    }
    const url = record.canonicalUrl ? `url:${record.canonicalUrl}` : '';
    const baseTags = reattributed
      ? [
          ...found.tags.filter((t) => !t.startsWith('src:') && !t.startsWith('url:')),
          `src:${record.filePath}`,
          ...(url && url.length <= MAX_TAG_LENGTH ? [url] : []),
        ]
      : found.tags;
    out.push({
      ...found,
      ...(content !== undefined ? { content } : {}),
      tags: stale ? [...baseTags, STALE_TAG] : baseTags,
    });
  }
  return out;
}
