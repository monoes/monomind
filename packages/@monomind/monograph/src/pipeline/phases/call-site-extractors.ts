// ── Call site extraction by language ──────────────────────────────────────────
// JavaScript and TypeScript sites come from the syntax tree (`CallRecord`, #874);
// the other languages are still read with regexes.

import type { ModuleRecord } from '../../parsers/module-record.js';
import type { TypeRef } from '../../parsers/type-record.js';
import { maskPython } from './python-source.js';

export interface CallSite {
  callerFileNodeId: string;
  callerFilePath: string;
  calleeRaw: string;
  form: 'method' | 'direct' | 'dynamic';
  receiverName?: string;
  methodName?: string;
  /** What the receiver is, as far as the file says. */
  type?: TypeRef;
  /** A bare call of a parameter or a variable that holds no declared function. */
  local?: boolean;
  /**
   * Lines of the function symbol the syntax tree puts the call in, null at module
   * level; absent for languages read with regexes.
   */
  within?: [number, number] | null;
  /**
   * Source offset of the call, used by scope resolution to find
   * the function enclosing this call. Without it every CALLS edge is
   * attributed to the containing File, which makes a function look "used" by
   * its own file just for being declared there — see the dead-code masking
   * described in graph/dead-code.ts.
   */
  offset?: number;
}

// ── Language keyword sets ────────────────────────────────────────────────────

const PY_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'with',
  'return',
  'def',
  'class',
  'import',
  'from',
  'raise',
  'yield',
  'lambda',
  'await',
  'async',
  'del',
  'pass',
  'assert',
  'except',
  'elif',
  'else',
  'not',
  'and',
  'or',
  'in',
  'is',
  'print',
]);

const GO_KEYWORDS = new Set([
  'if',
  'for',
  'range',
  'return',
  'func',
  'type',
  'var',
  'const',
  'import',
  'package',
  'go',
  'defer',
  'select',
  'case',
  'default',
  'break',
  'continue',
  'goto',
  'fallthrough',
  'chan',
  'map',
  'struct',
  'interface',
  'make',
  'new',
  'len',
  'cap',
  'append',
  'delete',
  'panic',
  'recover',
  'close',
  'switch',
  'else',
]);

const JAVA_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'return',
  'class',
  'interface',
  'enum',
  'new',
  'extends',
  'implements',
  'import',
  'package',
  'throw',
  'throws',
  'catch',
  'try',
  'finally',
  'static',
  'final',
  'abstract',
  'public',
  'private',
  'protected',
  'void',
  'break',
  'continue',
  'default',
  'else',
  'instanceof',
  'this',
  'super',
]);

const RUST_KEYWORDS = new Set([
  'if',
  'let',
  'for',
  'while',
  'loop',
  'match',
  'return',
  'fn',
  'struct',
  'enum',
  'trait',
  'impl',
  'use',
  'mod',
  'pub',
  'super',
  'self',
  'type',
  'where',
  'in',
  'as',
  'mut',
  'ref',
  'move',
  'async',
  'await',
  'dyn',
  'extern',
  'crate',
  'static',
  'const',
  'unsafe',
  'break',
  'continue',
  'else',
]);

// ── Extension sets ───────────────────────────────────────────────────────────

export const TS_JS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx']);
export const CJS_MJS_EXTS = new Set(['.cjs', '.mjs']);
const PY_EXTS = new Set(['.py']);
const GO_EXTS = new Set(['.go']);
const JAVA_EXTS = new Set(['.java']);
const RUST_EXTS = new Set(['.rs']);

export function isSupportedExt(ext: string): boolean {
  return (
    TS_JS_EXTS.has(ext) ||
    CJS_MJS_EXTS.has(ext) ||
    PY_EXTS.has(ext) ||
    GO_EXTS.has(ext) ||
    JAVA_EXTS.has(ext) ||
    RUST_EXTS.has(ext)
  );
}

// ── Generic extractor for languages with method.call and direct() patterns ──

function extractSimpleCallSites(
  source: string,
  filePath: string,
  fileNodeId: string,
  keywords: Set<string>,
  directCharClass = '[A-Za-z_][\\w]*',
): CallSite[] {
  const sites: CallSite[] = [];
  const methodPattern = /(\w+)\.(\w+)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = methodPattern.exec(source)) !== null) {
    sites.push({
      offset: m.index,
      callerFileNodeId: fileNodeId,
      callerFilePath: filePath,
      calleeRaw: `${m[1]}.${m[2]}`,
      form: 'method',
      receiverName: m[1],
      methodName: m[2],
    });
  }
  const directPattern = new RegExp(`(?<![.[\\w])(${directCharClass})\\s*\\(`, 'g');
  while ((m = directPattern.exec(source)) !== null) {
    const name = m[1]!;
    if (keywords.has(name)) continue;
    sites.push({
      offset: m.index,
      callerFileNodeId: fileNodeId,
      callerFilePath: filePath,
      calleeRaw: name,
      form: 'direct',
    });
  }
  return sites;
}

export function extractGoCallSites(
  source: string,
  filePath: string,
  fileNodeId: string,
): CallSite[] {
  return extractSimpleCallSites(source, filePath, fileNodeId, GO_KEYWORDS);
}

export function extractJavaCallSites(
  source: string,
  filePath: string,
  fileNodeId: string,
): CallSite[] {
  return extractSimpleCallSites(source, filePath, fileNodeId, JAVA_KEYWORDS, '[A-Za-z_$][\\w$]*');
}

export function extractRustCallSites(
  source: string,
  filePath: string,
  fileNodeId: string,
): CallSite[] {
  return extractSimpleCallSites(source, filePath, fileNodeId, RUST_KEYWORDS);
}

function recordedCallSites(
  record: ModuleRecord | undefined,
  filePath: string,
  fileNodeId: string,
): CallSite[] {
  return (record?.calls ?? []).map((call) => {
    const written = call.method ? `${call.receiver ?? '?'}.${call.name}` : call.name;
    return {
      offset: call.at,
      callerFileNodeId: fileNodeId,
      callerFilePath: filePath,
      calleeRaw: call.isNew ? `new ${written}` : written,
      form: call.name === '' ? 'dynamic' : call.method ? 'method' : 'direct',
      receiverName: call.receiver,
      methodName: call.name || undefined,
      type: call.type,
      local: call.local,
      within: call.within ?? null,
    };
  });
}

// ── Main extractor: dispatches by file extension ─────────────────────────────

export function extractCallSites(
  source: string,
  filePath: string,
  fileNodeId: string,
  ext: string,
  record?: ModuleRecord,
): CallSite[] {
  if (GO_EXTS.has(ext)) return extractGoCallSites(source, filePath, fileNodeId);
  if (JAVA_EXTS.has(ext)) return extractJavaCallSites(source, filePath, fileNodeId);
  if (RUST_EXTS.has(ext)) return extractRustCallSites(source, filePath, fileNodeId);

  if (TS_JS_EXTS.has(ext) || CJS_MJS_EXTS.has(ext)) {
    return recordedCallSites(record, filePath, fileNodeId);
  }

  const sites: CallSite[] = [];

  if (PY_EXTS.has(ext)) {
    // Comments and strings call nothing.
    const code = maskPython(source);
    // The receiver as written (`a.b`), which may be a module's dotted name.
    const methodPattern = /\b((?:\w+\.)*\w+)\.(\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = methodPattern.exec(code)) !== null) {
      sites.push({
        offset: m.index,
        callerFileNodeId: fileNodeId,
        callerFilePath: filePath,
        calleeRaw: `${m[1]}.${m[2]}`,
        form: 'method',
        receiverName: m[1],
        methodName: m[2],
      });
    }

    // Not the name a `def` or `class` declares.
    const directPattern = /(?<![.[\w]|\b(?:def|class)\s+)([A-Za-z_][\w]*)\s*\(/g;
    while ((m = directPattern.exec(code)) !== null) {
      const name = m[1];
      if (PY_KEYWORDS.has(name)) continue;
      sites.push({
        offset: m.index,
        callerFileNodeId: fileNodeId,
        callerFilePath: filePath,
        calleeRaw: name,
        form: 'direct',
        methodName: name,
      });
    }
  }

  return sites;
}
