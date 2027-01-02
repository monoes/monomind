/**
 * Shared AST helpers, path normalization, and extraction output contract for
 * the TS 7 and TS 6 compiler-backed extractors (#891).
 */

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { TsAstNode } from './load-typescript.js';

export interface CompilerEdgeSite {
  fromFile: string;
  /** 1-based line number of the call or reference site. */
  fromLine: number;
  toFile: string;
  /** 1-based line number of the resolved declaration. */
  toLine: number;
  targetName: string;
  kind: 'call' | 'reference';
}

export interface CompilerExtraction {
  /** Repo-relative paths loaded and checked by the TypeScript compiler. */
  analyzedFiles: Set<string>;
  calls: CompilerEdgeSite[];
  references: CompilerEdgeSite[];
}

export interface CompilerPathOps {
  join?: (...paths: string[]) => string;
  realpath?: (path: string) => string;
}

export interface CompilerFileIndex {
  real: string;
  tsRoot: string;
  fsPathByRel: Map<string, string>;
  tsPathByRel: Map<string, string>;
  relOf: (compilerPath: string) => string | undefined;
}

/** Normalize any OS path (including Windows backslashes) to TypeScript's `/`-separated form. */
export function normalizeCompilerPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

/** Case-insensitive, `/`-normalized lookup key for matching TypeScript paths across OSes. */
export function compilerPathKey(filePath: string): string {
  return normalizeCompilerPath(filePath).toLowerCase();
}

/**
 * Build bidirectional maps between repo-relative POSIX paths, native filesystem
 * paths, and TypeScript's `/`-normalized paths so Windows backslashes always
 * match TypeScript's `SourceFile.fileName` and `Ts7NodeHandle.path`.
 */
export function buildCompilerFileIndex(
  repoPath: string,
  indexedFiles: readonly string[],
  pathOps?: CompilerPathOps,
): CompilerFileIndex {
  const joinFn = pathOps?.join ?? join;
  const realpathFn = pathOps?.realpath ?? realpathSync;
  const real = realpathFn(repoPath);
  const tsRoot = normalizeCompilerPath(real);
  const byKey = new Map<string, string>();
  const fsPathByRel = new Map<string, string>();
  const tsPathByRel = new Map<string, string>();

  for (const rel of indexedFiles) {
    const fsPath = joinFn(real, rel);
    const tsPath = normalizeCompilerPath(fsPath);
    byKey.set(compilerPathKey(fsPath), rel);
    fsPathByRel.set(rel, fsPath);
    tsPathByRel.set(rel, tsPath);
  }

  return {
    real,
    tsRoot,
    fsPathByRel,
    tsPathByRel,
    relOf: (compilerPath: string) => byKey.get(compilerPathKey(compilerPath)),
  };
}

/** Precompute 0-based byte/char start offset of every line for O(log L) lookups. */
export function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 1-based line number of `pos` within `starts`. */
export function lineOfOffset(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** 1-based line of an AST node, skipping leading trivia where `getStart` is unavailable. */
export function nodeLine(starts: number[], text: string, node: TsAstNode): number {
  let pos = typeof node.pos === 'number' ? node.pos : 0;
  const end = typeof node.end === 'number' ? node.end : text.length;
  // Skip leading whitespace/comments to land on the actual token line (same as ts.getTokenPosOfNode)
  while (pos < end) {
    const ch = text.charCodeAt(pos);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      pos++;
      continue;
    }
    if (ch === 47 && text.charCodeAt(pos + 1) === 47) {
      // Line comment
      const nl = text.indexOf('\n', pos + 2);
      pos = nl === -1 ? end : nl + 1;
      continue;
    }
    if (ch === 47 && text.charCodeAt(pos + 1) === 42) {
      // Block comment
      const close = text.indexOf('*/', pos + 2);
      pos = close === -1 ? end : close + 2;
      continue;
    }
    break;
  }
  return lineOfOffset(starts, pos);
}

/**
 * 1-based line of a declaration's symbol name when available, falling back to
 * the declaration start. Anchoring on `decl.name` skips leading `@decorator`
 * modifiers that TypeScript attaches to the declaration node while tree-sitter
 * places them as preceding siblings.
 */
export function declarationLine(starts: number[], text: string, decl: TsAstNode): number {
  const anchor = decl?.name && typeof decl.name.pos === 'number' ? decl.name : decl;
  return nodeLine(starts, text, anchor);
}

export interface DeclCandidate {
  toFile: string;
  decl: TsAstNode;
  targetName: string;
}

/**
 * Select the graph-facing declarations from all declarations of a resolved
 * TypeScript symbol:
 *  - Union receivers (`FileStore | MemStore`) have declarations in distinct
 *    enclosing scopes (different `toFile` or `parent.pos`) — keep ALL of them.
 *  - Overloaded functions, methods, and constructors share `(toFile, parent.pos, kind, name)`
 *    — prefer the implementation declaration (`decl.body != null`) over overload
 *    signatures, falling back to the first declaration for body-less signatures
 *    (interfaces / ambient declarations).
 */
export function selectPreferredDeclarations<T extends DeclCandidate>(
  candidates: readonly T[],
): T[] {
  if (candidates.length <= 1) return [...candidates];

  const groups = new Map<string, T[]>();
  for (const c of candidates) {
    const parentPos = typeof c.decl?.parent?.pos === 'number' ? c.decl.parent.pos : -1;
    const key = `${c.toFile}\0${parentPos}\0${c.decl?.kind ?? -1}\0${c.targetName}`;
    const list = groups.get(key);
    if (list) list.push(c);
    else groups.set(key, [c]);
  }

  const selected: T[] = [];
  for (const list of groups.values()) {
    const withBody = list.filter((c) => c.decl?.body != null);
    if (withBody.length > 0) {
      selected.push(...withBody);
    } else if (list.length > 0) {
      selected.push(list[0]!);
    }
  }
  return selected;
}

/** Unwrap parentheses, `!`, `as`, and `satisfies` around a call target expression. */
export function unwrapExpression(node: TsAstNode, sk: Record<string, number>): TsAstNode {
  let cur = node;
  while (
    cur &&
    (cur.kind === sk.ParenthesizedExpression ||
      cur.kind === sk.NonNullExpression ||
      cur.kind === sk.AsExpression ||
      cur.kind === sk.SatisfiesExpression)
  ) {
    cur = cur.expression;
  }
  return cur;
}

const isClassNode = (node: TsAstNode, sk: Record<string, number>): boolean =>
  node?.kind === sk.ClassDeclaration || node?.kind === sk.ClassExpression;

/** The graph-facing symbol name of a callable declaration, or null when not modelled. */
export function callableTargetName(decl: TsAstNode, sk: Record<string, number>): string | null {
  switch (decl?.kind) {
    case sk.FunctionDeclaration:
    case sk.ClassDeclaration:
      return decl.name?.text ?? 'default';
    case sk.MethodDeclaration:
    case sk.MethodSignature:
      return decl.name?.text ?? null;
    case sk.Constructor:
      return decl.parent?.name?.text ?? 'constructor';
    case sk.PropertyDeclaration:
    case sk.PropertyAssignment:
      return decl.initializer ? callableTargetName(decl.initializer, sk) : null;
    case sk.ArrowFunction:
    case sk.FunctionExpression: {
      const holder = decl.parent;
      const name = holder?.name?.text;
      if (!name) return null;
      if (holder.kind === sk.VariableDeclaration || holder.kind === sk.PropertyDeclaration) {
        return name;
      }
      return null;
    }
    default:
      return null;
  }
}

/** The graph-facing symbol name of a referenced declaration (value or type). */
export function referenceTargetName(decl: TsAstNode, sk: Record<string, number>): string | null {
  const callable = callableTargetName(decl, sk);
  if (callable) return callable;
  switch (decl?.kind) {
    case sk.InterfaceDeclaration:
    case sk.EnumDeclaration:
    case sk.TypeAliasDeclaration:
    case sk.VariableDeclaration:
      return decl.name?.text ?? null;
    case sk.PropertyDeclaration:
      return isClassNode(decl.parent, sk) ? (decl.name?.text ?? null) : null;
    default:
      return null;
  }
}

export interface CollectedSites {
  calls: Array<{ call: TsAstNode; callee: TsAstNode; calleeName: string; line: number }>;
  refs: Array<{ node: TsAstNode; line: number }>;
}

/**
 * Single-pass AST walk collecting call sites (`f()`, `x.f()`, `new F()`) and
 * identifier value/type reference sites in one source file.
 */
export function collectAstSites(
  sourceFile: TsAstNode,
  starts: number[],
  text: string,
  sk: Record<string, number>,
): CollectedSites {
  const calls: CollectedSites['calls'] = [];
  const refs: CollectedSites['refs'] = [];

  const isDeclName = (node: TsAstNode, parent: TsAstNode): boolean => {
    if (!parent) return false;
    if (parent.name === node) {
      return (
        parent.kind === sk.FunctionDeclaration ||
        parent.kind === sk.ClassDeclaration ||
        parent.kind === sk.MethodDeclaration ||
        parent.kind === sk.InterfaceDeclaration ||
        parent.kind === sk.EnumDeclaration ||
        parent.kind === sk.TypeAliasDeclaration ||
        parent.kind === sk.VariableDeclaration ||
        parent.kind === sk.Parameter ||
        parent.kind === sk.BindingElement ||
        parent.kind === sk.PropertyDeclaration ||
        parent.kind === sk.PropertyAssignment ||
        parent.kind === sk.PropertySignature ||
        parent.kind === sk.MethodSignature ||
        parent.kind === sk.ImportSpecifier ||
        parent.kind === sk.ImportClause ||
        parent.kind === sk.NamespaceImport ||
        parent.kind === sk.ExportSpecifier ||
        parent.kind === sk.TypeParameter
      );
    }
    return (
      parent.kind === sk.ImportSpecifier ||
      parent.kind === sk.ImportClause ||
      parent.kind === sk.NamespaceImport ||
      parent.kind === sk.ExportSpecifier
    );
  };

  const visit = (node: TsAstNode, parent: TsAstNode): undefined => {
    if (node.kind === sk.ImportDeclaration) return undefined;

    if (node.kind === sk.CallExpression || node.kind === sk.NewExpression) {
      if (node.expression?.kind !== sk.ImportKeyword) {
        const target = unwrapExpression(node.expression, sk);
        const callee =
          target?.kind === sk.Identifier
            ? target
            : target?.kind === sk.PropertyAccessExpression
              ? target.name
              : null;
        if (callee?.text) {
          calls.push({
            call: node,
            callee,
            calleeName: callee.text,
            line: nodeLine(starts, text, callee),
          });
        }
      }
    } else if (node.kind === sk.Identifier && !isDeclName(node, parent)) {
      // Collect identifiers used in value or type reference positions (excluding direct call callees).
      const isDirectCallee =
        (parent?.kind === sk.CallExpression || parent?.kind === sk.NewExpression) &&
        parent.expression === node;
      const isMemberCallee =
        parent?.kind === sk.PropertyAccessExpression &&
        parent.name === node &&
        (parent.parent?.kind === sk.CallExpression || parent.parent?.kind === sk.NewExpression) &&
        parent.parent.expression === parent;
      if (!isDirectCallee && !isMemberCallee) {
        const interesting =
          parent?.kind === sk.TypeReference ||
          parent?.kind === sk.ExpressionWithTypeArguments ||
          parent?.kind === sk.CallExpression ||
          parent?.kind === sk.NewExpression ||
          parent?.kind === sk.PropertyAssignment ||
          parent?.kind === sk.ShorthandPropertyAssignment ||
          parent?.kind === sk.VariableDeclaration ||
          parent?.kind === sk.ReturnStatement ||
          parent?.kind === sk.ArrayLiteralExpression;
        if (interesting) {
          refs.push({ node, line: nodeLine(starts, text, node) });
        }
      }
    }

    node.forEachChild((child: TsAstNode) => visit(child, node));
    return undefined;
  };

  sourceFile.forEachChild((child: TsAstNode) => visit(child, sourceFile));
  return { calls, refs };
}
