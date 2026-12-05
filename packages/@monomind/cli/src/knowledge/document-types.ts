/**
 * Document Pipeline — the public vocabulary: what an ingest reports, what a
 * search returns, and what the index records about a document.
 *
 * Split out of document-pipeline.ts so the pipeline's modules can share these
 * shapes without importing each other's implementations. Re-exported from
 * `document-pipeline.js`, which stays the public entry point.
 *
 * @module v1/cli/knowledge/document-types
 */

import type { CaptureProvenance } from './capture-envelope.js';

export interface IngestResult {
  filePath: string;
  chunksIndexed: number;
  scope: string;
  skipped: boolean;
  error?: string;
  /** True when SOME but not all chunks stored. The new version was NOT
   *  committed: the document keeps whatever version it had before (possibly
   *  none), and re-ingesting repairs it. Absent means the ingest was complete —
   *  a caller must not read `chunksIndexed > 0` alone as success. */
  partial?: boolean;
  /** Chunks stored with no vector because no embedding model produced one:
   *  searchable by keyword only. Absent when there were none. */
  unembeddedChunks?: number;
  /** Chunks of an unchanged document that got the vector they were missing. */
  reembeddedChunks?: number;
  /** RCL-06: the document was already indexed at this exact extracted-text
   *  hash, so nothing was written. Reported as "unchanged" rather than as a
   *  skip with an error, because nothing went wrong. */
  unchanged?: boolean;
  /** An ignore rule leaves the file out, so it was not read. */
  excluded?: boolean;
  /** The file's text could not be had: `error` says why. */
  unreadable?: boolean;
  /** Text indexed earlier is kept, and served marked as stale. */
  stale?: boolean;
  /** The file has no text left, so its record was archived. Also set when a
   *  bundle concept that is no longer current left the index. */
  retired?: boolean;
  /** The `status` of a bundle concept that is not current, so not indexed. */
  notCurrent?: string;
  /** RCL-06: 1 for a first ingest, incremented for each stored revision. */
  version?: number;
  /** RCL-06: contentHash of the version this one replaced, when there was one. */
  supersedes?: string;
  /** RCL-07: provenance read from the capture envelope's `meta.json`. */
  provenance?: CaptureProvenance;
  /** RCL-04: the envelope's `highlights.json`, stored as notes against this
   *  document. Absent when the capture carried none. `stored < found` means
   *  some notes did not land — the DOCUMENT is still fully indexed. */
  highlights?: { found: number; stored: number; anchored: number; error?: string };
}

export interface BatchIngestResult {
  filesProcessed: number;
  filesSkipped: number;
  totalChunks: number;
  /** Chunks across the batch stored without vectors. */
  unembeddedChunks: number;
  /** Chunks of unchanged documents that got a missing vector. */
  reembeddedChunks?: number;
  /** Documents under the directory forgotten because their file is gone. */
  forgotten?: string[];
  /** Where their records were archived. */
  forgottenArchive?: string;
  /** Why missing documents were kept instead. */
  forgetSkipped?: string;
  /** Documents under the directory forgotten because an ignore rule now leaves
   *  them out. */
  excluded?: Array<{ filePath: string; excludedBy: ExcludedBy }>;
  /** Where their records were archived. */
  excludedArchive?: string;
  errors: string[];
  results: IngestResult[];
  /** Directories under the swept one that could not be read. */
  unreadableDirectories?: string[];
  /** Links under the swept one that were not followed: a link to a folder,
   *  or to a file outside it (outside the project, for a run nobody asked
   *  for) or that a sweep would leave out. */
  skippedLinks?: string[];
}

/** An indexed document whose file could not be read at the last ingest. */
export interface UnreadableDocument {
  filePath: string;
  scope: string;
  reason: string;
  since: string;
}

export interface KnowledgeExcerpt {
  /** Memory entry id — pass back to memory_feedback/bridgeApplyFeedback to rate usefulness. */
  id: string;
  filePath: string;
  text: string;
  /** The score of the method that found the chunk (see `method`), plus the
   *  project boost. Results are ordered by rank fusion, not by this value. */
  similarity: number;
  /** `semantic`: `similarity` is a cosine. `keyword`: it is the share of the
   *  query's words found. `hybrid`: both found it; it is the cosine. */
  method?: 'semantic' | 'keyword' | 'hybrid';
  chunkIndex: number;
  scope: string;
  /** True when this chunk belongs to a document version that has since been
   *  re-ingested (its contentHash is no longer the file's current one). Only
   *  ever set when the caller opted into `includeSuperseded`. */
  superseded?: boolean;
  /** RCL-07: capture provenance, when the document came from a capture
   *  envelope — this is what lets a result cite the page it came from
   *  instead of a path under `~/.monomind/inbox`. */
  provenance?: CaptureProvenance;
  /** RCL-10: the chunk's character span against the extracted text. Absent
   *  for chunks stored before span tags existed — re-ingest to get them. */
  startChar?: number;
  endChar?: number;
  /** RCL-10: `<hash12>#<start>-<end>`, resolvable with `monomind doc cite`. */
  anchor?: string;
  /** The chunk's key, on an excerpt read by key (#907). */
  key?: string;
}

export interface DocumentMeta {
  filePath: string;
  contentHash: string;
  chunkCount: number;
  indexedAt: string;
  scope: string;
  size: number;
  /** RCL-06: identity URL for a captured page (`canonicalUrl`, else `url`,
   *  fragment stripped). Absent for ordinary files on disk. */
  canonicalUrl?: string;
  /** RCL-06: 1 for a first ingest, +1 per stored revision. */
  version?: number;
  /** RCL-06: contentHash of the version this record replaced. Walk it back
   *  through `listDocumentVersions` to reach the older ones. */
  supersedes?: string;
  /** RCL-07: the capture envelope's `meta.json`, normalized. */
  provenance?: CaptureProvenance;
}

/** The ignore rule that leaves a document out. */
export type ExcludedBy = '.monomindignore' | '.gitignore';

export type ExcludedDocument = DocumentMeta & { excludedBy: ExcludedBy };

export interface RemovalReport {
  /** Chunk and highlight rows deleted from the store. */
  deletedRows: number;
  /** The store's files were rewritten without the deleted data. */
  purged: boolean;
  /** Why the deletion or the purge did not finish. The document is hidden
   *  from search all the same. */
  error?: string;
}

export interface ReconcileReport {
  /** Indexed documents whose source file is no longer on disk. */
  missing: DocumentMeta[];
  /** Total index entries examined. */
  scanned: number;
  /** False for a dry run — the default. */
  applied: boolean;
  /** Index entries whose file is there but an ignore rule leaves out. */
  excluded: ExcludedDocument[];
  /** Index entries kept from before their file stopped being readable. */
  unreadable: UnreadableDocument[];
  /** Entries actually tombstoned. Always 0 when `applied` is false. */
  removed: number;
  /** Where the records of missing files were archived, when any were removed. */
  archivePath?: string;
  /** The same for the excluded ones. */
  excludedArchivePath?: string;
}
