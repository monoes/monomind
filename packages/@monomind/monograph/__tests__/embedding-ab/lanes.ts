/**
 * The semantic side of search over several vectors per node: what
 * `semanticSearch` does (exact scan, over-fetch, the same node filters), with a
 * node scored by its summary, its first body chunk, or any of its body chunks.
 * `late` models score a text by MaxSim over its token vectors.
 */

import type Database from 'better-sqlite3';
import type { SemanticHit } from '../../src/embeddings/store.js';
import { NOT_ANONYMOUS_CLOSURE_SQL } from '../../src/storage/anonymous-closure.js';
import { type LabelFilter, labelClause } from '../../src/storage/fts-store-search.js';
import type { Unit } from './units.js';
import type { Slice, VectorStore } from './vector-store.js';

/** `S` summaries (shipped); `S+B1` / `S+B` best of summary and first / any body
 *  chunk; `S|B` the summary ranking and the body ranking fused by rank. */
export const COMBINES = ['S', 'S+B1', 'S+B', 'S|B'] as const;
export type Combine = (typeof COMBINES)[number];
const RRF_K = 60;

interface Source {
  matrix: Int8Array;
  dim: number;
  nodes: Map<string, (Slice & { ordinal: number })[]>;
}

export function source(store: VectorStore, units: Unit[]): Source {
  const nodes: Source['nodes'] = new Map();
  for (const u of units) {
    const list = nodes.get(u.nodeId) ?? [];
    list.push({ ...store.slice(u.hash), ordinal: u.ordinal });
    nodes.set(u.nodeId, list);
  }
  return { matrix: store.matrix(), dim: store.dim, nodes };
}

export interface Scores {
  summary: Float32Array;
  first: Float32Array;
  body: Float32Array;
  summaryMs: number;
  bodyMs: number;
}

export class Lanes {
  readonly ids: string[];
  private readonly norms = new Map<string, Float32Array>();

  constructor(
    private readonly summaries: Source,
    private readonly bodies: Source | null,
    private readonly late: boolean,
  ) {
    this.ids = [...new Set([...summaries.nodes.keys(), ...(bodies?.nodes.keys() ?? [])])];
  }

  /** Lengths of the stored vectors cut to `dim` values (Matryoshka truncation). */
  private lengths(s: Source, dim: number): Float32Array | null {
    if (dim === s.dim) return null;
    const key = `${s === this.summaries ? 's' : 'b'}${dim}`;
    let found = this.norms.get(key);
    if (found) return found;
    found = new Float32Array(s.matrix.length / s.dim);
    for (let row = 0; row < found.length; row++) {
      let sum = 0;
      for (let d = 0; d < dim; d++) sum += s.matrix[row * s.dim + d] ** 2;
      found[row] = Math.sqrt(sum) / 127 || 1;
    }
    this.norms.set(key, found);
    return found;
  }

  /** Similarity of the query to one text. `query` holds `dim`-long vectors. */
  private similarity(s: Source, slice: Slice, query: Float32Array, dim: number): number {
    const { matrix } = s;
    if (!this.late) {
      const offset = slice.at * s.dim;
      let sum = 0;
      for (let d = 0; d < dim; d++) sum += query[d] * matrix[offset + d];
      const norms = this.lengths(s, dim);
      return sum / 127 / (norms ? norms[slice.at] : 1);
    }
    const tokens = query.length / dim;
    let total = 0;
    for (let q = 0; q < tokens; q++) {
      let best = -Infinity;
      for (let t = 0, o = slice.at * dim; t < slice.vectors; t++, o += dim) {
        let sum = 0;
        const base = q * dim;
        for (let d = 0; d < dim; d += 4)
          sum +=
            query[base + d] * matrix[o + d] +
            query[base + d + 1] * matrix[o + d + 1] +
            query[base + d + 2] * matrix[o + d + 2] +
            query[base + d + 3] * matrix[o + d + 3];
        if (sum > best) best = sum;
      }
      total += best;
    }
    return total / tokens / 127;
  }

  score(query: Float32Array, dim: number): Scores {
    const n = this.ids.length;
    const summary = new Float32Array(n).fill(-Infinity);
    const first = new Float32Array(n).fill(-Infinity);
    const body = new Float32Array(n).fill(-Infinity);
    let started = performance.now();
    for (let i = 0; i < n; i++)
      for (const slice of this.summaries.nodes.get(this.ids[i]) ?? [])
        summary[i] = this.similarity(this.summaries, slice, query, dim);
    const summaryMs = performance.now() - started;
    started = performance.now();
    for (let i = 0; this.bodies && i < n; i++)
      for (const slice of this.bodies.nodes.get(this.ids[i]) ?? []) {
        const s = this.similarity(this.bodies, slice, query, dim);
        if (s > body[i]) body[i] = s;
        if (slice.ordinal === 0) first[i] = s;
      }
    return { summary, first, body, summaryMs, bodyMs: performance.now() - started };
  }

  /** The best `limit` nodes, as `semanticSearch` returns them. */
  search(
    db: Database.Database,
    scores: Scores,
    combine: Combine,
    limit: number,
    label?: LabelFilter,
  ): SemanticHit[] {
    const n = this.ids.length;
    const similarity = new Float32Array(n);
    const other = combine === 'S+B1' ? scores.first : scores.body;
    for (let i = 0; i < n; i++)
      similarity[i] =
        combine === 'S' ? scores.summary[i] : Math.max(scores.summary[i], other[i]);
    const sorted = (by: Float32Array) =>
      Array.from({ length: n }, (_, i) => i)
        .filter((i) => by[i] > -Infinity)
        .sort((a, b) => by[b] - by[a]);
    let key = similarity;
    if (combine === 'S|B') {
      key = new Float32Array(n).fill(-Infinity);
      for (const lane of [scores.summary, scores.body])
        sorted(lane).forEach((i, rank) => {
          key[i] = Math.max(key[i], 0) + 1 / (RRF_K + rank + 1);
        });
    }
    const order = sorted(key).slice(0, Math.max(limit * 4, 100));
    const at = new Map(order.map((i, place) => [this.ids[i], { place, similarity: similarity[i] }]));
    const ids = [...at.keys()];
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      let sql = `SELECT n.id, n.name, n.norm_label, n.file_path, n.label, n.start_line, n.end_line
        FROM nodes n WHERE n.id IN (${part.map(() => '?').join(',')}) AND ${NOT_ANONYMOUS_CLOSURE_SQL}`;
      const params: unknown[] = [...part];
      if (label) {
        const lc = labelClause(label);
        sql += lc.sql;
        params.push(...lc.params);
      }
      rows.push(...(db.prepare(sql).all(...params) as Record<string, unknown>[]));
    }
    return rows
      .sort((a, b) => at.get(a.id as string)!.place - at.get(b.id as string)!.place)
      .slice(0, limit)
      .map((r) => ({
        id: r.id as string,
        name: r.name as string,
        normLabel: r.norm_label as string,
        filePath: (r.file_path as string | null) ?? null,
        label: r.label as string,
        rank: 0,
        startLine: (r.start_line as number | null) ?? null,
        endLine: (r.end_line as number | null) ?? null,
        similarity: at.get(r.id as string)!.similarity,
      }));
  }
}
