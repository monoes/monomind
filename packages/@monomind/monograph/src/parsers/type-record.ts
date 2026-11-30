/**
 * What a JavaScript or TypeScript file says about the type of a value (#874):
 * annotations, `new`, literals and calls whose return type names it. A type is
 * kept as written; scope resolution follows it across files.
 */
import type { Node } from 'web-tree-sitter';

export type TypeRef =
  /** A class, namespace or value, as named in this file: `Foo`, `ns.Foo`. */
  | { name: string }
  /** What calling `call` (a function, or a member of `on`) returns. */
  | { call: string; on?: TypeRef; awaited?: boolean }
  /** The member `field` of `on`. */
  | { field: string; on: TypeRef }
  /** An object literal of this file, by its first and last line. */
  | { object: [number, number] }
  /** An object type written in place. */
  | { shape: Members }
  /** One of several named types: `Foo | Bar`. */
  | { union: TypeRef[] }
  /** The module object `import('x')` loads, and its type. */
  | { module: string }
  | { promise: TypeRef }
  /**
   * A literal, primitive, function or collection: none of its methods is the
   * repository's. `element` is what a collection hands out.
   */
  | { builtin: true; element?: TypeRef };

export const BUILTIN: TypeRef = { builtin: true };

/** `null` marks a member or name that is declared with no type the file shows. */
export type Declared = Record<string, TypeRef | null>;

/** The members of a class, interface or object type. */
export interface Members {
  extends?: string;
  fields: Declared;
  /** Methods and what they return. */
  returns: Declared;
  /** A type alias naming other types rather than members: `type X = Foo | Bar`. */
  union?: TypeRef[];
}

/** The type a name has where a call uses it; `undefined` when the file does not say. */
export type TypeOf = (name: string) => TypeRef | undefined;

export const named = (node: Node | null | undefined): Node[] =>
  (node?.namedChildren.filter((c) => c !== null) ?? []) as Node[];

export const lines = (node: Node): [number, number] => [
  node.startPosition.row + 1,
  node.endPosition.row + 1,
];

/** Wrappers a value passes through unchanged. */
const TRANSPARENT = new Set([
  'parenthesized_expression',
  'non_null_expression',
  'satisfies_expression',
]);

export function unwrap(node: Node): Node {
  let value = node;
  while (TRANSPARENT.has(value.type)) {
    const inner = named(value)[0];
    if (!inner) break;
    value = inner;
  }
  return value;
}

const LITERALS = new Set([
  'string',
  'template_string',
  'array',
  'number',
  'regex',
  'true',
  'false',
  'null',
  'undefined',
  'arrow_function',
  'function_expression',
  'generator_function',
]);

/** A union of more types than this says too little about the value to link them all. */
const MAX_UNION = 8;
/** Primitive keywords that say nothing about the value. */
const OPEN_KEYWORDS = new Set(['any', 'unknown', 'object', 'never']);
/** Generic types that stand for their argument. */
const SAME_AS_ARGUMENT = new Set(['Readonly', 'Required', 'Partial', 'NonNullable']);
const NOTHING = new Set(['null', 'undefined', 'void']);
/** Builtin collections, by the position of the type argument they hand out. */
const COLLECTIONS: Record<string, number> = {
  Array: 0,
  ReadonlyArray: 0,
  Set: 0,
  Map: 1,
  ReadonlyMap: 1,
  WeakMap: 1,
};

function collection(
  name: string,
  typeArguments: Node | null | undefined,
  parameters: Set<string>,
): TypeRef | undefined {
  if (!Object.hasOwn(COLLECTIONS, name)) return undefined;
  const argument = named(typeArguments)[COLLECTIONS[name]!];
  return { builtin: true, element: typeOfAnnotation(argument, parameters) };
}

/** The type an annotation (or the type node inside it) names. */
export function typeOfAnnotation(
  node: Node | null | undefined,
  parameters: Set<string>,
): TypeRef | undefined {
  if (!node) return undefined;
  const type = node.type === 'type_annotation' ? named(node)[0] : node;
  if (!type) return undefined;
  switch (type.type) {
    case 'type_identifier':
    case 'nested_type_identifier':
      return parameters.has(type.text) ? undefined : { name: type.text.replace(/\s+/g, '') };
    case 'generic_type': {
      const name = type.childForFieldName('name')?.text;
      const [argument] = named(type.childForFieldName('type_arguments'));
      if (!name || parameters.has(name)) return undefined;
      if (name === 'Promise') {
        const inner = typeOfAnnotation(argument, parameters);
        return { promise: inner ?? { name: '' } };
      }
      if (SAME_AS_ARGUMENT.has(name)) return typeOfAnnotation(argument, parameters);
      return collection(name, type.childForFieldName('type_arguments'), parameters) ?? { name };
    }
    case 'union_type': {
      const members = unionMembers(type).filter((m) => !NOTHING.has(m.text));
      if (members.length === 1) return typeOfAnnotation(members[0], parameters);
      if (members.length > MAX_UNION) return undefined;
      const union = members.map((m) => typeOfAnnotation(m, parameters));
      // Only a union of named types: a value of any other may be anything.
      return union.every((t) => t && 'name' in t) ? { union: union as TypeRef[] } : undefined;
    }
    case 'parenthesized_type':
      return typeOfAnnotation(named(type)[0], parameters);
    case 'predefined_type':
      return OPEN_KEYWORDS.has(type.text) ? undefined : BUILTIN;
    case 'array_type':
      return { builtin: true, element: typeOfAnnotation(named(type)[0], parameters) };
    case 'tuple_type':
    case 'readonly_type':
    case 'literal_type':
    case 'function_type':
    case 'template_literal_type':
      return BUILTIN;
    case 'object_type':
      return { shape: shapeOf(type, parameters) };
    case 'type_query':
      return importedModule(named(type)[0]);
    case 'member_expression': {
      // `import('x').Name`
      const on = importedModule(type.childForFieldName('object'));
      const field = type.childForFieldName('property')?.text;
      return on && field ? { field, on } : undefined;
    }
    default:
      return undefined;
  }
}

/** The module `import('x')` names. */
function importedModule(node: Node | null | undefined): TypeRef | undefined {
  if (node?.type !== 'call_expression' || node.childForFieldName('function')?.type !== 'import')
    return undefined;
  const [specifier] = named(node.childForFieldName('arguments'));
  return specifier?.type === 'string' ? { module: specifier.text.slice(1, -1) } : undefined;
}

/** The members an interface body or an object type declares. */
export function shapeOf(body: Node | null | undefined, parameters: Set<string>): Members {
  const members: Members = { fields: {}, returns: {} };
  for (const member of named(body)) {
    const name = member.childForFieldName('name')?.text;
    if (!name) continue;
    if (member.type === 'method_signature') {
      members.returns[name] =
        typeOfAnnotation(member.childForFieldName('return_type'), parameters) ?? null;
    } else if (member.type === 'property_signature') {
      const annotation = member.childForFieldName('type');
      members.fields[name] = typeOfAnnotation(annotation, parameters) ?? null;
      const fn = annotation ? named(annotation)[0] : undefined;
      if (fn?.type === 'function_type')
        members.returns[name] =
          typeOfAnnotation(fn.childForFieldName('return_type'), parameters) ?? null;
    }
  }
  return members;
}

const unionMembers = (node: Node): Node[] =>
  named(node).flatMap((m) => (m.type === 'union_type' ? unionMembers(m) : [m]));

/** The type of a value, as far as this file shows it. */
export function typeOfValue(
  node: Node | null | undefined,
  typeOf: TypeOf,
  parameters: Set<string>,
  self?: TypeRef,
  awaited = false,
): TypeRef | undefined {
  if (!node) return undefined;
  const value = unwrap(node);
  const of = (inner: Node | null | undefined, isAwaited = false) =>
    typeOfValue(inner, typeOf, parameters, self, isAwaited);
  if (LITERALS.has(value.type)) return BUILTIN;
  switch (value.type) {
    case 'identifier':
      return typeOf(value.text);
    case 'this':
      return self;
    case 'object':
      return { object: lines(value) };
    case 'as_expression':
      return typeOfAnnotation(named(value)[1], parameters) ?? of(named(value)[0], awaited);
    case 'new_expression': {
      const made = value.childForFieldName('constructor');
      if (made?.type === 'identifier') {
        const typed = value.childForFieldName('type_arguments');
        return collection(made.text, typed, parameters) ?? { name: made.text };
      }
      return made?.type === 'member_expression' ? of(made) : undefined;
    }
    case 'await_expression': {
      const inner = of(named(value)[0], true);
      return inner && 'promise' in inner ? inner.promise : inner;
    }
    case 'member_expression': {
      const on = of(value.childForFieldName('object'));
      const field = value.childForFieldName('property')?.text;
      return on && field ? { field, on } : undefined;
    }
    case 'call_expression': {
      const loaded = importedModule(value);
      if (loaded) return { promise: loaded };
      let callee = value.childForFieldName('function');
      if (callee) callee = unwrap(callee);
      const isAwaited = awaited || undefined;
      if (callee?.type === 'identifier') return { call: callee.text, awaited: isAwaited };
      if (callee?.type !== 'member_expression') return undefined;
      const on = of(callee.childForFieldName('object'));
      const call = callee.childForFieldName('property')?.text;
      return on && call ? { call, on, awaited: isAwaited } : undefined;
    }
    case 'binary_expression': {
      const operator = value.childForFieldName('operator')?.type;
      if (operator !== '??' && operator !== '||') return undefined;
      return of(value.childForFieldName('left')) ?? of(value.childForFieldName('right'));
    }
    default:
      return undefined;
  }
}

/**
 * What a function returns: its annotation, else what every return of its body
 * shows by itself, a `new Foo()` or an `import()`.
 */
export function returnType(fn: Node, parameters: Set<string>): TypeRef | undefined {
  const annotated = fn.childForFieldName('return_type');
  if (annotated) return typeOfAnnotation(annotated, parameters);
  const body = fn.childForFieldName('body');
  if (!body) return undefined;
  const returned =
    body.type === 'statement_block'
      ? named(body)
          .filter((s) => s.type === 'return_statement')
          .map((s) => named(s)[0])
      : [body];
  const unknown = () => undefined;
  const made = new Map(
    returned.map((value) => {
      const built = value ? unwrap(value) : undefined;
      const by = built?.type === 'new_expression' || built?.type === 'call_expression';
      const type =
        by || built?.type === 'await_expression'
          ? typeOfValue(built, unknown, parameters)
          : undefined;
      // A call's result is not evidence of its own; an `import()` is.
      const shown = type && !('call' in type) ? type : undefined;
      return [JSON.stringify(shown), shown];
    }),
  );
  const [type] = made.values();
  if (made.size !== 1 || !type) return undefined;
  if ('promise' in type) return type;
  return fn.children.some((c) => c?.type === 'async') ? { promise: type } : type;
}
