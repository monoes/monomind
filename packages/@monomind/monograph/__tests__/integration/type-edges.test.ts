/**
 * Heritage and type edges (#877): abstract classes and class-field functions are
 * symbols, `extends` and `implements` resolve through the import map, a type
 * used by name is a `REFERENCES` edge, and impact and context follow them.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { getMonographContext } from '../../src/mcp-tools/context.js';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

const FILES: Record<string, string> = {
  'src/shapes.ts': `export interface Runner {
  run(): void;
}
export abstract class Base {
  abstract id(): string;
  describe(): string { return this.id(); }
}
export class Impl extends Base implements Runner {
  handler = (): string => this.id();
  static make = function (): number { return 1; };
  #secret = () => 2;
  private hidden = () => 3;
  plain = 4;
  id(): string { return 'impl'; }
  run(): void { this.handler(); }
}
export function schedule(runner: Runner): void { runner.run(); }
export default class Fallback {}
export interface Box<T> { item: T }
export type Id = string;
export enum Color { Red }
`,
  'src/barrel.ts': `export * from './shapes.js';
export { Runner as Task, default as Spare } from './shapes.js';
`,
  'src/far.ts': `import type { Task, Id } from './barrel.js';
import { Spare, Base } from './barrel.js';
import * as shapes from './barrel.js';
import Fallback from './shapes.js';
import type { Request } from 'outside';

export class Worker extends shapes.Base implements Task, shapes.Runner {
  last?: Id;
  id(): string { return 'w'; }
  run(): void {}
}
export class Heir extends Fallback {}
export class Again extends Spare {}
export const Anonymous = class extends Base { id(): string { return 'a'; } };
export interface Wide extends Task, shapes.Box<Id> {}
export interface Store { load(key: Id): shapes.Color.Red }
export type Pair = [shapes.Box<Request>, Promise<Missing>];
export let current: import('./shapes.js').Runner;
export function paint(color: shapes.Color): void {}
`,
  'src/near.ts': `import { Base, Impl, Runner } from './shapes.js';

function mixin<T>(base: T): T { return base; }
export class Mixed extends mixin(Base) {}
export function generic<Runner>(value: Runner): Runner { return value; }
export type Mapped = { [Impl in 'a' | 'b']: Impl };
export function shadow(): void {
  interface Runner { stop(): void }
  const local: Runner | undefined = undefined;
}
export class Node { next?: Node; same(other: Node): Node { return other; } }
export function uses(): Base | undefined { return undefined; }
`,
  'src/cast.ts': `export function made(value: unknown) { return value as import('./shapes.js').Impl; }
export type Factory = () => import('./shapes.js').Base;
export function frozen(list: readonly import('./shapes.js').Id[]) {}
export async function loaded() { return (await import('./shapes.js')).Color as unknown; }
`,
  'src/stranger.ts': `export class Lost extends Base implements Runner {
  other?: Impl;
}
`,
  'src/legacy.js': `const { Base } = require('./shapes.js');
export class Old extends Base {}
`,
  '__tests__/shapes.test.ts': `import { Impl } from '../src/shapes.js';
it('runs', () => { new Impl().run(); });
`,
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-type-edges-'));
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

/** `source -> target` for every edge of `relation` from a node of `file`. */
function edges(relation: string, file: string): string[] {
  const rows = db
    .prepare(
      `SELECT s.name AS source, t.name AS target, t.file_path AS at FROM edges e
       JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE e.relation = ? AND s.file_path = ? AND s.label != 'Concept'`,
    )
    .all(relation, file) as { source: string; target: string; at: string }[];
  return rows.map((r) => `${r.source} -> ${r.at.replace(/^src\//, '')}#${r.target}`).sort();
}

const symbols = (file: string): string[] =>
  (
    db
      .prepare(
        `SELECT label, name, is_exported AS exported FROM nodes
         WHERE file_path = ? AND label != 'File' AND label != 'Process'`,
      )
      .all(file) as { label: string; name: string; exported: number }[]
  )
    .map((n) => `${n.label} ${n.name}${n.exported ? ' exported' : ''}`)
    .sort();

describe('symbols of classes', () => {
  it('indexes abstract classes, their abstract methods and class-field functions', () => {
    const found = symbols('src/shapes.ts');
    expect(found).toEqual(
      expect.arrayContaining([
        'Class Base exported',
        'Method id exported',
        'Method handler exported',
        'Method make exported',
        'Method #secret',
        'Method hidden',
      ]),
    );
    expect(found.filter((s) => s.includes('plain'))).toEqual([]);
    expect(found.filter((s) => s.startsWith('Function'))).toEqual(['Function schedule exported']);
  });

  it('attributes a call in a class-field function to it', () => {
    expect(edges('CALLS', 'src/shapes.ts')).toEqual(
      expect.arrayContaining([
        'handler -> shapes.ts#id',
        'run -> shapes.ts#handler',
        'describe -> shapes.ts#id',
      ]),
    );
  });
});

describe('heritage edges', () => {
  it('links a class to what it extends and implements', () => {
    expect(edges('EXTENDS', 'src/shapes.ts')).toEqual(['Impl -> shapes.ts#Base']);
    expect(edges('IMPLEMENTS', 'src/shapes.ts')).toEqual(['Impl -> shapes.ts#Runner']);
  });

  it('resolves names through re-exports, aliases, namespaces and default exports', () => {
    expect(edges('EXTENDS', 'src/far.ts')).toEqual([
      'Again -> shapes.ts#Fallback',
      'Anonymous -> shapes.ts#Base',
      'Heir -> shapes.ts#Fallback',
      'Wide -> shapes.ts#Box',
      'Wide -> shapes.ts#Runner',
      'Worker -> shapes.ts#Base',
    ]);
    expect(edges('IMPLEMENTS', 'src/far.ts')).toEqual(['Worker -> shapes.ts#Runner']);
    expect(edges('EXTENDS', 'src/legacy.js')).toEqual(['Old -> shapes.ts#Base']);
  });

  it('guesses nothing: a mixin call or a name neither imported nor declared', () => {
    expect(edges('EXTENDS', 'src/near.ts')).toEqual([]);
    expect(edges('EXTENDS', 'src/stranger.ts')).toEqual([]);
    expect(edges('IMPLEMENTS', 'src/stranger.ts')).toEqual([]);
    expect(edges('REFERENCES', 'src/stranger.ts')).toEqual([]);
  });

  it('records how far to trust them', () => {
    const rows = db
      .prepare(
        `SELECT DISTINCT confidence, confidence_score AS score FROM edges
         WHERE relation IN ('EXTENDS', 'IMPLEMENTS')`,
      )
      .all();
    expect(rows).toEqual([{ confidence: 'EXTRACTED', score: 0.9 }]);
  });
});

describe('type reference edges', () => {
  it('links the symbol around a type to its declaration', () => {
    // `Request` is an outside module's and `Missing` is declared nowhere: no edge.
    expect(edges('REFERENCES', 'src/far.ts')).toEqual([
      'Pair -> shapes.ts#Box',
      'Wide -> shapes.ts#Id',
      'Worker -> shapes.ts#Id',
      'current -> shapes.ts#Runner',
      'load -> shapes.ts#Color',
      'load -> shapes.ts#Id',
      'paint -> shapes.ts#Color',
    ]);
    expect(edges('REFERENCES', 'src/shapes.ts')).toEqual(['schedule -> shapes.ts#Runner']);
  });

  it('reads `import()` types, not members read from a loaded module', () => {
    expect(edges('REFERENCES', 'src/cast.ts')).toEqual([
      'Factory -> shapes.ts#Base',
      'frozen -> shapes.ts#Id',
      'made -> shapes.ts#Impl',
    ]);
  });

  it('says why', () => {
    const rows = db
      .prepare(
        `SELECT DISTINCT e.reason AS reason FROM edges e JOIN nodes s ON s.id = e.source_id
         WHERE e.relation = 'REFERENCES' AND s.name = 'schedule'`,
      )
      .all();
    expect(rows).toEqual([{ reason: 'type reference' }]);
  });

  it('leaves out type parameters, own references and keeps the nearest declaration', () => {
    // `uses` returns the imported Base; `local` is typed by the Runner declared beside it.
    expect(edges('REFERENCES', 'src/near.ts')).toEqual([
      'shadow -> near.ts#Runner',
      'uses -> shapes.ts#Base',
    ]);
  });

  it('adds no edge twice', () => {
    const doubled = db
      .prepare(
        `SELECT source_id, target_id, relation FROM edges
         WHERE relation IN ('REFERENCES', 'EXTENDS', 'IMPLEMENTS')
         GROUP BY source_id, target_id, relation HAVING COUNT(*) > 1`,
      )
      .all();
    expect(doubled).toEqual([]);
  });
});

describe('impact and context of a type', () => {
  const ids = (name: string) => ({ name, filePath: 'src/shapes.ts' });

  it('lists implementers and users of an interface as its blast radius', () => {
    const result = getMonographImpact(db, ids('Runner'));
    const direct = result.directCallers.map((n) => n.name);
    expect(direct).toEqual(expect.arrayContaining(['Impl', 'Worker', 'Wide', 'schedule']));
    expect(result.riskLevel).not.toBe('LOW');
    // Through the implementer, down to the test that builds it.
    expect(result.affectedTests).toEqual(['__tests__/shapes.test.ts']);
  });

  it('lists implementers and subclasses in context', () => {
    const runner = getMonographContext(db, ids('Runner'));
    expect(runner.implementedBy.map((n) => n.name).sort()).toEqual(['Impl', 'Worker']);
    expect(runner.extendedBy.map((n) => n.name)).toEqual(['Wide']);
    const base = getMonographContext(db, ids('Base'));
    expect(base.extendedBy.map((n) => n.name).sort()).toEqual([
      'Anonymous',
      'Impl',
      'Old',
      'Worker',
    ]);
    const impl = getMonographContext(db, ids('Impl'));
    expect(impl.extends.map((n) => n.name)).toEqual(['Base']);
    expect(impl.implements.map((n) => n.name)).toEqual(['Runner']);
  });
});
