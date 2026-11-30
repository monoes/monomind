/**
 * Call sites from the syntax tree, resolved by what the receiver is (#874):
 * each edge records how it was resolved, a guess from the name alone is
 * `AMBIGUOUS`, and impact and context list guesses apart.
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
  'src/store.ts': `export class Base {
  flush(): void {}
}
export class Store extends Base {
  save(item: string): void { this.flush(); }
  get(): string { return ''; }
}
export function createStore(): Store { return new Store(); }
export async function openStore(): Promise<Store> { return new Store(); }
export function inferred() { return new Store(); }
export const shared = new Store();
export const registry = { lookup(name: string) { return name; } };
export interface Sink { drain(): void; }
export class Drain implements Sink { drain(): void {} }
export function helper(): void {}
`,
  'src/app.ts': `import Database from 'outside-db';
import { createStore, inferred, openStore, registry, shared, Store, helper, type Sink } from './store.js';
import * as all from './store.js';

export class Service {
  private readonly made = createStore();
  private db: Database | null = null;
  constructor(private readonly injected: Store) {}
  field(): void { this.made.save('a'); }
  property(): void { this.injected.get(); }
  external(): void { this.db?.get(); }
}

export function factory(): void { const s = createStore(); s.save('b'); }
export async function awaited(): Promise<void> { const s = await openStore(); s.save('c'); }
export function unannotated(): void { inferred().get(); }
export function value(): void { shared.flush(); }
export function literal(): void { registry.lookup('x'); }
export function spaced(): void { new all.Store().save('d'); }
export function optional(maybe?: Store | null): void { maybe?.save('e'); }
export function builtins(lines: string[]): void { lines.save('f'); console.get(); Math.get(); }
export function parameter(helper: () => void): void { helper(); }
export function viaInterface(sink: Sink): void { sink.drain(); }
export function untyped(thing: any): void { thing.save('g'); }
export function sameLine(): void { helper(); const later = () => 1; later(); }
export interface Link { store: Store }
export function linked(link: Link): void { link.store.save('j'); }
export function unpacked({ store }: Link): void { store.get(); }
export function bound(this: Service): void { this.property(); }
export function load() { return import('./store.js'); }
export async function loaded(): Promise<void> { const mod = await load(); mod.helper(); }
export interface Loop extends Knot {}
export interface Knot extends Loop {}
export function cyclic(loop: Loop): void { loop.missing.drain(); }
export function held(links: Map<string, Link>): void { links.get('a')?.store.save('l'); }
export function listed(stores: Store[]): void { const last = stores.at(-1); last?.get(); }
export type Callback = (helper: number) => void;
export function typedParameter(): void { helper(); }
// helper() and thing.save('h') in a comment
export const text = "helper() thing.save('i')";
`,
  'src/mail.py': `class Box:
    def send(self):
        self.stamp()

    def stamp(self):
        pass

def post(box):
    box.send()
`,
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-call-receivers-'));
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

/** `target how` of every call made by `caller`, sorted. */
function callsOf(caller: string, file = 'src/app.ts'): string[] {
  return (
    db
      .prepare(
        `SELECT t.name, e.confidence, e.reason FROM edges e
         JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'CALLS' AND s.name = ? AND s.file_path = ?`,
      )
      .all(caller, file) as { name: string; confidence: string; reason: string }[]
  )
    .map((r) => `${r.name} ${r.confidence} ${r.reason.replace('heuristic: ', '')}`)
    .sort();
}

describe('receiver evidence', () => {
  const typed = 'INFERRED receiver-type';

  it.each([
    ['field', [`save ${typed}`]],
    ['property', [`get ${typed}`]],
    ['factory', ['createStore EXTRACTED import', `save ${typed}`]],
    ['awaited', ['openStore EXTRACTED import', `save ${typed}`]],
    ['unannotated', [`get ${typed}`, 'inferred EXTRACTED import']],
    ['value', ['flush EXTRACTED import']],
    ['literal', ['lookup EXTRACTED import']],
    ['spaced', ['Store EXTRACTED import', `save ${typed}`]],
    ['optional', [`save ${typed}`]],
    ['linked', [`save ${typed}`]],
    ['unpacked', [`get ${typed}`]],
    ['bound', ['property EXTRACTED this']],
    ['held', [`save ${typed}`]],
    ['listed', [`get ${typed}`]],
    ['typedParameter', ['helper EXTRACTED import']],
    ['loaded', ['helper EXTRACTED import', 'load EXTRACTED same-file']],
  ])('%s resolves the method on the receiver type', (caller, expected) => {
    const calls = callsOf(caller);
    for (const edge of expected.filter((e) => e.includes(' '))) expect(calls).toContain(edge);
    expect(calls.filter((c) => c.includes('AMBIGUOUS'))).toEqual([]);
  });

  it('follows `this` to the class and the class it extends', () => {
    expect(callsOf('save', 'src/store.ts')).toEqual(['flush EXTRACTED this']);
  });

  it('draws no edge for a builtin, an outside type or a parameter', () => {
    expect(callsOf('builtins')).toEqual([]);
    expect(callsOf('external')).toEqual([]);
    expect(callsOf('parameter')).toEqual([]);
  });

  it('marks a call resolved by name alone as a guess', () => {
    expect(callsOf('untyped')).toEqual(['save AMBIGUOUS name-only']);
    // A call through an interface names the interface's member.
    expect(callsOf('viaInterface')).toEqual(['drain INFERRED receiver-type']);
    // Interfaces that extend each other end the search instead of looping.
    expect(callsOf('cyclic').every((c) => c.includes('AMBIGUOUS'))).toBe(true);
  });

  it('attributes a call by the syntax tree, not by its line', () => {
    expect(callsOf('sameLine')).toContain('helper EXTRACTED import');
    expect(callsOf('later')).toEqual([]);
  });

  it('reads no call from a comment or a string', () => {
    // Only the class field initializer calls anything at the top level of app.ts.
    expect(callsOf('app.ts')).toEqual(['createStore EXTRACTED import']);
  });

  it('keeps `self` and name guesses apart in languages read with regexes', () => {
    expect(callsOf('send', 'src/mail.py')).toEqual(['stamp EXTRACTED this']);
    expect(callsOf('post', 'src/mail.py')).toEqual(['send AMBIGUOUS name-only']);
  });
});

describe('guessed calls in answers', () => {
  const save = () => ({ name: 'save', filePath: 'src/store.ts' });

  it('impact lists them apart from the callers', () => {
    const result = getMonographImpact(db, save());
    const callers = result.directCallers.map((n) => n.name);
    expect(callers).toEqual(expect.arrayContaining(['factory', 'awaited', 'spaced', 'optional']));
    expect(callers).not.toContain('untyped');
    expect(result.guessedCallers.map((n) => n.name)).toEqual(['untyped']);
  });

  it('context lists and counts them apart', () => {
    const result = getMonographContext(db, save());
    expect(result.callers.map((n) => n.name)).not.toContain('untyped');
    expect(result.guessedCallers.map((n) => n.name)).toEqual(['untyped']);
    expect(result.guessedCounts).toEqual({ callers: 1, callees: 0 });
  });

  it('derives no process step from a guess', () => {
    const steps = db
      .prepare(
        `SELECT t.name FROM edges e JOIN nodes p ON p.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'STEP_IN_PROCESS' AND p.name LIKE '%untyped%' AND t.name = 'save'`,
      )
      .all();
    expect(steps).toEqual([]);
  });

  it('does not count a Process node as a second definition of a name', () => {
    db.prepare(
      `INSERT INTO nodes (id, label, name, norm_label, file_path)
       VALUES ('process_untyped', 'Process', 'untyped', 'untyped', 'src/app.ts')`,
    ).run();
    const result = getMonographImpact(db, { name: 'untyped' });
    expect(result.ambiguous).toBe(false);
    expect(result.node?.label).toBe('Function');
  });
});
