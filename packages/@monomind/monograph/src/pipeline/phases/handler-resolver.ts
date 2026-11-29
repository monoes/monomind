// Which symbol a route or tool declaration names as its handler (#884). Only a
// name the source states is followed; an inline function stays unresolved.

import type Database from 'better-sqlite3';

const HANDLER_LABELS = "('Function', 'Method', 'Variable', 'Const', 'Class')";
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const NOT_NAMES = new Set(['async', 'function', 'await', 'new', 'null', 'undefined', 'this']);
/** How far to look for the end of a call's arguments. */
const MAX_CALL_LENGTH = 20_000;

export interface HandlerTarget {
  id: string;
  /** Declared in an imported file rather than the declaring one. */
  imported: boolean;
}

export type HandlerResolver = (filePath: string, expression: string) => HandlerTarget | undefined;

/** A bare or dotted name, as opposed to a call, a literal or a function. */
export function isHandlerName(expression: string): boolean {
  return IDENTIFIER_RE.test(expression) && !NOT_NAMES.has(expression);
}

/**
 * Resolves the last segment of a name in the declaring file, then in the files
 * it imports. A name with more than one imported declaration is left unresolved.
 * Import edges must already be written.
 */
export function createHandlerResolver(db: Database.Database): HandlerResolver {
  const local = db.prepare(
    `SELECT id FROM nodes WHERE file_path = ? AND name = ? AND label IN ${HANDLER_LABELS}
     ORDER BY label NOT IN ('Function', 'Method'), start_line LIMIT 1`,
  );
  const imported = db.prepare(
    `SELECT DISTINCT n.id FROM nodes f
     JOIN edges e ON e.source_id = f.id AND e.relation = 'IMPORTS'
     JOIN nodes t ON t.id = e.target_id
     JOIN nodes n ON n.file_path = t.file_path AND n.name = ? AND n.label IN ${HANDLER_LABELS}
     WHERE f.file_path = ? AND f.label = 'File' LIMIT 2`,
  );
  return (filePath, expression) => {
    const name = expression.slice(expression.lastIndexOf('.') + 1);
    const here = local.get(filePath, name) as { id: string } | undefined;
    if (here) return { id: here.id, imported: false };
    const there = imported.all(name, filePath) as { id: string }[];
    return there.length === 1 ? { id: there[0].id, imported: true } : undefined;
  };
}

/**
 * The top-level arguments of the call whose `(` is at `open`, trimmed; null when
 * the call does not end within reach. Strings and comments are skipped over.
 */
export function callArguments(source: string, open: number): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let current = '';
  const end = Math.min(source.length, open + MAX_CALL_LENGTH);
  for (let i = open; i < end; i++) {
    const c = source[i];
    if (c === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const close = source.indexOf(source[i + 1] === '/' ? '\n' : '*/', i + 2);
      if (close < 0) return null;
      i = source[i + 1] === '/' ? close : close + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < end && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      current += source.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      if (depth === 1) continue;
    } else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        args.push(current.trim());
        return args.filter((a) => a !== '');
      }
    } else if (c === ',' && depth === 1) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += c;
  }
  return null;
}

/** The 1-based line of an offset in `source`. */
export function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = source.indexOf('\n'); i >= 0 && i < offset; i = source.indexOf('\n', i + 1)) line++;
  return line;
}
