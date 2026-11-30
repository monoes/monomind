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

/**
 * Point the `src:` and `url:` tags of each chunk hit at a document indexed in
 * `scope` under `rootDir`, and mark the text of a stale one. A hit no live
 * record holds is left as stored.
 */
export function citeLiveSources<T extends { key: string; tags: string[]; content?: string }>(
  hits: T[],
  rootDir: string,
  scope: string,
): T[] {
  if (!hits.some((h) => h.key?.startsWith('doc:'))) return hits;
  const byHash = new Map<string, DocumentMeta[]>();
  for (const m of readMetadata(rootDir)) {
    if (m.scope !== scope || !m.contentHash) continue;
    byHash.set(m.contentHash, [...(byHash.get(m.contentHash) ?? []), m]);
  }
  const marked = new Set(
    unreadableDocuments(rootDir)
      .filter((u) => u.scope === scope)
      .map((u) => u.filePath),
  );
  return hits.map((found) => {
    const records = found.key?.startsWith('doc:') ? byHash.get(found.key.split(':')[1]) : undefined;
    if (!records) return found;
    const current = records.filter((m) => !marked.has(m.filePath));
    const hit: T = current.length
      ? found
      : {
          ...found,
          content: `${STALE_NOTICE}${found.content ?? ''}`,
          tags: [...found.tags, STALE_TAG],
        };
    const tagged = hit.tags.find((t) => t.startsWith('src:'))?.slice(4);
    const record = citedRecord(current.length ? current : records, tagged);
    if (record.filePath === tagged) return hit;
    const url = record.canonicalUrl ? `url:${record.canonicalUrl}` : '';
    return {
      ...hit,
      tags: [
        ...hit.tags.filter((t) => !t.startsWith('src:') && !t.startsWith('url:')),
        `src:${record.filePath}`,
        ...(url && url.length <= MAX_TAG_LENGTH ? [url] : []),
      ],
    };
  });
}
