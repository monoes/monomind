// ── Module resolution for import specifiers ──────────────────────────────────

import { readFileSync } from 'node:fs';
import { dirname, extname, join, resolve as resolvePath } from 'node:path';
import type { ModuleRecord, SpecifierKind } from '../../parsers/module-record.js';
import type { MonographNode } from '../../types.js';
import { CJS_MJS_EXTS, TS_JS_EXTS } from './call-site-extractors.js';
import { createExportResolver, type ExportResolver } from './export-resolution.js';
import { sourceFile } from './source-file.js';
import { type AliasResolver, createAliasResolver } from './tsconfig-paths.js';
import { buildWorkspacePackageMap, resolvePackageSpecifier } from './workspace-packages.js';

export {
  buildWorkspacePackageMap,
  clearWorkspacePackageMapCache,
} from './workspace-packages.js';

// ── Import regexes (languages without module records) ────────────────────────

const PY_FROM_IMPORT_RE = /from\s+([\w.]+)\s+import\s+(.+)/g;
const PY_IMPORT_RE = /^import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm;
const GO_IMPORT_RE = /import\s+(?:"([^"]+)"|(?:\w+\s+)?"([^"]+)"|\(\s*([\s\S]*?)\s*\))/g;
const JAVA_IMPORT_RE = /import\s+(?:static\s+)?([\w.]+)\s*;/g;
const RUST_USE_RE = /use\s+((?:crate|super|self)(?:::\w+)+)(?:::\{([^}]+)\})?;/g;

const PY_EXTS = new Set(['.py']);
const GO_EXTS = new Set(['.go']);
const JAVA_EXTS = new Set(['.java']);
const RUST_EXTS = new Set(['.rs']);

// ── Specifier resolvers ──────────────────────────────────────────────────────

const aliasResolvers = new WeakMap<Set<string>, AliasResolver>();

/** The indexed file a JavaScript or TypeScript specifier names, if one does. */
export function resolveModuleSpecifier(
  importerPath: string,
  specifier: string,
  repoPath: string,
  knownFiles: Set<string>,
  workspaceMap: Map<string, string>,
): string | null {
  if (specifier.startsWith('.')) {
    const raw = resolvePath('/', dirname(importerPath), specifier).slice(1);
    return sourceFile(raw, knownFiles);
  }

  let alias = aliasResolvers.get(knownFiles);
  if (!alias) {
    alias = createAliasResolver(repoPath, knownFiles);
    aliasResolvers.set(knownFiles, alias);
  }
  return (
    alias(importerPath, specifier) ??
    resolvePackageSpecifier(specifier, repoPath, knownFiles, workspaceMap)
  );
}

function resolvePythonModule(
  importerPath: string,
  modulePath: string,
  knownFiles: Set<string>,
): string | null {
  const dir = dirname(importerPath);
  for (const base of [`${dir}/${modulePath}`, modulePath]) {
    for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
      if (knownFiles.has(candidate)) return candidate;
    }
  }
  return null;
}

function resolveGoPackage(
  _importerPath: string,
  goPath: string,
  knownFiles: Set<string>,
): string | null {
  for (const f of knownFiles) {
    if (f.startsWith(`${goPath}/`) && f.endsWith('.go')) return f;
  }
  return null;
}

function resolveJavaImport(qualifiedName: string, knownFiles: Set<string>): string | null {
  const pathPart = qualifiedName.replace(/\./g, '/');
  for (const candidate of [
    `${pathPart}.java`,
    `src/main/java/${pathPart}.java`,
    `src/${pathPart}.java`,
  ]) {
    if (knownFiles.has(candidate)) return candidate;
  }
  if (pathPart.endsWith('/*')) {
    const dir = pathPart.slice(0, -2);
    for (const f of knownFiles) {
      if (f.endsWith('.java') && (f.startsWith(`${dir}/`) || f.includes(`/${dir}/`))) return f;
    }
  }
  return null;
}

function resolveRustUse(
  usePath: string,
  importerPath: string,
  knownFiles: Set<string>,
): string | null {
  const parts = usePath.split('::');
  if (parts[0] === 'crate') parts[0] = 'src';
  else if (parts[0] === 'super') {
    const dir = dirname(importerPath);
    parts[0] = dirname(dir);
  } else if (parts[0] === 'self') {
    parts[0] = dirname(importerPath);
  }
  for (let len = parts.length; len >= 2; len--) {
    const base = parts.slice(0, len).join('/');
    for (const candidate of [`${base}.rs`, `${base}/mod.rs`]) {
      if (knownFiles.has(candidate)) return candidate;
    }
  }
  return null;
}

// ── Module records ───────────────────────────────────────────────────────────

export interface ModuleLinks {
  records: Map<string, ModuleRecord>;
  resolve(importer: string, specifier: string): string | null;
  exportOf: ExportResolver;
}

export function linkModules(
  repoPath: string,
  knownFiles: Set<string>,
  records: Map<string, ModuleRecord>,
): ModuleLinks {
  const workspaceMap = buildWorkspacePackageMap(repoPath);
  const resolve = (importer: string, specifier: string) =>
    resolveModuleSpecifier(importer, specifier, repoPath, knownFiles, workspaceMap);
  return { records, resolve, exportOf: createExportResolver(records, resolve) };
}

// ── Build import maps ────────────────────────────────────────────────────────

/** A name a file binds from another module. */
export interface BoundImport {
  /** The export taken (`*`: the module object); the local name outside JavaScript. */
  imported: string;
  /** The file the specifier names; absent for a module outside the repository. */
  module?: string;
  /** The file declaring what is bound, re-exports followed; absent when not found. */
  file?: string;
  /** The declared name; absent when the binding is the module object of `file`. */
  name?: string;
  /** Source offsets between which the binding holds; absent for the whole file. */
  range?: [number, number];
  typeOnly?: boolean;
}

export interface FileImports {
  /** Local name (`''`: used without one) → what it is bound to. */
  bindings: Map<string, BoundImport[]>;
  /** Files this one imports, with how it loads them. */
  modules: Map<string, SpecifierKind>;
}

/** When a file is named several ways, the strongest names the edge. */
const KIND_RANK: SpecifierKind[] = ['static', 'require', 'dynamic', 'mock'];

function importsOfRecord(filePath: string, links: ModuleLinks): FileImports {
  const imports: FileImports = { bindings: new Map(), modules: new Map() };
  const record = links.records.get(filePath);
  if (!record) return imports;
  for (const { specifier, kind } of record.specifiers) {
    const target = kind === 'reexport' ? null : links.resolve(filePath, specifier);
    if (target === null || target === filePath) continue;
    const known = imports.modules.get(target);
    if (known === undefined || KIND_RANK.indexOf(kind) < KIND_RANK.indexOf(known))
      imports.modules.set(target, kind);
  }
  for (const { specifier, imported, local, range, typeOnly } of record.imports) {
    const bound: BoundImport = { imported, range, typeOnly };
    const module = links.resolve(filePath, specifier);
    if (module !== null) {
      bound.module = module;
      const definition = imported === '*' ? { file: module } : links.exportOf(module, imported);
      Object.assign(bound, definition);
    }
    const list = imports.bindings.get(local);
    if (list) list.push(bound);
    else imports.bindings.set(local, [bound]);
  }
  return imports;
}

export function buildAllImportMapsFromSource(
  repoPath: string,
  fileNodesByPath: Map<string, MonographNode>,
  fileContents: Map<string, string> | undefined,
  links: ModuleLinks,
): Map<string, FileImports> {
  const result = new Map<string, FileImports>();
  const knownFiles = new Set(fileNodesByPath.keys());

  for (const [filePath, fileNode] of fileNodesByPath) {
    const ext = extname(filePath).toLowerCase();
    if (TS_JS_EXTS.has(ext) || CJS_MJS_EXTS.has(ext)) {
      const imports = importsOfRecord(filePath, links);
      if (imports.bindings.size > 0 || imports.modules.size > 0) result.set(fileNode.id, imports);
      continue;
    }
    const importMap = new Map<string, string>();

    let source: string | undefined = fileContents?.get(filePath);
    if (!source) {
      try {
        source = readFileSync(join(repoPath, filePath), 'utf-8');
      } catch {
        continue;
      }
    }

    if (PY_EXTS.has(ext)) {
      PY_FROM_IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = PY_FROM_IMPORT_RE.exec(source)) !== null) {
        const modulePath = m[1].replace(/\./g, '/');
        const resolved = resolvePythonModule(filePath, modulePath, knownFiles);
        if (!resolved) continue;
        for (const name of m[2]
          .split(',')
          .map((s) =>
            s
              .trim()
              .split(/\s+as\s+/)
              .pop()
              ?.trim(),
          )
          .filter((name): name is string => Boolean(name))) {
          importMap.set(name, resolved);
        }
        const baseName = resolved
          .split('/')
          .pop()
          ?.replace(/\.\w+$/, '');
        if (baseName) importMap.set(baseName, resolved);
      }
      PY_IMPORT_RE.lastIndex = 0;
      while ((m = PY_IMPORT_RE.exec(source)) !== null) {
        const modulePath = m[1].replace(/\./g, '/');
        const resolved = resolvePythonModule(filePath, modulePath, knownFiles);
        if (!resolved) continue;
        const alias = m[2] ?? m[1].split('.').pop()!;
        importMap.set(alias, resolved);
      }
    } else if (GO_EXTS.has(ext)) {
      GO_IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = GO_IMPORT_RE.exec(source)) !== null) {
        const paths = m[3]
          ? (m[3].match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [])
          : [m[1] ?? m[2]].filter(Boolean);
        for (const goPath of paths) {
          const resolved = resolveGoPackage(filePath, goPath, knownFiles);
          if (!resolved) continue;
          const pkgName = goPath.split('/').pop()!;
          importMap.set(pkgName, resolved);
        }
      }
    } else if (JAVA_EXTS.has(ext)) {
      JAVA_IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = JAVA_IMPORT_RE.exec(source)) !== null) {
        const resolved = resolveJavaImport(m[1], knownFiles);
        if (!resolved) continue;
        const className = m[1].split('.').pop()!;
        importMap.set(className, resolved);
      }
    } else if (RUST_EXTS.has(ext)) {
      RUST_USE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = RUST_USE_RE.exec(source)) !== null) {
        if (m[2]) {
          for (const name of m[2]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)) {
            const resolved = resolveRustUse(`${m[1]}::${name}`, filePath, knownFiles);
            if (resolved) importMap.set(name.split('::').pop()!, resolved);
          }
        } else {
          const resolved = resolveRustUse(m[1], filePath, knownFiles);
          if (!resolved) continue;
          const itemName = m[1].split('::').pop()!;
          importMap.set(itemName, resolved);
        }
      }
    }

    if (importMap.size > 0) {
      result.set(fileNode.id, {
        bindings: new Map(
          [...importMap].map(([name, file]) => [
            name,
            [{ imported: name, module: file, file, name }],
          ]),
        ),
        modules: new Map([...importMap.values()].map((file) => [file, 'static'])),
      });
    }
  }

  return result;
}
