// ── Calls of Go, Java and Rust ───────────────────────────────────────────────
// Resolved the way each language scopes a name (#916): a Go package is its
// directory and a method belongs to its receiver's type; a Java name is first a
// member of the classes around the call, then an import, then a class of the
// same package; a Rust function of an `impl` is reached only through its type.
// Python methods on `self` and on typed variables follow classes the same way.

import type { CallSite } from './call-site-extractors.js';
import { resolveRustUse } from './package-imports.js';
import { bindingAt } from './receiver-types.js';
import type { Caller, How, Resolution, SymbolIndex } from './scope-resolution-target.js';

/** How many superclasses up a Java method is looked for. */
const MAX_BASES = 10;

const parent = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const extOf = (path: string): string => path.slice(path.lastIndexOf('.'));

/** Candidates for one call: one is resolved, several are a guess at each. */
function pick(ids: string[], how: How): Resolution | null {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return null;
  if (unique.length === 1) return { targetId: unique[0]!, how };
  const [first, ...rest] = unique.map((targetId): Resolution => ({ targetId, how: 'name-only' }));
  return { ...first!, also: rest };
}

interface ClassAt {
  file: string;
  id: string;
  name: string;
  how: How;
}

/** What the graph holds, read per file once. */
class Graph {
  private dirs?: Map<string, string[]>;
  private readonly named = new Map<string, Map<string, string[]>>();
  private readonly starts = new Map<string, Map<string, number>>();
  private readonly owned = new Map<string, Map<string, Set<number>>>();
  private known?: Set<string>;
  private types?: Map<string, string[]>;

  constructor(readonly index: SymbolIndex) {}

  ids(file: string, name: string): string[] {
    return this.index.fnIndex.get(file)?.get(name) ?? [];
  }

  /** The files beside `file`, of its language, that declare `name`; `file` first. */
  having(file: string, name: string): string[] {
    const key = `${parent(file)}\0${extOf(file)}`;
    let names = this.named.get(key);
    if (!names) {
      if (!this.dirs) {
        this.dirs = new Map();
        for (const f of [...this.index.fnIndex.keys()].sort()) {
          const dir = `${parent(f)}\0${extOf(f)}`;
          const files = this.dirs.get(dir);
          if (files) files.push(f);
          else this.dirs.set(dir, [f]);
        }
      }
      names = new Map();
      for (const f of this.dirs.get(key) ?? []) {
        for (const declared of this.index.fnIndex.get(f)?.keys() ?? []) {
          const files = names.get(declared);
          if (files) files.push(f);
          else names.set(declared, [f]);
        }
      }
      this.named.set(key, names);
    }
    const files = names.get(name) ?? [];
    return files.includes(file) ? [file, ...files.filter((f) => f !== file)] : files;
  }

  /** Every file with callables, for following a Rust path. */
  files(): Set<string> {
    this.known ??= new Set(this.index.fnIndex.keys());
    return this.known;
  }

  private startOf(file: string, id: string): number | undefined {
    let starts = this.starts.get(file);
    if (!starts) {
      starts = new Map((this.index.callables.get(file) ?? []).map((s) => [s.id, s.startLine]));
      this.starts.set(file, starts);
    }
    return starts.get(id);
  }

  /** First lines of the functions `file` declares for each type, by `type\0name`; `''` for any. */
  private ownedIn(file: string): Map<string, Set<number>> {
    let owned = this.owned.get(file);
    if (!owned) {
      owned = new Map();
      for (const { name, line, type } of this.index.records.get(file)?.owned ?? []) {
        for (const key of [`${type}\0${name}`, '']) {
          owned.set(key, (owned.get(key) ?? new Set()).add(line));
        }
      }
      this.owned.set(file, owned);
    }
    return owned;
  }

  /** The functions named `name` that `file` declares for `type`. */
  ofType(file: string, type: string, name: string): string[] {
    const lines = this.ownedIn(file).get(`${type}\0${name}`);
    if (!lines) return [];
    return this.ids(file, name).filter((id) => lines.has(this.startOf(file, id) ?? -1));
  }

  /** The files that declare functions for `type`, read once over every record. */
  filesOf(type: string): string[] {
    if (!this.types) {
      this.types = new Map();
      for (const [file, record] of this.index.records) {
        for (const owned of new Set((record.owned ?? []).map((o) => o.type))) {
          const files = this.types.get(owned);
          if (files) files.push(file);
          else this.types.set(owned, [file]);
        }
      }
    }
    return this.types.get(type) ?? [];
  }

  /** Functions named `name` in `file` that belong to no type: not a method, not in an `impl`. */
  free(file: string, name: string): string[] {
    const owned = this.ownedIn(file).get('');
    return this.ids(file, name).filter(
      (id) => !id.endsWith('_method') && !owned?.has(this.startOf(file, id) ?? -1),
    );
  }

  classIn(file: string, name: string): string | undefined {
    return this.ids(file, name).find((id) => id.endsWith('_class'));
  }

  member(classId: string, name: string): string | undefined {
    return this.index.members.get(classId)?.get(name);
  }

  /** The superclass a Java or Python class of `file` names. */
  baseOf(file: string, name: string): string | undefined {
    const classes = this.index.records.get(file)?.declarations.classes ?? {};
    const key = Object.keys(classes).find((k) => k === name || k.endsWith(`.${name}`));
    return key ? classes[key]!.extends : undefined;
  }
}

const graphs = new WeakMap<SymbolIndex, Graph>();

class LanguageCall {
  private readonly name: string;
  private readonly offset: number;

  constructor(
    private readonly site: CallSite,
    private readonly caller: Caller,
    private readonly graph: Graph,
  ) {
    this.name = site.methodName!;
    this.offset = site.offset ?? 0;
  }

  private get here(): string {
    return this.caller.filePath;
  }

  private bound(name: string, file = this.here) {
    const imports = file === this.here ? this.caller.imports : this.graph.index.importsOf(file);
    return bindingAt(imports, name, file === this.here ? this.offset : 0);
  }

  /** The only evidence is the name: the same file, else the one imported file that has it. */
  private guess(): Resolution | null {
    if (this.site.receiverName === undefined) return null;
    const here = pick(this.graph.ids(this.here, this.name), 'name-only');
    if (here) return { ...here, how: 'name-only' };
    const files = new Set<string>();
    for (const list of this.caller.imports.bindings.values()) {
      for (const b of list) if (b.file) files.add(b.file);
    }
    const having = [...files].filter((f) => this.graph.ids(f, this.name).length > 0);
    return having.length === 1 ? pick(this.graph.ids(having[0]!, this.name), 'name-only') : null;
  }

  private declaredType(): string | undefined {
    return this.site.type && 'name' in this.site.type ? this.site.type.name : undefined;
  }

  go(): Resolution | null {
    const { graph, name, here } = this;
    // A test file of the package may call into the others, not the other way round.
    const test = (f: string) => f.endsWith('_test.go');
    /** Files of the package of `anchor` that declare the name. */
    const inPackage = (anchor: string) =>
      graph.having(anchor, name).filter((f) => (anchor === here && test(here)) || !test(f));
    if (this.site.form === 'direct') {
      if (this.site.local) return null;
      return (
        pick(graph.free(here, name), 'same-file') ??
        pick(
          inPackage(here)
            .filter((f) => f !== here)
            .flatMap((f) => graph.free(f, name)),
          'same-package',
        )
      );
    }
    const type = this.declaredType();
    if (type) {
      const [qualifier, own] = type.includes('.') ? type.split('.') : [undefined, type];
      const anchor = qualifier ? this.bound(qualifier)?.module : here;
      // A type of a package outside the repository has none of its methods.
      if (!anchor) return null;
      const how: How = this.site.receiverName === 'this' ? 'this' : 'receiver-type';
      for (const file of inPackage(anchor)) {
        const found = pick(graph.ofType(file, own!, name), how);
        if (found) return found;
      }
      // A method an embedded type passes on.
      return this.guess();
    }
    const receiver = this.site.receiverName;
    const imported = receiver && receiver !== '.' ? this.bound(receiver)?.module : undefined;
    if (imported) {
      return pick(
        inPackage(imported).flatMap((f) => graph.free(f, name)),
        'import',
      );
    }
    return this.guess();
  }

  java(): Resolution | null {
    const { graph, name, site } = this;
    if (site.calleeRaw.startsWith('new ')) {
      const found = this.classFor(name, this.here);
      return found ? { targetId: found.id, how: found.how } : null;
    }
    const type = this.declaredType();
    const receiver = site.receiverName;
    if (site.form === 'direct' || receiver === 'this') {
      // Members of the classes around the call, innermost first, then a static import.
      const around = (type ?? '').split('.').filter(Boolean).reverse();
      for (const cls of site.form === 'direct' ? around : around.slice(0, 1)) {
        const owner = this.classFor(cls, this.here);
        const found = owner && this.memberOf(owner);
        if (found) return { targetId: found, how: 'this' };
      }
      const imported = site.form === 'direct' ? this.bound(name) : undefined;
      if (imported?.file && imported.name) {
        return pick(graph.ids(imported.file, imported.name), 'import');
      }
      return this.guess();
    }
    if (receiver === 'super') {
      const own = type?.split('.').pop();
      const base = own ? graph.baseOf(this.here, own) : undefined;
      const cls = base ? this.classFor(base, this.here) : undefined;
      const found = cls && this.memberOf(cls);
      return found ? { targetId: found, how: 'super' } : this.guess();
    }
    if (type) {
      // A type of the repository has the method or a base outside it does.
      const cls = this.classFor(type, this.here);
      const found = cls && this.memberOf(cls);
      return found ? { targetId: found, how: 'receiver-type' } : null;
    }
    if (receiver && /^[A-Z]/.test(receiver)) {
      // `Type.m()`: a static member.
      const cls = this.classFor(receiver, this.here);
      const found = cls && this.memberOf(cls);
      if (found) return { targetId: found, how: cls.how };
    }
    return this.guess();
  }

  /**
   * A class `name` as `file` sees it: declared there, imported, or (Java) of its
   * package. A Python name may be dotted: `mod.Svc`.
   */
  private classFor(name: string, file: string): ClassAt | undefined {
    const { graph } = this;
    const own = graph.classIn(file, name);
    if (own) return { file, id: own, name, how: 'same-file' };
    const [head, ...rest] = name.split('.');
    const imported = this.bound(head!, file);
    let at = imported?.file ? { file: imported.file, name: imported.name ?? head! } : undefined;
    if (rest.length > 0) {
      // `mod.Svc`, where `mod` is a module object.
      const definition =
        at && !imported?.name ? graph.index.exportOf(at.file, rest.join('.')) : null;
      at = definition?.name ? { file: definition.file, name: definition.name } : undefined;
    }
    const importedId = at ? graph.classIn(at.file, at.name) : undefined;
    if (importedId) return { file: at!.file, id: importedId, name: at!.name, how: 'import' };
    // Java: an explicit import, or a name written with its package, is no sibling.
    if (!file.endsWith('.java') || imported || rest.length > 0) return undefined;
    for (const sibling of graph.having(file, name)) {
      const id = sibling === file ? undefined : graph.classIn(sibling, name);
      if (id) return { file: sibling, id, name, how: 'same-package' };
    }
    return undefined;
  }

  /**
   * Python: `self.m()` through the class around the call and its bases, and a
   * method on a variable of a class the file names. Undefined leaves the call
   * to the reading of imports and names every Python call has.
   */
  python(): Resolution | null | undefined {
    const { site } = this;
    const type = this.declaredType();
    if (site.form !== 'method' || !type || !site.receiverName) return undefined;
    const self = site.receiverName === 'self' || site.receiverName === 'cls';
    const imported = this.bound(site.receiverName);
    if (!self && imported && !imported.local) return undefined;
    const cls = this.classFor(type, this.here);
    const found = cls && this.memberOf(cls);
    return found ? { targetId: found, how: self ? 'this' : 'receiver-type' } : undefined;
  }

  /** The method of a class or of one of its superclasses. */
  private memberOf(cls: ClassAt, depth = 0): string | undefined {
    const found = this.graph.member(cls.id, this.name);
    if (found || depth >= MAX_BASES) return found;
    const base = this.graph.baseOf(cls.file, cls.name);
    const next = base ? this.classFor(base, cls.file) : undefined;
    return next ? this.memberOf(next, depth + 1) : undefined;
  }

  /** Whether a `use` takes `name` from another crate. */
  private foreign(name: string): boolean {
    const bound = this.bound(name);
    return !!bound && !bound.range && !bound.local && !bound.file;
  }

  rust(): Resolution | null {
    const { graph, name, site } = this;
    const receiver = site.receiverName;
    // A function, a type or a module of another crate, as the call names it.
    const head =
      site.form === 'direct'
        ? name
        : (this.declaredType() ?? (receiver === '.' ? undefined : receiver?.split('::')[0]));
    if (head && this.foreign(head)) return null;
    if (site.form === 'direct') {
      if (site.local) return null;
      const bound = this.bound(name);
      if (bound?.file && bound.name) return pick(graph.free(bound.file, bound.name), 'import');
      return pick(graph.free(this.here, name), 'same-file');
    }
    const type = this.declaredType();
    if (type) {
      const how: How = receiver === 'self' || receiver === 'Self' ? 'this' : 'receiver-type';
      return this.ofRustType(type, how) ?? this.guess();
    }
    if (!receiver || receiver === '.') return this.guess();
    if (/^[A-Z]/.test(receiver) && !receiver.includes('::')) {
      // `Type::f()`: declared here, imported, or anywhere for that type.
      const here = pick(graph.ofType(this.here, receiver, name), 'same-file');
      const bound = this.bound(receiver)?.file;
      const imported = bound ? pick(graph.ofType(bound, receiver, name), 'import') : null;
      return here ?? imported ?? this.ofRustType(receiver, 'receiver-type') ?? this.guess();
    }
    // `a::Type::f()`: the type of a module.
    const segments = receiver.split('::');
    const last = segments.at(-1)!;
    if (/^[A-Z]/.test(last)) {
      const file = this.rustModule(segments.slice(0, -1).join('::'));
      return file ? pick(graph.ofType(file, last, name), 'import') : null;
    }
    const file = this.rustModule(receiver);
    return file ? pick(graph.free(file, name), 'import') : null;
  }

  /** The functions an `impl` of `type` declares under the name: here first, else in one file. */
  private ofRustType(type: string, how: How): Resolution | null {
    const { graph, name } = this;
    const here = pick(graph.ofType(this.here, type, name), how);
    if (here) return here;
    const files = graph.filesOf(type).filter((f) => f.endsWith('.rs'));
    return pick(
      files.flatMap((f) => graph.ofType(f, type, name)),
      how,
    );
  }

  /** The file of the module a path names: `util`, `crate::a`, `super::b`. */
  private rustModule(path: string): string | null {
    const [head, ...rest] = path.split('::');
    const files = this.graph.files();
    const bound = ['crate', 'super', 'self'].includes(head!) ? undefined : this.bound(head!)?.file;
    if (bound)
      return rest.length === 0
        ? bound
        : resolveRustUse(`self::${rest.join('::')}::_`, bound, files);
    // `crate::`, `super::`, `self::`, or a module this file declares with `mod`.
    return resolveRustUse(`${path}::_`, this.here, files);
  }
}

/** The target of a Go, Java or Rust call, and of some Python ones; undefined for the rest. */
export function resolveInLanguage(
  site: CallSite,
  caller: Caller,
  index: SymbolIndex,
): Resolution | null | undefined {
  const ext = extOf(caller.filePath);
  if (!['.go', '.java', '.rs', '.py'].includes(ext)) return undefined;
  if (!site.methodName || site.form === 'dynamic') return null;
  let graph = graphs.get(index);
  if (!graph) graphs.set(index, (graph = new Graph(index)));
  const call = new LanguageCall(site, caller, graph);
  if (ext === '.py') return call.python();
  return ext === '.go' ? call.go() : ext === '.java' ? call.java() : call.rust();
}
