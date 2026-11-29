/**
 * One repository holding three call shapes in every parsed language: a bare call
 * in the same file, a call of a method on the same object, and a call into
 * another file. Symbol names are unique per extension (`bareFrom_cs` calls
 * `bareTo_cs`), so no name-only match can cross languages.
 */

export type Shape = 'bare' | 'self' | 'across';

export interface Fixture {
  files: Record<string, string>;
  /** The shapes the language can express: the others are "—" in the README. */
  shapes: Shape[];
}

const ALL: Shape[] = ['bare', 'self', 'across'];
const NO_SELF: Shape[] = ['bare', 'across'];

/** TypeScript and JavaScript: one source, six extensions. */
function script(x: string): Fixture {
  const d = `ext_${x}`;
  return {
    shapes: ALL,
    files: {
      [`${d}/same.${x}`]:
        `export function bareTo_${x}() {}\n` +
        `export function bareFrom_${x}() { bareTo_${x}(); }\n` +
        `export class Box_${x} {\n  selfTo_${x}() {}\n  selfFrom_${x}() { this.selfTo_${x}(); }\n}\n`,
      [`${d}/lib.${x}`]: `export function acrossTo_${x}() {}\n`,
      [`${d}/main.${x}`]:
        `import { acrossTo_${x} } from './lib.${x}';\n` +
        `export function acrossFrom_${x}() { acrossTo_${x}(); }\n`,
    },
  };
}

function cFamilyHeader(): Fixture {
  return {
    shapes: NO_SELF,
    files: {
      'ext_h/same.h':
        'static void bareTo_h(void) {}\nstatic void bareFrom_h(void) { bareTo_h(); }\n',
      'ext_h/lib.h': 'static void acrossTo_h(void) {}\n',
      'ext_h/main.h': '#include "lib.h"\nstatic void acrossFrom_h(void) { acrossTo_h(); }\n',
    },
  };
}

function cpp(x: string, header: string): Fixture {
  const d = `ext_${x}`;
  return {
    shapes: ALL,
    files: {
      [`${d}/same.${x}`]:
        `void bareTo_${x}() {}\nvoid bareFrom_${x}() { bareTo_${x}(); }\n` +
        `class Box_${x} {\n  void selfTo_${x}() {}\n  void selfFrom_${x}() { this->selfTo_${x}(); }\n};\n`,
      [`${d}/lib.${header}`]: `inline void acrossTo_${x}() {}\n`,
      [`${d}/main.${x}`]:
        `#include "lib.${header}"\nvoid acrossFrom_${x}() { acrossTo_${x}(); }\n`,
    },
  };
}

/** A header-only C++ extension: both files carry it. */
function cppHeader(x: string): Fixture {
  return cpp(x, x);
}

function kotlin(x: string): Fixture {
  const d = `ext_${x}`;
  return {
    shapes: ALL,
    files: {
      [`${d}/Same.${x}`]:
        `fun bareTo_${x}() {}\nfun bareFrom_${x}() { bareTo_${x}() }\n` +
        `class Box_${x} {\n  fun selfTo_${x}() {}\n  fun selfFrom_${x}() { this.selfTo_${x}() }\n}\n`,
      [`${d}/Lib.${x}`]: `package ext_${x}\nfun acrossTo_${x}() {}\n`,
      [`${d}/Main.${x}`]:
        `import ext_${x}.acrossTo_${x}\nfun acrossFrom_${x}() { acrossTo_${x}() }\n`,
    },
  };
}

function scala(x: string): Fixture {
  const d = `ext_${x}`;
  return {
    shapes: ALL,
    files: {
      [`${d}/Same.${x}`]:
        `object Box_${x} {\n  def bareTo_${x}(): Unit = {}\n  def bareFrom_${x}(): Unit = { bareTo_${x}() }\n` +
        `  def selfTo_${x}(): Unit = {}\n  def selfFrom_${x}(): Unit = { this.selfTo_${x}() }\n}\n`,
      [`${d}/Lib.${x}`]: `object Lib_${x} {\n  def acrossTo_${x}(): Unit = {}\n}\n`,
      [`${d}/Main.${x}`]:
        `object Main_${x} {\n  def acrossFrom_${x}(): Unit = { Lib_${x}.acrossTo_${x}() }\n}\n`,
    },
  };
}

function powershell(x: string): Fixture {
  const d = `ext_${x}`;
  return {
    shapes: NO_SELF,
    files: {
      [`${d}/same.${x}`]: `function bareTo_${x} { }\nfunction bareFrom_${x} { bareTo_${x} }\n`,
      [`${d}/lib.${x}`]: `function acrossTo_${x} { }\n`,
      [`${d}/main.${x}`]: `. ./lib.${x}\nfunction acrossFrom_${x} { acrossTo_${x} }\n`,
    },
  };
}

function elixir(x: string): Fixture {
  const d = `ext_${x}`;
  return {
    shapes: NO_SELF,
    files: {
      [`${d}/same.${x}`]:
        `defmodule Same_${x} do\n  def bareTo_${x}(), do: nil\n  def bareFrom_${x}(), do: bareTo_${x}()\nend\n`,
      [`${d}/lib.${x}`]: `defmodule Lib_${x} do\n  def acrossTo_${x}(), do: nil\nend\n`,
      [`${d}/main.${x}`]:
        `defmodule Main_${x} do\n  def acrossFrom_${x}(), do: Lib_${x}.acrossTo_${x}()\nend\n`,
    },
  };
}

/** Keyed by extension without the dot: every extension monograph parses. */
export const FIXTURES: Record<string, Fixture> = {
  ts: script('ts'),
  tsx: script('tsx'),
  js: script('js'),
  jsx: script('jsx'),
  mjs: script('mjs'),
  cjs: script('cjs'),
  py: {
    shapes: ALL,
    files: {
      'ext_py/same.py':
        'def bareTo_py():\n    pass\n\ndef bareFrom_py():\n    bareTo_py()\n\n' +
        'class Box_py:\n    def selfTo_py(self):\n        pass\n\n' +
        '    def selfFrom_py(self):\n        self.selfTo_py()\n',
      'ext_py/lib.py': 'def acrossTo_py():\n    pass\n',
      'ext_py/main.py': 'from lib import acrossTo_py\n\ndef acrossFrom_py():\n    acrossTo_py()\n',
    },
  },
  java: {
    shapes: ALL,
    files: {
      'ext_java/Same.java':
        'class Box_java {\n  static void bareTo_java() {}\n  static void bareFrom_java() { bareTo_java(); }\n' +
        '  void selfTo_java() {}\n  void selfFrom_java() { this.selfTo_java(); }\n}\n',
      // Java imports resolve from the repository root.
      'app/Lib.java':
        'package app;\npublic class Lib {\n  public static void acrossTo_java() {}\n}\n',
      'app/Main.java':
        'package app;\nimport app.Lib;\nclass Main {\n  void acrossFrom_java() { Lib.acrossTo_java(); }\n}\n',
    },
  },
  go: {
    shapes: ALL,
    files: {
      'go.mod': 'module example.com/m\n',
      'ext_go/same.go':
        'package main\n\nfunc bareTo_go() {}\n\nfunc bareFrom_go() { bareTo_go() }\n\n' +
        'type Box_go struct{}\n\nfunc (b *Box_go) selfTo_go() {}\n\n' +
        'func (b *Box_go) selfFrom_go() { b.selfTo_go() }\n',
      'ext_go/lib/lib.go': 'package lib\n\nfunc AcrossTo_go() {}\n',
      'ext_go/main.go':
        'package main\n\nimport "example.com/m/ext_go/lib"\n\nfunc acrossFrom_go() { lib.AcrossTo_go() }\n',
    },
  },
  rs: {
    shapes: ALL,
    files: {
      'src/same.rs':
        'fn bareTo_rs() {}\n\nfn bareFrom_rs() { bareTo_rs(); }\n\nstruct BoxRs;\n\n' +
        'impl BoxRs {\n    fn selfTo_rs(&self) {}\n    fn selfFrom_rs(&self) { self.selfTo_rs(); }\n}\n',
      'src/lib_mod.rs': 'pub fn acrossTo_rs() {}\n',
      'src/main.rs':
        'mod lib_mod;\nuse crate::lib_mod::acrossTo_rs;\n\nfn acrossFrom_rs() { acrossTo_rs(); }\n',
    },
  },
  c: {
    shapes: NO_SELF,
    files: {
      'ext_c/same.c': 'void bareTo_c(void) {}\nvoid bareFrom_c(void) { bareTo_c(); }\n',
      'ext_c/lib.c': 'void acrossTo_c(void) {}\n',
      'ext_c/main.c': 'void acrossTo_c(void);\nvoid acrossFrom_c(void) { acrossTo_c(); }\n',
    },
  },
  h: cFamilyHeader(),
  cpp: cpp('cpp', 'hpp'),
  cc: cpp('cc', 'hpp'),
  cxx: cpp('cxx', 'hpp'),
  hpp: cppHeader('hpp'),
  hxx: cppHeader('hxx'),
  cs: {
    shapes: ALL,
    files: {
      'ext_cs/Same.cs':
        'class Box_cs {\n  static void bareTo_cs() {}\n  static void bareFrom_cs() { bareTo_cs(); }\n' +
        '  void selfTo_cs() {}\n  void selfFrom_cs() { this.selfTo_cs(); }\n}\n',
      'ext_cs/Lib.cs':
        'namespace App { public class Lib_cs { public static void acrossTo_cs() {} } }\n',
      'ext_cs/Main.cs':
        'using App;\nclass Main_cs { void acrossFrom_cs() { Lib_cs.acrossTo_cs(); } }\n',
    },
  },
  rb: {
    shapes: ALL,
    files: {
      'ext_rb/same.rb':
        'def bareTo_rb\nend\n\ndef bareFrom_rb\n  bareTo_rb()\nend\n\n' +
        'class Box_rb\n  def selfTo_rb\n  end\n\n  def selfFrom_rb\n    self.selfTo_rb()\n  end\nend\n',
      'ext_rb/lib.rb': 'def acrossTo_rb\nend\n',
      'ext_rb/main.rb': "require_relative 'lib'\n\ndef acrossFrom_rb\n  acrossTo_rb()\nend\n",
    },
  },
  swift: {
    shapes: ALL,
    files: {
      'ext_swift/same.swift':
        'func bareTo_swift() {}\nfunc bareFrom_swift() { bareTo_swift() }\n' +
        'class Box_swift {\n  func selfTo_swift() {}\n  func selfFrom_swift() { self.selfTo_swift() }\n}\n',
      'ext_swift/lib.swift': 'func acrossTo_swift() {}\n',
      'ext_swift/main.swift': 'func acrossFrom_swift() { acrossTo_swift() }\n',
    },
  },
  php: {
    shapes: ALL,
    files: {
      'ext_php/same.php':
        '<?php\nfunction bareTo_php() {}\nfunction bareFrom_php() { bareTo_php(); }\n' +
        'class Box_php {\n  function selfTo_php() {}\n  function selfFrom_php() { $this->selfTo_php(); }\n}\n',
      'ext_php/lib.php': '<?php\nfunction acrossTo_php() {}\n',
      'ext_php/main.php':
        "<?php\nrequire_once 'lib.php';\nfunction acrossFrom_php() { acrossTo_php(); }\n",
    },
  },
  vue: {
    shapes: ALL,
    files: {
      'ext_vue/Same.vue':
        '<template><div /></template>\n<script lang="ts">\n' +
        'export function bareTo_vue() {}\nexport function bareFrom_vue() { bareTo_vue(); }\n' +
        'export class Box_vue {\n  selfTo_vue() {}\n  selfFrom_vue() { this.selfTo_vue(); }\n}\n' +
        '</script>\n',
      'ext_vue/lib.ts': 'export function acrossTo_vue() {}\n',
      'ext_vue/Main.vue':
        "<script setup lang=\"ts\">\nimport { acrossTo_vue } from './lib';\n" +
        'function acrossFrom_vue() { acrossTo_vue(); }\n</script>\n',
    },
  },
  kt: kotlin('kt'),
  kts: kotlin('kts'),
  dart: {
    shapes: ALL,
    files: {
      'ext_dart/same.dart':
        'void bareTo_dart() {}\nvoid bareFrom_dart() { bareTo_dart(); }\n' +
        'class Box_dart {\n  void selfTo_dart() {}\n  void selfFrom_dart() { this.selfTo_dart(); }\n}\n',
      'ext_dart/lib.dart': 'void acrossTo_dart() {}\n',
      'ext_dart/main.dart':
        "import 'lib.dart';\nvoid acrossFrom_dart() { acrossTo_dart(); }\n",
    },
  },
  scala: scala('scala'),
  sc: scala('sc'),
  lua: {
    shapes: ALL,
    files: {
      'ext_lua/same.lua':
        'function bareTo_lua() end\nfunction bareFrom_lua() bareTo_lua() end\n' +
        'local Box = {}\nfunction Box:selfTo_lua() end\nfunction Box:selfFrom_lua() self:selfTo_lua() end\n',
      'ext_lua/lib.lua': 'function acrossTo_lua() end\n',
      'ext_lua/main.lua': "require('lib')\nfunction acrossFrom_lua() acrossTo_lua() end\n",
    },
  },
  zig: {
    shapes: NO_SELF,
    files: {
      'ext_zig/same.zig': 'fn bareTo_zig() void {}\nfn bareFrom_zig() void { bareTo_zig(); }\n',
      'ext_zig/lib.zig': 'pub fn acrossTo_zig() void {}\n',
      'ext_zig/main.zig':
        'const lib = @import("lib.zig");\nfn acrossFrom_zig() void { lib.acrossTo_zig(); }\n',
    },
  },
  ps1: powershell('ps1'),
  psm1: powershell('psm1'),
  ex: elixir('ex'),
  exs: elixir('exs'),
};

/** The caller and callee a shape's fixture declares. */
export function symbolsOf(ext: string, shape: Shape): { from: string; to: string } {
  // Go exports by capital: the cross-package callee has one.
  const to = ext === 'go' && shape === 'across' ? 'AcrossTo_go' : `${shape}To_${ext}`;
  return { from: `${shape}From_${ext}`, to };
}
