/**
 * The full-text rowids of every entry, kept between searches (#899): keyword
 * coverage looks entries up by them, and `entry_id` is not indexed, so finding
 * them is a pass over every full-text row. Kept until the store's change
 * counter moves or a full-text row is added outside the entries' triggers.
 *
 * @module v1/memory/sql-backend-held-fts
 */

import type { SqlBackend } from './sql-backend.js';
import { type Budget, carryOn, due, onShutdown } from './sql-backend-held-rows.js';
import type { SqlDriver } from './sql-driver.js';
import { storeGeneration } from './sql-generation.js';

/** Rows read between two looks at the clock. */
const READ_ROWS_PER_LOOK = 8;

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

/** Null when the store has no change counter: nothing is kept then. */
function ftsFingerprint(d: SqlDriver): string | null {
  const generation = storeGeneration(d);
  if (generation === null) return null;
  const last = d.get('SELECT rowid AS r FROM memory_entries_fts ORDER BY rowid DESC LIMIT 1');
  return `${generation}:${last?.r ?? 0}`;
}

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
 * The full-text rowids of `ids`, each mapped to its id. A row the pass has not
 * reached when time runs out is left out, and `budget.stopped` is set.
 */
export function ftsRowids(
  backend: SqlBackend,
  d: SqlDriver,
  ids: readonly string[],
  budget: Budget,
): Map<number, string> {
  const print = ftsFingerprint(d);
  let rows = heldFtsRowids.get(backend);
  if (print === null || rows?.fingerprint !== print) {
    const fresh: FtsRowids = {
      fingerprint: print ?? '',
      after: 0,
      complete: false,
      carrying: false,
      byId: new Map(),
    };
    if (print !== null) {
      if (!rows) onShutdown(backend, () => heldFtsRowids.delete(backend));
      heldFtsRowids.set(backend, fresh);
    }
    rows = fresh;
  }
  const held = rows;
  if (!held.complete) {
    readFtsRowids(d, held, budget);
    if (print !== null && !held.complete && !held.carrying) {
      held.carrying = true;
      carryOn((slice) => {
        if (heldFtsRowids.get(backend) !== held || ftsFingerprint(d) !== held.fingerprint)
          return true;
        readFtsRowids(d, held, slice);
        return held.complete;
      });
    }
  }
  const byRowid = new Map<number, string>();
  for (const id of ids) for (const rowid of held.byId.get(id) ?? []) byRowid.set(rowid, id);
  return byRowid;
}
