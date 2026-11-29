import type { CallSite } from './call-site-extractors.js';
import type { ExportResolver } from './export-resolution.js';
import type { BoundImport, FileImports } from './module-resolution.js';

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

export interface Resolution {
  targetId: string;
  /** The import the call went through. */
  through?: BoundImport;
}

const holds = (binding: BoundImport, offset: number): boolean =>
  !binding.range || (offset >= binding.range[0] && offset < binding.range[1]);

const width = (binding: BoundImport): number =>
  binding.range ? binding.range[1] - binding.range[0] : Number.MAX_SAFE_INTEGER;

/** The innermost binding of `local` that holds at `offset`. */
function bindingAt(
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

/** Files the caller imports something from, as seen at `offset`. */
function visibleFiles(imports: FileImports, offset: number): string[] {
  const files = new Set<string>();
  for (const list of imports.bindings.values()) {
    for (const binding of list) {
      if (!holds(binding, offset)) continue;
      if (binding.module) files.add(binding.module);
      if (binding.file) files.add(binding.file);
    }
  }
  return [...files];
}

export function resolveTarget(
  site: CallSite,
  caller: Caller,
  fnIndex: Map<string, Map<string, string[]>>,
  exportOf: ExportResolver,
  ctorMap: Map<string, string> | undefined,
): Resolution | null {
  const { methodName, receiverName } = site;
  if (!methodName) return null;
  const { filePath, imports, lexical } = caller;
  const offset = site.offset ?? 0;

  const at = (files: string[], name: string, through?: BoundImport): Resolution | null => {
    for (const file of files) {
      const ids = fnIndex.get(file)?.get(name);
      const targetId = ids ? pickBestId(ids, site) : null;
      if (targetId) return { targetId, through };
    }
    return null;
  };
  /** A member of a module object: one of its exports. */
  const member = (module: BoundImport, name: string): Resolution | null => {
    const definition = module.file ? exportOf(module.file, name) : null;
    return definition?.name ? at([definition.file], definition.name, module) : null;
  };

  if (site.form === 'direct') {
    const bound = bindingAt(imports, methodName, offset);
    if (!bound) {
      const own = [filePath];
      return at(lexical ? own : [...own, ...visibleFiles(imports, offset)], methodName);
    }
    if (!bound.module) return null; // an outside module's name
    if (bound.file && !bound.name) return member(bound, 'default') ?? member(bound, methodName);
    const found = bound.file ? at([bound.file], bound.name!, bound) : null;
    return found ?? at([filePath], methodName);
  }

  if (site.form !== 'method') return null;

  if (!receiverName) {
    // `(await import('./x.js')).f()` binds `f` to no name, over just that expression.
    const inline = bindingAt(imports, '', offset, (b) => b.imported === methodName);
    return inline?.name ? at([inline.file!], inline.name, inline) : null;
  }

  const receiver = bindingAt(imports, receiverName, offset);
  if (receiver) {
    if (!receiver.module) return null;
    if (receiver.file && !receiver.name) return member(receiver, methodName);
    // A class or object: its member is declared beside it (or in the module named).
    return at([receiver.file ?? receiver.module], methodName, receiver);
  }

  const className = ctorMap?.get(receiverName);
  const constructed = className ? bindingAt(imports, className, offset) : undefined;
  if (constructed?.file) return at([constructed.file, filePath], methodName, constructed);

  const same = at([filePath], methodName);
  if (same) return same;
  const matches = visibleFiles(imports, offset).filter((f) => fnIndex.get(f)?.has(methodName));
  return matches.length === 1 ? at(matches, methodName) : null;
}
