// ── Calls of C# ──────────────────────────────────────────────────────────────
// Resolved the way C# scopes a name (#916): a bare call is a member of the
// classes around it and their bases, then of a `using static` type; a type is
// first a class of the file, then of the namespaces around the call (a file of
// another directory counts), then of a namespace a `using` imports, or an
// alias of one. A class split with `partial` is the members of all its files.

import type { CallSite } from './call-site-extractors.js';
import { type Graph, pick } from './scope-resolution-graph.js';
import type { Caller, How, Resolution } from './scope-resolution-target.js';

/** How many base classes up a member is looked for. */
const MAX_BASES = 10;

/** A class as a file sees it: every file of a `partial` class has its id. */
interface CsClass {
  name: string;
  parts: { file: string; id: string }[];
  how: How;
}

/** `A.B.C` → `A.B`, `A`, and the empty namespace. */
function enclosing(space: string): string[] {
  const parts = space ? space.split('.') : [];
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('.')).concat('');
}

const join = (space: string, name: string): string =>
  space && name ? `${space}.${name}` : space || name;

export class CsharpCall {
  private readonly name: string;

  constructor(
    private readonly site: CallSite,
    private readonly caller: Caller,
    private readonly graph: Graph,
  ) {
    this.name = site.methodName!;
  }

  private get here(): string {
    return this.caller.filePath;
  }

  private declaredType(): string | undefined {
    return this.site.type && 'name' in this.site.type ? this.site.type.name : undefined;
  }

  /** The namespaces around code of `file`, innermost first; every other namespace after. */
  private around(file: string): string[] {
    const spaces = this.graph.spacesOf(file);
    return [...new Set([...(spaces.length > 0 ? spaces : ['']).flatMap(enclosing), ''])];
  }

  /** The files declaring `qualifier.last`, where `qualifier` may start from `space`. */
  private declared(space: string, qualifier: string, last: string): string[] {
    return this.graph.typeFiles(join(space, qualifier), last);
  }

  private parts(files: string[], last: string) {
    return files.flatMap((file) => {
      const id = this.graph.classIn(file, last);
      return id ? [{ file, id }] : [];
    });
  }

  /** A class `name` as `file` sees it, written as `T`, `Outer.T` or `Space.T`. */
  private classFor(name: string, file: string): CsClass | undefined {
    const segments = name.split('.');
    const last = segments.pop()!;
    const qualifier = segments.join('.');
    const { graph } = this;
    if (!qualifier) {
      const own = graph.classIn(file, last);
      if (own) {
        const siblings = this.around(file).flatMap((s) => this.declared(s, '', last));
        const files = siblings.includes(file) ? siblings : [file];
        return { name: last, parts: this.parts(files, last), how: 'same-file' };
      }
    }
    // The namespaces around the call first, then what a `using` imports.
    for (const space of this.around(file)) {
      const files = this.declared(space, qualifier, last);
      if (files.length > 0) {
        const parts = this.parts(files, last);
        const how: How = files.includes(file) ? 'same-file' : 'same-package';
        return parts.length > 0 ? { name: last, parts, how } : undefined;
      }
    }
    const found = this.imported(qualifier, last, file);
    if (found) return found;
    // `Outer.Inner`: a class nested in one of another file.
    const outer = qualifier ? this.classFor(qualifier, file) : undefined;
    const nested = outer?.parts.flatMap(({ file: f }) => this.parts([f], last));
    return nested && nested.length > 0 ? { name: last, parts: nested, how: outer!.how } : undefined;
  }

  /** A type some `using` of the file names, by alias or by namespace; none when two namespaces have it. */
  private imported(qualifier: string, last: string, file: string): CsClass | undefined {
    const [head, ...tail] = qualifier ? qualifier.split('.') : [last];
    const hits = new Map<string, { files: string[]; type: string }>();
    for (const using of this.graph.usingsOf(file)) {
      if (using.static) continue;
      let space = using.name;
      let type = last;
      let rest = qualifier;
      if (using.alias) {
        if (head !== using.alias) continue;
        // `using L = A.B.T;` names a type, `using L = A.B;` a namespace.
        if (!qualifier) {
          const at = using.name.lastIndexOf('.');
          space = using.name.slice(0, Math.max(at, 0));
          type = using.name.slice(at + 1);
        } else rest = tail.join('.');
      }
      const files = this.graph.typeFiles(join(space, rest), type);
      if (files.length > 0) hits.set(`${space}.${rest}`, { files, type });
    }
    if (hits.size !== 1) return undefined;
    const { files, type } = [...hits.values()][0]!;
    const parts = this.parts(files, type);
    return parts.length > 0 ? { name: type, parts, how: 'import' } : undefined;
  }

  /** The method of a class or of one of its base classes. */
  private memberOf(cls: CsClass, depth = 0): string | undefined {
    for (const { id } of cls.parts) {
      const found = this.graph.member(id, this.name);
      if (found) return found;
    }
    if (depth >= MAX_BASES) return undefined;
    const base = this.baseOf(cls);
    return base ? this.memberOf(base, depth + 1) : undefined;
  }

  private baseOf(cls: CsClass): CsClass | undefined {
    for (const { file } of cls.parts) {
      const base = this.graph.baseOf(file, cls.name);
      if (base) return this.classFor(base, file);
    }
    return undefined;
  }

  /** Whether a field, a property or a member of a base outside the repository may be named `name`. */
  private mayHold(cls: CsClass, name: string, depth = 0): boolean {
    for (const { file } of cls.parts) {
      const record = this.graph.recordOf(file, cls.name);
      if (record && Object.hasOwn(record.fields, name)) return true;
      if (!record?.extends) continue;
      const base = this.classFor(record.extends, file);
      if (!base || depth >= MAX_BASES) return true;
      if (this.mayHold(base, name, depth + 1)) return true;
    }
    return false;
  }

  /** The classes around the call, innermost first: the type of the call is `Outer.Inner`. */
  private enclosingClasses(): CsClass[] {
    const names = (this.site.owner ?? this.declaredType() ?? '')
      .split('.')
      .filter(Boolean)
      .reverse();
    return names.flatMap((n) => this.classFor(n, this.here) ?? []);
  }

  /** The only evidence is the name: the same file, else a guess. */
  private guess(): Resolution | null {
    if (this.site.receiverName === undefined) return null;
    const here = pick(this.graph.ids(this.here, this.name), 'name-only');
    return here ? { ...here, how: 'name-only' } : null;
  }

  /** A local function declared in a method around the call. */
  private localFunction(): Resolution | null {
    const { graph, name, site, here } = this;
    const callables = graph.index.callables.get(here) ?? [];
    const visible = graph
      .ids(here, name)
      .filter((id) => id.endsWith('_function'))
      .filter((id) => {
        const fn = callables.find((c) => c.id === id);
        if (!fn) return false;
        const parent = callables
          .filter((c) => c.id !== id && c.startLine <= fn.startLine && c.endLine >= fn.endLine)
          .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
        if (!parent) return true;
        return (
          !!site.within && site.within[0] >= parent.startLine && site.within[1] <= parent.endLine
        );
      });
    return pick(visible, 'same-file');
  }

  resolve(): Resolution | null {
    const { graph, name, site } = this;
    const receiver = site.receiverName;
    if (site.calleeRaw.startsWith('new ')) {
      const cls = this.classFor(name, this.here);
      return cls?.parts[0] ? { targetId: cls.parts[0].id, how: cls.how } : null;
    }
    const type = this.declaredType();
    if (site.form === 'direct' || receiver === 'this') {
      if (site.local) return null;
      const own = site.form === 'direct' ? this.localFunction() : null;
      if (own) return own;
      // Members of the classes around the call, innermost first, then a `using static`.
      const classes = this.enclosingClasses();
      for (const cls of site.form === 'direct' ? classes : classes.slice(0, 1)) {
        const found = this.memberOf(cls);
        if (found) return { targetId: found, how: 'this' };
      }
      if (site.form !== 'direct') return this.guess();
      for (const using of graph.usingsOf(this.here)) {
        const cls = using.static ? this.classFor(using.name, this.here) : undefined;
        const found = cls && this.memberOf(cls);
        if (found) return { targetId: found, how: 'import' };
      }
      return null;
    }
    if (receiver === 'base') {
      const own = this.enclosingClasses()[0];
      const base = own && this.baseOf(own);
      const found = base && this.memberOf(base);
      return found ? { targetId: found, how: 'super' } : this.guess();
    }
    if (type) {
      // A type of the repository has the method or a base outside it does.
      const cls = this.classFor(type, this.here);
      const found = cls && this.memberOf(cls);
      return found ? { targetId: found, how: 'receiver-type' } : null;
    }
    if (receiver && /^[A-Z]\w*$/.test(receiver)) {
      // `Type.M()`: a static member, unless the name is a member the class inherits.
      const inherited = this.enclosingClasses().some((cls) => this.mayHold(cls, receiver));
      const cls = inherited ? undefined : this.classFor(receiver, this.here);
      const found = cls && this.memberOf(cls);
      if (found) return { targetId: found, how: cls.how };
    }
    return this.guess();
  }
}
