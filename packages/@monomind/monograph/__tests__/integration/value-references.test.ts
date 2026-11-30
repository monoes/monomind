/**
 * A function passed as a value (a handler, a callback, an object's member) is
 * used: it gets a `REFERENCES` edge with the reason `value reference`, which
 * impact and context list apart from the calls. Only names the file declares or
 * imports are followed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { detectDeadCodeNodes } from '../../src/graph/dead-code.js';
import { getMonographContext } from '../../src/mcp-tools/context.js';
import { getMonographImpact } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';

const FILES: Record<string, string> = {
  'src/handlers.ts': `export function runAction(): void {}
export function shorthand(): void {}
export function listed(): void {}
export function assigned(): void {}
export function returned(): void {}
export function fallback(): void {}
export function bound(): void {}
export function defaulted(): void {}
export const arrow = (): void => {};
export function renamed(): void {}
export function lazy(): void {}
export function reexported(): void {}
export function shadowed(): void {}
export function exportedOnly(): void {}
export function typedOnly(): void {}
export function called(): void {}
export function unused(): void {}
export function sameName(): void {}
`,
  'src/app.ts': `import {
  arrow, assigned, bound, called, defaulted, fallback, listed, renamed as alias,
  returned, runAction, shadowed, shorthand, typedOnly,
} from './handlers.js';
export { reexported } from './handlers.js';

function crashCleanup(): void {}
process.on('exit', crashCleanup);
export function onTick(): void {}
setInterval(onTick, 1);

export function register(command: any): void {
  command.add({ action: runAction, shorthand });
  const all = [listed];
  command.handler = assigned;
  command.bound = bound.bind(command);
  setTimeout(arrow, 1);
  setImmediate(alias);
}
export function pick(given?: () => void) { return given || fallback; }
export function give() { return returned; }
export function wrap(done = defaulted) { done(); }
export async function load(): Promise<void> {
  const { lazy } = await import('./handlers.js');
  queueMicrotask(lazy);
}
export function params(shadowed: () => void, sameName: string): void {
  queueMicrotask(shadowed);
  console.log(sameName);
}
export function locals(): void {
  const shadowed = 1;
  console.log(shadowed);
}
export function types(value: typeof typedOnly): void {}
export function both(): void { called(); queueMicrotask(called); }
export function inner(): void {
  function nested(): void {}
  queueMicrotask(nested);
}
function recursive(): void { setTimeout(recursive, 1); }
`,
  'src/other.ts': `export function unrelated(): void {
  // Neither declared nor imported here: nothing says which function is meant.
  const options = { run: sameName, missing: unused };
}
`,
  'src/common.js': `function exportedOnly() {}
module.exports = { exportedOnly };
`,
};

let root: string;
let db: Database.Database;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mg-values-'));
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

/** The names of what passes `target` as a value, sorted. */
function referrers(target: string): string[] {
  return (
    db
      .prepare(
        `SELECT s.name FROM edges e JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id
         WHERE e.relation = 'REFERENCES' AND e.reason = 'value reference' AND t.name = ?`,
      )
      .all(target) as { name: string }[]
  )
    .map((r) => r.name)
    .sort();
}

describe('value reference edges', () => {
  it.each([
    ['crashCleanup', ['app.ts']],
    ['runAction', ['register']],
    ['shorthand', ['register']],
    ['listed', ['register']],
    ['assigned', ['register']],
    ['bound', ['register']],
    ['arrow', ['register']],
    ['renamed', ['register']],
    ['fallback', ['pick']],
    ['returned', ['give']],
    ['defaulted', ['wrap']],
    ['lazy', ['load']],
    ['nested', ['inner']],
  ])('links the user of %s', (target, expected) => {
    expect(referrers(target)).toEqual(expected);
  });

  it.each([
    'shadowed',
    'sameName',
    'unused',
    'typedOnly',
    'reexported',
    'exportedOnly',
    'recursive',
  ])('draws none for %s', (target) => {
    expect(referrers(target)).toEqual([]);
  });

  it('adds nothing beside a call, and never a call', () => {
    expect(referrers('called')).toEqual([]);
    const calls = db
      .prepare(
        `SELECT s.name FROM edges e JOIN nodes s ON s.id = e.source_id
         JOIN nodes t ON t.id = e.target_id WHERE e.relation = 'CALLS' AND t.name = 'runAction'`,
      )
      .all();
    expect(calls).toEqual([]);
  });

  it('is listed apart by impact', () => {
    const result = getMonographImpact(db, { name: 'runAction' });
    expect(result.directCallers.map((n) => n.name)).not.toContain('register');
    expect(result.valueReferences.map((n) => n.name)).toEqual(['register']);
    expect(result.affectedFiles).toEqual(['src/app.ts']);
  });

  it('is listed apart by context', () => {
    const result = getMonographContext(db, { name: 'runAction' });
    expect(result.callers).toEqual([]);
    expect(result.valueReferences.map((n) => n.name)).toEqual(['register']);
    expect(result.counts.valueReferences).toBe(1);
  });

  it('keeps a function used only as a value out of the dead code', () => {
    const dead = detectDeadCodeNodes(db).map((n) => n.name);
    // `register` is exported and used by nothing; `onTick` is only passed on.
    expect(dead).toContain('register');
    expect(dead).not.toContain('onTick');
  });
});
