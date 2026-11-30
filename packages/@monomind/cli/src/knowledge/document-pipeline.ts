/**
 * Document Pipeline — the Second Brain's end-to-end ingest/search/export path,
 * and the single import point for it.
 *
 * The implementation lives in focused modules; this file is the public surface
 * every caller (CLI commands, MCP tools, the dashboard, the eval harness)
 * imports from, so the map is here:
 *
 *  - `document-types.ts`    the shapes: IngestResult, KnowledgeExcerpt,
 *                           DocumentMeta, ReconcileReport.
 *  - `document-store.ts`    which store a scope writes to, and the lazy memory
 *                           bridge that reaches it.
 *  - `document-chunking.ts` text → heading-anchored, context-enriched chunks
 *                           (and the spans that make one citable).
 *  - `document-metadata-log.ts` the append-only metadata log: reads, locked
 *                           appends, compaction.
 *  - `document-index.ts`    versions, tombstones, lookups, superseded
 *                           filtering, filesystem reconciliation.
 *  - `document-versions.ts` which versions to keep, and deleting the rest.
 *  - `document-gc.ts`       reclaiming what a store no longer needs.
 *  - `document-walk.ts`     which files a directory ingest takes.
 *  - `document-ignore.ts`   `.gitignore` and `.monomindignore`.
 *  - `document-exclusion.ts` what they leave out, and what naming a path
 *                           overrides.
 *  - `document-sources.ts`  which indexed document a chunk hit is cited as.
 *  - `document-ingest.ts`   file → extracted → chunked → stored → committed.
 *  - `document-sweep.ts`    a directory of them, and the index under it.
 *  - `document-search.ts`   query → live chunks, decorated for citation.
 *  - `okf-bundle.ts`        export to / import from a portable OKF bundle.
 *
 * @module v1/cli/knowledge/document-pipeline
 */

export { chunkSpans } from './document-chunking.js';
export {
  findDocumentRecord,
  hasKnowledgeMetadata,
  indexedVersionHashes,
  isResourceFork,
  isSupersededKey,
  listDocuments,
  listDocumentVersions,
  liveContentHashes,
  reconcileIndex,
  removeDocument,
} from './document-index.js';
export { ingestDocument } from './document-ingest.js';
export { searchKnowledge } from './document-search.js';
export { getKnowledgeRoot } from './document-store.js';
export { forgetStaleAutomatic, ingestDirectory } from './document-sweep.js';
export type {
  BatchIngestResult,
  DocumentMeta,
  IngestResult,
  KnowledgeExcerpt,
  ReconcileReport,
  RemovalReport,
} from './document-types.js';
export { isGeneratedDocument, isSweptDocument } from './document-walk.js';
export { exportToOKF, importFromOKF } from './okf-bundle.js';
