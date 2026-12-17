/**
 * The SCIP import (#891): a tiny index written by the test is read into a graph
 * built from the same two files, and every kind of edge it makes, confirms or
 * leaves alone is checked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import {
  importScip,
  SCIP_CONFIDENCE_SCORE,
  SCIP_EVIDENCE_KIND,
  SCIP_REASON,
  ScipDecodeError,
} from '../../src/scip/index.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { callKey, graphCalls, scoreCalls } from '../accuracy-gate/score.js';
import type { TruthCall } from '../accuracy-gate/truth.js';
import { type FixtureDocument, Role, scipIndex, sym } from './scip-fixture.js';

const FILES: Record<string, string> = {
  'src/a.ts': `export class Box {
  open(): void {}
  constructor() {}
}
export function helper(): number {
  return 1;
}
export const arrow = () => helper();
`,
  'src/b.ts': `import { helper, Box } from './a.js';
export function run(b: Box): void {
  helper();
  b.open();
}
helper();
`,
};

const ghost = 'scip-typescript npm fixture 1.0.0 src/`a.ts`/ghost.';

/** What a compiler-backed indexer would write for FILES, plus a few cases the graph cannot hold. */
const DOCUMENTS: FixtureDocument[] = [
  {
    path: 'src/a.ts',
    occurrences: [
      { range: [0, 13, 16], symbol: sym.box, roles: Role.definition },
      { range: [1, 2, 6], symbol: sym.open, roles: Role.definition, unpacked: true },
      { range: [2, 2, 13], symbol: sym.ctor, roles: Role.definition },
      { range: [4, 16, 22], symbol: sym.helper, roles: Role.definition },
      { range: [7, 13, 18], symbol: sym.arrow, roles: Role.definition, typed: true },
      { range: [3, 0, 1], symbol: ghost, roles: Role.definition },
      // the call in `arrow`
      { range: [7, 24, 30], symbol: sym.helper, roles: Role.readAccess },
      // a reference the build did not find: `helper` names `Box`
      { range: [5, 9, 12], symbol: sym.box },
    ],
  },
  {
    path: 'src/b.ts',
    occurrences: [
      { range: [0, 9, 15], symbol: sym.helper, roles: Role.import },
      { range: [0, 17, 20], symbol: sym.box, roles: Role.import },
      // scip-typescript leaves the Import role off the names of an import statement
      { range: [0, 17, 20], symbol: sym.box },
      { range: [1, 16, 19], symbol: sym.run, roles: Role.definition },
      { range: [1, 24, 27], symbol: sym.box },
      { range: [2, 2, 8], symbol: sym.helper },
      { range: [3, 4, 8], symbol: sym.open },
      { range: [2, 9, 10], symbol: sym.ctor },
      { range: [2, 9, 10], symbol: 'local 1' },
      { range: [3, 0, 3], symbol: 'npm other 1.0.0 x/y.' },
      { range: [2, 11, 12], symbol: ghost },
      { range: [5, 0, 6], symbol: sym.helper },
    ],
  },
  { path: 'src/missing.ts', occurrences: [{ range: [0, 0, 1], symbol: sym.helper }] },
];

let root: string;
let db: Database.Database;
const index = scipIndex(DOCUMENTS);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-scip-'));
  for (const [path, source] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  await buildAsync(root, { codeOnly: true });
  db = openDb(join(root, '.monomind', 'monograph.db'));
});

afterAll(() => {
  closeDb(db);
  rmSync(root, { recursive: true, force: true });
});

interface Edge {
  source: string;
  target: string;
  relation: string;
  confidence: string;
  score: number;
  reason: string | null;
  evidence: { kind: string; note?: string }[] | null;
}

function edges(): Edge[] {
  return (
    db
      .prepare(
        `SELECT s.name AS source, t.name AS target, e.relation, e.confidence,
                e.confidence_score AS score, e.reason, e.evidence
         FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
         WHERE e.relation IN ('CALLS', 'REFERENCES') AND s.file_path LIKE 'src/%'
         ORDER BY s.name, t.name, e.relation`,
      )
      .all() as (Omit<Edge, 'evidence'> & { evidence: string | null })[]
  ).map((e) => ({ ...e, evidence: e.evidence ? JSON.parse(e.evidence) : null }));
}

const find = (all: Edge[], source: string, target: string): Edge | undefined =>
  all.find((e) => e.source === source && e.target === target);

/** The edges the build wrote, put back before each test. */
let built: Record<string, unknown>[];

beforeAll(() => {
  built = db.prepare('SELECT * FROM edges').all() as Record<string, unknown>[];
});

beforeEach(() => {
  db.prepare('DELETE ' + 'FROM edges').run();
  for (const row of built) {
    const cols = Object.keys(row);
    db.prepare(
      `INSERT INTO edges (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    ).run(...Object.values(row));
  }
});

describe('importScip', () => {
  it('reports what it read, added, confirmed and could not place', () => {
    const report = importScip(db, index);
    expect(report).toEqual({
      tool: 'scip-fixture 1.2.3',
      documents: 3,
      documentsNotInGraph: 1,
      references: 11,
      pairs: 8,
      added: 2,
      fileLevelSkipped: 1,
      confirmed: 5,
      unconfirmed: 0,
      upgraded: 5,
      replaced: 0,
      unresolvedSymbol: 2,
      unresolvedDefinition: 1,
    });
  });

  it('adds a REFERENCES edge for a pair the build did not link, marked as scip', () => {
    importScip(db, index);
    const added = find(edges(), 'helper', 'Box');
    expect(added).toMatchObject({
      relation: 'REFERENCES',
      confidence: 'EXTRACTED',
      score: SCIP_CONFIDENCE_SCORE,
      reason: SCIP_REASON,
    });
    expect(added?.evidence?.[0]).toMatchObject({ kind: SCIP_EVIDENCE_KIND });
    expect(added?.evidence?.[0]?.note).toContain('scip-fixture 1.2.3');
    // a reference to a constructor lands on the method the graph calls `constructor`
    expect(find(edges(), 'run', 'constructor')?.reason).toBe(SCIP_REASON);
  });

  it('confirms an edge the build made without replacing its row', () => {
    const before = edges();
    importScip(db, index);
    const after = edges();
    const was = find(before, 'run', 'helper')!;
    const now = find(after, 'run', 'helper')!;
    expect(was).toMatchObject({ relation: 'CALLS', reason: 'heuristic: import', score: 0.75 });
    expect(now).toMatchObject({ relation: 'CALLS', reason: 'heuristic: import' });
    expect(now.evidence).toHaveLength(1);
    expect(now.evidence?.[0]).toMatchObject({ kind: SCIP_EVIDENCE_KIND });
    // every edge the build had is still there, with the relation it had
    for (const edge of before) {
      expect(find(after, edge.source, edge.target)?.relation).toBe(edge.relation);
      expect(find(after, edge.source, edge.target)?.reason).toBe(edge.reason);
    }
  });

  it('raises the confidence of a guess it confirms and keeps the old values in the note', () => {
    db.prepare(
      `UPDATE edges SET confidence = 'AMBIGUOUS', confidence_score = 0.2, reason = 'heuristic: name-only'
       WHERE relation = 'CALLS' AND source_id IN (SELECT id FROM nodes WHERE name = 'run')
         AND target_id IN (SELECT id FROM nodes WHERE name = 'helper')`,
    ).run();
    importScip(db, index);
    const edge = find(edges(), 'run', 'helper')!;
    expect(edge).toMatchObject({ confidence: 'EXTRACTED', score: SCIP_CONFIDENCE_SCORE });
    expect(edge.reason).toBe('heuristic: name-only');
    expect(edge.evidence?.[0]?.note).toContain('was AMBIGUOUS 0.2 (heuristic: name-only)');
  });

  it('leaves confidence alone with upgrade: false, but still marks the confirmation', () => {
    importScip(db, index, { upgrade: false });
    const edge = find(edges(), 'run', 'helper')!;
    expect(edge).toMatchObject({ confidence: 'EXTRACTED', score: 0.75 });
    expect(edge.evidence?.[0]).toMatchObject({ kind: SCIP_EVIDENCE_KIND });
  });

  it('counts the edges of the build that the index does not match', () => {
    const without = scipIndex(
      DOCUMENTS.map((d) => ({
        ...d,
        occurrences: d.occurrences.filter((o) => o.symbol !== sym.open || o.roles),
      })),
    );
    expect(importScip(db, without)).toMatchObject({ confirmed: 4, unconfirmed: 1 });
    expect(find(edges(), 'run', 'open')?.evidence).toBeNull();
  });

  it('adds no edge for a reference outside every symbol, only confirms one', () => {
    importScip(db, index);
    expect(find(edges(), 'b.ts', 'Box')).toBeUndefined();
    expect(find(edges(), 'b.ts', 'helper')?.evidence?.[0]).toMatchObject({ kind: 'scip' });
  });

  it('attributes a top-level reference to the file', () => {
    importScip(db, index);
    const row = db
      .prepare(
        `SELECT e.evidence FROM edges e JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE s.label = 'File' AND s.name = 'b.ts' AND t.name = 'helper' AND e.relation = 'CALLS'`,
      )
      .get() as { evidence: string } | undefined;
    expect(JSON.parse(row?.evidence ?? '[]')[0]).toMatchObject({ kind: SCIP_EVIDENCE_KIND });
  });

  it('is idempotent: a second import changes nothing', () => {
    importScip(db, index);
    const once = edges();
    const second = importScip(db, index);
    expect(edges()).toEqual(once);
    expect(second).toMatchObject({ added: 2, confirmed: 5, replaced: 2 });
    expect(find(edges(), 'run', 'helper')?.evidence).toHaveLength(1);
  });

  it('drops the edges of an earlier import that the index no longer holds', () => {
    importScip(db, index);
    const smaller = scipIndex(
      DOCUMENTS.map((d) =>
        d.path === 'src/a.ts'
          ? { ...d, occurrences: d.occurrences.filter((o) => o.range[0] !== 5) }
          : d,
      ),
    );
    importScip(db, smaller);
    expect(find(edges(), 'helper', 'Box')).toBeUndefined();
    expect(find(edges(), 'run', 'constructor')).toBeDefined();
  });

  it('writes nothing on a dry run, and reports what a real run would', () => {
    const before = edges();
    const dry = importScip(db, index, { dryRun: true });
    expect(edges()).toEqual(before);
    expect(dry).toEqual(importScip(db, index));
  });

  it('finds documents under a path prefix', () => {
    const prefixed = scipIndex(DOCUMENTS.map((d) => ({ ...d, path: d.path.replace('src/', '') })));
    expect(importScip(db, prefixed, { pathPrefix: 'src' })).toMatchObject({
      documentsNotInGraph: 1,
      added: 2,
    });
    expect(importScip(db, prefixed, { dryRun: true }).documentsNotInGraph).toBe(3);
  });

  it('rejects a truncated index before writing anything', () => {
    const before = edges();
    expect(() => importScip(db, index.subarray(0, index.length - 7))).toThrow(ScipDecodeError);
    expect(() => importScip(db, index.subarray(0, 60))).toThrow(ScipDecodeError);
    expect(edges()).toEqual(before);
  });
});

describe('measuring the import with the accuracy gate', () => {
  /** What a type checker would resolve in FILES, as the gate's truth lists it. */
  const truth: TruthCall[] = [
    { from: 'src/a.ts', to: 'src/a.ts', name: 'helper', modelled: true, via: 'name' },
    { from: 'src/b.ts', to: 'src/a.ts', name: 'helper', modelled: true, via: 'name' },
    { from: 'src/b.ts', to: 'src/a.ts', name: 'open', modelled: true, via: 'member' },
  ];
  const all = () => true;

  it('splits the graph calls into the ones the index confirms and the ones it does not', () => {
    const without = scipIndex(
      DOCUMENTS.map((d) => ({
        ...d,
        occurrences: d.occurrences.filter((o) => o.symbol !== sym.open || o.roles),
      })),
    );
    importScip(db, without);
    const keys = (source: 'scip' | 'unconfirmed') =>
      graphCalls(db, source)
        .map(callKey)
        .sort();
    expect(keys('scip')).toEqual(['src/a.ts -> src/a.ts#helper', 'src/b.ts -> src/a.ts#helper']);
    expect(keys('unconfirmed')).toEqual(['src/b.ts -> src/a.ts#open']);
    // the confirmed edges are all in the truth; the one the index lacks is too, so it was right
    expect(scoreCalls(graphCalls(db, 'scip'), truth, all).precision).toMatchObject({
      found: 2,
      total: 2,
    });
    expect(scoreCalls(graphCalls(db, 'unconfirmed'), truth, all).precision).toMatchObject({
      found: 1,
      total: 1,
    });
  });

  it('leaves the CALLS edges as they were, so their recall does not move', () => {
    const before = graphCalls(db).map(callKey).sort();
    importScip(db, index);
    expect(graphCalls(db).map(callKey).sort()).toEqual(before);
    // REFERENCES are where the import adds edges
    expect(graphCalls(db, 'all', ['CALLS', 'REFERENCES']).length).toBeGreaterThan(before.length);
  });
});
