/**
 * A name's type is what the scope of the call gives it (#916): where the file
 * does not settle it, a call gets no edge or a guess, never a resolved one.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { closeDb, openDb } from '../../src/storage/db.js';
import { resolvedEdgeSql } from '../../src/storage/edge-store.js';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The resolved calls of a repository of `files`, as `caller -> file:callee@line`. */
async function callsOf(files: Record<string, string>): Promise<Map<string, string[]>> {
  const root = mkdtempSync(join(tmpdir(), 'mg-scoping-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  await buildAsync(root, { onProgress: () => {} });
  const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
  const rows = db
    .prepare(
      `SELECT s.name AS "from", t.file_path || ':' || t.name || '@' || t.start_line AS "to"
       FROM edges e JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
       WHERE e.relation = 'CALLS' AND t.label IN ('Function', 'Method') AND ${resolvedEdgeSql('e')}
       ORDER BY 1, 2`,
    )
    .all() as { from: string; to: string }[];
  closeDb(db);
  const calls = new Map<string, string[]>();
  for (const { from, to } of rows) calls.set(from, [...(calls.get(from) ?? []), to]);
  return calls;
}

describe('Python', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    calls = await callsOf({
      'm.py': [
        'class Cat:',
        '    def speak(self): pass', // 2
        'class Dog:',
        '    def speak(self): pass', // 4
        'x = Cat()',
        'def rebound():',
        '    p = Cat()',
        '    p.speak()',
        '    p = Dog()',
        'class Holder:',
        '    x = Dog()',
        '    def through_global(self):',
        '        x.speak()',
        'def captured(v):',
        '    match v:',
        '        case {"a": x}:',
        '            x.speak()',
        'def imported():',
        '    import os as x',
        '    x.speak()',
        'def same_twice():',
        '    p = Cat()',
        '    p = Cat()',
        '    p.speak()',
        'def none_first():',
        '    p = None',
        '    p = Dog()',
        '    p.speak()',
      ].join('\n'),
    });
  });

  it('does not type a call by a later or an earlier value of another class', () => {
    expect(calls.get('rebound')).toBeUndefined();
  });
  it('does not show a class attribute to the class methods', () => {
    expect(calls.get('through_global')).toEqual(['m.py:speak@2']);
  });
  it('hides a module variable behind a match capture and a local import', () => {
    expect(calls.get('captured')).toBeUndefined();
    expect(calls.get('imported')).toBeUndefined();
  });
  it('keeps the type where every value agrees', () => {
    expect(calls.get('same_twice')).toEqual(['m.py:speak@2']);
    expect(calls.get('none_first')).toEqual(['m.py:speak@4']);
  });
});
