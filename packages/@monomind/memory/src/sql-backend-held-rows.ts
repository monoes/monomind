/**
 * What a long-lived process keeps between searches (#899): the embedded rows a
 * brute-force vector search scores. Reading them from the store is a pass over
 * every row, hundreds of milliseconds at 50,000 chunks; they are read once and
 * kept until the store changes, which the store's change counter says
 * (sql-generation.ts). A store without one has nothing held.
 *
 * The vectors take `dimensions × 4` bytes a row: about 15 MB per 10,000 rows
 * at 384 dimensions. One process holds at most `HELD_BYTES` of them across its
 * stores and namespaces; a namespace that does not fit keeps what it holds and
 * reads the rest from the store on every search, inside the search's deadline.
 *
 * Reads resume after the last rowid read, so a search that runs out of time
 * stops part-way, the rest is read in the background, and the next search
 * finds it held.
 *
 * @module v1/memory/sql-backend-held-rows
 */

import type { SqlBackend } from './sql-backend.js';
import type { SqlDriver } from './sql-driver.js';
import { storeGeneration } from './sql-generation.js';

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
/** Bytes of vectors one process holds: 50,000 rows at 1,024 dimensions, about
 *  175,000 at 384, past the 100,000 rows where search uses the HNSW index. */
const HELD_BYTES = 256 * 1024 * 1024;

let heldLimit = HELD_BYTES;
let heldBytes = 0;

/** Tests only: the byte limit (`undefined` restores `HELD_BYTES`), and what is held. */
export function setHeldVectorLimit(bytes?: number): void {
  heldLimit = bytes ?? HELD_BYTES;
}
export const heldVectorBytes = (): number => heldBytes;

/** A point in time to stop at, and whether stopping there left work undone. */
export interface Budget {
  /** Epoch milliseconds; absent means no limit. */
  deadline?: number;
  stopped: boolean;
}

export const due = (budget: Budget): boolean =>
  budget.deadline !== undefined && Date.now() >= budget.deadline;

/**
 * Finishes a read a deadline cut short, a slice at a time between other work,
 * so the rows are held by the next search instead of being read a deadline's
 * worth per search. `read` returns true when there is nothing left to do.
 */
export function carryOn(read: (budget: Budget) => boolean): void {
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

/** A backend's held rows go when it shuts down, or when it is collected. */
export function onShutdown(backend: SqlBackend, release: () => void): void {
  backend.once('shutdown', release);
}

interface VectorRows {
  generation: number;
  /** Entry rowid the next read starts after. */
  after: number;
  /** Every row is held. */
  complete: boolean;
  /** The byte limit stopped holding: rows after `after` are read every search. */
  full: boolean;
  /** The rest is being read in the background. */
  carrying: boolean;
  ids: string[];
  /** The `<hash>` of a `doc:<hash>:<n>` key, else null. */
  docHashes: (string | null)[];
  /** The `<hash>` of a `highlight:<hash>:<id>` key, else null. */
  highlightHashes: (string | null)[];
  /** 0 for an entry that never expires. */
  expiresAt: number[];
  blocks: Float32Array[];
  /** Floats taken in the last block. */
  used: number;
  /** Bytes of `blocks`, counted in `heldBytes`. */
  bytes: number;
  /** Where each row's vector is: block, first float, length. */
  block: number[];
  offset: number[];
  length: number[];
  /** Each vector's sum of squares, summed as `cosineSimilarity` sums it. */
  squares: number[];
}

const emptyRows = (generation: number, full = false): VectorRows => ({
  generation,
  after: 0,
  complete: false,
  full,
  carrying: false,
  ids: [],
  docHashes: [],
  highlightHashes: [],
  expiresAt: [],
  blocks: [],
  used: 0,
  bytes: 0,
  block: [],
  offset: [],
  length: [],
  squares: [],
});

function release(rows: VectorRows): void {
  heldBytes -= rows.bytes;
  rows.bytes = 0;
  rows.blocks = [];
  // Whatever still reads it in the background stops.
  rows.complete = true;
}

type Sets = Map<string, VectorRows>;
const heldVectors = new WeakMap<SqlBackend, Sets>();
const collected = new FinalizationRegistry<Sets>((sets) => {
  for (const rows of sets.values()) release(rows);
});

function vectorRows(backend: SqlBackend, d: SqlDriver, namespace?: string): VectorRows {
  const generation = storeGeneration(d);
  // No counter, no way to tell a change: read everything every time.
  if (generation === null) return emptyRows(-1, true);
  let sets = heldVectors.get(backend);
  if (!sets) {
    const own: Sets = new Map();
    heldVectors.set(backend, own);
    collected.register(backend, own);
    onShutdown(backend, () => {
      for (const rows of own.values()) release(rows);
      own.clear();
      heldVectors.delete(backend);
    });
    sets = own;
  }
  const key = namespace ?? '';
  let rows = sets.get(key);
  if (rows?.generation !== generation) {
    if (rows) release(rows);
    rows = emptyRows(generation);
  }
  // Most recently searched last: the first is the one to let go.
  sets.delete(key);
  if (sets.size >= MAX_HELD) {
    const oldest = sets.keys().next().value as string;
    release(sets.get(oldest)!);
    sets.delete(oldest);
  }
  sets.set(key, rows);
  return rows;
}

/** Room in the last block for `length` floats, taking a new block within the
 *  byte limit when there is none; false when the limit leaves no room. */
function room(rows: VectorRows, length: number): boolean {
  const last = rows.blocks[rows.blocks.length - 1];
  if (last && rows.used + length <= last.length) return true;
  const floats = Math.min(Math.max(BLOCK_FLOATS, length), Math.floor((heldLimit - heldBytes) / 4));
  if (floats < length) return false;
  rows.blocks.push(new Float32Array(floats));
  rows.used = 0;
  rows.bytes += floats * 4;
  heldBytes += floats * 4;
  return true;
}

/** Scores one row, leaving out one of another length, expired or superseded. */
type Scorer = (
  id: string,
  hash: string | null,
  highlightHash: string | null,
  expiresAt: number,
  vectors: Float32Array,
  offset: number,
  length: number,
  squares: number,
) => void;

interface StoredRow {
  rowid: number;
  id: string;
  hash: string | null;
  highlightHash: string | null;
  expiresAt: number;
  vector: Uint8Array;
}

/**
 * Reads rows after `after` until the store is exhausted (returns true) or, a
 * few rows in at least, time is up or `take` refuses a row (false).
 */
function readStored(
  d: SqlDriver,
  namespace: string | undefined,
  after: number,
  budget: Budget,
  take: (row: StoredRow) => boolean,
): boolean {
  const read = d.iterate(
    `SELECT e.rowid AS r, e.id, e.key, e.expires_at AS x, emb.embedding AS v
       FROM memory_entries e
       JOIN memory_embeddings emb ON emb.entry_id = e.id
      WHERE ${namespace ? 'e.namespace = ? AND ' : ''}e.rowid > ?
      ORDER BY e.rowid`,
    namespace ? [namespace, after] : [after],
  );
  let n = 0;
  for (const row of read) {
    if (++n % READ_ROWS_PER_LOOK === 0 && due(budget)) {
      budget.stopped = true;
      return false;
    }
    const buf = row.v as Uint8Array | undefined;
    const key = String(row.key ?? '');
    const stored = {
      rowid: Number(row.r),
      id: String(row.id),
      hash: key.startsWith('doc:') ? (key.split(':')[1] ?? '') : null,
      highlightHash: key.startsWith('highlight:') ? (key.split(':')[1] ?? '') : null,
      expiresAt: Number(row.x ?? 0),
      vector: buf && buf.byteLength % 4 === 0 ? buf : new Uint8Array(0),
    };
    if (!take(stored)) return false;
  }
  return true;
}

/** Reads rows into `rows`, scoring each, until done, out of time or full. */
function holdMore(
  d: SqlDriver,
  rows: VectorRows,
  namespace: string | undefined,
  budget: Budget,
  score?: Scorer,
): void {
  const exhausted = readStored(d, namespace, rows.after, budget, (row) => {
    const length = row.vector.byteLength / 4;
    if (length === 0) {
      rows.after = row.rowid;
      return true;
    }
    if (!room(rows, length)) {
      rows.full = true;
      return false;
    }
    const last = rows.blocks[rows.blocks.length - 1];
    new Uint8Array(last.buffer, rows.used * 4, row.vector.byteLength).set(row.vector);
    const squares = dot(last, rows.used, last, rows.used, length);
    rows.after = row.rowid;
    rows.ids.push(row.id);
    rows.docHashes.push(row.hash);
    rows.highlightHashes.push(row.highlightHash);
    rows.expiresAt.push(row.expiresAt);
    rows.block.push(rows.blocks.length - 1);
    rows.offset.push(rows.used);
    rows.length.push(length);
    rows.squares.push(squares);
    score?.(row.id, row.hash, row.highlightHash, row.expiresAt, last, rows.used, length, squares);
    rows.used += length;
    return true;
  });
  if (exhausted) rows.complete = true;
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
  query: {
    embedding: Float32Array;
    namespace?: string;
    liveDocHashes?: readonly string[];
    strictDocHashes?: boolean;
  },
  budget: Budget,
  score: (id: string, similarity: number) => void,
): void {
  const rows = vectorRows(backend, d, query.namespace);
  const live = query.liveDocHashes ? new Set(query.liveDocHashes) : null;
  const strict = query.strictDocHashes === true;
  const now = Date.now();
  const { embedding } = query;
  const dimensions = embedding.length;
  const norm = Math.sqrt(dot(embedding, 0, embedding, 0, dimensions));
  const scorer: Scorer = (id, hash, highlightHash, expiresAt, vectors, offset, length, squares) => {
    if (length !== dimensions) return;
    if (expiresAt !== 0 && expiresAt <= now) return;
    if (live) {
      if (strict) {
        const keyHash = hash ?? highlightHash;
        if (keyHash === null || !live.has(keyHash)) return;
      } else if (hash !== null && !live.has(hash)) {
        return;
      }
    }
    const denom = norm * Math.sqrt(squares);
    score(
      id,
      dimensions === 0 || denom === 0 ? 0 : dot(embedding, 0, vectors, offset, dimensions) / denom,
    );
  };
  const held = rows.ids.length;
  for (let i = 0; i < held; i++) {
    if (i % HELD_ROWS_PER_LOOK === HELD_ROWS_PER_LOOK - 1 && due(budget)) {
      budget.stopped = true;
      break;
    }
    const block = rows.blocks[rows.block[i]];
    scorer(
      rows.ids[i],
      rows.docHashes[i],
      rows.highlightHashes[i],
      rows.expiresAt[i],
      block,
      rows.offset[i],
      rows.length[i],
      rows.squares[i],
    );
  }
  if (rows.complete) return;
  // Even out of time, a few rows more are read: every search moves the read on.
  if (!rows.full) holdMore(d, rows, query.namespace, budget, scorer);
  if (rows.full) {
    // Past the byte limit the rest is scored straight from the store.
    readStored(d, query.namespace, rows.after, budget, (row) => {
      const length = row.vector.byteLength / 4;
      if (length === 0) return true;
      const vector = new Float32Array(row.vector.slice().buffer);
      scorer(
        row.id,
        row.hash,
        row.highlightHash,
        row.expiresAt,
        vector,
        0,
        length,
        dot(vector, 0, vector, 0, length),
      );
      return true;
    });
  } else if (!rows.complete && !rows.carrying) {
    rows.carrying = true;
    const sets = heldVectors.get(backend);
    carryOn((slice) => {
      // Rows let go of, out of date or full are not read on.
      if (rows.complete || rows.full || sets?.get(query.namespace ?? '') !== rows) return true;
      if (storeGeneration(d) !== rows.generation) return true;
      holdMore(d, rows, query.namespace, slice);
      return rows.complete || rows.full;
    });
  }
}
