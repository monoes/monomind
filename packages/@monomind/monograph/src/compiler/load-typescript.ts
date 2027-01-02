/**
 * Dynamic, optional loader for the TypeScript compiler API (#891).
 *
 * `@monoes/monograph` has no runtime dependency on `typescript`. When a user
 * opts into compiler-backed resolution, this looks for `typescript` in the
 * indexed repository first, then in the host runtime, supporting both:
 *  - TypeScript 7.1+ (`typescript/sync` + `typescript/ast`)
 *  - Classic TypeScript 5.x / 6.x (`typescript` with `createProgram`)
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Minimal structural slice of `typescript/sync` used by the TS 7 extractor. */
export interface Ts7SyncModule {
  API: new (options?: { cwd?: string }) => Ts7Api;
  ScriptTarget: { ES2022: number };
  ModuleKind: { ESNext: number };
  ModuleResolutionKind: { Bundler: number };
  SymbolFlags: { Alias: number };
}

export interface Ts7Api {
  createSnapshot(params: {
    createPrograms: Array<{
      rootFiles: readonly string[];
      compilerOptions: Record<string, unknown>;
    }>;
  }): { getProjects(): Ts7Project[] };
  close(): void;
}

export interface Ts7Project {
  program: { getSourceFile(fileName: string): TsAstNode | undefined };
  checker: {
    getSymbolAtLocation(nodes: readonly TsAstNode[]): Array<Ts7Symbol | undefined>;
    getAliasedSymbol(symbol: Ts7Symbol): Ts7Symbol;
    getResolvedSignature(call: TsAstNode): { declaration?: Ts7NodeHandle } | undefined;
  };
}

export interface Ts7NodeHandle {
  kind: number;
  path: string;
  resolve(project: Ts7Project): TsAstNode;
}

export interface Ts7Symbol {
  flags: number;
  valueDeclaration?: Ts7NodeHandle;
  declarations?: Ts7NodeHandle[];
}

/** Minimal structural slice of `typescript/ast` used by the TS 7 extractor. */
export interface Ts7AstModule {
  SyntaxKind: Record<string, number>;
}

/** Minimal structural slice of classic `typescript` (5.x / 6.x). */
export interface Ts6Module {
  version?: string;
  SyntaxKind: Record<string, number>;
  SymbolFlags: { Alias: number };
  ScriptTarget: { ES2022: number; Latest?: number };
  ModuleKind: { ESNext: number };
  ModuleResolutionKind: { Bundler?: number; NodeNext?: number; Node16?: number; NodeJs?: number };
  createProgram(
    rootNames: readonly string[],
    options: Record<string, unknown>,
  ): {
    getSourceFile(fileName: string): TsAstNode | undefined;
    getTypeChecker(): {
      getSymbolAtLocation(node: TsAstNode): Ts6Symbol | undefined;
      getAliasedSymbol(symbol: Ts6Symbol): Ts6Symbol;
      getResolvedSignature(call: TsAstNode): { declaration?: TsAstNode } | undefined;
    };
  };
}

export interface Ts6Symbol {
  flags: number;
  valueDeclaration?: TsAstNode;
  declarations?: TsAstNode[];
}

/** Loose AST shape shared across TS 6 and TS 7 AST traversals. */
export type TsAstNode = any;

export type LoadedTypeScript =
  | { kind: 'ts7'; version: string; sync: Ts7SyncModule; ast: Ts7AstModule }
  | { kind: 'ts6'; version: string; ts: Ts6Module }
  | { kind: 'unavailable'; reason: string };

export type TypeScriptLoader = (repoPath: string) => Promise<LoadedTypeScript>;

async function tryImportSpecifier(specifier: string): Promise<unknown | null> {
  try {
    return await import(specifier);
  } catch {
    return null;
  }
}

async function tryResolveFrom(req: NodeRequire, specifier: string): Promise<unknown | null> {
  try {
    const resolved = req.resolve(specifier);
    return await import(pathToFileURL(resolved).href);
  } catch {
    return null;
  }
}

async function readVersion(
  loadPkg: () => Promise<unknown | null>,
  fallback?: string,
): Promise<string> {
  try {
    const mod = (await loadPkg()) as { default?: { version?: string }; version?: string } | null;
    const v = mod?.default?.version ?? mod?.version;
    if (typeof v === 'string' && v.length > 0) return v;
  } catch {
    /* ignore */
  }
  return fallback ?? 'unknown';
}

async function loadFromRequire(req: NodeRequire): Promise<LoadedTypeScript | null> {
  const syncMod = (await tryResolveFrom(req, 'typescript/sync')) as Ts7SyncModule | null;
  const astMod = (await tryResolveFrom(req, 'typescript/ast')) as Ts7AstModule | null;
  if (syncMod?.API && astMod?.SyntaxKind) {
    const version = await readVersion(async () => {
      try {
        return req('typescript/package.json');
      } catch {
        return null;
      }
    });
    return { kind: 'ts7', version, sync: syncMod, ast: astMod };
  }

  const tsMod = (await tryResolveFrom(req, 'typescript')) as
    | (Ts6Module & { default?: Ts6Module })
    | null;
  const classic = tsMod?.createProgram ? tsMod : tsMod?.default;
  if (classic?.createProgram && classic.SyntaxKind) {
    return { kind: 'ts6', version: classic.version ?? 'unknown', ts: classic };
  }
  return null;
}

async function loadFromHost(): Promise<LoadedTypeScript | null> {
  const syncMod = (await tryImportSpecifier('typescript/sync')) as Ts7SyncModule | null;
  const astMod = (await tryImportSpecifier('typescript/ast')) as Ts7AstModule | null;
  if (syncMod?.API && astMod?.SyntaxKind) {
    const version = await readVersion(() => tryImportSpecifier('typescript'));
    return { kind: 'ts7', version, sync: syncMod, ast: astMod };
  }

  const tsMod = (await tryImportSpecifier('typescript')) as
    | (Ts6Module & { default?: Ts6Module })
    | null;
  const classic = tsMod?.createProgram ? tsMod : tsMod?.default;
  if (classic?.createProgram && classic.SyntaxKind) {
    return { kind: 'ts6', version: classic.version ?? 'unknown', ts: classic };
  }
  return null;
}

/**
 * Resolve optional `typescript` from `repoPath` first, then the host environment.
 * Never throws; returns `{ kind: 'unavailable', reason }` when not installed.
 */
export async function loadTypeScript(repoPath: string): Promise<LoadedTypeScript> {
  const pkgJson = join(repoPath, 'package.json');
  if (existsSync(pkgJson)) {
    try {
      const fromRepo = await loadFromRequire(createRequire(pkgJson));
      if (fromRepo) return fromRepo;
    } catch {
      /* fall through to host resolution */
    }
  }

  const fromHost = await loadFromHost();
  if (fromHost) return fromHost;

  return {
    kind: 'unavailable',
    reason:
      'Optional `typescript` package not found. Install `typescript` in the project to enable compiler-backed resolution.',
  };
}
