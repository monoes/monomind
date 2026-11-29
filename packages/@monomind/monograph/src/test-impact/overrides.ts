// ── Which methods override which, read from the class hierarchy (#889) ───────

import type Database from 'better-sqlite3';

/** Levels of inheritance followed. */
const MAX_LEVELS = 6;

export interface Overrides {
  /** The same method in subclasses and implementers. */
  below: (methodId: string) => string[];
  /** The same method in the classes and interfaces it comes from. */
  above: (methodId: string) => string[];
}

/** The build keeps no override edges: they follow from `EXTENDS` and `CONTAINS`. */
export function overridesOf(db: Database.Database): Overrides {
  const owner = db.prepare(
    `SELECT c.id AS id, m.name AS name FROM edges e
     JOIN nodes c ON c.id = e.source_id JOIN nodes m ON m.id = e.target_id
     WHERE e.target_id = ? AND +e.relation = 'CONTAINS' AND c.label != 'File'`,
  );
  const related = (from: 'source_id' | 'target_id', to: 'source_id' | 'target_id') =>
    db.prepare(
      `SELECT ${to} AS id FROM edges WHERE ${from} = ? AND +relation IN ('EXTENDS','IMPLEMENTS')`,
    );
  const subclasses = related('target_id', 'source_id');
  const parents = related('source_id', 'target_id');
  const method = db.prepare(
    `SELECT m.id AS id FROM edges e JOIN nodes m ON m.id = e.target_id
     WHERE e.source_id = ? AND +e.relation = 'CONTAINS' AND m.name = ?`,
  );

  const walk = (step: Database.Statement) => (methodId: string) => {
    const own = owner.get(methodId) as { id: string; name: string } | undefined;
    if (!own) return [];
    const seen = new Set([own.id]);
    const found: string[] = [];
    let classes = [own.id];
    for (let level = 0; level < MAX_LEVELS && classes.length > 0; level++) {
      classes = classes
        .flatMap((id) => (step.all(id) as { id: string }[]).map((r) => r.id))
        .filter((id) => !seen.has(id) && seen.add(id));
      for (const id of classes) {
        found.push(...(method.all(id, own.name) as { id: string }[]).map((r) => r.id));
      }
    }
    return found;
  };
  return { below: walk(subclasses), above: walk(parents) };
}
