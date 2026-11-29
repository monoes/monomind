// ── Which tests' coverage shows they ran the changed code (#889) ─────────────

import type Database from 'better-sqlite3';

/** `reason` of the `TESTS` edges made from coverage. */
export const COVERAGE_REASON = 'coverage';
export const STALE_COVERAGE_REASON = 'coverage stale';

export interface CoverageHit {
  test: string;
  /** False when the report only says the changed symbol's file ran. */
  exact: boolean;
  stale: boolean;
}

interface Row {
  test: string;
  id: string;
  label: string;
  reason: string;
}

/**
 * Tests whose coverage ran a changed symbol. Where a report names no function of
 * a changed file, that the file ran counts; where it names others only, it does
 * not.
 */
export function coverageHits(
  db: Database.Database,
  targets: string[],
  files: string[],
): CoverageHit[] {
  const covering = db.prepare(
    `SELECT s.file_path AS test, t.id AS id, t.label AS label, e.reason AS reason
     FROM nodes t
     JOIN edges e ON e.target_id = t.id AND e.relation = 'TESTS' AND e.reason LIKE 'coverage%'
     JOIN nodes s ON s.id = e.source_id
     WHERE t.file_path = ?`,
  );
  const fileOf = db.prepare("SELECT file_path AS p FROM nodes WHERE id = ? AND label != 'File'");
  const changed = new Set(targets);
  const symbolFiles = new Set(
    targets.map((id) => (fileOf.get(id) as { p: string | null } | undefined)?.p),
  );

  const hits: CoverageHit[] = [];
  for (const file of files) {
    const byTest = new Map<string, Row[]>();
    for (const row of covering.all(file) as Row[]) {
      byTest.set(row.test, [...(byTest.get(row.test) ?? []), row]);
    }
    for (const [test, rows] of byTest) {
      const symbols = rows.filter((r) => r.label !== 'File');
      const wanted = symbolFiles.has(file);
      let proof = wanted ? symbols.filter((r) => changed.has(r.id)) : rows;
      const exact = proof.length > 0;
      if (!exact && symbols.length === 0) proof = rows;
      if (proof.length === 0) continue;
      hits.push({ test, exact, stale: proof.every((r) => r.reason === STALE_COVERAGE_REASON) });
    }
  }
  return hits;
}
