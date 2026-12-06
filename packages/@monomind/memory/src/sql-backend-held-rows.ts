/**
 * What a long-lived process keeps between searches (#899): the embedded rows a
 * brute-force vector search scores, and the full-text rowid of every entry that
 * keyword coverage looks up. Reading either from the store is a pass over every
 * row, hundreds of milliseconds at 50,000 chunks; both are read once and kept
 * until the store changes.
 *
 * A change is judged by a fingerprint read from indexes alone: row counts, the
 * largest rowids and the latest `updated_at`. Every write that changes a
 * vector, a key, a namespace or an expiry moves one of them (a store replaces
 * its row, which takes a new rowid). Recording usage does not, so serving a
 * search does not throw the rows away.
 *
 * Reads resume after the last rowid read, so a search that runs out of time
 * stops part-way and the next one carries on.
 *
 * @module v1/memory/sql-backend-held-rows
 */

import type { SqlBackend } from './sql-backend.js';
import type { SqlDriver } from './sql-driver.js';

/** Rows scored from memory between two looks at the clock. */
const HELD_ROWS_PER_LOOK = 256;
/** Rows read from the store between two looks: one can take a millisecond
 *  when its pages are not in memory. */
const READ_ROWS_PER_LOOK = 8;
/** Floats per block the vectors are packed into: a few large buffers rather
 *  than one per row, which the garbage collector would have to walk. */
const BLOCK_FLOATS = 1 << 20;
/** Namespaces whose rows one backend keeps. */
const MAX_HELD = 8;
/** Milliseconds of reading at a time once a read carries on unasked. */
const SLICE_MS = 20;

/** A point in time to stop at, and whether stopping there left work undone. */
export interface Budget {
  /** Epoch milliseconds; absent means no limit. */
  deadline?: number;
  stopped: boolean;
}

const due = (budget: Budget): boolean =>
  budget.deadline !== undefined && Date.now() >= budget.deadline;

/**
 * Finishes a read a deadline cut short, a slice at a time between other work,
 * so the rows are held by the next search instead of being read a deadline's
 * worth per search. `read` returns true when there is nothing left to do.
 */
function carryOn(read: (budget: Budget) => boolean): void {
  const step = () => {
    let done = true;
    try {
      done = read({ deadline: Date.now() + SLICE_MS, stopped: false });
    } catch {
      /* the store closed or failed: the next search reads again */
    }
    if (!done) setTimeout(step, 0).unref?.();
  };
  setTimeout(step, 0).unref?.();
}

function fingerprint(d: SqlDriver, extra = ''): string {
  const r = d.get(
    `SELECT (SELECT COUNT(*) FROM memory_embeddings) AS a,
            (SELECT MAX(rowid) FROM memory_embeddings) AS b,
            (SELECT COUNT(*) FROM memory_entries) AS c,
            (SELECT MAX(rowid) FROM memory_entries) AS d,
            (SELECT MAX(updated_at) FROM memory_entries) AS e${extra}`,
  );
  return r ? Object.values(r).join(':') : '';
}

interface VectorRows {
  fingerprint: string;
  /** Entry rowid the next read starts after. */
  after: number;
  complete: boolean;
  ids: string[];
  /** The `<hash>` of a `doc:<hash>:<n>` key, else null. */
  docHashes: (string | null)[];
  /** 0 for an entry that never expires. */
  expiresAt: number[];
  blocks: Float32Array[];
  /** Floats taken in the last block. */
  used: number;
  /** Where each row's vector is: block, first float, length. */
  block: number[];
  offset: number[];
  length: number[];
  /** Each vector's sum of squares, summed as `cosineSimilarity` sums it. */
  squares: number[];
  /** The rest is being read in the background. */
  carrying: boolean;
}

const heldVectors = new WeakMap<SqlBackend, Map<string, VectorRows>>();

function vectorRows(backend: SqlBackend, d: SqlDriver, namespace?: string): VectorRows {
  let sets = heldVectors.get(backend);
  if (!sets) heldVectors.set(backend, (sets = new Map()));
  const key = namespace ?? '';
  const print = fingerprint(d);
  let rows = sets.get(key);
  if (rows?.fingerprint !== print) {
    rows = {
      fingerprint: print,
      after: 0,
      complete: false,
      ids: [],
      docHashes: [],
      expiresAt: [],
      blocks: [],
      used: 0,
      block: [],
      offset: [],
      length: [],
      squares: [],
      carrying: false,
    };
  }
  // Most recently searched last: the first is the one to let go.
  sets.delete(key);
  if (sets.size >= MAX_HELD) sets.delete(sets.keys().next().value as string);
  sets.set(key, rows);
  return rows;
}

/** Reads rows after `rows.after` until the store is exhausted or, a few rows
 *  in at least, time is up, calling `seen` with the index of each row. */
function readVectorRows(
  d: SqlDriver,
  rows: VectorRows,
  namespace: string | undefined,
  budget: Budget,
  seen: (i: number) => void,
): void {
  const read = d.iterate(
    `SELECT e.rowid AS r, e.id, e.key, e.expires_at AS x, emb.embedding AS v
       FROM memory_entries e
       JOIN memory_embeddings emb ON emb.entry_id = e.id
      WHERE ${namespace ? 'e.namespace = ? AND ' : ''}e.rowid > ?
      ORDER BY e.rowid`,
    namespace ? [namespace, rows.after] : [rows.after],
  );
  let n = 0;
  for (const row of read) {
    if (++n % READ_ROWS_PER_LOOK === 0 && due(budget)) {
      budget.stopped = true;
      return;
    }
    rows.after = Number(row.r);
    const buf = row.v as Uint8Array | undefined;
    if (!buf || buf.byteLength % 4 !== 0) continue;
    const length = buf.byteLength / 4;
    let last = rows.blocks[rows.blocks.length - 1];
    if (!last || rows.used + length > last.length) {
      last = new Float32Array(Math.max(BLOCK_FLOATS, length));
      rows.blocks.push(last);
      rows.used = 0;
    }
    new Uint8Array(last.buffer, rows.used * 4, buf.byteLength).set(buf);
    const key = String(row.key ?? '');
    rows.ids.push(String(row.id));
    rows.docHashes.push(key.startsWith('doc:') ? (key.split(':')[1] ?? '') : null);
    rows.expiresAt.push(Number(row.x ?? 0));
    rows.block.push(rows.blocks.length - 1);
    rows.offset.push(rows.used);
    rows.length.push(length);
    rows.squares.push(dot(last, rows.used, last, rows.used, length));
    rows.used += length;
    seen(rows.ids.length - 1);
  }
  rows.complete = true;
}

function dot(a: Float32Array, aAt: number, b: Float32Array, bAt: number, length: number): number {
  let sum = 0;
  for (let i = 0; i < length; i++) sum += a[aAt + i] * b[bAt + i];
  return sum;
}

/**
 * Passes the cosine similarity of `query.embedding` and every live, unexpired
 * embedded row of `namespace` (all rows when absent) to `score`, from rows
 * kept in memory, reading the rest from the store. The value is the one
 * `cosineSimilarity` returns: the same sums in the same order, the row's half
 * computed once. Past the deadline it stops and sets `budget.stopped`: what
 * was scored by then is what the caller gets.
 */
export function scoreVectorRows(
  backend: SqlBackend,
  d: SqlDriver,
  query: { embedding: Float32Array; namespace?: string; liveDocHashes?: readonly string[] },
  budget: Budget,
  score: (id: string, similarity: number) => void,
): void {
  const rows = vectorRows(backend, d, query.namespace);
  const live = query.liveDocHashes ? new Set(query.liveDocHashes) : null;
  const now = Date.now();
  const { embedding } = query;
  const dimensions = embedding.length;
  const norm = Math.sqrt(dot(embedding, 0, embedding, 0, dimensions));
  const consider = (i: number) => {
    if (rows.length[i] !== dimensions) return;
    const expiresAt = rows.expiresAt[i];
    if (expiresAt !== 0 && expiresAt <= now) return;
    const hash = rows.docHashes[i];
    if (live && hash !== null && !live.has(hash)) return;
    const denom = norm * Math.sqrt(rows.squares[i]);
    const vectors = rows.blocks[rows.block[i]];
    score(
      rows.ids[i],
      dimensions === 0 || denom === 0
        ? 0
        : dot(embedding, 0, vectors, rows.offset[i], dimensions) / denom,
    );
  };
  const held = rows.ids.length;
  for (let i = 0; i < held; i++) {
    if (i % HELD_ROWS_PER_LOOK === HELD_ROWS_PER_LOOK - 1 && due(budget)) {
      budget.stopped = true;
      break;
    }
    consider(i);
  }
  // Even out of time, one batch more is read: every search moves the read on.
  if (!rows.complete) readVectorRows(d, rows, query.namespace, budget, consider);
  if (!rows.complete && !rows.carrying) {
    rows.carrying = true;
    const held = heldVectors.get(backend);
    carryOn((slice) => {
      // Rows let go of, or out of date, are not worth finishing.
      if (held?.get(query.namespace ?? '') !== rows || fingerprint(d) !== rows.fingerprint)
        return true;
      readVectorRows(d, rows, query.namespace, slice, () => {});
      return rows.complete;
    });
  }
}

interface FtsRowids {
  fingerprint: string;
  after: number;
  complete: boolean;
  carrying: boolean;
  /** An entry can have more than one full-text row (a store from before the
   *  trigger fix); each is looked up, as the per-call pass did. */
  byId: Map<string, number[]>;
}

const heldFtsRowids = new WeakMap<SqlBackend, FtsRowids>();

const ftsFingerprint = (d: SqlDriver) =>
  fingerprint(d, ', (SELECT rowid FROM memory_entries_fts ORDER BY rowid DESC LIMIT 1) AS f');

function readFtsRowids(d: SqlDriver, held: FtsRowids, budget: Budget): void {
  let n = 0;
  for (const row of d.iterate(
    'SELECT rowid AS r, entry_id FROM memory_entries_fts WHERE rowid > ? ORDER BY rowid',
    [held.after],
  )) {
    if (++n % READ_ROWS_PER_LOOK === 0 && due(budget)) {
      budget.stopped = true;
      return;
    }
    held.after = Number(row.r);
    const id = String(row.entry_id);
    const rowids = held.byId.get(id);
    if (rowids) rowids.push(held.after);
    else held.byId.set(id, [held.after]);
  }
  held.complete = true;
}

/**
 * The full-text rowids of `ids`, each mapped to its id. `entry_id` is not
 * indexed, so finding them takes a pass over the full-text rows; the map is
 * kept until the store or its full-text index changes. A row the pass has not
 * reached when time runs out is left out, and `budget.stopped` is set.
 */
export function ftsRowids(
  backend: SqlBackend,
  d: SqlDriver,
  ids: readonly string[],
  budget: Budget,
): Map<number, string> {
  const print = ftsFingerprint(d);
  let held = heldFtsRowids.get(backend);
  if (held?.fingerprint !== print) {
    held = { fingerprint: print, after: 0, complete: false, carrying: false, byId: new Map() };
    heldFtsRowids.set(backend, held);
  }
  const rows = held;
  if (!rows.complete) {
    readFtsRowids(d, rows, budget);
    if (!rows.complete && !rows.carrying) {
      rows.carrying = true;
      carryOn((slice) => {
        if (heldFtsRowids.get(backend) !== rows || ftsFingerprint(d) !== rows.fingerprint)
          return true;
        readFtsRowids(d, rows, slice);
        return rows.complete;
      });
    }
  }
  const byRowid = new Map<number, string>();
  for (const id of ids) for (const rowid of rows.byId.get(id) ?? []) byRowid.set(rowid, id);
  return byRowid;
}
