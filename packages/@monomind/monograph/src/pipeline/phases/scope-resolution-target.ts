import type { ModuleRecord } from '../../parsers/module-record.js';
import type { CallSite } from './call-site-extractors.js';
import type { ExportResolver } from './export-resolution.js';
import type { BoundImport, FileImports } from './module-resolution.js';
import { bindingAt, type Owner, type ReceiverTypes, UNKNOWN } from './receiver-types.js';
import type { EnclosingSymbol } from './scope-resolution-function-index.js';
import { resolveInLanguage } from './scope-resolution-languages.js';

// ── Target resolution ────────────────────────────────────────────────────────

export function pickBestId(ids: string[], site: CallSite): string | null {
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) return null;
  const suffix = site.form === 'method' ? '_method' : '_function';
  const match = ids.find((id) => id.endsWith(suffix));
  if (!match && site.calleeRaw.startsWith('new ')) {
    const classMatch = ids.find((id) => id.endsWith('_class'));
    if (classMatch) return classMatch;
  }
  return match ?? ids[0];
}

/** The file a call is in. */
export interface Caller {
  filePath: string;
  imports: FileImports;
  /** JavaScript and TypeScript: a bare name means only what the file declares or imports. */
  lexical: boolean;
}

/** What the graph holds, for finding a call's target in it. */
export interface SymbolIndex {
  fnIndex: Map<string, Map<string, string[]>>;
  /** Class or interface node id → method name → method node id. */
  members: Map<string, Map<string, string>>;
  /** File → interface name → interface node ids. */
  interfaces: Map<string, Map<string, string[]>>;
  /** The callables of each file with their lines, for the methods of object literals. */
  callables: Map<string, EnclosingSymbol[]>;
  exportOf: ExportResolver;
  types: ReceiverTypes;
  /** The record of each file: Go and Rust methods' types, Java and Python classes' bases. */
  records: Map<string, ModuleRecord>;
  /** What each file imports. */
  importsOf: (file: string) => FileImports;
}

/** How a call was resolved: what its edge records, and how far to trust it. */
export type How =
  | 'same-file'
  /** Go, Java and C#: another file of the caller's package directory or namespace. */
  | 'same-package'
  | 'import'
  | 'this'
  | 'super'
  | 'receiver-type'
  | 'union'
  | 'name-only';

export interface Resolution {
  targetId: string;
  how: How;
  /** The import the call went through. */
  through?: BoundImport;
  /** With `union`: the type of the receiver, as written. */
  union?: string;
  /** Further targets of the same call: other members of a union, or a guess. */
  also?: Resolution[];
}

/** How many interfaces up a method is looked for. */
const MAX_BASES = 10;

/** Files the caller imports something from, as seen at `offset`. */
function visibleFiles(imports: FileImports, offset: number): string[] {
  const files = new Set<string>();
  for (const list of imports.bindings.values()) {
    for (const binding of list) {
      if (binding.range && (offset < binding.range[0] || offset >= binding.range[1])) continue;
      if (binding.module) files.add(binding.module);
      if (binding.file) files.add(binding.file);
    }
  }
  return [...files];
}

/** Nothing to look the method up in: no type shown, or only an interface. */
const vague = (owner: Owner): boolean => owner.kind === 'unknown' || owner.kind === 'shape';

export function resolveTarget(
  site: CallSite,
  caller: Caller,
  index: SymbolIndex,
): Resolution | null {
  const { methodName, receiverName, type } = site;
  if (!methodName) return null;
  const native = resolveInLanguage(site, caller, index);
  if (native !== undefined) return native;
  const { filePath, imports, lexical } = caller;
  const { fnIndex, types } = index;
  const offset = site.offset ?? 0;
  /** A bare call never means a method in JavaScript or Python. */
  const scoped = lexical || filePath.endsWith('.py');
  const bare = scoped && site.form === 'direct' && !site.calleeRaw.startsWith('new ');

  const at = (
    files: string[],
    name: string,
    how: How,
    through?: BoundImport,
    noMethods = bare,
  ): Resolution | null => {
    for (const file of files) {
      let ids = fnIndex.get(file)?.get(name);
      if (noMethods) ids = ids?.filter((id) => !id.endsWith('_method'));
      const targetId = ids ? pickBestId(ids, site) : null;
      if (targetId) return { targetId, how, through };
    }
    return null;
  };
  /** A member of a module object: one of its exports, never a method. */
  const exported = (file: string, name: string, how: How, through?: BoundImport) => {
    const definition = index.exportOf(file, name);
    return definition?.name ? at([definition.file], definition.name, how, through, true) : null;
  };

  if (site.form === 'direct') {
    const bound = bindingAt(imports, methodName, offset);
    // A parameter or variable is called, unless an `import()` bound it.
    if (bound?.local || (site.local && !bound?.range)) return null;
    if (!bound) {
      const here = at([filePath], methodName, 'same-file');
      return here || lexical ? here : at(visibleFiles(imports, offset), methodName, 'name-only');
    }
    if (!bound.module) return null; // an outside module's name
    if (bound.file && !bound.name) {
      return (
        exported(bound.file, 'default', 'import', bound) ??
        exported(bound.file, methodName, 'import', bound)
      );
    }
    const found = bound.file ? at([bound.file], bound.name!, 'import', bound) : null;
    return found ?? at([filePath], methodName, 'same-file');
  }

  if (site.form !== 'method') return null;

  /** The only evidence is the name: the same file, else the one imported file that has it. */
  const guess = (): Resolution | null => {
    if (receiverName === undefined) return null;
    const here = at([filePath], methodName, 'name-only');
    if (here) return here;
    const having = visibleFiles(imports, offset).filter((f) => fnIndex.get(f)?.has(methodName));
    return having.length === 1 ? at(having, methodName, 'name-only') : null;
  };
  /** The method an interface, or one it extends, declares. */
  const declaredBy = (owner: Owner): string | undefined => {
    let next = owner;
    for (let level = 0; level < MAX_BASES && next.kind === 'shape' && next.name; level++) {
      for (const id of index.interfaces.get(next.file)?.get(next.name) ?? []) {
        const method = index.members.get(id)?.get(methodName);
        if (method) return method;
      }
      const base: string | undefined = next.members.extends;
      next = base ? types.resolve({ name: base }, next.file) : UNKNOWN;
    }
    return undefined;
  };
  /** Every member of a union that has the method: the call may reach any. */
  const anyOf = (
    owner: Extract<Owner, { kind: 'union' }>,
    through?: BoundImport,
  ): Resolution | null => {
    const ids = owner.members.flatMap((member) => {
      const found = memberOf(member, 'receiver-type', through);
      return found ? [found, ...(found.also ?? [])].map((r) => r.targetId) : [];
    });
    const [first, ...rest] = [...new Set(ids)].map(
      (targetId): Resolution => ({ targetId, how: 'union', union: owner.name, through }),
    );
    return first ? { ...first, also: rest } : null;
  };
  /** The method of what the receiver is; null when it has none. */
  const memberOf = (owner: Owner, how: How, through?: BoundImport): Resolution | null => {
    if (owner.kind === 'module') return exported(owner.file, methodName, 'import', through);
    if (owner.kind === 'union') return anyOf(owner, through);
    let targetId = owner.kind === 'shape' ? declaredBy(owner) : undefined;
    if (owner.kind === 'class') {
      for (const { file, name } of types.chain(owner.file, owner.name)) {
        const id = fnIndex
          .get(file)
          ?.get(name)
          ?.find((i) => i.endsWith('_class'));
        targetId = id ? index.members.get(id)?.get(methodName) : undefined;
        if (targetId) break;
      }
    } else if (owner.kind === 'object') {
      const [first, last] = owner.lines;
      const named = fnIndex.get(owner.file)?.get(methodName) ?? [];
      targetId = index.callables
        .get(owner.file)
        ?.find((s) => named.includes(s.id) && s.startLine >= first && s.endLine <= last)?.id;
    }
    return targetId ? { targetId, how, through } : null;
  };

  const self = receiverName === 'this' || receiverName === 'super';

  /** Python's `pkg.mod` where only `pkg` is bound: the module the rest of it names. */
  const submodule = (dotted: string): BoundImport | undefined => {
    const [head, ...rest] = dotted.split('.');
    const from = bindingAt(imports, head!, offset);
    if (!from?.file || from.name || rest.length === 0) return undefined;
    let file = from.file;
    for (const part of rest) {
      const found = index.exportOf(file, part);
      if (!found || found.name) return undefined;
      file = found.file;
    }
    return { ...from, file, module: file };
  };

  if (!lexical) {
    if (self || receiverName === 'self') return at([filePath], methodName, 'this') ?? guess();
    const bound = receiverName
      ? (bindingAt(imports, receiverName, offset) ??
        (filePath.endsWith('.py') ? submodule(receiverName) : undefined))
      : undefined;
    // A parameter or local of an import's name is some other object.
    if (!bound || bound.local) return guess();
    if (!bound.module) return null;
    if (bound.file && !bound.name) return exported(bound.file, methodName, 'import', bound);
    return at([bound.file ?? bound.module], methodName, 'import', bound);
  }

  if (receiverName === '') {
    // `(await import('./x.js')).f()` binds `f` to no name, over just that expression.
    const inline = bindingAt(imports, '', offset, (b) => b.imported === methodName);
    return inline?.name ? at([inline.file!], inline.name, 'import', inline) : null;
  }

  const bound = receiverName && !self ? bindingAt(imports, receiverName, offset) : undefined;
  // The receiver is the import itself unless a local declaration hides it.
  const itself = type && ('module' in type || ('name' in type && type.name === receiverName));
  if (bound && (bound.range || itself)) {
    if (!bound.module) return null;
    if (bound.file && !bound.name) return exported(bound.file, methodName, 'import', bound);
    const owner = types.resolve({ name: receiverName! }, filePath, offset);
    const typed = vague(owner) ? null : memberOf(owner, 'import', bound);
    if (typed || (!vague(owner) && owner.kind !== 'union')) return typed;
    // An object whose type is not shown: its member is declared beside it.
    const beside = at([bound.file ?? bound.module], methodName, 'import', bound);
    return beside ?? memberOf(owner, 'receiver-type', bound);
  }

  const owner = type ? types.resolve(type, filePath, offset) : UNKNOWN;
  if (owner.kind === 'unknown') return guess();
  const how: How = receiverName === 'super' ? 'super' : self ? 'this' : 'receiver-type';
  const found = memberOf(owner, how);
  if (owner.kind === 'union') return found ?? guess();
  if (owner.kind !== 'shape') return found;
  // A call through an interface names its member; a guess at the code behind it stays beside.
  const guessed = guess();
  if (!found || !guessed) return found ?? guessed;
  return guessed.targetId === found.targetId ? found : { ...found, also: [guessed] };
}
