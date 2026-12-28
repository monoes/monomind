/**
 * The index reads the read worker runs (#880), as one table so the server can
 * run the same read itself when the worker is gone. Each takes an open
 * database and structured-cloneable arguments, and returns a cloneable value.
 */

import type { EmbeddingStatus, MonographDb, StalenessReport } from '@monoes/monograph';
import { runQuery, runSuggest, vectorEmbedder } from './query-reads.js';

interface SearchArgs {
  input: Record<string, unknown>;
  /** The query vector the server computed; none for a lexical search. */
  vector?: Float32Array;
}

export interface ReadOps {
  query(db: MonographDb, args: SearchArgs): Promise<string>;
  suggest(db: MonographDb, args: SearchArgs): Promise<string>;
  /** `index_meta.indexed_at`, which names the build. */
  indexedAt(db: MonographDb, args: object): Promise<string | undefined>;
  embeddingStatus(db: MonographDb, args: object): Promise<EmbeddingStatus>;
  embeddingComplete(db: MonographDb, args: object): Promise<boolean>;
  staleness(db: MonographDb, args: { root: string }): Promise<StalenessReport>;
  /** Files under `top` whose content is not what the index was built from, sorted. */
  differingFiles(db: MonographDb, args: { top: string }): Promise<string[] | null>;
}

export type ReadOp = keyof ReadOps;
export type ReadArgs<K extends ReadOp> = Parameters<ReadOps[K]>[1];
export type ReadResult<K extends ReadOp> = Awaited<ReturnType<ReadOps[K]>>;

export const readOps: ReadOps = {
  query: (db, { input, vector }) => runQuery(db, input, vectorEmbedder(vector)),
  suggest: (db, { input, vector }) => runSuggest(db, input, vectorEmbedder(vector)),
  indexedAt: async (db) => {
    try {
      const row = db.prepare("SELECT value FROM index_meta WHERE key = 'indexed_at'").get() as
        | { value?: string }
        | undefined;
      return row?.value;
    } catch {
      return undefined;
    }
  },
  embeddingStatus: async (db) => (await import('@monoes/monograph')).embeddingStatus(db),
  embeddingComplete: async (db) => (await import('@monoes/monograph')).isEmbeddingComplete(db),
  staleness: async (db, { root }) =>
    (await import('@monoes/monograph')).checkStalenessAsync(db, root),
  differingFiles: async (db, { top }) => {
    const files = (await import('@monoes/monograph')).filesDifferingFromBuild(db, top);
    return files && [...files].sort();
  },
};
