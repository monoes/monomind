// ── What a receiver is (#874) ────────────────────────────────────────────────
// Follows the type a call site records for its receiver, across files, to the
// class, module or object literal whose member is called.

import type { Declarations } from '../../parsers/call-record.js';
import type { Members, TypeRef } from '../../parsers/type-record.js';
import type { ExportResolver } from './export-resolution.js';
import type { BoundImport, FileImports } from './module-resolution.js';

export type Owner =
  | { kind: 'class'; file: string; name: string }
  | { kind: 'module'; file: string }
  | { kind: 'object'; file: string; lines: [number, number] }
  /** An interface or object type: typed members, but any implementation behind it. */
  | { kind: 'shape'; file: string; members: Members; name?: string }
  /** One of several types; `name` is the alias, else the union as written. */
  | { kind: 'union'; name: string; members: Owner[] }
  /** A builtin or a module outside the repository: no symbol of the graph. */
  | { kind: 'outside'; element?: { type: TypeRef; file: string } }
  /** The sources do not say. */
  | { kind: 'unknown' };

export const UNKNOWN: Owner = { kind: 'unknown' };
const OUTSIDE: Owner = { kind: 'outside' };

/** The collection methods that hand out one element. */
const TAKES_ELEMENT = new Set(['get', 'find', 'findLast', 'at', 'pop', 'shift']);

/** How far a type is followed: aliases of aliases, base classes. */
const MAX_DEPTH = 10;

const holds = (binding: BoundImport, offset: number): boolean =>
  !binding.range || (offset >= binding.range[0] && offset < binding.range[1]);

const width = (binding: BoundImport): number =>
  binding.range ? binding.range[1] - binding.range[0] : Number.MAX_SAFE_INTEGER;

/** The innermost binding of `local` that holds at `offset`; `-1` is the module's top level. */
export function bindingAt(
  imports: FileImports,
  local: string,
  offset: number,
  accept: (binding: BoundImport) => boolean = () => true,
): BoundImport | undefined {
  let best: BoundImport | undefined;
  for (const binding of imports.bindings.get(local) ?? []) {
    if (!holds(binding, offset) || !accept(binding)) continue;
    if (!best || width(binding) < width(best)) best = binding;
  }
  return best;
}

/** `record[name]`, never a property every object has (`constructor`). */
const own = <T>(record: Record<string, T>, name: string): T | undefined =>
  Object.hasOwn(record, name) ? record[name] : undefined;

export interface ClassAt {
  file: string;
  name: string;
  record: Members;
}

export class ReceiverTypes {
  private depth = 0;

  constructor(
    private readonly declarations: (file: string) => Declarations | undefined,
    private readonly imports: (file: string) => FileImports,
    private readonly exportOf: ExportResolver,
    private readonly fileOf: (importer: string, specifier: string) => string | null,
  ) {}

  /** What `type`, written in `file` and used at `offset`, stands for. */
  resolve(type: TypeRef | undefined, file: string, offset = -1): Owner {
    if (!type || this.depth >= MAX_DEPTH) return UNKNOWN;
    this.depth++;
    try {
      if ('promise' in type) return OUTSIDE;
      if ('builtin' in type) {
        return type.element ? { kind: 'outside', element: { type: type.element, file } } : OUTSIDE;
      }
      if ('object' in type) return { kind: 'object', file, lines: type.object };
      if ('shape' in type) return { kind: 'shape', file, members: type.shape };
      if ('union' in type) {
        const names = type.union.map((t) => ('name' in t ? t.name : '?')).join(' | ');
        return this.union(type.union, file, `(${names})`, offset);
      }
      if ('module' in type) {
        const module = this.fileOf(file, type.module);
        return module ? { kind: 'module', file: module } : OUTSIDE;
      }
      if ('field' in type) return this.member(this.resolve(type.on, file, offset), type.field);
      if ('call' in type) return this.returned(type, file, offset);
      if (!type.name) return UNKNOWN;
      const [first, ...rest] = type.name.split('.');
      return rest.reduce(
        (owner, part) => this.member(owner, part),
        this.named(first!, file, offset),
      );
    } finally {
      this.depth--;
    }
  }

  private union(types: TypeRef[], file: string, name: string, offset = -1): Owner {
    const members = types.map((type) => this.resolve(type, file, offset));
    return members.length === 1 ? members[0]! : { kind: 'union', name, members };
  }

  /** The class and the classes it extends, as far as the repository declares them. */
  chain(file: string, name: string): ClassAt[] {
    const chain: ClassAt[] = [];
    let next: Owner = { kind: 'class', file, name };
    while (next.kind === 'class' && chain.length < MAX_DEPTH) {
      const record = this.declarations(next.file)?.classes;
      const found: Members | undefined = record && own(record, next.name);
      if (!found) break;
      chain.push({ file: next.file, name: next.name, record: found });
      next = found.extends ? this.resolve({ name: found.extends }, next.file) : UNKNOWN;
    }
    return chain;
  }

  private named(name: string, file: string, offset: number): Owner {
    const binding = bindingAt(this.imports(file), name, offset);
    if (!binding) return this.declared(file, name) ?? OUTSIDE;
    if (!binding.module) return OUTSIDE;
    if (!binding.file) return UNKNOWN;
    if (!binding.name) return { kind: 'module', file: binding.file };
    return this.declared(binding.file, binding.name) ?? UNKNOWN;
  }

  /** The top-level declaration `name` of `file`, if it has one. */
  private declared(file: string, name: string): Owner | undefined {
    const found = this.declarations(file);
    if (!found) return UNKNOWN;
    if (own(found.classes, name)) return { kind: 'class', file, name };
    const members = own(found.shapes, name);
    if (members?.union) return this.union(members.union, file, name);
    if (members) return { kind: 'shape', file, members, name };
    const value = own(found.values, name);
    if (value !== undefined) return value ? this.resolve(value, file) : UNKNOWN;
    return own(found.functions, name) === undefined ? undefined : OUTSIDE;
  }

  private member(owner: Owner, name: string): Owner {
    if (owner.kind === 'outside') return OUTSIDE;
    if (owner.kind === 'module') {
      const definition = this.exportOf(owner.file, name);
      if (!definition) return UNKNOWN;
      if (!definition.name) return { kind: 'module', file: definition.file };
      return this.declared(definition.file, definition.name) ?? UNKNOWN;
    }
    for (const { file, record } of this.records(owner)) {
      const type = own(record.fields, name);
      if (type !== undefined) return type ? this.resolve(type, file) : UNKNOWN;
    }
    return UNKNOWN;
  }

  /** The member lists to search on a class or shape, nearest first. */
  private records(owner: Owner): { file: string; record: Members }[] {
    const found: { file: string; record: Members }[] = [];
    let next = owner;
    while (next.kind === 'shape' && found.length < MAX_DEPTH) {
      found.push({ file: next.file, record: next.members });
      const base: string | undefined = next.members.extends;
      next = base ? this.resolve({ name: base }, next.file) : UNKNOWN;
    }
    return next.kind === 'class' ? [...found, ...this.chain(next.file, next.name)] : found;
  }

  /** What calling a function, or a method of `on`, returns. */
  private returned(type: Extract<TypeRef, { call: string }>, file: string, offset: number): Owner {
    const { call, on, awaited } = type;
    const of = (returns: TypeRef | null | undefined, at: string): Owner => {
      if (!returns) return UNKNOWN;
      if (!('promise' in returns)) return this.resolve(returns, at);
      return awaited ? this.resolve(returns.promise, at) : OUTSIDE;
    };
    const fromModule = (module: string, name: string): Owner => {
      const found = this.declarations(module)?.functions;
      return of(found && own(found, name), module);
    };
    if (!on) {
      const binding = bindingAt(this.imports(file), call, offset);
      if (!binding) return fromModule(file, call);
      if (!binding.module) return OUTSIDE;
      return binding.file && binding.name ? fromModule(binding.file, binding.name) : UNKNOWN;
    }
    const owner = this.resolve(on, file, offset);
    if (owner.kind === 'outside') {
      // What other outside code hands back is anyone's guess.
      const { element } = owner;
      if (!element || !TAKES_ELEMENT.has(call)) return UNKNOWN;
      return this.resolve(element.type, element.file);
    }
    if (owner.kind === 'module') {
      const definition = this.exportOf(owner.file, call);
      return definition?.name ? fromModule(definition.file, definition.name) : UNKNOWN;
    }
    for (const at of this.records(owner)) {
      const returns = own(at.record.returns, call);
      if (returns !== undefined) return of(returns, at.file);
    }
    return UNKNOWN;
  }
}
