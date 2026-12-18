/**
 * Call sites of Python, Go, Java, Rust, C#, C and C++ read from the syntax tree (#916): what
 * each call names, its receiver and the type the file gives it, whether a bare
 * name is a parameter or variable, and the lines of the function it is in.
 */
import { describe, expect, it } from 'vitest';
import type { CallRecord } from '../../src/parsers/call-record.js';
import { parseFile } from '../../src/parsers/loader.js';

/** The fields a test names, in source order, with the text from the offset to the first `(`. */
async function callsOf(file: string, source: string) {
  const result = await parseFile(`/repo/${file}`, source, file);
  expect(result.parseErrors).toEqual([]);
  const symbols = result.nodes.filter((n) => ['Function', 'Method', 'Constructor'].includes(n.label));
  const lines = symbols.map((n) => `${n.startLine}-${n.endLine}`);
  return {
    module: result.module,
    calls: (result.module?.calls ?? []).map((call: CallRecord) => {
      // Every `within` is the line range of a callable the graph holds.
      if (call.within) expect(lines).toContain(call.within.join('-'));
      const { at, within, ...rest } = call;
      const fields = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
      const fn = within ? symbols.find((n) => n.startLine === within[0])?.name : undefined;
      return { ...fields, in: fn ?? null, text: source.slice(at, source.indexOf('(', at) + 1) };
    }),
  };
}

const named = (calls: { name?: string }[], name: string) => calls.filter((c) => c.name === name);

describe('Python call sites', () => {
  const source = [
    'import pkg.mod', // 1
    'from lib import helper as h', // 2
    '', // 3
    'def helper():', // 4
    '    pass', // 5
    '', // 6
    'def caller(cb, items, svc: Svc):', // 7
    '    helper()', // 8
    '    cb()', // 9
    '    h()', // 10
    '    pkg.mod.run(1)', // 11
    '    items.append(2)', // 12
    '    make()().go()', // 13
    '    fn = lambda k: k()', // 14
    '    fn()', // 15
    '    s = Svc()', // 16
    '    s.ping()', // 17
    '    svc.ping()', // 18
    '    "helper()"  # helper()', // 19
    '', // 20
    'class Box(Base):', // 21
    '    def run(self):', // 22
    '        self.stop()', // 23
    '        super().run()', // 24
    '', // 25
    '@decorate(1)', // 26
    'def top():', // 27
    '    pass', // 28
    '', // 29
    'helper()', // 30
    '',
  ].join('\n');

  it('reads every call shape, and nothing in strings or comments', async () => {
    const { calls } = await callsOf('app/main.py', source);
    expect(calls).toEqual([
      { name: 'helper', in: 'caller', text: 'helper(' },
      { name: 'cb', local: true, in: 'caller', text: 'cb(' },
      { name: 'h', in: 'caller', text: 'h(' },
      { name: 'run', method: true, receiver: 'pkg.mod', in: 'caller', text: 'pkg.mod.run(' },
      { name: 'append', method: true, receiver: 'items', in: 'caller', text: 'items.append(' },
      { name: 'go', method: true, in: 'caller', text: 'make(' },
      { name: 'make', in: 'caller', text: 'make(' },
      { name: 'k', local: true, in: 'caller', text: 'k(' },
      { name: 'fn', local: true, in: 'caller', text: 'fn(' },
      { name: 'Svc', in: 'caller', text: 'Svc(' },
      {
        name: 'ping',
        method: true,
        receiver: 's',
        type: { name: 'Svc' },
        in: 'caller',
        text: 's.ping(',
      },
      {
        name: 'ping',
        method: true,
        receiver: 'svc',
        type: { name: 'Svc' },
        in: 'caller',
        text: 'svc.ping(',
      },
      {
        name: 'stop',
        method: true,
        receiver: 'self',
        type: { name: 'Box' },
        in: 'run',
        text: 'self.stop(',
      },
      // `super()` is a call; the method it is the receiver of names no receiver.
      { name: 'run', method: true, in: 'run', text: 'super(' },
      { name: 'super', in: 'run', text: 'super(' },
      { name: 'decorate', in: null, text: 'decorate(' },
      { name: 'helper', in: null, text: 'helper(' },
    ]);
  });

  it('records the base of each class', async () => {
    const { module } = await callsOf('app/main.py', source);
    expect(module?.declarations.classes.Box?.extends).toBe('Base');
  });
});

describe('Go call sites', () => {
  const source = [
    'package main', // 1
    '', // 2
    'import "example.com/m/lib"', // 3
    '', // 4
    'type Box struct{}', // 5
    '', // 6
    'func (b *Box) Run(n int, p *lib.Svc) {', // 7
    '\tb.Stop()', // 8
    '\thelper()', // 9
    '\tlib.Do()', // 10
    '\tf := func() { inner() }', // 11
    '\tf()', // 12
    '\tvar s Svc', // 13
    '\ts.Go()', // 14
    '\tt := &Svc{}', // 15
    '\tt.Go()', // 16
    '\tp.Go()', // 17
    '\tb.field.Go()', // 18
    '}', // 19
    '', // 20
    'func helper() {}', // 21
    '',
  ].join('\n');

  it('reads every call shape, with the receiver type the file shows', async () => {
    const { calls } = await callsOf('app/main.go', source);
    expect(calls).toEqual([
      {
        name: 'Stop',
        method: true,
        receiver: 'this',
        type: { name: 'Box' },
        in: 'Run',
        text: 'b.Stop(',
      },
      { name: 'helper', in: 'Run', text: 'helper(' },
      { name: 'Do', method: true, receiver: 'lib', in: 'Run', text: 'lib.Do(' },
      { name: 'inner', in: 'Run', text: 'inner(' },
      { name: 'f', local: true, in: 'Run', text: 'f(' },
      { name: 'Go', method: true, receiver: 's', type: { name: 'Svc' }, in: 'Run', text: 's.Go(' },
      { name: 'Go', method: true, receiver: 't', type: { name: 'Svc' }, in: 'Run', text: 't.Go(' },
      {
        name: 'Go',
        method: true,
        receiver: 'p',
        type: { name: 'lib.Svc' },
        in: 'Run',
        text: 'p.Go(',
      },
      { name: 'Go', method: true, receiver: '.', in: 'Run', text: 'b.field.Go(' },
    ]);
  });

  it('records the receiver type of each method', async () => {
    const { module } = await callsOf('app/main.go', source);
    expect(module?.owned).toEqual([{ name: 'Run', line: 7, type: 'Box' }]);
  });
});

describe('Java call sites', () => {
  const source = [
    'package app;', // 1
    'import app.Lib;', // 2
    'class M extends Base {', // 3
    '  private Svc s;', // 4
    '  void f(Svc p) {', // 5
    '    g();', // 6
    '    this.h();', // 7
    '    super.k();', // 8
    '    Lib.x();', // 9
    '    s.run();', // 10
    '    this.s.run();', // 11
    '    p.go();', // 12
    '    new Lib();', // 13
    '    var v = new Svc();', // 14
    '    v.run();', // 15
    '    Runnable r = () -> q();', // 16
    '    a.b.c();', // 17
    '  }', // 18
    '  class Inner {', // 19
    '    void z() { g(); }', // 20
    '  }', // 21
    '}', // 22
    '',
  ].join('\n');

  it('reads every call shape, with the class around it and the receiver type', async () => {
    const { calls } = await callsOf('app/M.java', source);
    const M = { name: 'M' };
    expect(calls).toEqual([
      { name: 'g', type: M, in: 'f', text: 'g(' },
      { name: 'h', method: true, receiver: 'this', type: M, in: 'f', text: 'this.h(' },
      { name: 'k', method: true, receiver: 'super', type: M, in: 'f', text: 'super.k(' },
      { name: 'x', method: true, receiver: 'Lib', in: 'f', text: 'Lib.x(' },
      { name: 'run', method: true, receiver: 's', type: { name: 'Svc' }, in: 'f', text: 's.run(' },
      {
        name: 'run',
        method: true,
        receiver: '.',
        type: { name: 'Svc' },
        in: 'f',
        text: 'this.s.run(',
      },
      { name: 'go', method: true, receiver: 'p', type: { name: 'Svc' }, in: 'f', text: 'p.go(' },
      { name: 'Lib', isNew: true, in: 'f', text: 'new Lib(' },
      { name: 'Svc', isNew: true, in: 'f', text: 'new Svc(' },
      { name: 'run', method: true, receiver: 'v', type: { name: 'Svc' }, in: 'f', text: 'v.run(' },
      { name: 'q', type: M, in: 'f', text: 'q(' },
      { name: 'c', method: true, receiver: '.', in: 'f', text: 'a.b.c(' },
      { name: 'g', type: { name: 'M.Inner' }, in: 'z', text: 'g(' },
    ]);
  });

  it('records the superclass of each class', async () => {
    const { module } = await callsOf('app/M.java', source);
    expect(module?.declarations.classes.M?.extends).toBe('Base');
    expect(module?.declarations.classes['M.Inner']?.extends).toBeUndefined();
  });
});

describe('Rust call sites', () => {
  const source = [
    'mod util;', // 1
    'use crate::lib_mod::helper;', // 2
    '', // 3
    'fn free() {}', // 4
    '', // 5
    'struct BoxRs;', // 6
    '', // 7
    'impl BoxRs {', // 8
    '    fn make() -> Self { Self::build() }', // 9
    '    fn run(&self, other: &Svc) {', // 10
    '        self.stop();', // 11
    '        free();', // 12
    '        helper();', // 13
    '        util::go();', // 14
    '        crate::a::b();', // 15
    '        other.ping();', // 16
    '        let c = |z: u8| z;', // 17
    '        c(1);', // 18
    '        println!("{}", free());', // 19
    '        BoxRs::make();', // 20
    '        let w = Svc::new();', // 21
    '        w.ping();', // 22
    '        Vec::<u8>::new();', // 23
    '    }', // 24
    '}', // 25
    '',
  ].join('\n');

  it('reads every call shape, macros included', async () => {
    const { calls } = await callsOf('src/main.rs', source);
    const own = { name: 'BoxRs' };
    expect(calls).toEqual([
      { name: 'build', method: true, receiver: 'Self', type: own, in: 'make', text: 'Self::build(' },
      { name: 'stop', method: true, receiver: 'self', type: own, in: 'run', text: 'self.stop(' },
      { name: 'free', in: 'run', text: 'free(' },
      { name: 'helper', in: 'run', text: 'helper(' },
      { name: 'go', method: true, receiver: 'util', in: 'run', text: 'util::go(' },
      { name: 'b', method: true, receiver: 'crate::a', in: 'run', text: 'crate::a::b(' },
      {
        name: 'ping',
        method: true,
        receiver: 'other',
        type: { name: 'Svc' },
        in: 'run',
        text: 'other.ping(',
      },
      { name: 'c', local: true, in: 'run', text: 'c(' },
      { name: 'free', in: 'run', text: 'free(' },
      { name: 'make', method: true, receiver: 'BoxRs', in: 'run', text: 'BoxRs::make(' },
      { name: 'new', method: true, receiver: 'Svc', in: 'run', text: 'Svc::new(' },
      { name: 'ping', method: true, receiver: 'w', type: { name: 'Svc' }, in: 'run', text: 'w.ping(' },
      { name: 'new', method: true, receiver: 'Vec', in: 'run', text: 'Vec::<u8>::new(' },
    ]);
  });

  it('records the type of each impl function', async () => {
    const { module } = await callsOf('src/main.rs', source);
    expect(module?.owned).toEqual([
      { name: 'make', line: 9, type: 'BoxRs' },
      { name: 'run', line: 10, type: 'BoxRs' },
    ]);
  });

  // Up to the parse size limit (512 KB): a long literal, and a macro of many tokens.
  it('reads long tokens and long macros in linear time', async () => {
    const literal = `fn f() { g("${'a'.repeat(200_000)}"); }\nfn g(_: &str) {}\n`;
    const tokens = `fn h() { v![${'x, '.repeat(60_000)}g("")]; m! { fn g(_: u8) {} } }\n`;
    const started = performance.now();
    const { calls } = await callsOf('src/long.rs', literal + tokens);
    expect(named(calls, 'g')).toHaveLength(2);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('C# call sites', () => {
  const source = [
    'using System;', // 1
    'using static App.Util;', // 2
    'using Lib = App.Lib;', // 3
    'namespace App.Core {', // 4
    '  class Box : Base, IFoo {', // 5
    '    private Svc svc;', // 6
    '    public Svc Prop { get; set; }', // 7
    '    void Run(Svc s, Action cb) {', // 8
    '      Go();', // 9
    '      this.Go();', // 10
    '      base.Go();', // 11
    '      s.Ping();', // 12
    '      svc.Ping();', // 13
    '      this.svc.Ping();', // 14
    '      var x = new Svc();', // 15
    '      x.Ping();', // 16
    '      Lib.Make<int>(1);', // 17
    '      a.b.C();', // 18
    '      Make().Go();', // 19
    '      cb();', // 20
    '      Svc q = null;', // 21
    '      q?.Ping();', // 22
    '      int Local() => 1;', // 23
    '      Local();', // 24
    '      if (o is Dog d) d.Bark();', // 25
    '      foreach (var v in items) v.Ping();', // 26
    '      Console.WriteLine("Go()"); // Go()', // 27
    '    }', // 28
    '    class Inner { void Z() { Go(); } }', // 29
    '  }', // 30
    '}', // 31
    '',
  ].join('\n');

  it('reads every call shape, with the class around it and the receiver type', async () => {
    const { calls } = await callsOf('app/Box.cs', source);
    const own = { name: 'Box' };
    const svc = { name: 'Svc' };
    expect(calls).toEqual([
      { name: 'Go', type: own, in: 'Run', text: 'Go(' },
      { name: 'Go', method: true, receiver: 'this', type: own, in: 'Run', text: 'this.Go(' },
      { name: 'Go', method: true, receiver: 'base', type: own, in: 'Run', text: 'base.Go(' },
      { name: 'Ping', method: true, receiver: 's', type: svc, in: 'Run', text: 's.Ping(' },
      { name: 'Ping', method: true, receiver: 'svc', type: svc, in: 'Run', text: 'svc.Ping(' },
      { name: 'Ping', method: true, receiver: '.', type: svc, in: 'Run', text: 'this.svc.Ping(' },
      { name: 'Svc', isNew: true, in: 'Run', text: 'new Svc(' },
      { name: 'Ping', method: true, receiver: 'x', type: svc, in: 'Run', text: 'x.Ping(' },
      { name: 'Make', method: true, receiver: 'Lib', owner: 'Box', in: 'Run', text: 'Lib.Make<int>(' },
      { name: 'C', method: true, receiver: '.', in: 'Run', text: 'a.b.C(' },
      { name: 'Go', method: true, in: 'Run', text: 'Make(' },
      { name: 'Make', type: own, in: 'Run', text: 'Make(' },
      { name: 'cb', local: true, type: own, in: 'Run', text: 'cb(' },
      { name: 'Ping', method: true, receiver: 'q', type: svc, in: 'Run', text: 'q?.Ping(' },
      { name: 'Local', type: own, in: 'Run', text: 'Local(' },
      { name: 'Bark', method: true, receiver: 'd', type: { name: 'Dog' }, in: 'Run', text: 'd.Bark(' },
      { name: 'Ping', method: true, receiver: 'v', in: 'Run', text: 'v.Ping(' },
      {
        name: 'WriteLine',
        method: true,
        receiver: 'Console',
        owner: 'Box',
        in: 'Run',
        text: 'Console.WriteLine(',
      },
      { name: 'Go', type: { name: 'Box.Inner' }, in: 'Z', text: 'Go(' },
    ]);
  });

  it('records the base class, the namespaces and the usings of the file', async () => {
    const { module } = await callsOf('app/Box.cs', source);
    expect(module?.declarations.classes.Box?.extends).toBe('Base');
    expect(module?.declarations.classes['Box.Inner']?.extends).toBeUndefined();
    expect(module?.namespaces).toEqual({ 'App.Core': ['Box'] });
    expect(module?.usings).toEqual([
      { name: 'System' },
      { name: 'App.Util', static: true },
      { name: 'App.Lib', alias: 'Lib' },
    ]);
  });
});

describe('C call sites', () => {
  const source = [
    '#include <stdio.h>', // 1
    '#include "lib.h"', // 2
    'static int helper(int x);', // 3
    'int proto(void);', // 4
    'static int helper(int x) { return x; }', // 5
    'char *dup(const char *s, int (*cb)(int)) {', // 6
    '  int (*fp)(int) = helper;', // 7
    '  struct node n; struct node *p = &n;', // 8
    '  helper(1);', // 9
    '  cb(2);', // 10
    '  fp(3);', // 11
    '  p->fn(4);', // 12
    '  (*cb)(5);', // 13
    '  printf("helper(%d)", helper(6)); /* helper(7) */', // 14
    '  for (int helper = 0; helper < 3; helper++) { proto(); }', // 15
    '  return NULL;', // 16
    '}', // 17
    'void later(void) { proto(); }', // 18
    '',
  ].join('\n');

  it('reads every bare call, and nothing in strings, comments or through a pointer', async () => {
    const { calls } = await callsOf('src/dup.c', source);
    expect(calls).toEqual([
      { name: 'helper', in: 'dup', text: 'helper(' },
      { name: 'cb', local: true, in: 'dup', text: 'cb(' },
      { name: 'fp', local: true, in: 'dup', text: 'fp(' },
      { name: 'printf', in: 'dup', text: 'printf(' },
      { name: 'helper', in: 'dup', text: 'helper(' },
      { name: 'proto', in: 'dup', text: 'proto(' },
      { name: 'proto', in: 'later', text: 'proto(' },
    ]);
  });

  it('records the includes and the functions of the file', async () => {
    const { module } = await callsOf('src/dup.c', source);
    expect(module?.includes).toEqual([{ path: 'stdio.h', system: true }, { path: 'lib.h' }]);
    expect(module?.functions).toEqual([
      { name: 'helper', line: 3, defined: false, internal: true },
      { name: 'proto', line: 4, defined: false, internal: false },
      { name: 'helper', line: 5, defined: true, internal: true },
      { name: 'dup', line: 6, defined: true, internal: false },
      { name: 'later', line: 18, defined: true, internal: false },
    ]);
  });
});

describe('C++ call sites', () => {
  const source = [
    '#include "box.hpp"', // 1
    'namespace app {', // 2
    'class Box : public Base {', // 3
    ' public:', // 4
    '  void run();', // 5
    '  void inl() { run(); this->run(); helper(); }', // 6
    '  Svc svc;', // 7
    '};', // 8
    'static void hidden() {}', // 9
    'void Box::run(Svc* p, void (*cb)()) {', // 10
    '  svc.ping();', // 11
    '  Box::make();', // 12
    '  util::go();', // 13
    '  std::sort(a, b);', // 14
    '  p->ping();', // 15
    '  Box b; b.run();', // 16
    '  auto q = new Box(); q->run();', // 17
    '  a.b.c();', // 18
    '  cb();', // 19
    '  this->svc.ping();', // 20
    '  ::top();', // 21
    '  for (Svc& s : all) { s.ping(); }', // 22
    '  auto f = [&](Svc x) { x.ping(); b.run(); };', // 23
    '  std::unique_ptr<Svc> u; u->ping();', // 24
    '}', // 25
    '}', // 26
    '',
  ].join('\n');

  it('reads every call shape, with the class around it and the receiver type', async () => {
    const { calls } = await callsOf('src/box.cpp', source);
    const box = { name: 'Box' };
    const svc = { name: 'Svc' };
    expect(calls).toEqual([
      { name: 'run', type: box, in: 'inl', text: 'run(' },
      { name: 'run', method: true, receiver: 'this', type: box, in: 'inl', text: 'this->run(' },
      { name: 'helper', type: box, in: 'inl', text: 'helper(' },
      { name: 'ping', method: true, receiver: 'svc', owner: 'Box', in: 'Box::run', text: 'svc.ping(' },
      { name: 'make', method: true, receiver: 'Box::', owner: 'Box', in: 'Box::run', text: 'Box::make(' },
      { name: 'go', method: true, receiver: 'util::', owner: 'Box', in: 'Box::run', text: 'util::go(' },
      { name: 'sort', method: true, receiver: 'std::', owner: 'Box', in: 'Box::run', text: 'std::sort(' },
      { name: 'ping', method: true, receiver: 'p', type: svc, in: 'Box::run', text: 'p->ping(' },
      { name: 'run', method: true, receiver: 'b', type: box, in: 'Box::run', text: 'b.run(' },
      { name: 'Box', isNew: true, in: 'Box::run', text: 'new Box(' },
      { name: 'run', method: true, receiver: 'q', type: box, in: 'Box::run', text: 'q->run(' },
      { name: 'c', method: true, receiver: '.', in: 'Box::run', text: 'a.b.c(' },
      { name: 'cb', local: true, type: box, in: 'Box::run', text: 'cb(' },
      { name: 'ping', method: true, receiver: '.', in: 'Box::run', text: 'this->svc.ping(' },
      { name: 'top', method: true, receiver: '::', owner: 'Box', in: 'Box::run', text: '::top(' },
      { name: 'ping', method: true, receiver: 's', type: svc, in: 'Box::run', text: 's.ping(' },
      { name: 'ping', method: true, receiver: 'x', type: svc, in: 'Box::run', text: 'x.ping(' },
      { name: 'run', method: true, receiver: 'b', type: box, in: 'Box::run', text: 'b.run(' },
      { name: 'ping', method: true, receiver: 'u', type: svc, in: 'Box::run', text: 'u->ping(' },
    ]);
  });

  it('records the base class and the functions of the file', async () => {
    const { module } = await callsOf('src/box.cpp', source);
    expect(module?.declarations.classes.Box?.extends).toBe('Base');
    expect(module?.declarations.classes.Box?.fields).toEqual({ svc: { name: 'Svc' } });
    expect(module?.includes).toEqual([{ path: 'box.hpp' }]);
    expect(module?.functions).toEqual([
      { name: 'inl', line: 6, defined: true, internal: false, type: 'Box', space: 'app', method: 'inl' },
      { name: 'hidden', line: 9, defined: true, internal: true, space: 'app' },
      {
        name: 'Box::run',
        line: 10,
        defined: true,
        internal: false,
        type: 'Box',
        space: 'app',
        method: 'run',
      },
    ]);
  });
});
