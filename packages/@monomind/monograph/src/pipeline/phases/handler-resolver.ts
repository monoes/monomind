// Which symbol a route or tool declaration names as its handler (#884). Only a
// name the source states is followed; an inline function stays unresolved.

import type Database from 'better-sqlite3';

const HANDLER_LABELS = "('Function', 'Method', 'Variable', 'Const', 'Class')";
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const NOT_NAMES = new Set(['async', 'function', 'await', 'new', 'null', 'undefined', 'this']);
/** How far to look for the end of a call's arguments. */
const MAX_CALL_LENGTH = 20_000;

/** The edge's reason when the handler is the one function an inline handler forwards to. */
export const FORWARDED_REASON = 'inline handler that only forwards its arguments to it';

/** The edge's reason when the handler is the one function a wrapper call is given. */
export const WRAPPED_REASON = 'handler passed through a wrapper call';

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

/** Where a source text starts and ends, as offsets into the file it was cut from. */
export interface SourceSpan {
  text: string;
  start: number;
  end: number;
}

/** The index after the string or comment starting at `i`, or null when `i` starts neither. */
function skipLiteral(source: string, i: number, end: number): number | null | undefined {
  const c = source[i];
  if (c === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
    const close = source.indexOf(source[i + 1] === '/' ? '\n' : '*/', i + 2);
    if (close < 0) return undefined;
    return source[i + 1] === '/' ? close : close + 1;
  }
  if (c === "'" || c === '"' || c === '`') {
    let j = i + 1;
    while (j < end && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
    return j;
  }
  return null;
}

/**
 * The top-level arguments of the call whose `(` is at `open`, with where each
 * one sits; null when the call does not end within reach. Strings and comments
 * are skipped over.
 */
export function callArgumentSpans(source: string, open: number): SourceSpan[] | null {
  const args: SourceSpan[] = [];
  let depth = 0;
  let from = open + 1;
  const end = Math.min(source.length, open + MAX_CALL_LENGTH);
  const push = (to: number) => {
    const raw = source.slice(from, to);
    const text = raw.trim();
    // A comment before the argument is not part of its text.
    if (text !== '') args.push({ text, start: from + raw.indexOf(text), end: to });
  };
  for (let i = open; i < end; i++) {
    const c = source[i];
    const skipped = skipLiteral(source, i, end);
    if (skipped === undefined) return null;
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
    } else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        push(i);
        return args;
      }
    } else if (c === ',' && depth === 1) {
      push(i);
      from = i + 1;
    }
  }
  return null;
}

/** The top-level arguments of the call whose `(` is at `open`, trimmed; null when it does not end within reach. */
export function callArguments(source: string, open: number): string[] | null {
  return callArgumentSpans(source, open)?.map((a) => a.text) ?? null;
}

/**
 * The value written after a `:` at `from` (an object property), up to the `,` or
 * closing bracket that ends it; null when it does not end within reach.
 */
export function valueSpanAt(source: string, from: number): SourceSpan | null {
  let depth = 0;
  const end = Math.min(source.length, from + MAX_CALL_LENGTH);
  for (let i = from; i < end; i++) {
    const c = source[i];
    const skipped = skipLiteral(source, i, end);
    if (skipped === undefined) return null;
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}' || c === ',') {
      if (depth === 0) return spanOf(source, from, i);
      if (c !== ',') depth--;
    }
  }
  return null;
}

function spanOf(source: string, from: number, to: number): SourceSpan | null {
  const raw = source.slice(from, to);
  const text = raw.trim();
  return text === '' ? null : { text, start: from + raw.indexOf(text), end: to };
}

export interface InlineHandler {
  /** First and last line of the function. */
  startLine: number;
  endLine: number;
  /** The one function it only calls with its own arguments, when that is all it does. */
  delegate?: string;
}

const ARROW_RE =
  /^(?:async\s+)?(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*(?::\s*[^=]+)?=>\s*([\s\S]*)$/;
const FUNCTION_RE =
  /^(?:async\s+)?function\s*\*?\s*[\w$]*\s*\(([^()]*)\)\s*(?::\s*[^{]+)?(\{[\s\S]*)$/;
const CALL_RE = /^(?:return\s+)?(?:await\s+)?(?:this\.)?([A-Za-z_$][\w$]*)\s*\(/;

/** Parameter names of a parameter list, without types or defaults. */
function parameterNames(list: string): string[] {
  return list
    .split(',')
    .map((p) => /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(p)?.[1])
    .filter((p): p is string => p !== undefined);
}

/**
 * Whether an argument or property value is a function written in place, and
 * the one function it forwards to when its whole body is a single call that
 * passes on only its own parameters (`async (req, res) => { await this.run(req, res); }`).
 * Anything else it does stays in the function: calls inside it are not traced to it.
 */
export function parseInlineHandler(span: SourceSpan, source: string): InlineHandler | null {
  let params: string[];
  let body: string;
  const arrow = ARROW_RE.exec(span.text);
  const fn = arrow ? null : FUNCTION_RE.exec(span.text);
  if (arrow) {
    params = arrow[1] !== undefined ? parameterNames(arrow[1]) : [arrow[2]!];
    body = arrow[3]!;
  } else if (fn) {
    params = parameterNames(fn[1]!);
    body = fn[2]!;
  } else {
    return null;
  }
  const inline: InlineHandler = {
    startLine: lineOf(source, span.start),
    endLine: lineOf(source, Math.max(span.start, span.end - 1)),
  };
  const delegate = forwardedTo(body.trim(), params);
  return delegate ? { ...inline, delegate } : inline;
}

/** The name a body consisting of one call to it, passing parameters only, forwards to. */
function forwardedTo(body: string, params: string[]): string | undefined {
  let text = body;
  if (text.startsWith('{')) {
    if (!text.endsWith('}')) return undefined;
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/;\s*$/, '').trim();
  const call = CALL_RE.exec(text);
  if (!call) return undefined;
  const open = call[0].length - 1;
  const args = callArgumentSpans(text, open);
  // The call must be the whole body: its closing parenthesis ends the text.
  if (!args || (args.at(-1)?.end ?? open + 1) !== text.length - 1) {
    return undefined;
  }
  if (!args.every((a) => params.includes(a.text))) return undefined;
  return isHandlerName(call[1]!) ? call[1] : undefined;
}

/** The name `wrap(name)` or `wrap(name as Type)` is given: a call with that one handler as its only argument. */
export function wrappedHandler(text: string): string | undefined {
  const call = /^[A-Za-z_$][\w$.]*\s*\(/.exec(text);
  if (!call) return undefined;
  const open = call[0].length - 1;
  const args = callArgumentSpans(text, open);
  if (args?.length !== 1 || args[0]!.end !== text.length - 1) return undefined;
  const name = args[0]!.text.replace(/\s+as\s[\s\S]*$/, '').trim();
  return isHandlerName(name) ? name : undefined;
}

/** The 1-based line of an offset in `source`. */
export function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = source.indexOf('\n'); i >= 0 && i < offset; i = source.indexOf('\n', i + 1)) line++;
  return line;
}
