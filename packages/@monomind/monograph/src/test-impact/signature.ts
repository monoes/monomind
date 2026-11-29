// ── The signature of a declaration, as text to compare (#889) ────────────────

/** Labels whose whole declaration is their contract: a member change breaks users. */
const WHOLE_DECLARATION = new Set(['Interface', 'Enum', 'Trait', 'TypeAlias']);

interface Scan {
  /** The code without comments, whitespace collapsed outside strings. */
  text: string;
  /** Offset in `text` where the body starts, or its length. */
  bodyAt: number;
}

/** A `{` after one of these opens a type or a value, not a body. */
const OPENS_TYPE = /(?:[:|&<,]|\bextends|\bimplements)\s*$/;

function scan(source: string, python: boolean): Scan {
  let text = '';
  let bodyAt = -1;
  // Open brackets before the body: parentheses, square, angle and type braces.
  let depth = 0;
  const emit = (value: string) => {
    text += value;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    const next = source[i + 1];
    if (python ? c === '#' : c === '/' && next === '/') {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
      continue;
    }
    if (!python && c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 1;
      if (text && !text.endsWith(' ')) emit(' ');
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < source.length && source[j] !== c && (c === '`' || source[j] !== '\n')) {
        j += source[j] === '\\' ? 2 : 1;
      }
      // A lone quote (a Rust lifetime) is ordinary code.
      if (source[j] === c) {
        emit(source.slice(i, j + 1));
        i = j;
        continue;
      }
    }
    if (/\s/.test(c)) {
      if (text && !text.endsWith(' ')) emit(' ');
      continue;
    }
    if (bodyAt < 0) {
      if (c === '(' || c === '[' || c === '<') depth++;
      else if (c === ')' || c === ']') depth--;
      else if (c === '>' && source[i - 1] !== '=' && source[i - 1] !== '-') depth--;
      else if (c === '{') {
        if (!python && depth <= 0 && !OPENS_TYPE.test(text)) bodyAt = text.length;
        else depth++;
      } else if (c === '}') depth--;
      else if (depth <= 0) {
        if (python ? c === ':' : c === ';') bodyAt = text.length;
        // An arrow ends an arrow function's signature; in `function` and
        // method declarations it is part of a type.
        else if (c === '=' && next === '>' && /=\s*(async\b)?\s*(<.*>)?\s*[\w$(]/.test(text)) {
          bodyAt = text.length;
        }
      }
    }
    emit(c);
  }
  return { text, bodyAt: bodyAt < 0 ? text.length : bodyAt };
}

/**
 * The contract of a declaration: its text up to the body (all of it for an
 * interface or enum), without comments, layout, trailing commas or `export`.
 */
export function signatureText(source: string, label: string, path: string): string {
  const { text, bodyAt } = scan(source, /\.pyi?$/.test(path));
  const head = WHOLE_DECLARATION.has(label) ? text : text.slice(0, bodyAt);
  return head
    .replace(/ ?([(){}[\]<>,:;=|&?]) ?/g, '$1')
    .replace(/,(?=[)\]}>])/g, '')
    .replace(/^\s*(?:export\s+)?(?:default\s+)?/, '')
    .replace(/[;\s]+$/, '');
}
