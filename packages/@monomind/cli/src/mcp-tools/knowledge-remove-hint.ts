/**
 * What `knowledge_remove` adds to "not indexed": the usual miss, as in
 * `doc remove`, is that the document is in the other store.
 */

import * as path from 'node:path';
import { getKnowledgeRoot, listDocuments } from '../knowledge/document-pipeline.js';
import { getProjectRoot } from '../memory/memory-bridge.js';

/** How to call again for a `target` the other store holds; empty otherwise. */
export function otherStoreHint(target: string, searchedGlobal: boolean): string {
  const other = searchedGlobal ? 'shared' : 'global';
  let documents: ReturnType<typeof listDocuments>;
  try {
    documents = listDocuments(getKnowledgeRoot(other, getProjectRoot()), other);
  } catch {
    return ''; // a damaged store gives no hint, and must not fail the call
  }
  if (!documents.some((d) => path.resolve(d.filePath) === target)) return '';
  return searchedGlobal
    ? '. It is in the project store: call knowledge_remove without global.'
    : '. It is in the global store: call knowledge_remove with global: true.';
}
