/**
 * Cuts a source file into one body per symbol, along the spans the parser
 * already took from the syntax tree (cAST-style: a chunk is a declaration, not
 * a window of lines). A function owns everything inside it, locals and nested
 * functions included; a class owns what its methods do not; lines outside every
 * symbol belong to the file.
 *
 * (`ast-chunker.ts` finds blocks by regex and brace counting over TypeScript
 * only, so it is not used here.)
 */

import { isAnonymousClosure } from '../storage/anonymous-closure.js';
import { SYMBOL_NODE_LABELS } from '../types.js';

/** About what the embedding model reads in one go. */
const MAX_CHUNK_CHARS = 1600;
/** A longer line is minified or generated; only its start is kept. */
const MAX_LINE_CHARS = 400;

const CALLABLE = new Set(['Function', 'Method', 'Constructor']);
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#(?!!)|--|@)/;
const IMPORT_START = /^\s*(import[\s{]|from\s+\S+\s+import\s|(export\s+(type\s+)?[*{].*\bfrom\b))/;

export interface OwnerSpan {
  id: string;
  label: string;
  name: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
}

export interface BodyChunk {
  nodeId: string;
  startLine: number;
  text: string;
}

/** Symbols that own lines: every one that is not declared inside a callable. */
function owners(spans: OwnerSpan[]): OwnerSpan[] {
  const sorted = spans
    .filter((s) => SYMBOL_NODE_LABELS.has(s.label as never) && !isAnonymousClosure(s))
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  const kept: OwnerSpan[] = [];
  let callableEnd = 0;
  for (const s of sorted) {
    if (s.endLine <= callableEnd) continue;
    kept.push(s);
    if (CALLABLE.has(s.label)) callableEnd = s.endLine;
  }
  return kept;
}

/** Marks which lines are part of an `import` / re-export statement. */
function importLines(lines: string[]): boolean[] {
  const marked: boolean[] = new Array(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (!IMPORT_START.test(lines[i])) continue;
    marked[i] = true;
    // `import {` … `} from 'x'`
    if (!lines[i].includes('{') || lines[i].includes('}')) continue;
    while (i + 1 < lines.length) {
      marked[++i] = true;
      if (lines[i].includes('}')) break;
    }
  }
  return marked;
}

/**
 * The text each node owns, in windows of about {@link MAX_CHUNK_CHARS}. `fileId`
 * receives the lines no symbol claims (null drops them).
 */
export function bodiesByOwner(
  lines: string[],
  spans: OwnerSpan[],
  fileId: string | null,
): BodyChunk[] {
  const owner: (string | null)[] = new Array(lines.length).fill(fileId);
  const imports = importLines(lines);
  imports.forEach((isImport, i) => {
    if (isImport) owner[i] = null;
  });
  // Outer spans come first, so a method overwrites its share of the class.
  for (const s of owners(spans)) {
    let first = Math.max(0, s.startLine - 1);
    // The comment block and decorators above a declaration describe it.
    while (first > 0 && owner[first - 1] !== null && COMMENT_LINE.test(lines[first - 1])) first--;
    for (let i = first; i < Math.min(s.endLine, lines.length); i++) owner[i] = s.id;
  }

  const chunks: BodyChunk[] = [];
  const open = new Map<string, BodyChunk>();
  for (let i = 0; i < lines.length; i++) {
    const id = owner[i];
    if (id === null || lines[i].trim() === '') continue;
    const line = lines[i].slice(0, MAX_LINE_CHARS);
    const chunk = open.get(id);
    if (chunk && chunk.text.length + line.length < MAX_CHUNK_CHARS) {
      chunk.text += `\n${line}`;
    } else {
      const next = { nodeId: id, startLine: i + 1, text: line };
      open.set(id, next);
      chunks.push(next);
    }
  }
  return chunks;
}
