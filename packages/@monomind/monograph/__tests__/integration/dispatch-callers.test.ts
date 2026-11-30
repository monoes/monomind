/**
 * Calls that may dispatch to a method without naming it: through an interface or
 * base member, or on a union-typed receiver. Impact and context list them apart,
 * as callers "via Type.method", and say an overriding method may have more.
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
  'src/driver.ts': `export interface Driver { transaction(): void; }
export interface Fast extends Driver { warm(): void; }
export abstract class Base {
  open(): void {}
  run(): void { this.open(); }
  abstract close(): void;
  stop(): void { this.close(); }
}
export class Better implements Fast {
  transaction(): void {}
  warm(): void {}
}
export class Wasm extends Base implements Driver {
  transaction(): void {}
  open(): void { super.open(); }
  close(): void {}
}
export class Sibling extends Base {
  other(): void { this.open(); }
  open(): void { super.open(); }
  close(): void {}
}
export class Third extends Base {
  third(): void { this.open(); }
  close(): void {}
}
export class Local { find(): void {} }
export class Remote { find(): void {} }
export type Bank = Local | Remote;
export class Unrelated { transaction(): void {} }
export interface Saver { save(): void; }
export const handle: Foreign | Other = { flush(): void {} };
`,
  'src/app.ts': `import { type Bank, type Driver, type Fast, handle, Local, Remote, type Saver } from './driver.js';
export function flushed(): void { handle.flush(); }
export class Repo implements Saver {
  private driver: Driver | null = null;
  save(): void { this.driver?.transaction(); }
}
export function quick(fast: Fast): void { fast.transaction(); }
export function search(bank: Bank): void { bank.find(); }
export function inline(bank: Local | Remote): void { bank.find(); }
export function exact(bank: Local): void { bank.find(); }
export function deep(saver: Saver): void { saver.save(); }
`,
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-dispatch-'));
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

/** The id of method `name` of class or interface `owner`. */
function method(owner: string, name: string): string {
  const row = db
    .prepare(
      `SELECT m.id FROM edges e JOIN nodes c ON c.id = e.source_id
       JOIN nodes m ON m.id = e.target_id
       WHERE e.relation = 'CONTAINS' AND c.name = ? AND m.name = ?`,
    )
    .get(owner, name) as { id: string } | undefined;
  expect(row, `${owner}.${name}`).toBeDefined();
  return row!.id;
}

function impactOf(owner: string, name: string) {
  const result = getMonographImpact(db, { name, nodeId: method(owner, name) });
  const via = result.viaCallers.map((n) => `${n.name} via ${result.via[n.id]}`).sort();
  const direct = result.directCallers.map((n) => n.name).sort();
  const farther = result.transitiveCallers.flatMap((t) => t.nodes.map((n) => n.name));
  return { result, via, direct, farther };
}

describe('callers through a base type', () => {
  it('lists the callers of an implemented interface member apart', () => {
    const { result, via, direct, farther } = impactOf('Better', 'transaction');
    // `quick` takes an interface that inherits the member from `Driver`.
    expect(via).toEqual(['quick via Driver.transaction', 'save via Driver.transaction']);
    expect(direct).toEqual([]);
    // The caller of `save` calls it through the interface `save` implements.
    expect(farther).toContain('deep');
    expect(result.overrides).toContain('Driver.transaction');
    expect(result.possiblyIncomplete).toBe(true);
  });

  it('draws the call to the interface member itself', () => {
    const { direct, result } = impactOf('Driver', 'transaction');
    expect(direct).toContain('save');
    expect(result.overrides).toEqual([]);
  });

  it('follows `this` in a base class to the overrides, not in a sibling class', () => {
    const { via, direct, result } = impactOf('Wasm', 'open');
    expect(via).toEqual(['run via Base.open']);
    expect(direct).toEqual([]);
    expect(result.overrides).toEqual(['Base.open']);
  });

  it('follows a call of an abstract method', () => {
    expect(impactOf('Wasm', 'close').via).toEqual(['stop via Base.close']);
  });

  it('keeps `super` calls direct on the method they name', () => {
    expect(impactOf('Base', 'open').direct).toEqual(['open', 'open', 'run', 'third']);
  });

  it('gives a class that implements nothing no such caller', () => {
    const { result, via, direct } = impactOf('Unrelated', 'transaction');
    expect([...via, ...direct]).toEqual([]);
    expect(result.overrides).toEqual([]);
    expect(result.possiblyIncomplete).toBe(false);
  });
});

describe('calls on a union-typed receiver', () => {
  it.each(['Local', 'Remote'])('reaches %s, listed apart from its direct callers', (owner) => {
    const { via } = impactOf(owner, 'find');
    expect(via).toEqual(['inline via (Local | Remote).find', 'search via Bank.find']);
  });

  it('leaves a call on one class direct', () => {
    expect(impactOf('Local', 'find').direct).toEqual(['exact']);
  });

  it('looks beside an imported object whose union names nothing here', () => {
    const result = getMonographImpact(db, { name: 'flush' });
    expect(result.directCallers.map((n) => n.name)).toEqual(['flushed']);
  });
});

describe('context', () => {
  it('lists the callers through a base type apart', () => {
    const result = getMonographContext(db, { name: 'find', nodeId: method('Local', 'find') });
    expect(result.callers.map((n) => n.name)).toEqual(['exact']);
    expect(result.viaCallers.map((n) => n.name).sort()).toEqual(['inline', 'search']);
    expect(result.counts.viaCallers).toBe(2);
    const open = getMonographContext(db, { name: 'open', nodeId: method('Wasm', 'open') });
    expect(open.viaCallers.map((n) => `${n.name} via ${open.via[n.id]}`)).toEqual([
      'run via Base.open',
    ]);
  });
});
