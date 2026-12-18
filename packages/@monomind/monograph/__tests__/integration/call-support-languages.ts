/**
 * The Go, Java, Rust, C#, C and C++ fixtures of the call support matrix (#916): the three
 * shapes, and further ways each language writes them, each a caller and callee
 * of names unique to it.
 */
import type { Fixture, Way } from './call-support-fixtures.js';

/** A way to write a call whose caller and callee are named by `key`. */
const way = (name: string, from: string, to: string): Way => ({ way: name, from, to, resolved: true });

export function go(): Fixture {
  return {
    shapes: ['bare', 'self', 'across'],
    files: {
      'go.mod': 'module example.com/m\n',
      'ext_go/same.go':
        'package main\n\nfunc bareTo_go() {}\n\nfunc bareFrom_go() { bareTo_go() }\n\n' +
        'type Box_go struct{}\n\nfunc (b *Box_go) selfTo_go() {}\n\n' +
        'func (b *Box_go) selfFrom_go() { b.selfTo_go() }\n',
      'ext_go/lib/lib.go': 'package lib\n\nfunc AcrossTo_go() {}\n',
      'ext_go/main.go':
        'package main\n\nimport "example.com/m/ext_go/lib"\n\nfunc acrossFrom_go() { lib.AcrossTo_go() }\n',
      'ext_go/pkg.go': 'package main\n\nfunc from_pkg_go() { to_pkg_go() }\n',
      'ext_go/pkg_to.go': 'package main\n\nfunc to_pkg_go() {}\n',
      'ext_go/recv.go': 'package main\n\nfunc (b *Box_go) from_recv_go() { b.to_recv_go() }\n',
      'ext_go/recv_to.go': 'package main\n\nfunc (b *Box_go) to_recv_go() {}\n',
      'ext_go/lib/svc.go':
        'package lib\n\ntype Svc_go struct{}\n\nfunc (s *Svc_go) To_typed_go() {}\n\nfunc To_alias_go() {}\n',
      'ext_go/typed.go':
        'package main\n\nimport (\n\tl "example.com/m/ext_go/lib"\n)\n\n' +
        'func from_typed_go(s *l.Svc_go) { s.To_typed_go() }\n\n' +
        'func from_alias_go() { l.To_alias_go() }\n',
      'ext_go/v2/named.go': 'package named\n\nfunc To_named_go() {}\n',
      'ext_go/named.go':
        'package main\n\nimport "example.com/m/ext_go/v2"\n\nfunc from_named_go() { named.To_named_go() }\n',
    },
    also: {
      bare: [way('a function of another file of the package', 'from_pkg_go', 'to_pkg_go')],
      self: [
        way(
          "a method of the receiver's type declared in another file",
          'from_recv_go',
          'to_recv_go',
        ),
      ],
      across: [
        way('a method on a value of a type of another package', 'from_typed_go', 'To_typed_go'),
        way('a package imported under another name', 'from_alias_go', 'To_alias_go'),
        way('a package named apart from its directory', 'from_named_go', 'To_named_go'),
      ],
    },
  };
}

export function java(): Fixture {
  return {
    shapes: ['bare', 'self', 'across'],
    files: {
      'ext_java/Same.java':
        'class Box_java {\n  static void bareTo_java() {}\n  static void bareFrom_java() { bareTo_java(); }\n' +
        '  void selfTo_java() {}\n  void selfFrom_java() { this.selfTo_java(); }\n}\n',
      // Java imports resolve from the repository root.
      'app/Lib.java':
        'package app;\npublic class Lib {\n  public static void acrossTo_java() {}\n}\n',
      'app/Main.java':
        'package app;\nimport app.Lib;\nclass Main {\n  void acrossFrom_java() { Lib.acrossTo_java(); }\n}\n',
      'ext_java/Base_java.java':
        'class Base_java {\n  void to_inherit_java() {}\n  void to_super_java() {}\n}\n',
      'ext_java/Sub_java.java':
        'class Sub_java extends Base_java {\n  void from_inherit_java() { to_inherit_java(); }\n' +
        '  void from_super_java() { super.to_super_java(); }\n}\n',
      'ext_java/Outer_java.java':
        'class Outer_java {\n  void to_outer_java() {}\n' +
        '  class Inner {\n    void from_outer_java() { to_outer_java(); }\n  }\n}\n',
      'ext_java/Pkg_java.java': 'class Pkg_java {\n  static void to_pkg_java() {}\n}\n',
      'ext_java/PkgCaller_java.java':
        'class PkgCaller_java {\n  void from_pkg_java() { Pkg_java.to_pkg_java(); }\n}\n',
      'app/Svc_java.java':
        'package app;\npublic class Svc_java {\n  public void to_field_java() {}\n' +
        '  public void to_param_java() {}\n  public static void to_static_java() {}\n}\n',
      'ext_java/Typed_java.java':
        'import app.Svc_java;\nimport static app.Svc_java.to_static_java;\n' +
        'class Typed_java {\n  void from_field_java() { this.svc.to_field_java(); }\n' +
        '  void from_param_java(Svc_java s) { s.to_param_java(); }\n' +
        '  void from_static_java() { to_static_java(); }\n  private Svc_java svc;\n}\n',
    },
    also: {
      bare: [
        way('a method inherited from a class of another file', 'from_inherit_java', 'to_inherit_java'),
        way('a method of the outer class, from an inner class', 'from_outer_java', 'to_outer_java'),
        way('a static import', 'from_static_java', 'to_static_java'),
      ],
      self: [way('`super.m()`', 'from_super_java', 'to_super_java')],
      across: [
        way('a class of the same package, not imported', 'from_pkg_java', 'to_pkg_java'),
        way('a method on a field of an imported class', 'from_field_java', 'to_field_java'),
        way('a method on a parameter of an imported class', 'from_param_java', 'to_param_java'),
      ],
    },
  };
}

export function rust(): Fixture {
  return {
    shapes: ['bare', 'self', 'across'],
    files: {
      'src/same.rs':
        'fn bareTo_rs() {}\n\nfn bareFrom_rs() { bareTo_rs(); }\n\nstruct BoxRs;\n\n' +
        'impl BoxRs {\n    fn selfTo_rs(&self) {}\n    fn selfFrom_rs(&self) { self.selfTo_rs(); }\n}\n',
      'src/lib_mod.rs': 'pub fn acrossTo_rs() {}\n',
      'src/main.rs':
        'mod lib_mod;\nmod path_mod;\nmod types_mod;\n' +
        'use crate::lib_mod::acrossTo_rs;\nuse crate::path_mod::to_alias_rs as renamed_rs;\n' +
        'use crate::types_mod::KindRs;\n\n' +
        'fn acrossFrom_rs() { acrossTo_rs(); }\n' +
        'fn from_path_rs() { path_mod::to_path_rs(); }\n' +
        'fn from_crate_rs() { crate::path_mod::to_crate_rs(); }\n' +
        'fn from_alias_rs() { renamed_rs(); }\n' +
        'fn from_type_rs() { KindRs::to_type_rs(); }\n' +
        'fn from_param_rs(k: &KindRs) { k.to_param_rs(); }\n' +
        'fn from_macro_rs() { println!("{:?}", path_mod::to_crate_rs()); assert!(bareTo_in_macro_rs()); }\n' +
        'fn bareTo_in_macro_rs() -> bool { true }\n',
      'src/path_mod.rs':
        'pub fn to_path_rs() {}\npub fn to_crate_rs() {}\npub fn to_alias_rs() {}\n',
      'src/types_mod.rs':
        'pub struct KindRs;\n\nimpl KindRs {\n    pub fn to_type_rs() {}\n    pub fn to_param_rs(&self) {}\n}\n',
      'src/selfs.rs':
        'struct SelfRs;\n\nimpl SelfRs {\n    fn to_selfpath_rs() {}\n' +
        '    fn from_selfpath_rs() { Self::to_selfpath_rs(); }\n}\n',
      'src/split.rs': 'impl BoxRs {\n    fn from_split_rs(&self) { self.to_split_rs(); }\n}\n',
      'src/split_to.rs': 'impl BoxRs {\n    pub fn to_split_rs(&self) {}\n}\n',
    },
    also: {
      bare: [way('a call inside a macro', 'from_macro_rs', 'bareTo_in_macro_rs')],
      self: [
        way('`Self::f()`', 'from_selfpath_rs', 'to_selfpath_rs'),
        way("`self.f()` of an `impl` in another file", 'from_split_rs', 'to_split_rs'),
      ],
      across: [
        way('`module::f()` of a `mod`', 'from_path_rs', 'to_path_rs'),
        way('`crate::module::f()`', 'from_crate_rs', 'to_crate_rs'),
        way('`use … as`', 'from_alias_rs', 'to_alias_rs'),
        way('`Type::f()` of an imported type', 'from_type_rs', 'to_type_rs'),
        way('a method on a parameter of a declared type', 'from_param_rs', 'to_param_rs'),
      ],
    },
  };
}

export function csharp(): Fixture {
  return {
    shapes: ['bare', 'self', 'across'],
    files: {
      'ext_cs/Same.cs':
        'class Box_cs {\n  static void bareTo_cs() {}\n  static void bareFrom_cs() { bareTo_cs(); }\n' +
        '  void selfTo_cs() {}\n  void selfFrom_cs() { this.selfTo_cs(); }\n}\n',
      'ext_cs/Lib.cs':
        'namespace App { public class Lib_cs { public static void acrossTo_cs() {} } }\n',
      'ext_cs/Main.cs':
        'using App;\nclass Main_cs { void acrossFrom_cs() { Lib_cs.acrossTo_cs(); } }\n',
      'ext_cs/Base_cs.cs':
        'class Base_cs {\n  protected void to_inherit_cs() {}\n  protected void to_base_cs() {}\n}\n',
      'ext_cs/Sub_cs.cs':
        'class Sub_cs : Base_cs {\n  void from_inherit_cs() { to_inherit_cs(); }\n' +
        '  void from_base_cs() { base.to_base_cs(); }\n}\n',
      'ext_cs/Outer_cs.cs':
        'class Outer_cs {\n  void to_outer_cs() {}\n' +
        '  class Inner {\n    void from_outer_cs() { to_outer_cs(); }\n  }\n}\n',
      'ext_cs/Local_cs.cs':
        'class Local_cs {\n  void from_local_cs() {\n    void to_local_cs() { }\n    to_local_cs();\n  }\n}\n',
      'ext_cs/Pen1_cs.cs':
        'namespace App { partial class Pen_cs { void to_partial_cs() {} } }\n',
      'ext_cs/Pen2_cs.cs':
        'namespace App { partial class Pen_cs { void from_partial_cs() { to_partial_cs(); } } }\n',
      'ext_cs/Svc_cs.cs':
        'namespace App.Svcs {\n  public class Svc_cs {\n    public void to_field_cs() {}\n' +
        '    public void to_param_cs() {}\n    public void to_new_cs() {}\n' +
        '    public static void to_static_cs() {}\n  }\n}\n',
      'ext_cs/Util_cs.cs':
        'namespace App.Svcs { public static class Util_cs { public static void to_using_cs() {} } }\n',
      'ext_cs/Typed_cs.cs':
        'using App.Svcs;\nusing static App.Svcs.Util_cs;\nusing Alias = App.Svcs.Svc_cs;\n' +
        'class Typed_cs {\n  private Svc_cs svc;\n  void from_field_cs() { svc.to_field_cs(); }\n' +
        '  void from_param_cs(Svc_cs s) { s.to_param_cs(); }\n' +
        '  void from_new_cs() { var s = new Svc_cs(); s.to_new_cs(); }\n' +
        '  void from_static_cs() { to_using_cs(); }\n' +
        '  void from_alias_cs() { Alias.to_static_cs(); }\n}\n',
      'other_cs/Near_cs.cs':
        'namespace App.Near { public class Near_cs { public static void to_ns_cs() {} } }\n',
      'other_cs/Caller_cs.cs':
        'namespace App.Near { class Caller_cs { void from_ns_cs() { Near_cs.to_ns_cs(); } } }\n',
    },
    also: {
      bare: [
        way('a method inherited from a class of another file', 'from_inherit_cs', 'to_inherit_cs'),
        way('a method of the outer class, from a nested class', 'from_outer_cs', 'to_outer_cs'),
        way('a `using static` type', 'from_static_cs', 'to_using_cs'),
        way('a local function', 'from_local_cs', 'to_local_cs'),
        way('a method of a `partial` class declared in another file', 'from_partial_cs', 'to_partial_cs'),
      ],
      self: [way('`base.M()`', 'from_base_cs', 'to_base_cs')],
      across: [
        way('a class of the same namespace, not imported', 'from_ns_cs', 'to_ns_cs'),
        way('a method on a field of an imported class', 'from_field_cs', 'to_field_cs'),
        way('a method on a parameter of an imported class', 'from_param_cs', 'to_param_cs'),
        way('a method on a variable assigned `new T()`', 'from_new_cs', 'to_new_cs'),
        way('a type named by a `using` alias', 'from_alias_cs', 'to_static_cs'),
      ],
    },
  };
}

/** C: a source file, and the header-only form of the same shapes. */
export function c(): Fixture {
  return {
    shapes: ['bare', 'across'],
    files: {
      'ext_c/same.c': 'void bareTo_c(void) {}\nvoid bareFrom_c(void) { bareTo_c(); }\n',
      'ext_c/lib.c': 'void acrossTo_c(void) {}\n',
      'ext_c/main.c': 'void acrossTo_c(void);\nvoid acrossFrom_c(void) { acrossTo_c(); }\n',
      'ext_c/api.h': 'void to_header_c(void);\n',
      'ext_c/api.c': '#include "api.h"\nvoid to_header_c(void) {}\n',
      'ext_c/use.c': '#include "api.h"\nvoid from_header_c(void) { to_header_c(); }\n',
      'ext_c/inner.h': 'static inline void to_nested_c(void) {}\n',
      'ext_c/outer.h': '#include "inner.h"\n',
      'ext_c/nested.c': '#include "outer.h"\nvoid from_nested_c(void) { to_nested_c(); }\n',
    },
    also: {
      across: [
        way('a function a header declares, defined in another file', 'from_header_c', 'to_header_c'),
        way('a function of a header included through another header', 'from_nested_c', 'to_nested_c'),
      ],
    },
  };
}

export function cHeader(): Fixture {
  return {
    shapes: ['bare', 'across'],
    files: {
      'ext_h/same.h':
        'static void bareTo_h(void) {}\nstatic void bareFrom_h(void) { bareTo_h(); }\n',
      'ext_h/lib.h': 'static void acrossTo_h(void) {}\n',
      'ext_h/main.h': '#include "lib.h"\nstatic void acrossFrom_h(void) { acrossTo_h(); }\n',
      'ext_h/deep.h': 'static void to_deep_h(void) {}\n',
      'ext_h/mid.h': '#include "deep.h"\n',
      'ext_h/top.h': '#include "mid.h"\nstatic void from_deep_h(void) { to_deep_h(); }\n',
    },
    also: {
      across: [way('a function of a header included through another header', 'from_deep_h', 'to_deep_h')],
    },
  };
}

/** C++: one source for each extension; `header` is the extension of its headers. */
export function cpp(x: string, header: string): Fixture {
  const d = `ext_${x}`;
  const h = (name: string) => `${d}/${name}.${header}`;
  return {
    shapes: ['bare', 'self', 'across'],
    files: {
      [`${d}/same.${x}`]:
        `void bareTo_${x}() {}\nvoid bareFrom_${x}() { bareTo_${x}(); }\n` +
        `class Box_${x} {\n  void selfTo_${x}() {}\n  void selfFrom_${x}() { this->selfTo_${x}(); }\n};\n`,
      [h('lib')]: `inline void acrossTo_${x}() {}\n`,
      [`${d}/main.${x}`]: `#include "lib.${header}"\nvoid acrossFrom_${x}() { acrossTo_${x}(); }\n`,
      [h('base')]: `class Base_${x} {\n public:\n  void to_inherit_${x}() {}\n};\n`,
      [h('sub')]:
        `#include "base.${header}"\nclass Sub_${x} : public Base_${x} {\n public:\n` +
        `  void from_inherit_${x}() { to_inherit_${x}(); }\n};\n`,
      [h('split')]:
        `class Split_${x} {\n public:\n  void to_split_${x}();\n  void from_split_${x}();\n};\n`,
      [`${d}/split_impl.${x}`]:
        `#include "split.${header}"\nvoid Split_${x}::to_split_${x}() {}\n` +
        `void Split_${x}::from_split_${x}() { to_split_${x}(); }\n`,
      [h('svc')]:
        `class Svc_${x} {\n public:\n  void to_param_${x}() {}\n  void to_obj_${x}() {}\n` +
        `  static void to_static_${x}() {}\n};\n`,
      [`${d}/typed.${x}`]:
        `#include "svc.${header}"\nvoid from_param_${x}(Svc_${x}* s) { s->to_param_${x}(); }\n` +
        `void from_obj_${x}() { Svc_${x} v; v.to_obj_${x}(); }\n` +
        `void from_static_${x}() { Svc_${x}::to_static_${x}(); }\n`,
      [h('space')]: `namespace space_${x} {\nvoid to_space_${x}();\n}\n`,
      [`${d}/space_impl.${x}`]:
        `#include "space.${header}"\nnamespace space_${x} {\nvoid to_space_${x}() {}\n}\n`,
      [`${d}/space_use.${x}`]:
        `#include "space.${header}"\nvoid from_space_${x}() { space_${x}::to_space_${x}(); }\n`,
      [h('proto')]: `void to_decl_${x}();\n`,
      [`${d}/proto_impl.${x}`]: `#include "proto.${header}"\nvoid to_decl_${x}() {}\n`,
      [`${d}/proto_use.${x}`]:
        `#include "proto.${header}"\nvoid from_decl_${x}() { to_decl_${x}(); }\n`,
    },
    also: {
      bare: [
        way('a method inherited from a base class declared in a header', `from_inherit_${x}`, `to_inherit_${x}`),
        way('a method defined out of line in a source file', `Split_${x}::from_split_${x}`, `Split_${x}::to_split_${x}`),
      ],
      across: [
        way('a method on a parameter of a class declared in a header', `from_param_${x}`, `to_param_${x}`),
        way('a method on a variable of a class declared in a header', `from_obj_${x}`, `to_obj_${x}`),
        way('`Type::f()` of a class declared in a header', `from_static_${x}`, `to_static_${x}`),
        way('`space::f()` of a namespace', `from_space_${x}`, `to_space_${x}`),
        way('a function a header declares, defined in a source file', `from_decl_${x}`, `to_decl_${x}`),
      ],
    },
  };
}
