/**
 * Classic TypeScript 5.x / 6.x (`ts.createProgram`) compiler-backed
 * call and reference extractor (#891).
 *
 * Keeps `@monoes/monograph` compatible with user projects pinned to TypeScript
 * 5.x or 6.x in addition to TypeScript 7.1+. Fully in-memory (no temp files).
 */

import {
  buildCompilerFileIndex,
  buildLineStarts,
  type CompilerEdgeSite,
  type CompilerExtraction,
  type CompilerPathOps,
  callableTargetName,
  collectAstSites,
  compilerPathKey,
  type DeclCandidate,
  declarationLine,
  referenceTargetName,
  selectPreferredDeclarations,
} from './extract-common.js';
import type { Ts6Module, Ts6Symbol, TsAstNode } from './load-typescript.js';

interface FileLines {
  text: string;
  starts: number[];
}

function fileLinesOf(cache: Map<string, FileLines>, sf: TsAstNode): FileLines {
  const key = compilerPathKey(sf.fileName as string);
  let entry = cache.get(key);
  if (!entry) {
    const text = typeof sf.text === 'string' ? sf.text : (sf.getFullText?.() ?? '');
    entry = { text, starts: buildLineStarts(text) };
    cache.set(key, entry);
  }
  return entry;
}

function symbolDecls(sym: Ts6Symbol): TsAstNode[] {
  if (sym.declarations && sym.declarations.length > 0) return sym.declarations;
  return sym.valueDeclaration ? [sym.valueDeclaration] : [];
}

function isBindingKind(kind: number, sk: Record<string, number>): boolean {
  return kind === sk.VariableDeclaration || kind === sk.BindingElement || kind === sk.Parameter;
}

export function extractWithTs6(
  ts: Ts6Module,
  repoPath: string,
  indexedFiles: readonly string[],
  paths: Record<string, string[]>,
  pathOps?: CompilerPathOps,
): CompilerExtraction {
  const sk = ts.SyntaxKind;
  const { tsRoot, fsPathByRel, tsPathByRel, relOf } = buildCompilerFileIndex(
    repoPath,
    indexedFiles,
    pathOps,
  );

  const compilerOptions: Record<string, unknown> = {
    target: ts.ScriptTarget.ES2022 ?? ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution:
      ts.ModuleResolutionKind.Bundler ??
      ts.ModuleResolutionKind.NodeNext ??
      ts.ModuleResolutionKind.Node16 ??
      ts.ModuleResolutionKind.NodeJs,
    allowJs: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    strict: false,
    types: [],
  };
  if (Object.keys(paths).length > 0) {
    compilerOptions.pathsBasePath = tsRoot;
    compilerOptions.paths = paths;
  }

  const rootNames = indexedFiles.map((f) => tsPathByRel.get(f)!);
  const program = ts.createProgram(rootNames, compilerOptions);
  const checker = program.getTypeChecker();

  const analyzedFiles = new Set<string>();
  const calls: CompilerEdgeSite[] = [];
  const references: CompilerEdgeSite[] = [];
  const lineCache = new Map<string, FileLines>();

  for (const rel of indexedFiles) {
    const tsPath = tsPathByRel.get(rel)!;
    const fsPath = fsPathByRel.get(rel)!;
    const source = program.getSourceFile(tsPath) ?? program.getSourceFile(fsPath);
    if (!source) continue;
    analyzedFiles.add(rel);

    const lines = fileLinesOf(lineCache, source);
    const { calls: callSites, refs: refSites } = collectAstSites(
      source,
      lines.starts,
      lines.text,
      sk,
    );

    for (const site of callSites) {
      let sym = checker.getSymbolAtLocation(site.callee);
      if (!sym) continue;
      if (sym.flags & ts.SymbolFlags.Alias) {
        sym = checker.getAliasedSymbol(sym);
      }

      let decls = symbolDecls(sym);
      if (decls.length === 0) continue;

      if (decls.every((d) => isBindingKind(d.kind, sk))) {
        const sig = checker.getResolvedSignature(site.call);
        const sigDecl = sig?.declaration;
        if (!sigDecl) continue;
        if (!sigDecl.body && sigDecl.name) {
          const targetSym = checker.getSymbolAtLocation(sigDecl.name);
          const expanded = targetSym ? symbolDecls(targetSym) : [];
          decls = expanded.length > 0 ? expanded : [sigDecl];
        } else {
          decls = [sigDecl];
        }
      }

      const candidates: Array<DeclCandidate & { targetSf: TsAstNode }> = [];
      for (const decl of decls) {
        const targetSf = decl.getSourceFile?.();
        const targetPath = targetSf?.fileName as string | undefined;
        if (!targetPath) continue;
        const toFile = relOf(targetPath);
        if (!toFile) continue;

        const targetName = callableTargetName(decl, sk);
        if (!targetName) continue;
        if (
          toFile === rel &&
          typeof site.call.pos === 'number' &&
          typeof decl.pos === 'number' &&
          site.call.pos >= decl.pos &&
          site.call.end <= decl.end
        ) {
          continue;
        }
        candidates.push({ toFile, decl, targetName, targetSf });
      }

      for (const { toFile, decl, targetName, targetSf } of selectPreferredDeclarations(
        candidates,
      )) {
        const targetLines = fileLinesOf(lineCache, targetSf);
        const toLine = declarationLine(targetLines.starts, targetLines.text, decl);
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

    for (const site of refSites) {
      let sym = checker.getSymbolAtLocation(site.node);
      if (!sym) continue;
      if (sym.flags & ts.SymbolFlags.Alias) {
        sym = checker.getAliasedSymbol(sym);
      }

      const decls = symbolDecls(sym);
      if (decls.length === 0) continue;

      const candidates: Array<DeclCandidate & { targetSf: TsAstNode }> = [];
      for (const decl of decls) {
        if (decl.kind === sk.Parameter || decl.kind === sk.BindingElement) continue;
        const targetSf = decl.getSourceFile?.();
        const targetPath = targetSf?.fileName as string | undefined;
        if (!targetPath) continue;
        const toFile = relOf(targetPath);
        if (!toFile) continue;

        const targetName = referenceTargetName(decl, sk);
        if (!targetName) continue;
        if (
          toFile === rel &&
          typeof site.node.pos === 'number' &&
          typeof decl.pos === 'number' &&
          site.node.pos >= decl.pos &&
          site.node.end <= decl.end
        ) {
          continue;
        }
        candidates.push({ toFile, decl, targetName, targetSf });
      }

      for (const { toFile, decl, targetName, targetSf } of selectPreferredDeclarations(
        candidates,
      )) {
        const targetLines = fileLinesOf(lineCache, targetSf);
        const toLine = declarationLine(targetLines.starts, targetLines.text, decl);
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

  return { analyzedFiles, calls, references };
}
