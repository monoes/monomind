/**
 * What a JavaScript/TypeScript module imports and exports, read from its syntax
 * tree (#875). Taken at parse time and kept in the parse cache, so resolution
 * never reads imports with a regex.
 */
import type { Node, Tree } from 'web-tree-sitter';
import { type CallRecord, type Declarations, readCalls } from './call-record.js';
import type { CFunction, Include, Owned, Using } from './tree-call-walker.js';
import type { TypeUse } from './type-uses.js';
import type { ValueRecord } from './value-refs.js';

export type SpecifierKind = 'static' | 'require' | 'dynamic' | 'mock' | 'reexport';

/** A module the file names with a literal. */
export interface ModuleSpecifier {
  specifier: string;
  kind: SpecifierKind;
}

export interface ImportBinding {
  specifier: string;
  /** The export taken from the module; `*` is the module object itself. */
  imported: string;
  /** The name bound to it; `''` when it is used without one. */
  local: string;
  /** Source offsets between which the binding holds; absent for the whole file. */
  range?: [number, number];
  typeOnly?: boolean;
}

/**
 * One exported name (`*` for `export * from`): declared here as `local`, or
 * taken from `specifier` as `imported`.
 */
export interface ExportEntry {
  name: string;
  local?: string;
  specifier?: string;
  imported?: string;
}

export interface ModuleRecord {
  specifiers: ModuleSpecifier[];
  imports: ImportBinding[];
  exports: ExportEntry[];
  /** Call sites with their receivers (#874). */
  calls: CallRecord[];
  /** Where a function of the module, or an imported name, is used as a value. */
  values: ValueRecord[];
  /** Top-level declarations and class members, for typing receivers. */
  declarations: Declarations;
  /** Heritage clauses and type references (#877). */
  types: TypeUse[];
  /** Go methods and Rust `impl` functions, with the type each belongs to (#916). */
  owned?: Owned[];
  /** C#: the top-level types each namespace of the file declares (#916). */
  namespaces?: Record<string, string[]>;
  /** C#: the `using` directives of the file (#916). */
  usings?: Using[];
  /** C and C++: the `#include`s of the file (#916). */
  includes?: Include[];
  /** C and C++: the functions the file declares or defines (#916). */
  functions?: CFunction[];
}

const named = (node: Node | null): Node[] =>
  (node?.namedChildren.filter((c) => c !== null) ?? []) as Node[];
const childOf = (node: Node, type: string): Node | undefined =>
  named(node).find((c) => c.type === type);
const has = (node: Node, token: string): boolean => node.children.some((c) => c?.type === token);
const same = (a: Node | null, b: Node): boolean => a?.id === b.id;

/** The value of a string, or of a template with nothing substituted. */
function literal(node: Node | undefined | null): string | null {
  if (node?.type !== 'string' && node?.type !== 'template_string') return null;
  if (childOf(node, 'template_substitution')) return null;
  return node.text.slice(1, -1) || null;
}

function readImport(statement: Node, record: ModuleRecord): void {
  const required = childOf(statement, 'import_require_clause');
  const specifier = literal((required ?? statement).childForFieldName('source'));
  if (specifier === null) return;
  const typeOnly = has(statement, 'type') || undefined;
  const bind = (imported: string, local: string, onlyType = typeOnly): void => {
    record.imports.push({ specifier, imported, local, typeOnly: onlyType });
  };
  record.specifiers.push({ specifier, kind: required ? 'require' : 'static' });
  if (required) bind('*', childOf(required, 'identifier')?.text ?? '');
  for (const part of named(childOf(statement, 'import_clause') ?? null)) {
    if (part.type === 'identifier') bind('default', part.text);
    else if (part.type === 'namespace_import') bind('*', childOf(part, 'identifier')?.text ?? '');
    else if (part.type === 'named_imports') {
      for (const item of named(part)) {
        const name = item.childForFieldName('name')?.text;
        if (!name) continue;
        const local = item.childForFieldName('alias')?.text ?? name;
        bind(name, local, typeOnly || has(item, 'type') || undefined);
      }
    }
  }
}

/** Names a declaration pattern binds: `a`, `{ a, b: c }`, `[d]`. */
function patternNames(pattern: Node): string[] {
  if (pattern.type.endsWith('identifier') || pattern.type.endsWith('identifier_pattern'))
    return [pattern.text];
  if (pattern.type === 'pair_pattern') {
    const value = pattern.childForFieldName('value');
    return value ? patternNames(value) : [];
  }
  if (pattern.type === 'object_assignment_pattern' || pattern.type === 'assignment_pattern') {
    const left = pattern.childForFieldName('left');
    return left ? patternNames(left) : [];
  }
  return named(pattern).flatMap(patternNames);
}

function readExport(statement: Node, record: ModuleRecord): void {
  const specifier = literal(statement.childForFieldName('source'));
  const clause = childOf(statement, 'export_clause');
  if (specifier !== null) record.specifiers.push({ specifier, kind: 'reexport' });
  for (const item of named(clause ?? null)) {
    const own = item.childForFieldName('name')?.text.replace(/^['"]|['"]$/g, '');
    if (!own) continue;
    const name = item.childForFieldName('alias')?.text.replace(/^['"]|['"]$/g, '') ?? own;
    record.exports.push(
      specifier === null ? { name, local: own } : { name, specifier, imported: own },
    );
  }
  if (specifier !== null) {
    const namespace = childOf(statement, 'namespace_export');
    const name = namespace ? named(namespace)[0]?.text : clause ? undefined : '*';
    if (name) record.exports.push({ name, specifier, imported: '*' });
    return;
  }
  const isDefault = has(statement, 'default');
  let declaration = statement.childForFieldName('declaration');
  if (declaration?.type === 'ambient_declaration') declaration = named(declaration)[0] ?? null;
  if (declaration?.type.endsWith('_declaration') && childOf(declaration, 'variable_declarator')) {
    for (const declarator of named(declaration)) {
      const pattern = declarator.childForFieldName('name');
      for (const name of pattern ? patternNames(pattern) : [])
        record.exports.push({ name, local: name });
    }
    return;
  }
  const value = statement.childForFieldName('value');
  const local =
    declaration?.childForFieldName('name')?.text ??
    (value?.type === 'identifier' ? value.text : value?.childForFieldName('name')?.text);
  if (local) record.exports.push({ name: isDefault ? 'default' : local, local });
}

const TYPE_CONTEXTS = new Set([
  'type_annotation',
  'type_query',
  'type_arguments',
  'type_alias_declaration',
  'interface_declaration',
]);

/** `typeof import('x')` and `import('x').T` name a module without loading it. */
function inTypePosition(node: Node): boolean {
  for (let up = node.parent; up; up = up.parent) {
    if (TYPE_CONTEXTS.has(up.type)) return true;
    if (up.type === 'statement_block' || up.type === 'program') break;
  }
  return false;
}

const SCOPES = new Set(['statement_block', 'switch_body', 'for_statement', 'arrow_function']);

/** The offsets of the block a declaration at `node` is visible in. */
function scopeOf(node: Node): [number, number] | undefined {
  for (let up = node.parent; up; up = up.parent) {
    if (SCOPES.has(up.type)) return [up.startIndex, up.endIndex];
  }
  return undefined;
}

/** The scope of the `let` an assignment writes to: the nearest block declaring `name`. */
function declaringScope(node: Node, name: string): [number, number] | undefined {
  for (let up = node.parent; up; up = up.parent) {
    if (up.type !== 'statement_block') continue;
    const declares = named(up).some((statement) =>
      named(statement).some((d) => d.childForFieldName('name')?.text === name),
    );
    if (declares) return [up.startIndex, up.endIndex];
  }
  return undefined;
}

type Bind = (imported: string, local: string, range?: [number, number]) => void;

/** `const m = ..` takes the module; `const { a, b: c } = ..` takes its exports. */
function bindPattern(pattern: Node, bind: Bind, range?: [number, number]): void {
  if (pattern.type === 'identifier') {
    bind('*', pattern.text, range);
    return;
  }
  if (pattern.type === 'required_parameter' || pattern.type === 'optional_parameter') {
    const inner = pattern.childForFieldName('pattern');
    if (inner) bindPattern(inner, bind, range);
    return;
  }
  // An array or another shape this cannot follow: any export may be used.
  if (pattern.type !== 'object_pattern') bind('*', '');
  for (const property of pattern.type === 'object_pattern' ? named(pattern) : []) {
    if (property.type === 'pair_pattern') {
      const key = property.childForFieldName('key')?.text.replace(/^['"]|['"]$/g, '');
      const value = property.childForFieldName('value');
      const local = value?.type === 'assignment_pattern' ? value.childForFieldName('left') : value;
      if (key && local?.type === 'identifier') bind(key, local.text, range);
      else bind('*', '');
    } else if (property.type === 'rest_pattern') {
      bind('*', named(property)[0]?.text ?? '', range);
    } else {
      const [name] = patternNames(property);
      if (name) bind(name, name, range);
    }
  }
}

const WRAPPERS = new Set([
  'await_expression',
  'parenthesized_expression',
  'non_null_expression',
  'as_expression',
  'satisfies_expression',
]);

/** The outermost expression that still evaluates to what `node` does. */
function sameValue(node: Node): Node {
  for (let value = node; ; ) {
    const parent = value.parent;
    if (parent && WRAPPERS.has(parent.type)) value = parent;
    else if (
      parent?.type === 'member_expression' &&
      ['catch', 'finally'].includes(parent.childForFieldName('property')?.text ?? '') &&
      parent.parent?.type === 'call_expression'
    )
      value = parent.parent;
    else return value;
  }
}

/** `.then(({ a }) => ..)` binds inside the callback. */
function bindCallback(then: Node, bind: Bind): void {
  const callback = named(then.childForFieldName('arguments'))[0];
  if (!callback) return;
  const parameter =
    callback.childForFieldName('parameter') ?? named(callback.childForFieldName('parameters'))[0];
  if (parameter) bindPattern(parameter, bind, [callback.startIndex, callback.endIndex]);
  else if (!callback.childForFieldName('parameters')) bind('*', '');
}

/** What the module object an `import()` or `require()` call yields is bound to. */
function bindResult(call: Node, bind: Bind): void {
  const value = sameValue(call);
  const parent = value.parent;
  if (!parent || parent.type === 'expression_statement') return; // loaded for its effects
  if (parent.type === 'variable_declarator' && same(parent.childForFieldName('value'), value)) {
    const pattern = parent.childForFieldName('name');
    if (pattern) bindPattern(pattern, bind, scopeOf(parent));
  } else if (
    parent.type.endsWith('assignment_expression') &&
    same(parent.childForFieldName('right'), value)
  ) {
    const left = parent.childForFieldName('left');
    if (left?.type === 'identifier') bind('*', left.text, declaringScope(parent, left.text));
    else if (left?.type === 'object_pattern') bindPattern(left, bind, scopeOf(parent));
    else bind('*', '');
  } else if (
    parent.type === 'member_expression' &&
    same(parent.childForFieldName('object'), value)
  ) {
    bindMember(parent, bind);
  } else if (parent.type === 'array' && isPromiseAll(parent.parent?.parent)) {
    const index = named(parent).findIndex((item) => item.id === value.id);
    const all = sameValue(parent.parent!.parent!);
    const pattern =
      all.parent?.type === 'variable_declarator' ? all.parent.childForFieldName('name') : null;
    const element = pattern?.type === 'array_pattern' ? named(pattern)[index] : undefined;
    if (element) bindPattern(element, bind, scopeOf(all.parent!));
    else bind('*', '');
  } else bind('*', ''); // handed on: any export may be used
}

/** `(await import(x)).f`, called or kept, and `import(x).then(..)`. */
function bindMember(member: Node, bind: Bind): void {
  const name = member.childForFieldName('property')?.text;
  const user = member.parent;
  if (!name) return;
  if (name === 'then' && user?.type === 'call_expression') {
    bindCallback(user, bind);
    return;
  }
  const kept =
    user?.type === 'variable_declarator' && same(user.childForFieldName('value'), member)
      ? user.childForFieldName('name')
      : null;
  if (kept?.type === 'identifier') bind(name, kept.text, scopeOf(user!));
  else bind(name, '', [member.startIndex, member.endIndex]);
}

const isPromiseAll = (node: Node | null | undefined): boolean =>
  node?.type === 'call_expression' &&
  /^Promise\.all(Settled)?$/.test(node.childForFieldName('function')?.text ?? '');

/** How a call names a module, if it does. */
function loadKind(callee: Node): SpecifierKind | null {
  if (callee.type === 'import') return 'dynamic';
  if (callee.type === 'identifier') return callee.text === 'require' ? 'require' : null;
  const match = /^(?:vi|jest)\.(mock|doMock|importActual|requireActual)$/.exec(callee.text);
  if (!match) return null;
  return match[1]!.endsWith('Actual') ? 'dynamic' : 'mock';
}

function readCall(call: Node, record: ModuleRecord): void {
  const callee = call.childForFieldName('function');
  const kind = callee ? loadKind(callee) : null;
  if (!kind) return;
  const specifier = literal(named(call.childForFieldName('arguments'))[0]);
  if (specifier === null || inTypePosition(call)) return;
  record.specifiers.push({ specifier, kind });
  if (kind === 'mock') return;
  bindResult(call, (imported, local, range) => {
    record.imports.push({ specifier, imported, local, range });
  });
}

export function readModuleRecord(tree: Tree): ModuleRecord {
  const { types, ...read } = readCalls(tree);
  const lists = { specifiers: [], imports: [], exports: [], types: [] };
  const record: ModuleRecord = { ...lists, ...read };
  const root = tree.rootNode;
  for (const node of root.descendantsOfType(['import_statement', 'call_expression'])) {
    if (node?.type === 'import_statement') readImport(node, record);
    else if (node) readCall(node, record);
  }
  // Only the file's own top level exports; a `namespace` block exports into itself.
  for (const node of named(root)) {
    if (node.type === 'export_statement') readExport(node, record);
  }
  record.types = types.known(record.imports.map((i) => i.local));
  // A global or an undeclared name is nobody's function.
  const imported = new Set(record.imports.filter((i) => !i.typeOnly).map((i) => i.local));
  record.values = record.values.filter((v) => v.declared || imported.has(v.name));
  return record;
}
