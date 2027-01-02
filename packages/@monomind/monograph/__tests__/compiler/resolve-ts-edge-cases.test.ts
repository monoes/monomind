/**
 * Review #891 regression tests:
 *  - Finding 1: never delete heuristic edges; support union receivers, decorators, overloads
 *  - Finding 2: Windows path normalization (`path.win32`) for TS 7 and TS 6 extractors
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveWithTypeScript } from '../../src/compiler/index.js';
import { extractWithTs6 } from '../../src/compiler/ts6-extract.js';
import { extractWithTs7 } from '../../src/compiler/ts7-extract.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { edgeSourceOf } from '../../src/types.js';

const FILES: Record<string, string> = {
  'src/store.ts': `function log(_target: unknown, _ctx?: unknown, _desc?: unknown): void {}

export class FileStore {
  persist(): void {}
}

export class MemStore {
  persist(): void {}
}

export class Mailbox {
  push(msg: string): void {
    void msg;
  }
}

@log
export class DecBox {
  @log
  refresh(): number {
    return 7;
  }
}

export function makeDecBox(): DecBox {
  return new DecBox();
}

export function parse(x: string): number;
export function parse(x: number): string;
export function parse(x: string | number): number | string {
  return typeof x === 'string' ? x.length : String(x);
}

export class Parser {
  compute(x: string): number;
  compute(x: number): string;
  compute(x: string | number): number | string {
    return typeof x === 'string' ? x.length : String(x);
  }
}

export function makeParser(): Parser {
  return new Parser();
}
`,
  'src/use.ts': `import {
  FileStore,
  MemStore,
  Mailbox,
  makeDecBox,
  parse,
  makeParser,
} from './store.js';

export function useUnion(s: FileStore | MemStore): void {
  s.persist();
}

export function useDecorator(): number {
  return makeDecBox().refresh();
}

export function useOverloads(): [number, number, number] {
  const alias = parse;
  return [parse('a'), alias('b'), makeParser().compute('c')];
}

export function useMixedPush(anyTarget: any, m: Mailbox): void {
  const arr: string[] = [];
  arr.push('x');
  anyTarget.push('y');
  void m;
}
`,
};

interface EdgeRowView {
  id: string;
  source: string;
  target: string;
  targetStart: number;
  relation: string;
  confidence: string;
  score: number;
  reason: string | null;
  evidence: { kind: string; weight: number; note?: string }[] | null;
}

function queryCalls(db: Database.Database): EdgeRowView[] {
  return (
    db
      .prepare(
        `SELECT e.id, s.name AS source, t.name AS target, t.start_line AS targetStart,
                e.relation, e.confidence, e.confidence_score AS score, e.reason, e.evidence
         FROM edges e
         JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'CALLS' AND s.file_path = 'src/use.ts'`,
      )
      .all() as (Omit<EdgeRowView, 'evidence'> & { evidence: string | null })[]
  ).map((r) => ({ ...r, evidence: r.evidence ? JSON.parse(r.evidence) : null }));
}

describe('Finding 1: never delete heuristic edges + unions, decorators, overloads', () => {
  let root: string;
  let db: Database.Database;
  let baselineEdges: Record<string, unknown>[];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-ts-f1-'));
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

  it('never deletes heuristic edges even when a same-named call resolves elsewhere', async () => {
    const caller = db
      .prepare(`SELECT id FROM nodes WHERE name = 'useMixedPush' AND label = 'Function'`)
      .get() as { id: string };
    const pushNode = db
      .prepare(`SELECT id FROM nodes WHERE name = 'push' AND label = 'Method'`)
      .get() as { id: string };
    db.prepare(
      `INSERT OR REPLACE INTO edges (id, source_id, target_id, relation, confidence, confidence_score, reason)
       VALUES ('seeded_heuristic_push', ?, ?, 'CALLS', 'AMBIGUOUS', 0.2, 'heuristic: name-only')`,
    ).run(caller.id, pushNode.id);

    const report = await resolveWithTypeScript(db, root);
    expect(report.available).toBe(true);
    expect(report.replacedHeuristic).toBe(0);
    expect(report.unconfirmed).toBeGreaterThanOrEqual(1);

    const kept = db
      .prepare(`SELECT id, confidence, evidence, reason FROM edges WHERE id = 'seeded_heuristic_push'`)
      .get() as { id: string; confidence: string; evidence: string | null; reason: string } | undefined;
    expect(kept).toBeDefined();
    expect(kept!.confidence).toBe('AMBIGUOUS');
    expect(
      edgeSourceOf({
        evidence: kept!.evidence ? JSON.parse(kept!.evidence) : undefined,
        reason: kept!.reason,
      }),
    ).toBe('heuristic');
  });

  it('resolves union receivers to all constituent member declarations', async () => {
    const report = await resolveWithTypeScript(db, root);
    expect(report.available).toBe(true);

    const persistMethods = db
      .prepare(`SELECT id, start_line FROM nodes WHERE name = 'persist' AND label = 'Method' ORDER BY start_line`)
      .all() as Array<{ id: string; start_line: number }>;
    expect(persistMethods).toHaveLength(2);

    const unionCalls = queryCalls(db).filter(
      (e) => e.source === 'useUnion' && e.target === 'persist',
    );
    const lines = unionCalls.map((e) => e.targetStart).sort((a, b) => a - b);
    expect(lines).toEqual(persistMethods.map((m) => m.start_line));
    for (const edge of unionCalls) {
      expect(
        edgeSourceOf({ evidence: edge.evidence ?? undefined, reason: edge.reason ?? undefined }),
      ).toBe('compiler');
    }
  });

  it('resolves decorated methods and classes despite decorator line offset', async () => {
    const report = await resolveWithTypeScript(db, root);
    expect(report.available).toBe(true);

    const decCall = queryCalls(db).find(
      (e) => e.source === 'useDecorator' && e.target === 'refresh',
    );
    expect(decCall).toBeDefined();
    expect(decCall!.confidence).toBe('EXTRACTED');
    expect(
      edgeSourceOf({ evidence: decCall!.evidence ?? undefined, reason: decCall!.reason ?? undefined }),
    ).toBe('compiler');
  });

  it('resolves overloaded functions and methods to the implementation, not the first signature', async () => {
    const report = await resolveWithTypeScript(db, root);
    expect(report.available).toBe(true);

    const implCompute = db
      .prepare(`SELECT start_line FROM nodes WHERE name = 'compute' AND label = 'Method' ORDER BY start_line DESC LIMIT 1`)
      .get() as { start_line: number };
    const implParse = db
      .prepare(`SELECT start_line FROM nodes WHERE name = 'parse' AND label = 'Function'`)
      .get() as { start_line: number };

    const calls = queryCalls(db).filter((e) => e.source === 'useOverloads');
    const parseEdge = calls.find((e) => e.target === 'parse');
    expect(parseEdge).toBeDefined();
    expect(parseEdge!.targetStart).toBe(implParse.start_line);
    expect(
      edgeSourceOf({
        evidence: parseEdge!.evidence ?? undefined,
        reason: parseEdge!.reason ?? undefined,
      }),
    ).toBe('compiler');

    const computeEdges = calls.filter((e) => e.target === 'compute');
    const compilerCompute = computeEdges.filter(
      (e) => edgeSourceOf({ evidence: e.evidence ?? undefined, reason: e.reason ?? undefined }) === 'compiler',
    );
    expect(compilerCompute).toHaveLength(1);
    expect(compilerCompute[0]!.targetStart).toBe(implCompute.start_line);
  });
});

describe('Finding 2: Windows path normalization (path.win32)', () => {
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

  const boxSrc = 'export class Box {\n  unlatch(): number {\n    return 1;\n  }\n}\n';
  const appSrc = 'export function chain(b: Box): number {\n  return b.unlatch();\n}\n';
  const winRoot = 'C:\\Users\\alice\\Repo';
  const tsBoxFile = 'C:/Users/alice/Repo/src/box.ts';
  const tsAppFile = 'C:/Users/alice/Repo/src/app.ts';

  function buildAst() {
    const boxSf = { fileName: tsBoxFile, text: boxSrc, forEachChild: () => undefined };
    const unlatchNamePos = boxSrc.indexOf('unlatch');
    const unlatchDecl = {
      kind: sk.MethodDeclaration,
      name: { text: 'unlatch', pos: unlatchNamePos, end: unlatchNamePos + 7 },
      pos: unlatchNamePos,
      end: boxSrc.indexOf('return 1;') + 12,
      body: {},
      parent: { kind: sk.ClassDeclaration, pos: 0 },
      getSourceFile: () => boxSf,
    };
    const callPos = appSrc.indexOf('b.unlatch()');
    const unlatchIdent = {
      kind: sk.Identifier,
      text: 'unlatch',
      pos: callPos + 2,
      end: callPos + 9,
      forEachChild: () => undefined,
    };
    const propAccess = {
      kind: sk.PropertyAccessExpression,
      name: unlatchIdent,
      pos: callPos,
      end: callPos + 9,
      forEachChild: () => undefined,
    };
    const callNode = {
      kind: sk.CallExpression,
      expression: propAccess,
      pos: callPos,
      end: callPos + 11,
      forEachChild: () => undefined,
    };
    const appSf = {
      fileName: tsAppFile,
      text: appSrc,
      forEachChild: (cb: (n: unknown) => void) => cb(callNode),
    };
    return { boxSf, appSf, unlatchDecl, unlatchIdent };
  }

  it('extractWithTs6 matches forward-slash TS paths when host uses path.win32.join', () => {
    const { boxSf, appSf, unlatchDecl, unlatchIdent } = buildAst();
    const extraction = extractWithTs6(
      {
        version: '6.0.0-win',
        SyntaxKind: sk,
        SymbolFlags: { Alias: 1 },
        ScriptTarget: { ES2022: 9 },
        ModuleKind: { ESNext: 99 },
        ModuleResolutionKind: { Bundler: 100 },
        createProgram: () => ({
          // Real TypeScript stores forward-slash paths even on Windows.
          getSourceFile: (f: string) =>
            f === tsAppFile ? appSf : f === tsBoxFile ? boxSf : undefined,
          getTypeChecker: () => ({
            getSymbolAtLocation: (n: unknown) =>
              n === unlatchIdent ? { flags: 0, declarations: [unlatchDecl] } : undefined,
            getAliasedSymbol: (s) => s,
            getResolvedSignature: () => undefined,
          }),
        }),
      },
      winRoot,
      ['src/app.ts', 'src/box.ts'],
      {},
      { join: win32.join, realpath: () => winRoot },
    );

    expect([...extraction.analyzedFiles].sort()).toEqual(['src/app.ts', 'src/box.ts']);
    expect(extraction.calls).toEqual([
      {
        fromFile: 'src/app.ts',
        fromLine: 2,
        toFile: 'src/box.ts',
        toLine: 2,
        targetName: 'unlatch',
        kind: 'call',
      },
    ]);
  });

  it('extractWithTs7 matches forward-slash TS paths when host uses path.win32.join', () => {
    const { boxSf, appSf, unlatchDecl, unlatchIdent } = buildAst();
    const handle = {
      kind: sk.MethodDeclaration,
      path: tsBoxFile,
      resolve: () => unlatchDecl,
    };
    const fakeSync = {
      API: class {
        createSnapshot() {
          return {
            getProjects: () => [
              {
                program: {
                  getSourceFile: (f: string) =>
                    f === tsAppFile ? appSf : f === tsBoxFile ? boxSf : undefined,
                },
                checker: {
                  getSymbolAtLocation: (nodes: readonly unknown[]) =>
                    nodes.map((n) => (n === unlatchIdent ? { flags: 0, declarations: [handle] } : undefined)),
                  getAliasedSymbol: (s: unknown) => s,
                  getResolvedSignature: () => undefined,
                },
              },
            ],
          };
        }
        close() {}
      },
      ScriptTarget: { ES2022: 9 },
      ModuleKind: { ESNext: 99 },
      ModuleResolutionKind: { Bundler: 100 },
      SymbolFlags: { Alias: 1 },
    };

    const extraction = extractWithTs7(
      fakeSync as never,
      { SyntaxKind: sk },
      winRoot,
      ['src/app.ts', 'src/box.ts'],
      {},
      { join: win32.join, realpath: () => winRoot },
    );

    expect([...extraction.analyzedFiles].sort()).toEqual(['src/app.ts', 'src/box.ts']);
    expect(extraction.calls).toEqual([
      {
        fromFile: 'src/app.ts',
        fromLine: 2,
        toFile: 'src/box.ts',
        toLine: 2,
        targetName: 'unlatch',
        kind: 'call',
      },
    ]);
  });
});
