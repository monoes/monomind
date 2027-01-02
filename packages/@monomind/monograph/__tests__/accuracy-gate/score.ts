/** Scores a built graph against the type checker's ground truth (#873). */

import type Database from 'better-sqlite3';
import { type CallKey, isTestPath, type Truth, type TruthCall } from './truth.js';
import { packageOf } from './workspace.js';

export const callKey = (c: CallKey): string => `${c.from} -> ${c.to}#${c.name}`;

/**
 * Which edges `graphCalls` takes: all of them, those confirmed/added by the TS
 * compiler (`kind: 'compiler'`), those confirmed/added by a SCIP import
 * (`kind: 'scip'`), either compiler-backed source (`confirmed`), or only
 * unconfirmed heuristic edges (#891).
 */
export type EdgeSource = 'all' | 'compiler' | 'scip' | 'confirmed' | 'unconfirmed';

const COMPILER_MARK = `e.evidence LIKE '%"kind":"compiler"%'`;
const SCIP_MARK = `e.evidence LIKE '%"kind":"scip"%'`;
const CONFIRMED_MARK = `(${COMPILER_MARK} OR ${SCIP_MARK})`;
const SOURCE_SQL: Record<EdgeSource, string> = {
  all: '1',
  compiler: COMPILER_MARK,
  scip: SCIP_MARK,
  confirmed: CONFIRMED_MARK,
  unconfirmed: `(e.evidence IS NULL OR NOT ${CONFIRMED_MARK})`,
};

/**
 * Distinct edges of the graph, keyed like the truth: `CALLS` unless `relations`
 * names others (an import adds `REFERENCES`, which the truth does not tell from calls).
 */
export function graphCalls(
  db: Database.Database,
  source: EdgeSource = 'all',
  relations: readonly ('CALLS' | 'REFERENCES')[] = ['CALLS'],
): CallKey[] {
  return db
    .prepare(
      `SELECT DISTINCT s.file_path AS "from", t.file_path AS "to", t.name AS name
       FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE e.relation IN (${relations.map((r) => `'${r}'`).join(',')})
         AND s.file_path IS NOT NULL AND t.file_path IS NOT NULL AND ${SOURCE_SQL[source]}`,
    )
    .all() as CallKey[];
}

export interface Ratio {
  found: number;
  total: number;
  /** 1 when there is nothing to find. */
  ratio: number;
}

export const ratio = (found: number, total: number): Ratio => ({
  found,
  total,
  ratio: total === 0 ? 1 : found / total,
});

export interface CallScore {
  /** Edges of the slice that the type checker confirms. */
  precision: Ratio;
  /** Calls the type checker resolves that the graph has an edge for. */
  recall: Ratio;
}

/** Precision and recall of the call edges whose two files pass `slice`. */
export function scoreCalls(
  graph: CallKey[],
  truth: TruthCall[],
  slice: (c: CallKey) => boolean,
): CallScore {
  const known = new Set(truth.map(callKey));
  const edges = graph.filter(slice);
  const have = new Set(edges.map(callKey));
  const wanted = truth.filter((c) => c.modelled && slice(c));
  return {
    precision: ratio(edges.filter((e) => known.has(callKey(e))).length, edges.length),
    recall: ratio(wanted.filter((c) => have.has(callKey(c))).length, wanted.length),
  };
}

/** The files the truth has calls for; other languages cannot be judged by this checker. */
const isTypeScript = (file: string): boolean => /\.[mc]?tsx?$/.test(file);

/** Slices of the call keys of one repository; production code is TypeScript outside tests. */
export function callSlices(truth: Truth): {
  production: (c: CallKey) => boolean;
  within: (pkg: string) => (c: CallKey) => boolean;
  crossFile: (pkg: string) => (c: CallKey) => boolean;
  crossPackage: (c: CallKey) => boolean;
} {
  const cache = new Map<string, string>();
  const owner = (file: string): string => {
    let pkg = cache.get(file);
    if (pkg === undefined) {
      pkg = packageOf(truth.workspace, file);
      cache.set(file, pkg);
    }
    return pkg;
  };
  const production = (c: CallKey): boolean =>
    isTypeScript(c.from) && isTypeScript(c.to) && !isTestPath(c.from) && !isTestPath(c.to);
  const within =
    (pkg: string) =>
    (c: CallKey): boolean =>
      production(c) && owner(c.from) === pkg && owner(c.to) === pkg;
  return {
    production,
    within,
    crossFile: (pkg) => (c) => within(pkg)(c) && c.from !== c.to,
    crossPackage: (c) => production(c) && owner(c.from) !== owner(c.to),
  };
}

/** Test imports of source files that have a `TESTS` edge from the test to that file. */
export function scoreTestImports(
  db: Database.Database,
  truth: Truth,
): { static: Ratio; dynamic: Ratio } {
  const rows = db
    .prepare(
      `SELECT DISTINCT s.file_path AS test, t.file_path AS target
       FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE e.relation = 'TESTS'`,
    )
    .all() as { test: string; target: string }[];
  const covered = new Set(rows.map((r) => `${r.test}\0${r.target}`));
  const of = (dynamic: boolean): Ratio => {
    const imports = truth.testImports.filter((i) => i.dynamic === dynamic);
    return ratio(
      imports.filter((i) => covered.has(`${i.test}\0${i.target}`)).length,
      imports.length,
    );
  };
  return { static: of(false), dynamic: of(true) };
}
