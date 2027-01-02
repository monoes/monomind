/**
 * Classic TypeScript 5.x / 6.x (`ts.createProgram`) compiler-backed
 * call and reference extractor (#891).
 *
 * Keeps `@monoes/monograph` compatible with user projects pinned to TypeScript
 * 5.x or 6.x in addition to TypeScript 7.1+. Fully in-memory (no temp files).
 */

import { realpathSync } from 'node:fs';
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
import type { Ts6Module, TsAstNode } from './load-typescript.js';

interface FileLines {
  text: string;
  starts: number[];
}

function fileLinesOf(cache: Map<string, FileLines>, sf: TsAstNode): FileLines {
  const key = sf.fileName as string;
  let entry = cache.get(key);
  if (!entry) {
    const text = typeof sf.text === 'string' ? sf.text : (sf.getFullText?.() ?? '');
    entry = { text, starts: buildLineStarts(text) };
    cache.set(key, entry);
  }
  return entry;
}

export function extractWithTs6(
  ts: Ts6Module,
  repoPath: string,
  indexedFiles: readonly string[],
  paths: Record<string, string[]>,
): CompilerExtraction {
  const sk = ts.SyntaxKind;
  const real = realpathSync(repoPath);
  const byLowerAbs = new Map<string, string>();
  const absByRel = new Map<string, string>();
  for (const rel of indexedFiles) {
    const abs = join(real, rel);
    byLowerAbs.set(abs.toLowerCase(), rel);
    absByRel.set(rel, abs);
  }
  const relOf = (p: string): string | undefined => byLowerAbs.get(p.toLowerCase());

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
    compilerOptions.pathsBasePath = real;
    compilerOptions.paths = paths;
  }

  const rootNames = indexedFiles.map((f) => absByRel.get(f)!);
  const program = ts.createProgram(rootNames, compilerOptions);
  const checker = program.getTypeChecker();

  const analyzedFiles = new Set<string>();
  const calls: CompilerEdgeSite[] = [];
  const references: CompilerEdgeSite[] = [];
  const resolvedCallNamesByFile = new Map<string, Map<number, Set<string>>>();
  const lineCache = new Map<string, FileLines>();

  for (const rel of indexedFiles) {
    const source = program.getSourceFile(absByRel.get(rel)!);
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
      let decl: TsAstNode | undefined = sym.valueDeclaration ?? sym.declarations?.[0];
      if (!decl) continue;

      const boundKind = decl.kind;
      const isBinding =
        boundKind === sk.VariableDeclaration ||
        boundKind === sk.BindingElement ||
        boundKind === sk.Parameter;
      if (isBinding) {
        const sig = checker.getResolvedSignature(site.call);
        decl = sig?.declaration;
        if (!decl) continue;
      }

      recordResolvedCallName(resolvedCallNamesByFile, rel, site.line, site.calleeName);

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

      const targetLines = fileLinesOf(lineCache, targetSf);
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

    for (const site of refSites) {
      let sym = checker.getSymbolAtLocation(site.node);
      if (!sym) continue;
      if (sym.flags & ts.SymbolFlags.Alias) {
        sym = checker.getAliasedSymbol(sym);
      }
      const decl: TsAstNode | undefined = sym.valueDeclaration ?? sym.declarations?.[0];
      if (!decl) continue;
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

      const targetLines = fileLinesOf(lineCache, targetSf);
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

  return { analyzedFiles, calls, references, resolvedCallNamesByFile };
}
