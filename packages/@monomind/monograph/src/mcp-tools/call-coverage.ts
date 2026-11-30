/**
 * Which languages have call edges, and the notice an answer about a symbol of
 * any other carries (#883): "0 callers" there says nothing about the code.
 * The README's "Call edge support" matrix and its test are the evidence.
 */

import { extname } from 'node:path';
import type Database from 'better-sqlite3';
import { getLanguageForExt, isSupportedExtension } from '../parsers/loader.js';
import { isSupportedExt as hasCallExtractor } from '../pipeline/phases/call-site-extractors.js';
import { resolveNode } from './resolve-node.js';

/** `getLanguageForExt` ids of the languages that can need the notice. */
const LANGUAGE_NAMES: Record<string, string> = {
  python: 'Python',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  ruby: 'Ruby',
  swift: 'Swift',
  php: 'PHP',
  vue: 'Vue',
  kotlin: 'Kotlin',
  dart: 'Dart',
  scala: 'Scala',
  lua: 'Lua',
  zig: 'Zig',
  powershell: 'PowerShell',
  elixir: 'Elixir',
};

/** Read, but the usual ways to call a function resolve to nothing. */
const NOTHING_RESOLVES = new Set(['go']);

/** Read in part: what is missed. */
const GAPS: Record<string, string> = {
  python:
    '`obj.method()` on an object of another file and an inherited `self.method()` are at most a guess',
  java: 'bare `m()` calls yield no edge, and `object.m()` at most a guess',
  rust: 'bare `f()` and `path::f()` calls yield no edge',
};

/** The notice for a symbol declared in `filePath`; null when nothing needs saying. */
export function callCoverageNotice(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  if (!isSupportedExtension(ext)) return null;
  const language = getLanguageForExt(ext);
  const name = LANGUAGE_NAMES[language] ?? language;
  if (!hasCallExtractor(ext) || NOTHING_RESOLVES.has(language)) {
    return `Note: call edges are not extracted for ${name}, so callers and callees are missing or incomplete here: an empty list or a LOW risk does not mean the symbol is unused.`;
  }
  const gap = GAPS[language];
  return gap
    ? `Note: call edges are only partly extracted for ${name} (${gap}), so callers and callees may be missing.`
    : null;
}

/**
 * The notice for the symbol an impact or context query names, resolved the way
 * those tools resolve it. Null when the query names no single symbol.
 */
export function getCallCoverageNotice(
  db: Database.Database,
  input: { name?: string; filePath?: string; nodeId?: string },
): string | null {
  const path = resolveNode(db, input).row?.file_path;
  return typeof path === 'string' ? callCoverageNotice(path) : null;
}
