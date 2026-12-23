// ── Which tests to run for a change, closest first (#889) ────────────────────

import { basename } from 'node:path';
import type Database from 'better-sqlite3';
import { TYPE_REASON } from '../pipeline/phases/type-edges.js';
import { resolvedEdgeSql } from '../storage/edge-store.js';
import { coverageHits } from './coverage-hits.js';
import { overridesOf } from './overrides.js';
import { testClassifier } from './test-files.js';

/**
 * How a test reaches the change, best first: it was edited itself; it calls or
 * names a changed symbol; its coverage shows it ran one; it reaches one through
 * other code; it imports the changed file or one calling the change, also by
 * way of re-exports; or it is distant: only a longer chain of imports, or one
 * through a type reference, leads there.
 */
export type TestTier = 'changed' | 'direct' | 'coverage' | 'transitive' | 'import' | 'distant';

/** TDAD's weights (arXiv 2603.17973), plus 1 for a changed test and 0.2 for a distant one. */
export const TIER_SCORE: Record<TestTier, number> = {
  changed: 1,
  direct: 0.95,
  coverage: 0.8,
  transitive: 0.7,
  import: 0.5,
  distant: 0.2,
};

export interface RankedTest {
  filePath: string;
  tier: TestTier;
  score: number;
  /** Edges between the test and the change; 1 is a direct call or import. */
  hops: number;
  /** Coverage measured before the source or the test was last modified. */
  stale?: boolean;
}

export interface TestSelectionInput {
  /** Changed symbols (node ids). */
  targets: string[];
  /** Files the change is in. */
  files: string[];
  /** Those of them that were edited: the tests among them are selected as such. */
  changedFiles?: string[];
  /** How far to follow callers and importers (default 3). */
  depth?: number;
  /** Where the runner configurations are read (default: the index's repository). */
  root?: string;
  /** Keep only the closest this many tests; omitted, every affected test is returned. */
  limit?: number;
  /** Include distant tests (longer import chains or type references). Default false. */
  includeDistant?: boolean;
}

export interface AffectedTestsSelection {
  tests: RankedTest[];
  /** Count of distant tests excluded because `includeDistant` was not set. */
  omittedDistant: number;
}

const CALLER_RELATIONS = "('CALLS','REFERENCES','EXTENDS','IMPLEMENTS')";

interface Found extends RankedTest {
  /** How many nodes or files led to it at this tier and distance. */
  evidence: number;
}

class Selection {
  readonly found = new Map<string, Found>();

  add(filePath: string, tier: TestTier, hops: number, stale = false): void {
    const next = { filePath, tier, score: TIER_SCORE[tier], hops, evidence: 1 };
    const old = this.found.get(filePath);
    const better =
      !old ||
      next.score > old.score ||
      (next.score === old.score &&
        (Number(stale) - Number(old.stale ?? false) || hops - old.hops) < 0);
    if (better) this.found.set(filePath, stale ? { ...next, stale } : next);
    else if (old.tier === tier && old.hops === hops) old.evidence++;
  }
}

interface FileNode {
  id: string;
  label: string;
  filePath: string | null;
}

function nodesById(db: Database.Database): (id: string) => FileNode | undefined {
  const stmt = db.prepare('SELECT id, label, file_path AS filePath FROM nodes WHERE id = ?');
  return (id) => stmt.get(id) as FileNode | undefined;
}

/**
 * Walks callers outwards from the changed symbols. A test file reached is
 * selected and not walked past; a helper is walked through. Returns the files
 * of the code reached, with their distance: their importers may be tests too.
 * With `typeReferences`, uses of a name as a type are walked as well, and a
 * test further than one step away is only distant.
 */
function followCallers(
  db: Database.Database,
  targets: string[],
  depth: number,
  classify: ReturnType<typeof testClassifier>,
  selection: Selection,
  typeReferences: boolean,
): Map<string, number> {
  const node = nodesById(db);
  const callers = db.prepare(
    `SELECT source_id AS id FROM edges WHERE target_id = ? AND relation IN ${CALLER_RELATIONS}
       AND ${resolvedEdgeSql()} AND (? OR reason IS NOT '${TYPE_REASON}')`,
  );
  const further: TestTier = typeReferences ? 'distant' : 'transitive';
  // A call to an overridden or implemented method may dispatch to this one.
  const { above } = overridesOf(db);
  const reachedFiles = new Map<string, number>();
  // A file as a whole stands for the symbols in it.
  const inFile = db.prepare(
    `SELECT s.id AS id FROM nodes f JOIN nodes s ON s.file_path = f.file_path
     WHERE f.id = ? AND s.label != 'File'`,
  );
  const start = targets.flatMap((id) =>
    node(id)?.label === 'File' ? (inFile.all(id) as { id: string }[]).map((r) => r.id) : [id],
  );
  const seen = new Set(start);
  let frontier = start;
  // One step past `depth`, for the tests calling the farthest code.
  for (let hops = 1; hops <= depth + 1 && frontier.length > 0; hops++) {
    const next: string[] = [];
    if (hops === 1) {
      for (const base of start.flatMap(above)) {
        if (!seen.has(base)) next.push(base);
        seen.add(base);
      }
    }
    for (const id of frontier) {
      for (const row of callers.all(id, Number(typeReferences)) as { id: string }[]) {
        const caller = node(row.id);
        if (!caller?.filePath) continue;
        const kind = classify(caller.filePath);
        if (kind === 'test') {
          selection.add(caller.filePath, hops === 1 ? 'direct' : further, hops);
        }
        if (seen.has(caller.id) || kind === 'test' || hops > depth) continue;
        seen.add(caller.id);
        next.push(caller.id);
        if (!reachedFiles.has(caller.filePath)) reachedFiles.set(caller.filePath, hops);
      }
    }
    frontier = next;
  }
  return reachedFiles;
}

/**
 * Selects the tests importing one of the near files (the changed ones, and
 * those calling the change), directly or through files that re-export it.
 */
function nearImports(
  db: Database.Database,
  near: Map<string, number>,
  classify: ReturnType<typeof testClassifier>,
  selection: Selection,
): void {
  const importers = db.prepare(
    `SELECT DISTINCT s.file_path AS p, e.relation = 'RE_EXPORTS' AS reexports FROM nodes t
     JOIN edges e ON e.target_id = t.id AND e.relation IN ('IMPORTS','RE_EXPORTS')
     JOIN nodes s ON s.id = e.source_id
     WHERE t.label = 'File' AND t.file_path = ?`,
  );
  const seen = new Set(near.keys());
  const queue = [...near];
  for (const [file, at] of queue) {
    for (const { p, reexports } of importers.all(file) as { p: string; reexports: number }[]) {
      const kind = classify(p);
      if (kind === 'test') selection.add(p, 'import', at + 1);
      else if (reexports && !seen.has(p)) {
        seen.add(p);
        queue.push([p, at + 1]);
      }
    }
  }
}

/** Selects as distant the tests importing the seed files, directly or through others. */
function followImports(
  db: Database.Database,
  seeds: Map<string, number>,
  depth: number,
  classify: ReturnType<typeof testClassifier>,
  selection: Selection,
): void {
  const importers = db.prepare(
    `SELECT DISTINCT s.file_path AS p FROM nodes t
     JOIN edges e ON e.target_id = t.id AND e.relation IN ('IMPORTS','RE_EXPORTS')
     JOIN nodes s ON s.id = e.source_id
     WHERE t.label = 'File' AND t.file_path = ?`,
  );
  const distance = new Map(seeds);
  for (let d = 0; d <= depth; d++) {
    for (const [file, at] of [...distance]) {
      if (at !== d) continue;
      for (const { p } of importers.all(file) as { p: string | null }[]) {
        if (!p) continue;
        const kind = classify(p);
        if (kind === 'test') selection.add(p, 'distant', d + 1);
        else if (d < depth && (distance.get(p) ?? Number.MAX_SAFE_INTEGER) > d + 1) {
          distance.set(p, d + 1);
        }
      }
    }
  }
}

const words = (path: string): string[] =>
  basename(path)
    .replace(/\.[^.]+$/, '')
    .replace(/(?:\.(?:test|spec)|_test|_spec|^test_)/, '')
    .toLowerCase()
    .split(/[-_.]/)
    .filter(Boolean);

/** 2 when the test is named after a changed file, 1 when its name includes that one. */
function nameAffinity(test: string, files: string[]): number {
  const own = new Set(words(test));
  let best = 0;
  for (const file of files) {
    const theirs = words(file);
    if (theirs.length === 0 || !theirs.every((w) => own.has(w))) continue;
    if (theirs.length === own.size) return 2;
    if (theirs.join('') !== 'index') best = 1;
  }
  return best;
}

/**
 * The tests a change should run, ranked: by tier, then fresh coverage before
 * stale, a name matching a changed file, fewer hops, more ways of reaching the
 * change, and the more focused test (fewer imports). Distant tests are excluded
 * unless `includeDistant` is true, with their count reported in `omittedDistant`.
 */
export function selectAffectedTests(
  db: Database.Database,
  input: TestSelectionInput,
): AffectedTestsSelection {
  const depth = Math.min(input.depth ?? 3, 6);
  const classify = testClassifier(db, input.root);
  const selection = new Selection();

  for (const file of input.changedFiles ?? []) {
    if (classify(file) === 'test') selection.add(file, 'changed', 0);
  }
  const called = followCallers(db, input.targets, depth, classify, selection, false);
  const named = followCallers(db, input.targets, depth, classify, selection, true);
  for (const hit of coverageHits(db, input.targets, input.files)) {
    if (classify(hit.test) === 'test') {
      selection.add(hit.test, 'coverage', hit.exact ? 1 : 2, hit.stale);
    }
  }
  const near = new Map([...called].filter(([, hops]) => hops === 1));
  for (const file of input.files) {
    near.set(file, 0);
    named.set(file, 0);
  }
  nearImports(db, near, classify, selection);
  followImports(db, named, depth, classify, selection);

  const imports = db.prepare(
    `SELECT COUNT(*) AS n FROM nodes s JOIN edges e ON e.source_id = s.id AND +e.relation = 'IMPORTS'
     WHERE s.label = 'File' AND s.file_path = ?`,
  );
  const ranked = [...selection.found.values()]
    .map((test) => ({
      test,
      affinity: nameAffinity(test.filePath, input.files),
      fanOut: (imports.get(test.filePath) as { n: number }).n,
    }))
    .sort(
      (a, b) =>
        b.test.score - a.test.score ||
        Number(a.test.stale ?? false) - Number(b.test.stale ?? false) ||
        b.affinity - a.affinity ||
        a.test.hops - b.test.hops ||
        b.test.evidence - a.test.evidence ||
        a.fanOut - b.fanOut ||
        (a.test.filePath < b.test.filePath ? -1 : 1),
    )
    .map(({ test: { evidence: _evidence, ...test } }) => test);

  if (input.includeDistant) {
    return { tests: ranked.slice(0, input.limit), omittedDistant: 0 };
  }
  const kept = ranked.filter((t) => t.tier !== 'distant');
  return {
    tests: kept.slice(0, input.limit),
    omittedDistant: ranked.length - kept.length,
  };
}

/**
 * The tests a change should run, ranked (excluding distant tests unless
 * `includeDistant` is true). Use {@link selectAffectedTests} to also get the
 * omitted distant test count.
 */
export function rankAffectedTests(db: Database.Database, input: TestSelectionInput): RankedTest[] {
  return selectAffectedTests(db, input).tests;
}
