/** One scored query, and the candidate lists a reranker reorders. */

import type { Split } from '../../knowledge/eval/golden-set.js';
import { dedupeByDoc, scoreQuery } from '../../knowledge/eval/metrics.js';

export interface Row {
  id: string;
  split: Split;
  rr: number;
  r1: number;
  r5: number;
  /** A relevant document among the first three: a tight injection budget. */
  hit3: number;
  ms: number;
}

export interface Chunk {
  docId: string;
  chunkIndex: number;
  score: number;
}

export interface Pool {
  id: string;
  split: Split;
  query: string;
  relevant: string[];
  /** The first-stage ranking, best first, with each chunk's whole text. */
  candidates: Array<Chunk & { text: string }>;
}

export function toRow(
  q: { id: string; split: Split; relevant: string[] },
  hits: Chunk[],
  ms: number,
): Row {
  const o = scoreQuery({
    queryId: q.id,
    query: '',
    relevant: q.relevant,
    ranked: dedupeByDoc(hits, 10),
    latencyMs: ms,
  });
  return {
    id: q.id,
    split: q.split,
    rr: o.reciprocalRank,
    r1: o.recallAt[1],
    r5: o.recallAt[5],
    hit3: o.ranked.slice(0, 3).some((r) => q.relevant.includes(r.docId)) ? 1 : 0,
    ms,
  };
}
