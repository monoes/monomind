/**
 * What a JavaScript/TypeScript declaration binds and whether the module exports
 * it. Shared by the TypeScript, TSX and Vue configs (#876).
 */
import type { Node, Tree } from 'web-tree-sitter';
import { named, unwrap } from './type-record.js';

/** Values whose binding is the symbol itself: it gets their node, not a Variable. */
const SYMBOL_VALUES = new Set([
  'arrow_function',
  'function_expression',
  'generator_function',
  'class',
]);

/** What binds a name to a value, with the node types of a plain name there. */
const BINDERS: Record<string, string[]> = {
  variable_declarator: ['identifier'],
  public_field_definition: ['property_identifier', 'private_property_identifier'],
};

/**
 * The `name = ..` declarator or class field that binds this function or class
 * expression, if one does.
 */
export function bindingDeclarator(node: Node): Node | null {
  const parent = node.parent;
  const names = parent && Object.hasOwn(BINDERS, parent.type) ? BINDERS[parent.type] : undefined;
  if (!parent || !names?.includes(parent.childForFieldName('name')?.type ?? '')) return null;
  return parent.childForFieldName('value')?.id === node.id ? parent : null;
}

/** `import(..)` or `require(..)`, awaited or a member of it: the module record binds those. */
export function isModuleLoad(value: Node): boolean {
  let at = unwrap(value);
  if (at.type === 'member_expression') at = unwrap(at.childForFieldName('object') ?? at);
  if (at.type === 'await_expression') at = unwrap(named(at)[0] ?? at);
  const callee = at.type === 'call_expression' ? at.childForFieldName('function') : null;
  return callee?.type === 'import' || callee?.text === 'require';
}

/** Names a destructuring pattern binds. */
export function patternNames(pattern: Node): string[] {
  if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern')
    return [pattern.text];
  if (pattern.type === 'pair_pattern') {
    const value = pattern.childForFieldName('value');
    return value ? patternNames(value) : [];
  }
  if (pattern.type.endsWith('assignment_pattern')) {
    const left = pattern.childForFieldName('left');
    return left ? patternNames(left) : [];
  }
  return named(pattern).flatMap(patternNames);
}

/**
 * A declarator that is a Variable of the module: declared at its top level under
 * a plain name, and not already the node of the function or class it holds.
 */
export function isModuleVariable(declarator: Node): boolean {
  if (declarator.childForFieldName('name')?.type !== 'identifier') return false;
  const value = declarator.childForFieldName('value');
  if (value && SYMBOL_VALUES.has(value.type)) return false;
  const holder = declarator.parent?.parent;
  const scope = holder?.type === 'export_statement' ? holder.parent : holder;
  return scope?.type === 'program';
}

const localExports = new WeakMap<Tree, Set<string>>();

/** Names a module exports apart from their declaration: `export { a }`, `export default a`. */
function exportedLater(tree: Tree): Set<string> {
  let names = localExports.get(tree);
  if (names) return names;
  names = new Set();
  for (const statement of tree.rootNode.namedChildren) {
    if (statement?.type !== 'export_statement' || statement.childForFieldName('source')) continue;
    const value = statement.childForFieldName('value');
    if (value?.type === 'identifier') names.add(value.text);
    for (const clause of statement.namedChildren) {
      if (clause?.type !== 'export_clause') continue;
      for (const specifier of clause.namedChildren) {
        const name = specifier?.childForFieldName('name');
        if (name) names.add(name.text);
      }
    }
  }
  localExports.set(tree, names);
  return names;
}

/** Class members that are symbols. */
const MEMBERS = new Set([
  'method_definition',
  'abstract_method_signature',
  'public_field_definition',
]);

function isHidden(method: Node): boolean {
  if (method.childForFieldName('name')?.type === 'private_property_identifier') return true;
  return method.children.some((c) => c?.type === 'accessibility_modifier' && c.text !== 'public');
}

/**
 * Whether the module exports what `node` declares. `node` is a declaration, a
 * declarator's name or value, or a class member: a public method of an exported
 * class is exported with it.
 */
export function isExportedJs(node: Node): boolean {
  const declared = node.parent && Object.hasOwn(BINDERS, node.parent.type) ? node.parent : node;
  const statement = declared.type === 'variable_declarator' ? declared.parent : declared;
  if (!statement) return false;
  if (MEMBERS.has(statement.type)) {
    const owner = statement.parent?.type === 'class_body' ? statement.parent.parent : null;
    return owner !== null && !isHidden(statement) && isExportedJs(owner);
  }
  if (statement.parent?.type === 'export_statement') return true;
  if (statement.parent?.type !== 'program') return false;
  const name = declared.childForFieldName('name')?.text;
  return name !== undefined && exportedLater(statement.tree).has(name);
}
