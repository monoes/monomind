// ── Calls of C++ ─────────────────────────────────────────────────────────────
// Resolved the way C++ scopes a name (#916): a bare call is a method of the
// class around it or of its base class, then a function as in C; a method is
// found through the type the file gives the receiver (a variable, a parameter,
// a field of the class an out-of-line definition belongs to) and its base
// classes, in whichever file defines it; `Type::f()` is a method of `Type` and
// `space::f()` a function of that namespace. An overloaded name gives a guess.

import type { CallSite } from './call-site-extractors.js';
import { type Graph, pick } from './scope-resolution-graph.js';
import type { Caller, How, Resolution } from './scope-resolution-target.js';

/** How many base classes up a method is looked for. */
const MAX_BASES = 10;

const last = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

class CppCall {
  private readonly name: string;
  private readonly receiver?: string;

  constructor(
    private readonly site: CallSite,
    private readonly caller: Caller,
    private readonly graph: Graph,
  ) {
    this.name = site.methodName!;
    this.receiver = site.receiverName;
  }

  private get here(): string {
    return this.caller.filePath;
  }

  private declaredType(): string | undefined {
    return this.site.type && 'name' in this.site.type ? last(this.site.type.name) : undefined;
  }

  private idsOf(entries: { file: string; fn: { name: string; line: number } }[]): string[] {
    return entries.flatMap(({ file, fn }) => this.graph.idsAt(file, fn.name, fn.line));
  }

  /**
   * The method `name` of `type` or of its first base class, wherever it is defined.
   * `near` prefers the definitions in the caller's own file: a class of the same name
   * elsewhere (another file, another translation unit) is not the class around the call.
   */
  private chain(type: string, near = false, name = this.name, depth = 0): string[] {
    const all = this.graph.methodsOf(type, name);
    const local = near ? all.filter(({ file }) => file === this.here) : [];
    const found = this.idsOf(local.length > 0 ? local : all);
    if (found.length > 0 || depth >= MAX_BASES) return found;
    const base = this.graph.classesNamed(type).find((c) => c.extends)?.extends;
    return base ? this.chain(last(base), near, name, depth + 1) : [];
  }

  /** The type of a field of the class around an out-of-line definition. */
  private fieldType(owner: string, field: string): string | undefined {
    for (const members of this.graph.classesNamed(owner)) {
      const type = members.fields[field];
      if (type && 'name' in type) return last(type.name);
    }
    return undefined;
  }

  /** Functions that belong to no class, as in C; `space` limits them to a namespace. */
  private free(space?: string): Resolution | null {
    const { graph, name, here } = this;
    const inSpace = (fnSpace: string | undefined): boolean =>
      space === undefined || fnSpace === space || !!fnSpace?.endsWith(`::${space}`);
    const matching = (file: string, defined: boolean): { name: string; line: number }[] =>
      graph
        .functionsOf(file)
        .filter(
          (fn) => fn.name === name && fn.defined === defined && !fn.type && inSpace(fn.space),
        );
    const definedIn = (file: string): string[] =>
      matching(file, true).flatMap((fn) => graph.idsAt(file, name, fn.line));
    const own = pick(definedIn(here), 'same-file');
    if (own) return own;
    const included = [...graph.includedFiles(here)];
    const header = pick(included.flatMap(definedIn), 'import');
    if (header) return header;
    if (![here, ...included].some((file) => matching(file, false).length > 0)) return null;
    const linked = graph
      .definitionsOf(name)
      .filter(({ fn }) => !fn.internal && !fn.type && inSpace(fn.space))
      .flatMap(({ file, fn }) => graph.idsAt(file, name, fn.line));
    return pick(linked, 'import');
  }

  private ofType(type: string, how: How): Resolution | null {
    return pick(this.chain(type, how === 'this'), how);
  }

  /** The only evidence is the name: the same file. */
  private guess(): Resolution | null {
    if (this.receiver === undefined) return null;
    const here = pick(this.graph.ids(this.here, this.name), 'name-only');
    return here ? { ...here, how: 'name-only' } : null;
  }

  private constructed(): Resolution | null {
    const type = last(this.name);
    const ctor = pick(this.idsOf(this.graph.methodsOf(type, type)), 'same-file');
    if (ctor) return { ...ctor, how: 'receiver-type' };
    const files = this.graph.typeFilesOf(type);
    const id = files.flatMap((f) => this.graph.classIn(f, type) ?? [])[0];
    return id && files.length === 1 ? { targetId: id, how: 'import' } : null;
  }

  resolve(): Resolution | null {
    const { site, receiver } = this;
    if (site.calleeRaw.startsWith('new ')) return this.constructed();
    const own = this.declaredType();
    if (site.form === 'direct') {
      if (site.local) return null;
      return (own && this.ofType(own, 'this')) || this.free();
    }
    if (receiver === 'this') return (own && this.ofType(own, 'this')) || this.guess();
    if (receiver?.endsWith('::')) return this.qualified(receiver.slice(0, -2));
    if (own) return this.ofType(own, 'receiver-type');
    if (receiver && site.owner && receiver !== '.') {
      const field = this.fieldType(site.owner, receiver);
      if (field) return this.ofType(field, 'receiver-type');
    }
    return this.guess();
  }

  /** `Type::f()` and `space::f()`; the global scope is `::f()`. */
  private qualified(path: string): Resolution | null {
    const scope = path.replace(/^::/, '');
    if (!scope) return this.free();
    return this.ofType(last(scope), 'receiver-type') ?? this.free(scope);
  }
}

export function resolveCpp(site: CallSite, caller: Caller, graph: Graph): Resolution | null {
  return new CppCall(site, caller, graph).resolve();
}
