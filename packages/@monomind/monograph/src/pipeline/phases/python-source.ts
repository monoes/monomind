// ── What a Python file imports and declares ──────────────────────────────────
// Read as text: strings and comments are blanked first, and statements are
// taken line by logical line, so a bracketed import reads like any other.

/** One name an import statement binds. */
export interface PyImport {
  /** The name bound; for `import a.b.c` without `as`, the dotted name. */
  local: string;
  /** The module as written, leading dots included. */
  module: string;
  /** The name taken from it (`from m import name`); absent for `import m`. */
  name?: string;
  /** Source offsets of the function the import is in; absent at module level. */
  range?: [number, number];
}

/** A function and the names its parameters and assignments bind. */
export interface PyScope {
  range: [number, number];
  names: Set<string>;
}

export interface PySource {
  imports: PyImport[];
  /** Modules imported with `*` at module level. */
  stars: string[];
  /** Names the module itself defines at module level. */
  defines: Set<string>;
  functions: PyScope[];
}

/** The quote opened at `at`, and whether its prefix makes it an f-string. */
function quoteAt(source: string, at: number): { quote: string; formatted: boolean } {
  const char = source[at]!;
  const quote = source.startsWith(char.repeat(3), at) ? char.repeat(3) : char;
  const prefix = /(?:^|\W)([rbu]?f[rb]?)$/i.exec(source.slice(Math.max(0, at - 3), at));
  return { quote, formatted: prefix !== null };
}

/**
 * The source with comments and the text of strings blanked, offsets and lines
 * kept. The expressions of an f-string are code and stay.
 */
export function maskPython(source: string): string {
  const out = source.split('');
  const blank = (at: number): void => {
    if (at < out.length && out[at] !== '\n') out[at] = ' ';
  };
  let at = 0;
  while (at < source.length) {
    const char = source[at];
    if (char === '#') {
      while (at < source.length && source[at] !== '\n') blank(at++);
      continue;
    }
    if (char !== '"' && char !== "'") {
      at++;
      continue;
    }
    const { quote, formatted } = quoteAt(source, at);
    let depth = 0;
    for (at += quote.length; at < source.length; at++) {
      const inner = source[at]!;
      if (depth === 0 && source.startsWith(quote, at)) break;
      if (quote.length === 1 && inner === '\n') break;
      if (formatted && inner === '{' && (depth > 0 || source[at + 1] !== '{')) depth++;
      else if (formatted && inner === '}' && depth > 0) depth--;
      else if (depth > 0) continue;
      else if (inner === '\\' || (formatted && inner === '{')) {
        blank(at);
        blank(++at);
      } else blank(at);
    }
    at += quote.length;
  }
  return out.join('');
}

interface Statement {
  text: string;
  indent: number;
  offset: number;
}

/** The logical lines of masked source: bracketed and `\`-continued lines joined. */
function statements(masked: string): Statement[] {
  const found: Statement[] = [];
  let open: Statement | undefined;
  let depth = 0;
  let offset = 0;
  for (const line of masked.split('\n')) {
    const trimmed = line.trimEnd();
    const continued = trimmed.endsWith('\\');
    const text = continued ? trimmed.slice(0, -1) : line;
    if (open) open.text += ` ${text.trim()}`;
    else if (text.trim()) {
      const indent = text.length - text.trimStart().length;
      open = { text: text.trim(), indent, offset };
    }
    for (const char of text) {
      if (char === '(' || char === '[' || char === '{') depth++;
      else if ((char === ')' || char === ']' || char === '}') && depth > 0) depth--;
    }
    if (open && depth === 0 && !continued) {
      found.push(open);
      open = undefined;
    }
    offset += line.length + 1;
  }
  return open ? [...found, open] : found;
}

/** The imports one statement makes; empty for any other statement. */
function importsOf(text: string): { imports: PyImport[]; star?: string } {
  const from = /^from\s+(\.*[\w.]*)\s*\bimport\b\s*(.+)$/.exec(text);
  const plain = from ? null : /^import\s+(.+)$/.exec(text);
  const list = (from?.[2] ?? plain?.[1] ?? '').replace(/[()]/g, ' ').split(';')[0]!;
  if (from && list.trim() === '*') return { imports: [], star: from[1]! };
  const imports = list.split(',').flatMap((part): PyImport[] => {
    const match = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
    if (!match) return [];
    const [, name, alias] = match;
    if (from) return [{ local: alias ?? name!, module: from[1]!, name: name! }];
    return [{ local: alias ?? name!, module: name! }];
  });
  return { imports };
}

/** The names a `def` line's parameters bind. */
function parametersOf(text: string): string[] {
  const list = text.slice(text.indexOf('(') + 1);
  // Drop annotations and defaults that hold commas of their own.
  let flat = list;
  for (let before = ''; before !== flat; ) {
    before = flat;
    flat = flat.replace(/\[[^[\]]*\]|\([^()]*\)|\{[^{}]*\}/g, '');
  }
  return flat
    .split(')')[0]!
    .split(',')
    .flatMap((part) => /^\s*\**\s*(\w+)/.exec(part)?.[1] ?? []);
}

/** The names an assignment, loop or `with` binds. */
function assignedBy(text: string): string[] {
  const target =
    /^\(?([\w\s,*]+?)\)?\s*(?::[^=]+)?=(?!=)/.exec(text)?.[1] ??
    /^(?:async\s+)?for\s+\(?([\w\s,*]+?)\)?\s+in\b/.exec(text)?.[1];
  const named = [...text.matchAll(/\bas\s+(\w+)\s*(?=[:,)])/g)].map((m) => m[1]!);
  return [...(target?.match(/\w+/g) ?? []), ...named];
}

const DECLARATION = /^(?:async\s+)?(def|class)\s+(\w+)/;

export function readPythonSource(source: string): PySource {
  const read: PySource = { imports: [], stars: [], defines: new Set(), functions: [] };
  /** The `def`s and `class`es around the current statement. */
  const open: { indent: number; scope?: PyScope }[] = [];
  const close = (indent: number, offset: number): void => {
    while (open.length > 0 && open[open.length - 1]!.indent >= indent) {
      const { scope } = open.pop()!;
      if (scope) scope.range[1] = offset;
    }
  };
  for (const { text, indent, offset } of statements(maskPython(source))) {
    close(indent, offset);
    const top = open.length === 0;
    const scope = [...open].reverse().find((block) => block.scope)?.scope;
    const declared = DECLARATION.exec(text);
    if (declared) {
      const [, kind, name] = declared;
      if (top) read.defines.add(name!);
      if (kind === 'def') {
        const names = new Set(parametersOf(text));
        const inner: PyScope = { range: [offset, source.length], names };
        read.functions.push(inner);
        open.push({ indent, scope: inner });
      } else open.push({ indent });
      continue;
    }
    const { imports, star } = importsOf(text);
    if (star !== undefined && top) read.stars.push(star);
    if (imports.length > 0) {
      // A function's range is known once it closes, so share the array.
      read.imports.push(...imports.map((i) => (scope ? { ...i, range: scope.range } : i)));
      continue;
    }
    for (const name of assignedBy(text)) {
      if (top) read.defines.add(name);
      else if (open[open.length - 1]?.scope) scope!.names.add(name);
    }
  }
  return read;
}
