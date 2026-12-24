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

describe('C#', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    const cls = (ns: string, name: string, method: string) =>
      `namespace ${ns} { public class ${name} { public void ${method}() {} } }\n`;
    calls = await callsOf({
      'a/Cat.cs': cls('Zoo', 'Cat', 'Speak'), // 1
      'a/Dog.cs': cls('Zoo', 'Dog', 'Speak'),
      'b/Cat.cs': cls('Other', 'Cat', 'Purr'),
      'a/Part1.cs': 'namespace Zoo { public partial class Pen { public void Open() {} } }\n',
      'a/Part2.cs': 'namespace Zoo { public partial class Pen { public void Close() {} } }\n',
      'a/Main.cs': [
        'using Other;', // 1
        'namespace Zoo {',
        '  public class Main : Pen {',
        '    Cat pet;',
        '    void loops(Cat[] cats) {',
        '      foreach (Cat p in cats) { p.Speak(); }',
        '      foreach (Dog p in cats) { }',
        '    }',
        '    void pattern(object o) { if (o is Dog pet) { pet.Speak(); } }',
        '    void after() { pet.Speak(); }',
        '    void lambda(object o) { Action<Dog> f = pet => pet.Speak(); pet.Speak(); }',
        '    void unknown(object o) { if (o is Mouse pet) { pet.Speak(); } }',
        '    void sibling() { Cat c = new Cat(); c.Speak(); }',
        '    void partial() { Open(); Close(); }',
        '    void shadow() { var p = new Cat(); p.Speak(); var q = new Dog(); q.Speak(); }',
        '  }',
        '}',
      ].join('\n'),
      'a/Used.cs': [
        'using Other;',
        'class Used { void viaUsing(Cat c) { c.Purr(); c.Speak(); } }',
      ].join('\n'),
      'a/Request.cs': 'namespace Zoo { class Request { public static void Fetch() {} } }\n',
      'a/Ctl.cs': [
        'namespace Zoo {',
        '  class Ctl : Controller { void viaBase() { Request.Fetch(); } }',
        '  class Plain { void viaType() { Request.Fetch(); } }',
        '  class Own { Mouse Request; void viaField() { Request.Fetch(); } }',
        '}',
      ].join('\n'),
      'a/Local.cs': [
        'namespace Zoo {',
        '  class Local {',
        '    void Run() {',
        '      void Inner() { }',
        '      Inner();',
        '    }',
        '    void Other() {',
        '      void Inner() { }',
        '    }',
        '    void Third() {',
        '      Inner();',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    });
  });

  it('keeps the variables of a block in the block', () => {
    expect(calls.get('loops')).toEqual(['a/Cat.cs:Speak@1']);
    expect(calls.get('after')).toEqual(['a/Cat.cs:Speak@1']);
    expect(calls.get('lambda')).toEqual(['a/Cat.cs:Speak@1']);
  });
  it('types a pattern variable by its own declaration', () => {
    expect(calls.get('pattern')).toEqual(['a/Dog.cs:Speak@1']);
    expect(calls.get('unknown')).toBeUndefined();
  });
  it('takes a type of the same namespace before one a using imports', () => {
    expect(calls.get('sibling')).toEqual(['a/Cat.cs:Speak@1']);
    expect(calls.get('viaUsing')).toEqual(['b/Cat.cs:Purr@1']);
  });
  it('follows a base class split over several files', () => {
    expect(calls.get('partial')).toEqual(['a/Part1.cs:Open@1', 'a/Part2.cs:Close@1']);
  });
  it('types a variable by the declaration before the call', () => {
    expect(calls.get('shadow')).toEqual(['a/Cat.cs:Speak@1', 'a/Dog.cs:Speak@1']);
  });
  it('takes a capitalized name for a type unless a base or a field may hold it', () => {
    expect(calls.get('viaType')).toEqual(['a/Request.cs:Fetch@1']);
    expect(calls.get('viaBase')).toBeUndefined();
    expect(calls.get('viaField')).toBeUndefined();
  });
  it('reaches a local function only from the method that declares it', () => {
    expect(calls.get('Run')).toEqual(['a/Local.cs:Inner@4']);
    expect(calls.get('Third')).toBeUndefined();
  });
});

describe('C', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    calls = await callsOf({
      'lib/util.h': 'int shared(int);\nint twin(int);\nstatic inline int hdr_fn(int x) { return x; }\n',
      'lib/util.c': [
        '#include "util.h"',
        'int shared(int x) { return x; }', // 2
        'static int hidden(int x) { return x; }', // 3
        'int use_hidden(int x) { return hidden(x); }',
        'int twin(int x) { return x; }', // 5
      ].join('\n'),
      'lib/other.c': [
        'static int hidden(int x) { return x + 1; }', // 1
        'int other_hidden(int x) { return hidden(x); }',
        'int twin(int x) { return x; }', // 3
      ].join('\n'),
      'lib/a.h': '#include "b.h"\n',
      'lib/b.h': '#ifndef B_H\n#define B_H\nstatic inline int deep(void) { return 1; }\n#endif\n',
      'app/main.c': [
        '#include "../lib/util.h"',
        'int viaHeader(void) { return shared(1) + hdr_fn(2); }',
        'int noDeclaration(void) { return use_hidden(1); }',
        'int notVisible(void) { return hidden(1); }',
        'int viaParam(int (*shared)(int)) { return shared(1); }',
        'int viaLocal(void) { int (*hdr_fn)(int) = 0; return hdr_fn(1); }',
        'int viaTwo(void) { return twin(1); }',
      ].join('\n'),
      'app/deep.c': '#include "../lib/a.h"\nint viaDeep(void) { return deep(); }\n',
      'app/own.c': '#include "../lib/util.h"\nstatic int shared(int x) { return x; }\nint viaOwn(void) { return shared(1); }\n',
    });
  });

  it('reaches a function the included headers declare, wherever it is defined', () => {
    expect(calls.get('viaHeader')).toEqual(['lib/util.c:shared@2', 'lib/util.h:hdr_fn@3']);
  });
  it('reaches a function of a header of a header', () => {
    expect(calls.get('viaDeep')).toEqual(['lib/b.h:deep@3']);
  });
  it('keeps a static function to its file', () => {
    expect(calls.get('use_hidden')).toEqual(['lib/util.c:hidden@3']);
    expect(calls.get('other_hidden')).toEqual(['lib/other.c:hidden@1']);
    expect(calls.get('notVisible')).toBeUndefined();
    expect(calls.get('viaOwn')).toEqual(['app/own.c:shared@2']);
  });
  it('needs a declaration the file sees, and gives no edge for a name defined twice', () => {
    expect(calls.get('noDeclaration')).toBeUndefined();
    expect(calls.get('viaTwo')).toBeUndefined();
  });
  it('never takes a parameter or a variable for a function', () => {
    expect(calls.get('viaParam')).toBeUndefined();
    expect(calls.get('viaLocal')).toBeUndefined();
  });
});

describe('C++', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    calls = await callsOf({
      'inc/shape.hpp': [
        'class Shape {',
        ' public:',
        '  int area();',
        '  virtual int sides() { return 0; }', // 4
        '  static int count();',
        '};',
        'class Square : public Shape { public: int side(); };',
      ].join('\n'),
      'inc/holder.hpp': '#include "shape.hpp"\nclass Holder {\n  Shape s;\n public:\n  int run();\n};\n',
      'inc/over.hpp': 'struct Over { int add(int); int add(double); };\n',
      'inc/util.hpp': 'namespace util { int helper(int); }\n',
      'src/shape.cpp': [
        '#include "../inc/shape.hpp"',
        'int Shape::area() { return sides(); }', // 2
        'int Shape::count() { return 0; }', // 3
        'int Square::side() { return area(); }', // 4
      ].join('\n'),
      'src/holder.cpp': '#include "../inc/holder.hpp"\nint Holder::run() { return s.area(); }\n',
      'src/over.cpp': [
        '#include "../inc/over.hpp"',
        'int Over::add(int x) { return x; }',
        'int Over::add(double x) { return 1; }',
        'int callOver(Over& o) { return o.add(1); }',
      ].join('\n'),
      'src/util.cpp': [
        '#include "../inc/util.hpp"',
        'namespace util {',
        'int helper(int x) { return x; }', // 3
        'int inner() { return helper(1); }',
        '}',
      ].join('\n'),
      'src/main.cpp': [
        '#include "../inc/shape.hpp"',
        '#include "../inc/util.hpp"',
        'int viaObj(Square s) { return s.area(); }',
        'int viaPtr(Shape* p) { return p->sides(); }',
        'int viaStatic() { return Shape::count(); }',
        'int viaAuto() { auto s = new Square(); return s->side(); }',
        'int viaOther(Other o) { return o.area(); }',
        'int viaInt(int x) { return x.area(); }',
        'int shadow() { Square a; { Shape a; a.sides(); } return a.side(); }',
        'int outer() { return util::helper(2); }',
        'int viaNs() { return other::helper(3); }',
        'int viaLocal(void (*helper)(int)) { helper(1); return 0; }',
      ].join('\n'),
    });
  });

  it('follows a method to the class, its bases and the file that defines it', () => {
    expect(calls.get('Shape::area')).toEqual(['inc/shape.hpp:sides@4']);
    expect(calls.get('Square::side')).toEqual(['src/shape.cpp:Shape::area@2']);
    expect(calls.get('viaObj')).toEqual(['src/shape.cpp:Shape::area@2']);
    expect(calls.get('viaPtr')).toEqual(['inc/shape.hpp:sides@4']);
    expect(calls.get('viaStatic')).toEqual(['src/shape.cpp:Shape::count@3']);
    expect(calls.get('viaAuto')).toEqual(['src/shape.cpp:Square::side@4']);
  });
  it('types a field of the class an out-of-line definition belongs to', () => {
    expect(calls.get('Holder::run')).toEqual(['src/shape.cpp:Shape::area@2']);
  });
  it('gives nothing for a type outside the repository or a value of no class', () => {
    expect(calls.get('viaOther')).toBeUndefined();
    expect(calls.get('viaInt')).toBeUndefined();
  });
  it('types a variable by the declaration before the call, in its block', () => {
    expect(calls.get('shadow')).toEqual(['inc/shape.hpp:sides@4', 'src/shape.cpp:Square::side@4']);
  });
  it('gives nothing for an overloaded name', () => {
    expect(calls.get('callOver')).toBeUndefined();
  });
  it('follows a namespace qualifier to the functions of that namespace', () => {
    expect(calls.get('inner')).toEqual(['src/util.cpp:helper@3']);
    expect(calls.get('outer')).toEqual(['src/util.cpp:helper@3']);
    expect(calls.get('viaNs')).toBeUndefined();
    expect(calls.get('viaLocal')).toBeUndefined();
  });
});

describe('C++ in-class methods (#945)', () => {
  it('links a method to a sibling of the class around it', async () => {
    const calls = await callsOf({
      'w.cpp': [
        'class W {',
        ' public:',
        '  int val() { return 1; }', // 3
        '  int go() { return val(); }',
        '  int viaThis() { return this->val(); }',
        '};',
      ].join('\n'),
    });
    expect(calls.get('go')).toEqual(['w.cpp:val@3']);
    expect(calls.get('viaThis')).toEqual(['w.cpp:val@3']);
  });
  it('prefers the class of the caller own file over a class of the same name elsewhere', async () => {
    const calls = await callsOf({
      'one/w.cpp': 'class W {\n public:\n  int val() { return 1; }\n  int go() { return val(); }\n};\n',
      'two/w.cpp': 'class W {\n public:\n  int val() { return 2; }\n  int go2() { return val(); }\n};\n',
    });
    expect(calls.get('go')).toEqual(['one/w.cpp:val@3']);
    expect(calls.get('go2')).toEqual(['two/w.cpp:val@3']);
  });
});

describe('Rust', () => {
  let calls: Map<string, string[]>;
  beforeAll(async () => {
    calls = await callsOf({
      'Cargo.toml': '[package]\nname = "my-crate"\n',
      'src/util.rs': 'pub fn run() {}\n',
      'src/client.rs': 'pub struct Client;\nimpl Client { pub fn connect() {} }\n',
      'src/main.rs': [
        'mod util;',
        'mod client;',
        'struct Cat; impl Cat { fn speak(&self) {} }',
        'struct Dog; impl Dog { fn speak(&self) {} fn bark(&self) {} }', // 4
        'fn shadowed() { let p = Cat {}; p.speak(); let p = Dog {}; p.bark(); }',
        'fn inner() { let p = Cat {}; { let p = Dog {}; } p.speak(); }',
        'fn untyped() { let util = make(); util.run(); }',
        'fn in_macro() { let util = make(); println!("{}", util.run()); }',
        'fn module() { util::run(); }',
        'fn for_loop(v: Vec<Thing>) { let p = Cat {}; for p in v { p.speak(); } }',
        'fn if_let(v: Option<Thing>) { let q = Dog {}; if let Some(q) = v { q.speak(); } }',
        'fn match_arm(v: Option<Thing>) {',
        '    let r = Dog {};',
        '    match v { Some(r) => r.speak(), None => {} }',
        '}',
        'fn external() { use reqwest::{blocking::Client, Url}; Client::connect(); }',
      ].join('\n'),
      'tests/own.rs': 'use my_crate::client::Client;\nfn own_crate() { Client::connect(); }\n',
    });
  });

  it('types a shadowed variable by the declaration before the call, in its block', () => {
    expect(calls.get('shadowed')).toEqual(['src/main.rs:bark@4', 'src/main.rs:speak@3']);
    expect(calls.get('inner')).toEqual(['src/main.rs:speak@3']);
  });
  it('never takes a variable for the module of its name', () => {
    expect(calls.get('untyped')).toBeUndefined();
    expect(calls.get('in_macro') ?? []).not.toContain('src/util.rs:run@1');
    expect(calls.get('module')).toEqual(['src/util.rs:run@1']);
  });
  it('hides the outer type behind a for, an if let and a match arm', () => {
    expect(calls.get('for_loop')).toBeUndefined();
    expect(calls.get('if_let')).toBeUndefined();
    expect(calls.get('match_arm')).toBeUndefined();
  });
  it('does not take a type of the repository for one of another crate', () => {
    expect(calls.get('external')).toBeUndefined();
    expect(calls.get('own_crate')).toEqual(['src/client.rs:connect@2']);
  });
});
