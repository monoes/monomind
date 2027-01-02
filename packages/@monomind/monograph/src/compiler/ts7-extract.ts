/**
 * TypeScript 7.1+ (`typescript/sync` + `typescript/ast`) compiler-backed
 * call and reference extractor (#891).
 *
 * Uses an in-memory synthetic project (`createSnapshot({ createPrograms })`)
 * so zero config files are ever written to the user's repository.
 */

import { readFileSync } from 'node:fs';
import {
  buildCompilerFileIndex,
  buildLineStarts,
  type CompilerEdgeSite,
  type CompilerExtraction,
  type CompilerPathOps,
  callableTargetName,
  collectAstSites,
  type DeclCandidate,
  declarationLine,
  referenceTargetName,
  selectPreferredDeclarations,
} from './extract-common.js';
import type {
  Ts7AstModule,
  Ts7NodeHandle,
  Ts7Project,
  Ts7Symbol,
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
  rel: string,
  tsPath: string,
  fsPath: string,
): FileLines | null {
  const cached = cache.get(rel);
  if (cached !== undefined) return cached;
  let text: string | undefined =
    project.program.getSourceFile(tsPath)?.text ?? project.program.getSourceFile(fsPath)?.text;
  if (text === undefined) {
    try {
      text = readFileSync(fsPath, 'utf8');
    } catch {
      cache.set(rel, null);
      return null;
    }
  }
  const entry: FileLines = { text, starts: buildLineStarts(text) };
  cache.set(rel, entry);
  return entry;
}

function symbolHandles(sym: Ts7Symbol): Ts7NodeHandle[] {
  if (sym.declarations && sym.declarations.length > 0) return sym.declarations;
  return sym.valueDeclaration ? [sym.valueDeclaration] : [];
}

function isBindingKind(kind: number, sk: Record<string, number>): boolean {
  return kind === sk.VariableDeclaration || kind === sk.BindingElement || kind === sk.Parameter;
}

export function extractWithTs7(
  sync: Ts7SyncModule,
  ast: Ts7AstModule,
  repoPath: string,
  indexedFiles: readonly string[],
  paths: Record<string, string[]>,
  pathOps?: CompilerPathOps,
): CompilerExtraction {
  const sk = ast.SyntaxKind;
  const { real, tsRoot, fsPathByRel, tsPathByRel, relOf } = buildCompilerFileIndex(
    repoPath,
    indexedFiles,
    pathOps,
  );

  const api = new sync.API({ cwd: real });
  const analyzedFiles = new Set<string>();
  const calls: CompilerEdgeSite[] = [];
  const references: CompilerEdgeSite[] = [];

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
      compilerOptions.pathsBasePath = tsRoot;
      compilerOptions.paths = paths;
    }

    const snapshot = api.createSnapshot({
      createPrograms: [
        {
          rootFiles: indexedFiles.map((f) => tsPathByRel.get(f)!),
          compilerOptions,
        },
      ],
    });
    const project = snapshot.getProjects()[0];
    if (!project) {
      return { analyzedFiles, calls, references };
    }

    const { checker, program } = project;
    const lineCache = new Map<string, FileLines | null>();

    for (const rel of indexedFiles) {
      const tsPath = tsPathByRel.get(rel)!;
      const fsPath = fsPathByRel.get(rel)!;
      const source = program.getSourceFile(tsPath) ?? program.getSourceFile(fsPath);
      if (!source) continue;
      analyzedFiles.add(rel);

      const fileLines = getFileLines(lineCache, project, rel, tsPath, fsPath);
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

          let handles = symbolHandles(sym);
          if (handles.length === 0) continue;

          if (handles.every((h) => isBindingKind(h.kind, sk))) {
            const sig = checker.getResolvedSignature(site.call);
            const sigHandle = sig?.declaration;
            if (!sigHandle) continue;
            const sigDecl = sigHandle.resolve(project) as TsAstNode;
            if (!sigDecl?.body && sigDecl?.name) {
              const targetSym = checker.getSymbolAtLocation([sigDecl.name])[0];
              const expanded = targetSym ? symbolHandles(targetSym) : [];
              handles = expanded.length > 0 ? expanded : [sigHandle];
            } else {
              handles = [sigHandle];
            }
          }

          const candidates: DeclCandidate[] = [];
          for (const handle of handles) {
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
            candidates.push({ toFile, decl, targetName });
          }

          for (const { toFile, decl, targetName } of selectPreferredDeclarations(candidates)) {
            const targetLines = getFileLines(
              lineCache,
              project,
              toFile,
              tsPathByRel.get(toFile)!,
              fsPathByRel.get(toFile)!,
            );
            if (!targetLines) continue;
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

          const handles = symbolHandles(sym);
          if (handles.length === 0) continue;

          const candidates: DeclCandidate[] = [];
          for (const handle of handles) {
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
            candidates.push({ toFile, decl, targetName });
          }

          for (const { toFile, decl, targetName } of selectPreferredDeclarations(candidates)) {
            const targetLines = getFileLines(
              lineCache,
              project,
              toFile,
              tsPathByRel.get(toFile)!,
              fsPathByRel.get(toFile)!,
            );
            if (!targetLines) continue;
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
    }

    return { analyzedFiles, calls, references };
  } finally {
    api.close();
  }
}
