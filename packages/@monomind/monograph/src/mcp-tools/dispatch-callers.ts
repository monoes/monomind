// ── Calls that may reach a method without naming it ──────────────────────────
// A call of an interface or base member may run any override of it, and a call
// on a union-typed receiver any member's method. Both are callers, listed apart
// from the direct ones as "via Type.method".

import type Database from 'better-sqlite3';
import {
  SUPER_REASON,
  THIS_REASON,
  UNION_REASON,
} from '../pipeline/phases/scope-resolution-edges.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { overridesOf } from '../test-impact/overrides.js';

export interface DispatchCaller {
  /** The calling node. */
  id: string;
  /** The type and method the call names: `Type.method`. */
  via: string;
  score: number;
}

export interface Dispatch {
  /** The base members a method overrides or implements, as `Type.method`. */
  overrides: (methodId: string) => string[];
  /** Callers of the members it overrides: the call may dispatch to it. */
  callers: (methodId: string) => DispatchCaller[];
  /** The `Type.method` of a union-typed call, from its edge; null for any other. */
  unionCall: (reason: string | null, targetId: string) => string | null;
}

export function dispatchOf(db: Database.Database): Dispatch {
  const { above, lineage, ownerOf } = overridesOf(db);
  const calls = db.prepare(
    `SELECT source_id AS id, reason, confidence_score AS score FROM edges
     WHERE target_id = ? AND relation = 'CALLS' AND ${resolvedEdgeSql()}`,
  );
  const named = db.prepare('SELECT name FROM nodes WHERE id = ?');
  const label = (methodId: string): string => {
    const own = ownerOf(methodId);
    return own ? `${own.owner}.${own.name}` : (named.get(methodId) as { name: string }).name;
  };

  return {
    overrides: (methodId) => [...new Set(above(methodId).map(label))],
    callers: (methodId) => {
      const bases = above(methodId);
      if (bases.length === 0) return [];
      const classes = lineage(methodId);
      return bases.flatMap((base) => {
        const via = label(base);
        const rows = calls.all(base) as { id: string; reason: string | null; score: number }[];
        return rows
          .filter(({ id, reason }) => {
            // `super.m()` runs the base method itself.
            if (reason === SUPER_REASON) return false;
            // `this.m()` reaches an override only from a class this one comes from.
            const from = reason === THIS_REASON ? ownerOf(id) : undefined;
            return !from || classes.has(from.id);
          })
          .map(({ id, score }) => ({ id, via, score }));
      });
    },
    unionCall: (reason, targetId) => {
      if (!reason?.startsWith(UNION_REASON)) return null;
      const { name } = named.get(targetId) as { name: string };
      return `${reason.slice(UNION_REASON.length)}.${name}`;
    },
  };
}
