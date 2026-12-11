import type { EdgeConfidence } from '../../types.js';
import { makeId } from '../../types.js';
import type { How } from './scope-resolution-target.js';

// Split out of scope-resolution.ts (file-size sweep).

// ── Edge emission ────────────────────────────────────────────────────────────

export interface PreparedEdgeStmts {
  selectExisting: import('better-sqlite3').Statement;
  upgrade: import('better-sqlite3').Statement;
  insertNew: import('better-sqlite3').Statement;
}

export function prepareEdgeStmts(db: import('better-sqlite3').Database): PreparedEdgeStmts {
  return {
    selectExisting: db.prepare(
      `SELECT id, confidence_score, reason FROM edges WHERE source_id = ? AND target_id = ? AND relation = 'CALLS'`,
    ),
    upgrade: db.prepare(
      `UPDATE edges SET confidence = ?, confidence_score = ?, reason = ? WHERE id = ?`,
    ),
    insertNew: db.prepare(
      `INSERT OR IGNORE INTO edges (id, source_id, target_id, relation, confidence, confidence_score, reason) VALUES (?, ?, ?, 'CALLS', ?, ?, ?)`,
    ),
  };
}

export const RESOLVED_CONFIDENCE_SCORE = 0.75;

/** What the `reason` of a call on a union-typed receiver starts with, before the type. */
export const UNION_REASON = 'heuristic: union ';
export const SUPER_REASON = 'heuristic: super';
export const THIS_REASON = 'heuristic: this';

/** `AMBIGUOUS` edges are guesses: impact and context list them apart (#874). */
const TRUST: Record<How, [EdgeConfidence, number]> = {
  'same-file': ['EXTRACTED', RESOLVED_CONFIDENCE_SCORE],
  'same-package': ['EXTRACTED', RESOLVED_CONFIDENCE_SCORE],
  import: ['EXTRACTED', RESOLVED_CONFIDENCE_SCORE],
  this: ['EXTRACTED', RESOLVED_CONFIDENCE_SCORE],
  // `super.m()` runs the method it names, never an override of it.
  super: ['EXTRACTED', RESOLVED_CONFIDENCE_SCORE],
  'receiver-type': ['INFERRED', 0.7],
  union: ['INFERRED', 0.6],
  'name-only': ['AMBIGUOUS', 0.2],
};

/** One edge per caller and target, recording the most trusted way it was resolved. */
export function emitEdge(
  stmts: PreparedEdgeStmts,
  sourceId: string,
  targetId: string,
  how: How,
  union?: string,
): 'inserted' | 'upgraded' | 'skipped' {
  if (sourceId === targetId) return 'skipped';
  const [confidence, score] = TRUST[how];
  const reason = union ? `${UNION_REASON}${union}` : `heuristic: ${how}`;

  const existing = stmts.selectExisting.get(sourceId, targetId) as
    | { id: string; confidence_score: number; reason: string }
    | undefined;

  if (existing) {
    // Any other resolved call says more than `super` about who may be reached.
    const beyondSuper = existing.reason === SUPER_REASON && how !== 'super' && how !== 'name-only';
    if (score > existing.confidence_score || beyondSuper)
      stmts.upgrade.run(confidence, score, reason, existing.id);
    return 'upgraded';
  }

  const edgeId = makeId(sourceId, targetId, 'calls_resolved');
  try {
    stmts.insertNew.run(edgeId, sourceId, targetId, confidence, score, reason);
    return 'inserted';
  } catch {
    return 'skipped';
  }
}
