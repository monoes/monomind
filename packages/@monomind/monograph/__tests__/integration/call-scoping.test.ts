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

describe('Go', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    calls = await callsOf({
      'go.mod': 'module ex\n',
      'util/util.go': 'package util\nfunc Do() {}\n',
      'a.go': [
        'package a',
        'import "ex/util"',
        'type Cat struct{}',
        'func (c Cat) Speak() {}', // 4
        'type Dog struct{}',
        'func (d Dog) Bark() {}',
        'func (d Dog) Speak() {}', // 7
        'func blocks() {',
        '  { p := Cat{}; p.Speak() }',
        '  { p := Dog{}; p.Bark() }',
        '}',
        'func inner() {',
        '  p := Cat{}',
        '  if true { p := Dog{}; _ = p }',
        '  p.Speak()',
        '}',
        'func shadowsPackage() {',
        '  util := mk()',
        '  util.Do()',
        '}',
        'func beforeShadow() {',
        '  util.Do()',
        '  util := mk()',
        '}',
        'func typeSwitch(x any) {',
        '  v := Cat{}',
        '  switch v := x.(type) {',
        '  default:',
        '    v.Speak()',
        '  }',
        '}',
        'func received(ch chan Dog) {',
        '  w := Cat{}',
        '  select {',
        '  case w := <-ch:',
        '    w.Speak()',
        '  }',
        '}',
      ].join('\n'),
    });
  });

  it('keeps the variables of a block in the block', () => {
    expect(calls.get('blocks')).toEqual(['a.go:Bark@6', 'a.go:Speak@4']);
    expect(calls.get('inner')).toEqual(['a.go:Speak@4']);
  });
  it('does not take a variable for the package of its name', () => {
    expect(calls.get('shadowsPackage')).toBeUndefined();
    expect(calls.get('beforeShadow')).toEqual(['util/util.go:Do@2']);
  });
  it('hides the outer type behind a type switch and a receive', () => {
    expect(calls.get('typeSwitch')).toBeUndefined();
    expect(calls.get('received')).toBeUndefined();
  });
});

describe('Java', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    const cls = (name: string, method: string) =>
      `package app;\npublic class ${name} { public void ${method}() {} }\n`;
    calls = await callsOf({
      'app/Date.java': cls('Date', 'getTime'),
      'app/Cat.java': cls('Cat', 'speak'),
      'app/Dog.java': cls('Dog', 'speak'),
      'app/Main.java': [
        'package app;',
        'import java.util.Date;',
        'public class Main {',
        '  Cat pet;',
        '  void imported(Date d) { d.getTime(); new Date(); }',
        '  void loops() {',
        '    for (Cat p : cats()) { p.speak(); }',
        '    for (Dog p : dogs()) { }',
        '  }',
        '  void pattern(Object o) { if (o instanceof Dog pet) { pet.speak(); } }',
        '  void after() { pet.speak(); }',
        '  void unknownPattern(Object o) { if (o instanceof Other pet) { pet.speak(); } }',
        '  void resource() throws Exception { try (var pet = open()) { pet.speak(); } }',
        '  void anonymous() { new Object() { Dog pet; }; pet.speak(); }',
        '}',
      ].join('\n'),
      'app/Full.java': [
        'package app;',
        'public class Full {',
        '  void qualified(java.util.Date d) { d.getTime(); }',
        '}',
      ].join('\n'),
    });
  });

  it('does not take a class of the package for an imported or a qualified one', () => {
    expect(calls.get('imported')).toBeUndefined();
    expect(calls.get('qualified')).toBeUndefined();
  });
  it('keeps the variables of a block in the block', () => {
    expect(calls.get('loops')).toEqual(['app/Cat.java:speak@2']);
    expect(calls.get('after')).toEqual(['app/Cat.java:speak@2']);
    expect(calls.get('anonymous')).toEqual(['app/Cat.java:speak@2']);
  });
  it('types a pattern variable and a resource by their own declarations', () => {
    expect(calls.get('pattern')).toEqual(['app/Dog.java:speak@2']);
    expect(calls.get('unknownPattern')).toBeUndefined();
    expect(calls.get('resource')).toBeUndefined();
  });
});
