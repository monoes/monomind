// ── Imports of Go, Java and Rust ─────────────────────────────────────────────
// Read as text. Each binds a local name to the file declaring what it names:
// for Go, a file of the imported package's directory (#916).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What a local name of an import is bound to. */
export interface PackageImport {
  /** Absent for a name from outside the repository. */
  file?: string;
  /** The name declared in `file`. */
  name: string;
}

const GO_SINGLE_RE = /\bimport\s+(?:([\w.]+)\s+)?"([^"]+)"/g;
const GO_GROUP_START_RE = /\bimport\s*\(/g;
const GO_SPEC_RE = /(?:^|\n)[^\S\n]*(?:([\w.]+)\s+)?"([^"]+)"/g;
const GO_PACKAGE_RE = /^[^\S\r\n\u2028\u2029]*package\s+(\w+)/m;
const JAVA_IMPORT_RE = /\bimport\s+(static\s+)?([\w.]+(?:\.\*)?)\s*;/g;
const RUST_USE_RE =
  /\buse\s+((?:crate|super|self)(?:::\w+)*)(?:::\{([^{}]*)\}|\s+as\s+(\w+))?\s*;/g;

/** `use head::…;` of anything but this module tree, and the names its list ends in. */
const RUST_FOREIGN_HEAD_RE = /\buse\s+(?!(?:crate|super|self)\b)(?:::)?(\w+)::/g;
const RUST_LEAF_RE = /\b(\w+)(?:\s+as\s+(\w+))?\s*(?=[,}]|$)/g;

function extractGoGroups(source: string): string[] {
  const groups: string[] = [];
  const re = new RegExp(GO_GROUP_START_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const start = m.index + m[0].length;
    const end = source.indexOf(')', start);
    if (end === -1) break;
    groups.push(source.slice(start, end));
    re.lastIndex = end + 1;
  }
  return groups;
}

function extractRustForeignUses(source: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const re = new RegExp(RUST_FOREIGN_HEAD_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const start = m.index + m[0].length;
    const end = source.indexOf(';', start);
    if (end === -1) break;
    out.push([m[1]!, source.slice(start, end)]);
    re.lastIndex = end + 1;
  }
  return out;
}

const parent = (path: string): string => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const under = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

const goDirs = new WeakMap<Set<string>, Map<string, string[]>>();

/** The Go source files of a package directory, its tests left out, sorted. */
function goPackageFiles(dir: string, knownFiles: Set<string>): string[] {
  let dirs = goDirs.get(knownFiles);
  if (!dirs) {
    dirs = new Map();
    for (const f of [...knownFiles].sort()) {
      if (!f.endsWith('.go') || f.endsWith('_test.go')) continue;
      const files = dirs.get(parent(f));
      if (files) files.push(f);
      else dirs.set(parent(f), [f]);
    }
    goDirs.set(knownFiles, dirs);
  }
  return dirs.get(dir) ?? [];
}

/** `go.mod` module paths by the directory they are declared in. */
const goModules = new WeakMap<Set<string>, Map<string, string | null>>();

function goModuleAt(repoPath: string, dir: string, knownFiles: Set<string>): string | null {
  let found = goModules.get(knownFiles);
  if (!found) goModules.set(knownFiles, (found = new Map()));
  let module = found.get(dir);
  if (module === undefined) {
    const path = join(repoPath, dir, 'go.mod');
    const text = existsSync(path) ? readFileSync(path, 'utf-8') : '';
    module = /^[^\S\r\n\u2028\u2029]*module\s+(\S+)/m.exec(text)?.[1] ?? null;
    found.set(dir, module);
  }
  return module;
}

/** The directory an import path names: under the module that declares its prefix. */
function goPackageDir(
  repoPath: string,
  importer: string,
  goPath: string,
  knownFiles: Set<string>,
): string | null {
  for (let dir = parent(importer); ; dir = parent(dir)) {
    const module = goModuleAt(repoPath, dir, knownFiles);
    if (module && (goPath === module || goPath.startsWith(`${module}/`))) {
      return under(dir, goPath.slice(module.length + 1));
    }
    if (!dir) break;
  }
  // An import path that is itself a directory of the repository.
  return goPackageFiles(goPath, knownFiles).length > 0 ? goPath : null;
}

function goImports(
  repoPath: string,
  filePath: string,
  source: string,
  knownFiles: Set<string>,
  read: (file: string) => string | undefined,
): Map<string, PackageImport> {
  const specs: [string | undefined, string][] = [];
  for (const m of source.matchAll(GO_SINGLE_RE)) specs.push([m[1], m[2]!]);
  for (const group of extractGoGroups(source)) {
    for (const m of group.matchAll(GO_SPEC_RE)) specs.push([m[1], m[2]!]);
  }
  const map = new Map<string, PackageImport>();
  for (const [alias, goPath] of specs) {
    if (alias === '_' || alias === '.') continue;
    const dir = goPackageDir(repoPath, filePath, goPath, knownFiles);
    const file = dir === null ? undefined : goPackageFiles(dir, knownFiles)[0];
    if (!file) continue;
    const declared = GO_PACKAGE_RE.exec(read(file) ?? '')?.[1];
    const name = alias ?? declared ?? goPath.split('/').pop()!;
    map.set(name, { file, name });
  }
  return map;
}

const javaNames = new WeakMap<Set<string>, Map<string, string[]>>();

/** The file declaring a class by its qualified name, under whatever source root holds it. */
function resolveJavaClass(qualified: string, knownFiles: Set<string>): string | null {
  const path = `${qualified.replace(/\./g, '/')}.java`;
  if (knownFiles.has(path)) return path;
  let byName = javaNames.get(knownFiles);
  if (!byName) {
    byName = new Map();
    for (const f of [...knownFiles].sort()) {
      if (!f.endsWith('.java')) continue;
      const name = f.slice(f.lastIndexOf('/') + 1);
      const files = byName.get(name);
      if (files) files.push(f);
      else byName.set(name, [f]);
    }
    javaNames.set(knownFiles, byName);
  }
  // `src/main/java/a/B.java`, `module/src/a/B.java`: one file whose path ends in the package's.
  const found = (byName.get(path.slice(path.lastIndexOf('/') + 1)) ?? []).filter((f) =>
    f.endsWith(`/${path}`),
  );
  return found.length === 1 ? found[0]! : null;
}

function javaImports(source: string, knownFiles: Set<string>): Map<string, PackageImport> {
  const map = new Map<string, PackageImport>();
  for (const [, isStatic, qualified] of source.matchAll(JAVA_IMPORT_RE)) {
    const parts = qualified!.split('.');
    const last = parts.pop()!;
    if (last === '*') continue;
    // `import static a.B.m;` takes a member of the class `a.B`.
    const file = resolveJavaClass(isStatic ? parts.join('.') : qualified!, knownFiles);
    // An explicit import is that name, in the repository or not.
    map.set(last, { file: file ?? undefined, name: last });
  }
  return map;
}

/**
 * The module a Rust file is: `src/a/b.rs` and `src/a/b/mod.rs` are `src/a/b`;
 * a crate root (`main.rs`, `lib.rs`) is its directory.
 */
function rustModule(file: string): string {
  const path = file.replace(/\.rs$/, '');
  if (path.endsWith('/mod') || /(^|\/)(main|lib)$/.test(path)) return parent(path);
  return path;
}

/** The crate root above a file: the nearest `src` directory. */
function rustCrate(file: string): string {
  const parts = file.split('/');
  const src = parts.lastIndexOf('src', parts.length - 2);
  return src >= 0 ? parts.slice(0, src + 1).join('/') : 'src';
}

/** The file a `crate::`, `super::` or `self::` path, or a submodule of the importer, names. */
export function resolveRustUse(
  usePath: string,
  importerPath: string,
  knownFiles: Set<string>,
): string | null {
  const parts = usePath.split('::');
  if (parts[0] === 'crate') parts[0] = rustCrate(importerPath);
  else if (parts[0] === 'super') parts[0] = parent(rustModule(importerPath));
  else if (parts[0] === 'self') parts[0] = rustModule(importerPath);
  else parts.unshift(rustModule(importerPath));
  for (let len = parts.length; len >= 2; len--) {
    const base = parts.slice(0, len).filter(Boolean).join('/');
    for (const candidate of [`${base}.rs`, `${base}/mod.rs`]) {
      if (knownFiles.has(candidate)) return candidate;
    }
  }
  return null;
}

const rustCrates = new WeakMap<Set<string>, Set<string>>();

/** The crates of the repository: the packages of the `Cargo.toml`s above its Rust files. */
function repoCrates(repoPath: string, knownFiles: Set<string>): Set<string> {
  let crates = rustCrates.get(knownFiles);
  if (crates) return crates;
  rustCrates.set(knownFiles, (crates = new Set()));
  const seen = new Set<string>();
  for (const file of knownFiles) {
    if (!file.endsWith('.rs')) continue;
    for (let dir = parent(file); !seen.has(dir); dir = parent(dir)) {
      seen.add(dir);
      const path = join(repoPath, dir, 'Cargo.toml');
      const text = existsSync(path) ? readFileSync(path, 'utf-8') : '';
      for (const [, name] of text.matchAll(/^[^\S\r\n\u2028\u2029]*name\s*=\s*"([\w-]+)"/gm)) {
        crates.add(name!.replace(/-/g, '_'));
      }
    }
  }
  return crates;
}

function rustImports(
  repoPath: string,
  filePath: string,
  source: string,
  knownFiles: Set<string>,
): Map<string, PackageImport> {
  const map = new Map<string, PackageImport>();
  const bind = (path: string, alias?: string): void => {
    const name = path.split('::').pop()!;
    const file = resolveRustUse(path, filePath, knownFiles);
    if (file && name !== 'self') map.set(alias ?? name, { file, name });
  };
  // A name taken from another crate is nothing of this repository's.
  for (const [head, tail] of extractRustForeignUses(source)) {
    if (resolveRustUse(`${head}::_`, filePath, knownFiles)) continue;
    if (repoCrates(repoPath, knownFiles).has(head)) continue;
    for (const [, name, alias] of tail.matchAll(RUST_LEAF_RE)) {
      if (name !== 'self') map.set(alias ?? name!, { name: name! });
    }
  }
  for (const [, base, list, alias] of source.matchAll(RUST_USE_RE)) {
    if (list === undefined) {
      bind(base!, alias);
      continue;
    }
    for (const item of list.split(',')) {
      const [, path, as] = /^\s*([\w:]+)(?:\s+as\s+(\w+))?\s*$/.exec(item) ?? [];
      if (path === 'self') bind(base!, as);
      else if (path) bind(`${base}::${path}`, as);
    }
  }
  return map;
}

/** What each name a Go, Java or Rust file imports is bound to. */
export function packageImports(
  repoPath: string,
  filePath: string,
  source: string,
  knownFiles: Set<string>,
  read: (file: string) => string | undefined,
): Map<string, PackageImport> {
  if (filePath.endsWith('.go')) return goImports(repoPath, filePath, source, knownFiles, read);
  if (filePath.endsWith('.java')) return javaImports(source, knownFiles);
  return rustImports(repoPath, filePath, source, knownFiles);
}
