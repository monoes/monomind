/**
 * The symbol strings of SCIP (#891): `<scheme> <manager> <package> <version>
 * <descriptor>+`, or `local <id>`. Only the last descriptor is read, for the
 * name of the symbol the graph is asked for. Grammar: the comment above
 * `message Symbol` in scip.proto.
 */

export interface SymbolName {
  /** The last descriptor's name, with backtick escapes undone. */
  name: string;
  /** The descriptor before it, the owner of a member (a class for a method). */
  owner?: string;
  /** What the last descriptor is: `method`, `type`, `term`, `namespace`, ... */
  kind: 'namespace' | 'type' | 'term' | 'method' | 'meta' | 'macro' | 'parameter' | 'typeParameter';
}

/** Symbols that live in one document only, named `local <id>`. */
export const isLocalSymbol = (symbol: string): boolean => symbol.startsWith('local ');

/** The text after the package part, where the descriptors start. Spaces in fields are doubled. */
function descriptorsOf(symbol: string): string | null {
  let fields = 0;
  for (let i = 0; i < symbol.length; i++) {
    if (symbol[i] !== ' ') continue;
    if (symbol[i + 1] === ' ') {
      i++; // an escaped space inside a field
      continue;
    }
    if (++fields === 4) return symbol.slice(i + 1);
  }
  return null;
}

interface Parsed {
  name: string;
  kind: SymbolName['kind'];
}

/** The descriptors of `text`, in order. Null when the text is not valid. */
function parseDescriptors(source: string): Parsed[] | null {
  const out: Parsed[] = [];
  let i = 0;
  const n = source.length;
  const readName = (): string | null => {
    if (source[i] === '`') {
      let name = '';
      i++;
      while (i < n) {
        if (source[i] === '`') {
          if (source[i + 1] === '`') {
            name += '`';
            i += 2;
            continue;
          }
          i++;
          return name;
        }
        name += source[i++];
      }
      return null;
    }
    const start = i;
    while (i < n && /[A-Za-z0-9_+\-$]/.test(source[i]!)) i++;
    return i > start ? source.slice(start, i) : null;
  };
  while (i < n) {
    if (source[i] === '[') {
      i++;
      const name = readName();
      if (name === null || source[i] !== ']') return null;
      i++;
      out.push({ name, kind: 'typeParameter' });
      continue;
    }
    if (source[i] === '(') {
      i++;
      const name = readName();
      if (name === null || source[i] !== ')') return null;
      i++;
      out.push({ name, kind: 'parameter' });
      continue;
    }
    const name = readName();
    if (name === null) return null;
    const c = source[i++];
    if (c === '/') out.push({ name, kind: 'namespace' });
    else if (c === '#') out.push({ name, kind: 'type' });
    else if (c === '.') out.push({ name, kind: 'term' });
    else if (c === ':') out.push({ name, kind: 'meta' });
    else if (c === '!') out.push({ name, kind: 'macro' });
    else if (c === '(') {
      while (i < n && source[i] !== ')') i++; // the disambiguator
      if (source[i] !== ')' || source[i + 1] !== '.') return null;
      i += 2;
      out.push({ name, kind: 'method' });
    } else return null;
  }
  return out;
}

/** The name a global symbol ends in; null for a local symbol or an unreadable one. */
export function symbolName(symbol: string): SymbolName | null {
  if (isLocalSymbol(symbol)) return null;
  const tail = descriptorsOf(symbol);
  if (!tail) return null;
  const parsed = parseDescriptors(tail);
  const last = parsed?.at(-1);
  if (!parsed || !last) return null;
  const owner = parsed.length > 1 ? parsed.at(-2)?.name : undefined;
  return { name: last.name, kind: last.kind, ...(owner ? { owner } : {}) };
}
