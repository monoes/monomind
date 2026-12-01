/**
 * Vectors on disk, keyed by the hash of the text they were made from, stored
 * as the product stores them (int8, x * 127). Append-only, so an interrupted
 * run resumes, and the two corpora share every text they have in common.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { subDir } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { quantize } from '../../src/embeddings/store.js';
import type { UnitKind } from './units.js';

export interface Slice {
  /** First row in `matrix`, and how many rows the text has. */
  at: number;
  vectors: number;
}

export class VectorStore {
  private readonly bin: string;
  private readonly index: string;
  private readonly known = new Map<string, Slice>();
  private rows = 0;

  constructor(
    name: string,
    readonly dim: number,
  ) {
    this.bin = join(subDir('vectors'), `${name}.bin`);
    this.index = join(subDir('vectors'), `${name}.idx`);
    for (const line of existsSync(this.index) ? readFileSync(this.index, 'utf8').split('\n') : []) {
      if (!line) continue;
      const [hash, vectors] = line.split(' ');
      this.known.set(hash, { at: this.rows, vectors: Number(vectors) });
      this.rows += Number(vectors);
    }
  }

  has(hash: string): boolean {
    return this.known.has(hash);
  }

  slice(hash: string): Slice {
    const found = this.known.get(hash);
    if (!found) throw new Error(`no vector for ${hash} in ${this.bin}: run embed.ab first`);
    return found;
  }

  add(hash: string, vectors: number, data: Float32Array): void {
    if (data.length !== vectors * this.dim) throw new Error(`${data.length} values for ${vectors}`);
    // The bytes first: an index line always has its vectors.
    appendFileSync(this.bin, quantize(data));
    appendFileSync(this.index, `${hash} ${vectors}\n`);
    this.known.set(hash, { at: this.rows, vectors });
    this.rows += vectors;
  }

  /** Every stored value; a run killed between the two appends leaves a tail that is checked for. */
  matrix(): Int8Array {
    const bytes = readFileSync(this.bin);
    if (bytes.length !== this.rows * this.dim)
      throw new Error(`${this.bin} holds ${bytes.length} bytes, index says ${this.rows * this.dim}`);
    return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
}

export const storeName = (model: string, pooling: string, kind: UnitKind): string =>
  `${model}-${pooling}-${kind}`;
