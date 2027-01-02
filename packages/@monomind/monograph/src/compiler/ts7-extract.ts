/**
 * TypeScript 7.1+ (`typescript/sync` + `typescript/ast`) compiler-backed
 * call and reference extractor (#891).
 *
 * Uses an in-memory synthetic project (`createSnapshot({ createPrograms })`)
 * so zero config files are ever written to the user's repository.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildLineStarts,
  type CompilerEdgeSite,
  type CompilerExtraction,
  callableTargetName,
  collectAstSites,
  nodeLine,
  recordResolvedCallName,
  referenceTargetName,
} from './extract-common.js';
import type {
  Ts7AstModule,
  Ts7NodeHandle,
  Ts7Project,
  Ts7SyncModule,
  TsAstNode,
} from './load-typescript.js';

interface FileLines {
  text: string;
  starts: number[];
}

function getFileLines(
  cache: Map<string, FileLines | null>,
  project: Ts7Project,
  absPath: string,
): FileLines | null {
  const cached = cache.get(absPath);
  if (cached !== undefined) return cached;
  let text: string | undefined = project.program.getSourceFile(absPath)?.text;
  if (text === undefined) {
    try {
      text = readFileSync(absPath, 'utf8');
    } catch {
      cache.set(absPath, null);
      return null;
    }
  }
  const entry: FileLines = { text, starts: buildLineStarts(text) };
  cache.set(absPath, entry);
  return entry;
}

export function extractWithTs7(
  sync: Ts7SyncModule,
  ast: Ts7AstModule,
  repoPath: string,
  indexedFiles: readonly string[],
  paths: Record<string, string[]>,
): CompilerExtraction {
  const sk = ast.SyntaxKind;
  const real = realpathSync(repoPath);
  const byLowerAbs = new Map<string, string>();
  const absByRel = new Map<string, string>();
  for (const rel of indexedFiles) {
    const abs = join(real, rel);
    byLowerAbs.set(abs.toLowerCase(), rel);
    absByRel.set(rel, abs);
  }
  const relOf = (p: string): string | undefined => byLowerAbs.get(p.toLowerCase());

  const api = new sync.API({ cwd: real });
  const analyzedFiles = new Set<string>();
  const calls: CompilerEdgeSite[] = [];
  const references: CompilerEdgeSite[] = [];
  const resolvedCallNamesByFile = new Map<string, Map<number, Set<string>>>();

  try {
    const compilerOptions: Record<string, unknown> = {
      target: sync.ScriptTarget.ES2022,
      module: sync.ModuleKind.ESNext,
      moduleResolution: sync.ModuleResolutionKind.Bundler,
      allowJs: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
      strict: false,
      types: [],
    };
    if (Object.keys(paths).length > 0) {
      compilerOptions.pathsBasePath = real;
      compilerOptions.paths = paths;
    }

    const snapshot = api.createSnapshot({
      createPrograms: [
        {
          rootFiles: indexedFiles.map((f) => absByRel.get(f)!),
          compilerOptions,
        },
      ],
    });
    const project = snapshot.getProjects()[0];
    if (!project) {
      return { analyzedFiles, calls, references, resolvedCallNamesByFile };
    }

    const { checker, program } = project;
    const lineCache = new Map<string, FileLines | null>();

    for (const rel of indexedFiles) {
      const abs = absByRel.get(rel)!;
      const source = program.getSourceFile(abs);
      if (!source) continue;
      analyzedFiles.add(rel);

      const fileLines = getFileLines(lineCache, project, abs);
      if (!fileLines) continue;
      const { calls: callSites, refs: refSites } = collectAstSites(
        source,
        fileLines.starts,
        fileLines.text,
        sk,
      );

      // 1. Resolve calls in a single batched IPC query per file.
      if (callSites.length > 0) {
        const symbols = checker.getSymbolAtLocation(callSites.map((s) => s.callee));
        for (let i = 0; i < callSites.length; i++) {
          const site = callSites[i]!;
          let sym = symbols[i];
          if (!sym) continue;
          if (sym.flags & sync.SymbolFlags.Alias) {
            sym = checker.getAliasedSymbol(sym);
          }
          let handle: Ts7NodeHandle | undefined = sym.valueDeclaration ?? sym.declarations?.[0];
          if (!handle) continue;

          const boundKind = handle.kind;
          const isBinding =
            boundKind === sk.VariableDeclaration ||
            boundKind === sk.BindingElement ||
            boundKind === sk.Parameter;
          if (isBinding) {
            const sig = checker.getResolvedSignature(site.call);
            handle = sig?.declaration;
            if (!handle) continue;
          }

          // At this point, the compiler definitively resolved this call site (repo or stdlib).
          recordResolvedCallName(resolvedCallNamesByFile, rel, site.line, site.calleeName);

          const toFile = relOf(handle.path);
          if (!toFile) continue; // external / stdlib / node_modules
          const decl = handle.resolve(project) as TsAstNode;
          const targetName = callableTargetName(decl, sk);
          if (!targetName) continue;
          // Skip direct recursion (same declaration enclosing the call).
          if (
            toFile === rel &&
            typeof site.call.pos === 'number' &&
            typeof decl.pos === 'number' &&
            site.call.pos >= decl.pos &&
            site.call.end <= decl.end
          ) {
            continue;
          }

          const targetLines = getFileLines(lineCache, project, absByRel.get(toFile)!);
          if (!targetLines) continue;
          const toLine = nodeLine(targetLines.starts, targetLines.text, decl);
          calls.push({
            fromFile: rel,
            fromLine: site.line,
            toFile,
            toLine,
            targetName,
            kind: 'call',
          });
        }
      }

      // 2. Resolve value and type references in a single batched IPC query per file.
      if (refSites.length > 0) {
        const symbols = checker.getSymbolAtLocation(refSites.map((r) => r.node));
        for (let i = 0; i < refSites.length; i++) {
          const site = refSites[i]!;
          let sym = symbols[i];
          if (!sym) continue;
          if (sym.flags & sync.SymbolFlags.Alias) {
            sym = checker.getAliasedSymbol(sym);
          }
          const handle: Ts7NodeHandle | undefined = sym.valueDeclaration ?? sym.declarations?.[0];
          if (!handle) continue;
          // Skip local parameters & binding elements (not graph nodes).
          if (handle.kind === sk.Parameter || handle.kind === sk.BindingElement) continue;

          const toFile = relOf(handle.path);
          if (!toFile) continue;
          const decl = handle.resolve(project) as TsAstNode;
          const targetName = referenceTargetName(decl, sk);
          if (!targetName) continue;
          // Skip self-references inside the declaration's own body.
          if (
            toFile === rel &&
            typeof site.node.pos === 'number' &&
            typeof decl.pos === 'number' &&
            site.node.pos >= decl.pos &&
            site.node.end <= decl.end
          ) {
            continue;
          }

          const targetLines = getFileLines(lineCache, project, absByRel.get(toFile)!);
          if (!targetLines) continue;
          const toLine = nodeLine(targetLines.starts, targetLines.text, decl);
          references.push({
            fromFile: rel,
            fromLine: site.line,
            toFile,
            toLine,
            targetName,
            kind: 'reference',
          });
        }
      }
    }

    return { analyzedFiles, calls, references, resolvedCallNamesByFile };
  } finally {
    api.close();
  }
}
