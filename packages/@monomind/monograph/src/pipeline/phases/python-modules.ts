// ── Python modules ───────────────────────────────────────────────────────────
// The file an import names, and the one declaring what it takes from it: sibling
// and relative modules, packages under a source root such as `src/`, aliases,
// submodules, and names a package's `__init__.py` imports and passes on.

import type { Definition } from './export-resolution.js';
import type { BoundImport, FileImports } from './module-resolution.js';
import { type PyImport, type PySource, readPythonSource } from './python-source.js';

export interface PyModule {
  /** The module's file; absent for a directory with no `__init__.py`. */
  file?: string;
  /** The directory its submodules are in. */
  dir: string;
}

const join = (dir: string, name: string): string => (dir && name ? `${dir}/${name}` : dir || name);
const parent = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));

/** Leading path segments two paths share. */
function shared(a: string, b: string): number {
  const [x, y] = [a.split('/'), b.split('/')];
  let n = 0;
  while (n < x.length && x[n] === y[n]) n++;
  return n;
}

export class PythonModules {
  private readonly dirs = new Set<string>();
  /** Directories packages are installed from: above a top-level package, or `src`. */
  private readonly roots = new Set<string>();
  private readonly sources = new Map<string, PySource | null>();

  constructor(
    private readonly files: ReadonlySet<string>,
    private readonly read: (file: string) => string | undefined,
  ) {
    for (const file of files) {
      if (!file.endsWith('.py')) continue;
      for (let dir = parent(file); dir && !this.dirs.has(dir); dir = parent(dir))
        this.dirs.add(dir);
      const segments = file.split('/');
      const src = segments.indexOf('src');
      if (src >= 0 && src < segments.length - 1) {
        this.roots.add(segments.slice(0, src + 1).join('/'));
      }
      const dir = parent(file);
      if (file.endsWith('__init__.py') && !this.isPackage(parent(dir))) this.roots.add(parent(dir));
    }
  }

  private isPackage(dir: string): boolean {
    return this.files.has(join(dir, '__init__.py'));
  }

  /** The module at `path` (no extension): a package, a file, or a bare directory. */
  private at(path: string): PyModule | null {
    const init = join(path, '__init__.py');
    if (this.files.has(init)) return { file: init, dir: path };
    if (path && this.files.has(`${path}.py`)) return { file: `${path}.py`, dir: path };
    return this.dirs.has(path) ? { dir: path } : null;
  }

  /** The module `spec`, written in `importer`, names; null for one outside the repository. */
  resolve(importer: string, spec: string): PyModule | null {
    const dots = spec.length - spec.replace(/^\.+/, '').length;
    const rest = spec.slice(dots).split('.').filter(Boolean).join('/');
    const own = parent(importer);
    if (dots > 0) {
      let base = own;
      for (let up = 1; up < dots; up++) base = parent(base);
      return this.at(join(base, rest));
    }
    if (!rest) return null;
    // Beside the importer, then from a directory above it that is not a package.
    let directory: PyModule | null = null;
    for (let dir = own; ; dir = parent(dir)) {
      if (dir === own || !this.isPackage(dir)) {
        const found = this.at(join(dir, rest));
        if (found?.file) return found;
        directory ??= found;
      }
      if (!dir) break;
    }
    return this.installed(importer, rest) ?? directory;
  }

  /** The module under the source root nearest the importer; a tie names none. */
  private installed(importer: string, rest: string): PyModule | null {
    let best: PyModule[] = [];
    let nearest = -1;
    for (const root of this.roots) {
      const found = this.at(join(root, rest));
      if (!found?.file) continue;
      const near = shared(root, importer);
      if (near > nearest) best = [];
      if (near >= nearest) {
        best.push(found);
        nearest = near;
      }
    }
    return best.length === 1 ? best[0]! : null;
  }

  private source(file: string): PySource | null {
    let source = this.sources.get(file);
    if (source === undefined) {
      const text = this.read(file);
      source = text === undefined ? null : readPythonSource(text);
      this.sources.set(file, source);
    }
    return source;
  }

  /** Where `name`, as an attribute of the module in `file`, is declared. */
  definition(file: string, name: string, seen = new Set<string>()): Definition | null {
    const key = `${file}\0${name}`;
    const source = this.source(file);
    if (!source || seen.has(key)) return null;
    seen.add(key);
    if (source.defines.has(name)) return { file, name };
    // The last import of the name at module level is the one that holds.
    const bound = source.imports.filter((i) => i.local === name && !i.range).pop();
    if (bound) {
      const module = this.resolve(file, bound.module);
      if (module) {
        if (bound.name !== undefined) return this.member(module, bound.name, seen);
        return module.file ? { file: module.file } : null;
      }
    }
    for (const star of [...source.stars].reverse()) {
      const module = this.resolve(file, star);
      const found = module?.file ? this.definition(module.file, name, seen) : null;
      if (found) return found;
    }
    return file.endsWith('__init__.py') ? this.submodule(parent(file), name) : null;
  }

  private submodule(dir: string, name: string): Definition | null {
    const file = this.at(join(dir, name))?.file;
    return file ? { file } : null;
  }

  /** `from module import name`: a declaration of the module, else its submodule. */
  private member(module: PyModule, name: string, seen = new Set<string>()): Definition | null {
    const declared = module.file ? this.definition(module.file, name, seen) : null;
    return declared ?? this.submodule(module.dir, name);
  }

  /** The public names `import *` takes from the module in `file`. */
  private starred(file: string, seen = new Set<string>()): Set<string> {
    const source = this.source(file);
    if (!source || seen.has(file)) return new Set();
    seen.add(file);
    const names = [
      ...source.defines,
      ...source.imports.filter((i) => !i.range).map((i) => i.local),
    ];
    for (const star of source.stars) {
      const target = this.resolve(file, star)?.file;
      if (target) names.push(...this.starred(target, seen));
    }
    return new Set(names.filter((name) => !name.startsWith('_') && !name.includes('.')));
  }

  /** What each name `file` imports is bound to, and the files it imports. */
  imports(file: string): FileImports {
    const imports: FileImports = { bindings: new Map(), modules: new Map() };
    const source = this.source(file);
    if (!source) return imports;
    const bind = (local: string, binding: BoundImport): void => {
      const list = imports.bindings.get(local);
      if (list) list.push(binding);
      else imports.bindings.set(local, [binding]);
    };
    const load = (target: string | undefined): void => {
      if (target && target !== file) imports.modules.set(target, 'static');
    };
    for (const statement of source.imports) {
      for (const [local, binding] of this.bound(file, statement)) {
        bind(local, binding);
        load(binding.module);
        load(binding.file);
      }
    }
    // `import *` binds what the module declares, under any name not bound here.
    for (const star of source.stars) {
      const target = this.resolve(file, star)?.file;
      if (!target) continue;
      load(target);
      for (const name of this.starred(target)) {
        if (imports.bindings.has(name) || source.defines.has(name)) continue;
        const found = this.definition(target, name);
        if (found) bind(name, { imported: name, module: target, ...found });
      }
    }
    // A parameter or a local of the same name hides an import inside its function.
    for (const { range, names } of source.functions) {
      for (const name of names) {
        if (imports.bindings.has(name)) bind(name, { imported: name, range, local: true });
      }
    }
    return imports;
  }

  private bound(file: string, { local, module, name, range }: PyImport): [string, BoundImport][] {
    if (name !== undefined) {
      const from = this.resolve(file, module);
      if (!from) return [];
      const found = this.member(from, name);
      const target = from.file ?? found?.file;
      return target ? [[local, { imported: name, module: target, ...found, range }]] : [];
    }
    // `import a.b` binds `a.b`, and each package above it, to its module.
    const plain = local === module;
    const parts = module.split('.');
    const spelled = plain ? parts.map((_, i) => parts.slice(0, i + 1).join('.')) : [local];
    return spelled.flatMap((as): [string, BoundImport][] => {
      const target = this.resolve(file, plain ? as : module)?.file;
      return target ? [[as, { imported: '*', module: target, file: target, range }]] : [];
    });
  }
}
