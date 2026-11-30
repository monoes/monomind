// ── Which methods override which, read from the class hierarchy (#889) ───────

import type Database from 'better-sqlite3';

/** Levels of inheritance followed. */
const MAX_LEVELS = 6;

/** The class or interface a method belongs to, and the method's name. */
export interface MethodOwner {
  id: string;
  owner: string;
  name: string;
}

export interface Overrides {
  /** What a method belongs to; absent for any other symbol. */
  ownerOf: (methodId: string) => MethodOwner | undefined;
  /** The class of a method and the classes and interfaces it comes from. */
  lineage: (methodId: string) => Set<string>;
  /** The same method in subclasses and implementers. */
  below: (methodId: string) => string[];
  /** The same method in the classes and interfaces it comes from. */
  above: (methodId: string) => string[];
}

/** The build keeps no override edges: they follow from `EXTENDS` and `CONTAINS`. */
export function overridesOf(db: Database.Database): Overrides {
  const owner = db.prepare(
    `SELECT c.id AS id, c.name AS owner, m.name AS name FROM edges e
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

  const ownerOf = (methodId: string) => owner.get(methodId) as MethodOwner | undefined;
  /** The classes one or more `step`s from `start`, nearest first. */
  const reachable = (step: Database.Statement, start: string): string[] => {
    const seen = new Set([start]);
    const found: string[] = [];
    let classes = [start];
    for (let level = 0; level < MAX_LEVELS && classes.length > 0; level++) {
      classes = classes
        .flatMap((id) => (step.all(id) as { id: string }[]).map((r) => r.id))
        .filter((id) => !seen.has(id) && seen.add(id));
      found.push(...classes);
    }
    return found;
  };
  const walk = (step: Database.Statement) => (methodId: string) => {
    const own = ownerOf(methodId);
    // A constructor overrides nothing: `new` names the class it makes.
    if (!own || own.name === 'constructor') return [];
    return reachable(step, own.id).flatMap((id) =>
      (method.all(id, own.name) as { id: string }[]).map((r) => r.id),
    );
  };
  const lineage = (methodId: string) => {
    const own = ownerOf(methodId);
    return new Set(own ? [own.id, ...reachable(parents, own.id)] : []);
  };
  return { ownerOf, lineage, below: walk(subclasses), above: walk(parents) };
}
