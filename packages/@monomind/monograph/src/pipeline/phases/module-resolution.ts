// ── Module resolution for import specifiers ──────────────────────────────────

import { readFileSync } from 'node:fs';
import { dirname, extname, join, resolve as resolvePath } from 'node:path';
import type { ModuleRecord, SpecifierKind } from '../../parsers/module-record.js';
import type { MonographNode } from '../../types.js';
import { CJS_MJS_EXTS, TS_JS_EXTS } from './call-site-extractors.js';
import { createExportResolver, type ExportResolver } from './export-resolution.js';
import { packageImports } from './package-imports.js';
import { PythonModules } from './python-modules.js';
import { sourceFile } from './source-file.js';
import { type AliasResolver, createAliasResolver } from './tsconfig-paths.js';
import { buildWorkspacePackageMap, resolvePackageSpecifier } from './workspace-packages.js';

export {
  buildWorkspacePackageMap,
  clearWorkspacePackageMapCache,
} from './workspace-packages.js';

const PY_EXTS = new Set(['.py']);
/** Read for their imports as text. */
const PACKAGE_EXTS = new Set(['.go', '.java', '.rs']);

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

// ── Module records ───────────────────────────────────────────────────────────

export interface ModuleLinks {
  records: Map<string, ModuleRecord>;
  resolve(importer: string, specifier: string): string | null;
  exportOf: ExportResolver;
  python: PythonModules;
}

export function linkModules(
  repoPath: string,
  knownFiles: Set<string>,
  records: Map<string, ModuleRecord>,
  fileContents?: Map<string, string>,
): ModuleLinks {
  const workspaceMap = buildWorkspacePackageMap(repoPath);
  const resolve = (importer: string, specifier: string) =>
    resolveModuleSpecifier(importer, specifier, repoPath, knownFiles, workspaceMap);
  const python = new PythonModules(
    knownFiles,
    (file) => fileContents?.get(file) ?? readSource(repoPath, file),
  );
  const scripted = createExportResolver(records, resolve);
  const exportOf: ExportResolver = (file, name) =>
    file.endsWith('.py') ? python.definition(file, name) : scripted(file, name);
  return { records, resolve, exportOf, python };
}

function readSource(repoPath: string, file: string): string | undefined {
  try {
    return readFileSync(join(repoPath, file), 'utf-8');
  } catch {
    return undefined;
  }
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
  /** Not an import: a parameter or local hiding one of the same name. */
  local?: boolean;
}

export interface FileImports {
  /** Local name (`''`: used without one) → what it is bound to. */
  bindings: Map<string, BoundImport[]>;
  /** Files this one imports, with how it loads them. */
  modules: Map<string, SpecifierKind>;
}

/** When a file is named several ways, the strongest names the edge. */
const KIND_RANK: SpecifierKind[] = ['static', 'require', 'dynamic', 'mock'];

export function importsOfRecord(filePath: string, links: ModuleLinks): FileImports {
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
    if (TS_JS_EXTS.has(ext) || CJS_MJS_EXTS.has(ext) || PY_EXTS.has(ext)) {
      const imports = PY_EXTS.has(ext)
        ? links.python.imports(filePath)
        : importsOfRecord(filePath, links);
      if (imports.bindings.size > 0 || imports.modules.size > 0) result.set(fileNode.id, imports);
      continue;
    }
    if (!PACKAGE_EXTS.has(ext)) continue;
    const source = fileContents?.get(filePath) ?? readSource(repoPath, filePath);
    if (!source) continue;
    const read = (file: string) => fileContents?.get(file) ?? readSource(repoPath, file);
    const importMap = packageImports(repoPath, filePath, source, knownFiles, read);
    if (importMap.size > 0) {
      result.set(fileNode.id, {
        bindings: new Map(
          [...importMap].map(([local, { file, name }]) => [
            local,
            [{ imported: name, module: file, file, name }],
          ]),
        ),
        modules: new Map(
          [...importMap.values()].flatMap(({ file }) => (file ? [[file, 'static' as const]] : [])),
        ),
      });
    }
  }

  return result;
}
