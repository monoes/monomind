/**
 * Optional TypeScript compiler-backed resolution and edge provenance (#891).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  COMPILER_CALL_REASON,
  COMPILER_CONFIDENCE_SCORE,
  COMPILER_EVIDENCE_KIND,
  COMPILER_REF_REASON,
  resolveWithTypeScript,
} from '../../src/compiler/index.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { SCIP_EVIDENCE_KIND, SCIP_REASON } from '../../src/scip/index.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { edgeSourceOf, type MonographEdge } from '../../src/types.js';

const FILES: Record<string, string> = {
  'src/box.ts': `export class Box {
  open(): number {
    return 42;
  }
}

export class Mailbox {
  push(msg: string): void {
    void msg;
  }
}

export function makeBox(): Box {
  return new Box();
}

export function helper(): number {
  return 1;
}

export function callbackTarget(): void {}
`,
  'src/app.ts': `import { helper, makeBox, Mailbox, callbackTarget } from './box.js';

function invoke(fn: () => void): void {
  fn();
}

export function run(): number {
  // Direct call (heuristic already finds this)
  const a = helper();
  // Chained call on return value (heuristic misses Box.open)
  const b = makeBox().open();
  // Unrelated array.push in a file importing Mailbox (heuristic may emit AMBIGUOUS guess)
  const items: string[] = [];
  items.push('hello');
  // Value reference passed to invoke
  invoke(callbackTarget);
  return a + b;
}

export async function runDynamic(): Promise<number> {
  const { helper: dynHelper } = await import('./box.js');
  return dynHelper();
}

export function useMailbox(m: Mailbox): void {
  m.push('mail');
}

export function openFromMap(m: Map<string, ReturnType<typeof makeBox>>): number {
  return m.get('k')!.open();
}
`,
};

interface EdgeView {
  source: string;
  target: string;
  sourceFile: string;
  targetFile: string;
  relation: string;
  confidence: string;
  score: number;
  reason: string | null;
  evidence: { kind: string; weight: number; note?: string }[] | null;
}

function queryEdges(db: Database.Database): EdgeView[] {
  return (
    db
      .prepare(
        `SELECT s.name AS source, t.name AS target, s.file_path AS sourceFile, t.file_path AS targetFile,
                e.relation, e.confidence, e.confidence_score AS score, e.reason, e.evidence
         FROM edges e
         JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation IN ('CALLS', 'REFERENCES') AND s.file_path LIKE 'src/%'
         ORDER BY s.name, t.name, e.relation`,
      )
      .all() as (Omit<EdgeView, 'evidence'> & { evidence: string | null })[]
  ).map((r) => ({ ...r, evidence: r.evidence ? JSON.parse(r.evidence) : null }));
}

describe('edgeSourceOf provenance helper', () => {
  it('classifies compiler, scip, and heuristic edges', () => {
    const base: Pick<MonographEdge, 'evidence' | 'reason'> = {};
    expect(edgeSourceOf(base)).toBe('heuristic');
    expect(edgeSourceOf({ reason: 'heuristic: import' })).toBe('heuristic');
    expect(
      edgeSourceOf({
        reason: SCIP_REASON,
        evidence: [{ kind: SCIP_EVIDENCE_KIND, weight: 0.95 }],
      }),
    ).toBe('scip');
    expect(edgeSourceOf({ reason: SCIP_REASON })).toBe('scip');
    expect(
      edgeSourceOf({
        reason: COMPILER_CALL_REASON,
        evidence: [{ kind: COMPILER_EVIDENCE_KIND, weight: COMPILER_CONFIDENCE_SCORE }],
      }),
    ).toBe('compiler');
    expect(edgeSourceOf({ reason: COMPILER_REF_REASON })).toBe('compiler');
    // Compiler takes precedence when both compiler and scip confirmed the same edge
    expect(
      edgeSourceOf({
        evidence: [
          { kind: SCIP_EVIDENCE_KIND, weight: 0.95 },
          { kind: COMPILER_EVIDENCE_KIND, weight: COMPILER_CONFIDENCE_SCORE },
        ],
      }),
    ).toBe('compiler');
  });
});

describe('resolveWithTypeScript', () => {
  let root: string;
  let db: Database.Database;
  let baselineEdges: Record<string, unknown>[];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-ts-compiler-'));
    for (const [rel, src] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), src);
    }
    await buildAsync(root, { codeOnly: true });
    db = openDb(join(root, '.monomind', 'monograph.db'));
    baselineEdges = db.prepare('SELECT * FROM edges').all() as Record<string, unknown>[];
  });

  afterAll(() => {
    closeDb(db);
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    db.prepare('DELETE ' + 'FROM edges').run();
    for (const row of baselineEdges) {
      const cols = Object.keys(row);
      db.prepare(
        `INSERT INTO edges (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      ).run(...Object.values(row));
    }
  });

  it('leaves the default heuristic build completely unchanged without opt-in', () => {
    const all = queryEdges(db);
    expect(all.length).toBeGreaterThan(0);
    for (const e of all) {
      expect(edgeSourceOf({ evidence: e.evidence ?? undefined, reason: e.reason ?? undefined })).toBe(
        'heuristic',
      );
    }
  });

  it('confirms heuristic edges, adds missed chained/dynamic calls, and records provenance', async () => {
    const report = await resolveWithTypeScript(db, root);
    expect(report.available).toBe(true);
    expect(report.analyzedFiles).toBe(2);
    expect(report.confirmed).toBeGreaterThan(0);
    expect(report.addedCalls).toBeGreaterThan(0);

    const all = queryEdges(db);
    // Direct call confirmed & upgraded to 0.95
    const runHelper = all.find(
      (e) => e.source === 'run' && e.target === 'helper' && e.relation === 'CALLS',
    );
    expect(runHelper).toBeDefined();
    expect(runHelper!.confidence).toBe('EXTRACTED');
    expect(runHelper!.score).toBe(COMPILER_CONFIDENCE_SCORE);
    expect(
      edgeSourceOf({
        evidence: runHelper!.evidence ?? undefined,
        reason: runHelper!.reason ?? undefined,
      }),
    ).toBe('compiler');

    // Chained call `makeBox().open()` resolved by TypeScript compiler
    const runOpen = all.find(
      (e) => e.source === 'run' && e.target === 'open' && e.relation === 'CALLS',
    );
    expect(runOpen).toBeDefined();
    expect(runOpen!.confidence).toBe('EXTRACTED');
    expect(runOpen!.score).toBe(COMPILER_CONFIDENCE_SCORE);
    expect(
      edgeSourceOf({
        evidence: runOpen!.evidence ?? undefined,
        reason: runOpen!.reason ?? undefined,
      }),
    ).toBe('compiler');

    // Destructured dynamic import `const { helper: dynHelper } = await import('./box.js'); dynHelper()`
    const dynCall = all.find(
      (e) => e.source === 'runDynamic' && e.target === 'helper' && e.relation === 'CALLS',
    );
    expect(dynCall).toBeDefined();
    expect(dynCall!.confidence).toBe('EXTRACTED');
    expect(
      edgeSourceOf({
        evidence: dynCall!.evidence ?? undefined,
        reason: dynCall!.reason ?? undefined,
      }),
    ).toBe('compiler');

    // `useMailbox(m: Mailbox)` -> `m.push('mail')` confirmed as Mailbox.push
    const realPush = all.find(
      (e) => e.source === 'useMailbox' && e.target === 'push' && e.relation === 'CALLS',
    );
    expect(realPush).toBeDefined();
    expect(realPush!.confidence).toBe('EXTRACTED');
    expect(realPush!.score).toBe(COMPILER_CONFIDENCE_SCORE);

    // Generic container + ReturnType lookup: heuristic misses openFromMap -> Box.open, compiler adds it
    const mapOpen = all.find(
      (e) => e.source === 'openFromMap' && e.target === 'open' && e.relation === 'CALLS',
    );
    expect(mapOpen).toBeDefined();
    expect(mapOpen!.confidence).toBe('EXTRACTED');
    expect(mapOpen!.score).toBe(COMPILER_CONFIDENCE_SCORE);
    expect(mapOpen!.reason).toBe(COMPILER_CALL_REASON);
    expect(
      edgeSourceOf({
        evidence: mapOpen!.evidence ?? undefined,
        reason: mapOpen!.reason ?? undefined,
      }),
    ).toBe('compiler');

    // `items.push('hello')` in `run` must NOT be linked to `Mailbox.push`
    const falsePush = all.find(
      (e) => e.source === 'run' && e.target === 'push' && e.relation === 'CALLS',
    );
    expect(falsePush).toBeUndefined();
  });

  it('supports the classic TypeScript 5/6 createProgram backend', async () => {
    const sk = {
      CallExpression: 1,
      NewExpression: 2,
      ImportKeyword: 3,
      ImportDeclaration: 4,
      Identifier: 5,
      PropertyAccessExpression: 6,
      ParenthesizedExpression: 7,
      NonNullExpression: 8,
      AsExpression: 9,
      SatisfiesExpression: 10,
      FunctionDeclaration: 11,
      ClassDeclaration: 12,
      MethodDeclaration: 13,
      MethodSignature: 14,
      Constructor: 15,
      PropertyDeclaration: 16,
      PropertyAssignment: 17,
      ArrowFunction: 18,
      FunctionExpression: 19,
      VariableDeclaration: 20,
      BindingElement: 21,
      Parameter: 22,
      InterfaceDeclaration: 23,
      EnumDeclaration: 24,
      TypeAliasDeclaration: 25,
      TypeReference: 26,
      ExpressionWithTypeArguments: 27,
      ShorthandPropertyAssignment: 28,
      ReturnStatement: 29,
      ArrayLiteralExpression: 30,
      ImportSpecifier: 31,
      ImportClause: 32,
      NamespaceImport: 33,
      ExportSpecifier: 34,
      TypeParameter: 35,
      PropertySignature: 36,
    };
    const realRoot = realpathSync(root);
    const appFile = join(realRoot, 'src/app.ts');
    const boxFile = join(realRoot, 'src/box.ts');
    const boxSf = {
      fileName: boxFile,
      text: FILES['src/box.ts']!,
      forEachChild: () => undefined,
    };
    const openDecl = {
      kind: sk.MethodDeclaration,
      name: { text: 'open' },
      pos: FILES['src/box.ts']!.indexOf('open():'),
      end: FILES['src/box.ts']!.indexOf('open():') + 25,
      getSourceFile: () => boxSf,
    };
    const callPos = FILES['src/app.ts']!.indexOf("m.get('k')!.open()");
    const openIdent = {
      kind: sk.Identifier,
      text: 'open',
      pos: callPos + 12,
      end: callPos + 16,
      forEachChild: () => undefined,
    };
    const propAccess = {
      kind: sk.PropertyAccessExpression,
      name: openIdent,
      pos: callPos,
      end: callPos + 16,
      forEachChild: () => undefined,
    };
    const callNode = {
      kind: sk.CallExpression,
      expression: propAccess,
      pos: callPos,
      end: callPos + 18,
      forEachChild: () => undefined,
    };
    const appSf = {
      fileName: appFile,
      text: FILES['src/app.ts']!,
      forEachChild: (cb: (n: unknown) => void) => cb(callNode),
    };

    const report = await resolveWithTypeScript(db, root, {
      loadTypeScript: async () => ({
        kind: 'ts6',
        version: '6.0.0-mock',
        ts: {
          version: '6.0.0-mock',
          SyntaxKind: sk,
          SymbolFlags: { Alias: 1 },
          ScriptTarget: { ES2022: 9 },
          ModuleKind: { ESNext: 99 },
          ModuleResolutionKind: { Bundler: 100 },
          createProgram: () => ({
            getSourceFile: (f: string) =>
              f.toLowerCase().endsWith('src/app.ts')
                ? appSf
                : f.toLowerCase().endsWith('src/box.ts')
                  ? boxSf
                  : undefined,
            getTypeChecker: () => ({
              getSymbolAtLocation: (n: unknown) =>
                n === openIdent ? { flags: 0, valueDeclaration: openDecl } : undefined,
              getAliasedSymbol: (s) => s,
              getResolvedSignature: () => undefined,
            }),
          }),
        },
      }),
    });

    expect(report.available).toBe(true);
    expect(report.tool).toBe('typescript 6.0.0-mock');
    expect(report.addedCalls).toBe(1);
    const mapOpen = queryEdges(db).find(
      (e) => e.source === 'openFromMap' && e.target === 'open' && e.relation === 'CALLS',
    );
    expect(mapOpen?.reason).toBe(COMPILER_CALL_REASON);
  });

  it('writes nothing on dryRun', async () => {
    const before = queryEdges(db);
    const report = await resolveWithTypeScript(db, root, { dryRun: true });
    expect(report.available).toBe(true);
    expect(report.confirmed).toBeGreaterThan(0);
    expect(queryEdges(db)).toEqual(before);
  });

  it('is idempotent when run twice', async () => {
    await resolveWithTypeScript(db, root);
    const afterFirst = queryEdges(db);
    const second = await resolveWithTypeScript(db, root);
    const afterSecond = queryEdges(db);
    expect(second.available).toBe(true);
    expect(afterSecond).toEqual(afterFirst);
  });

  it('degrades gracefully without throwing when TypeScript is unavailable', async () => {
    const warnings: string[] = [];
    const report = await resolveWithTypeScript(db, root, {
      loadTypeScript: async () => ({
        kind: 'unavailable',
        reason: 'typescript package not found',
      }),
      onWarning: (m) => warnings.push(m),
    });
    expect(report.available).toBe(false);
    expect(report.unavailableReason).toContain('typescript');
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('keeps unconfirmed heuristic CALLS edges without deleting them', async () => {
    // Seed an AMBIGUOUS heuristic edge run -> Mailbox.push (name-only guess)
    const runNode = db.prepare(`SELECT id FROM nodes WHERE name = 'run' AND label = 'Function'`).get() as {
      id: string;
    };
    const pushNode = db.prepare(`SELECT id FROM nodes WHERE name = 'push' AND label = 'Method'`).get() as {
      id: string;
    };
    db.prepare(
      `INSERT OR REPLACE INTO edges (id, source_id, target_id, relation, confidence, confidence_score, reason)
       VALUES ('seeded_false_push', ?, ?, 'CALLS', 'AMBIGUOUS', 0.2, 'heuristic: name-only')`,
    ).run(runNode.id, pushNode.id);

    const report = await resolveWithTypeScript(db, root);
    expect(report.replacedHeuristic).toBe(0);
    expect(report.unconfirmed).toBeGreaterThanOrEqual(1);
    const remaining = db
      .prepare(`SELECT id, evidence, reason FROM edges WHERE source_id = ? AND target_id = ? AND relation = 'CALLS'`)
      .all(runNode.id, pushNode.id) as Array<{ id: string; evidence: string | null; reason: string }>;
    expect(remaining).toHaveLength(1);
    expect(
      edgeSourceOf({
        evidence: remaining[0]!.evidence ? JSON.parse(remaining[0]!.evidence) : undefined,
        reason: remaining[0]!.reason,
      }),
    ).toBe('heuristic');
  });
});

describe('buildAsync opt-in compilerResolution', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'mg-ts-build-'));
    for (const [rel, src] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), src);
    }
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'],
      { cwd: root },
    );
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('runs compiler pass only when opted in and invalidates freshness on toggle', async () => {
    // Default build: no compiler edges
    const r1 = await buildAsync(root, { codeOnly: true });
    expect(r1.status).toBe('built');
    let db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
    const countCompiler = (d: Database.Database) =>
      (
        d.prepare(`SELECT COUNT(*) AS n FROM edges WHERE evidence LIKE '%"kind":"compiler"%'`).get() as {
          n: number;
        }
      ).n;
    expect(countCompiler(db)).toBe(0);
    closeDb(db);

    // Opt-in build: must NOT skip as fresh, must produce compiler edges
    const r2 = await buildAsync(root, { codeOnly: true, compilerResolution: true });
    expect(r2.status).toBe('built');
    db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
    expect(countCompiler(db)).toBeGreaterThan(0);
    closeDb(db);

    // Repeating opt-in build with nothing changed skips as fresh
    const r3 = await buildAsync(root, { codeOnly: true, compilerResolution: true });
    expect(r3.status).toBe('skipped');
  });
});
