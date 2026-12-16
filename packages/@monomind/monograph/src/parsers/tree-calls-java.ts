/** Java call sites from the syntax tree (#916). */
import type { Node } from 'web-tree-sitter';
import {
  CallWalker,
  kids,
  lines,
  MAX_CHAIN,
  named,
  type Scope,
  type Shape,
  type TreeCalls,
} from './tree-call-walker.js';

const CLASSES = [
  'class_declaration',
  'interface_declaration',
  'enum_declaration',
  'record_declaration',
];

/** The class a declared type names: `T`, `T<U>`, `a.b.T`; nothing for `var` or an array. */
function typeName(node: Node | null | undefined, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text === 'var' ? undefined : node.text;
    case 'generic_type':
    case 'scoped_type_identifier': {
      // `java.util.Date` keeps its package; `Outer.Inner` is its last name.
      if (node.type === 'scoped_type_identifier' && /^[a-z]/.test(node.text)) return node.text;
      const parts = kids(node).filter((c) => c.type !== 'type_arguments');
      return typeName(node.type === 'generic_type' ? parts[0] : parts.at(-1), depth + 1);
    }
    default:
      return undefined;
  }
}

/** `new T()` gives a `var` its type. */
const created = (value: Node | null): string | undefined =>
  value?.type === 'object_creation_expression'
    ? typeName(value.childForFieldName('type'))
    : undefined;

/** `a.b.c` as a chain of names and field accesses. */
function isChain(node: Node | null, depth = 0): boolean {
  if (!node || depth > MAX_CHAIN) return false;
  if (node.type === 'identifier' || node.type === 'this') return true;
  return node.type === 'field_access' && isChain(node.childForFieldName('object'), depth + 1);
}

const BLOCKS = [
  'block',
  'for_statement',
  'if_statement',
  'try_with_resources_statement',
  'catch_clause',
  'switch_block',
  'switch_rule',
];

class JavaCalls extends CallWalker {
  protected readonly callableLocals = false;
  protected readonly blocks = BLOCKS;
  protected readonly visited = [
    ...CLASSES,
    'method_declaration',
    'constructor_declaration',
    'lambda_expression',
    'field_declaration',
    'formal_parameter',
    'spread_parameter',
    'catch_formal_parameter',
    'local_variable_declaration',
    'enhanced_for_statement',
    'instanceof_expression',
    'type_pattern',
    'record_pattern_component',
    'resource',
    'class_body',
    'method_invocation',
    'object_creation_expression',
    ...BLOCKS,
  ];

  protected visit(node: Node): void {
    switch (node.type) {
      case 'method_declaration':
      case 'constructor_declaration':
        this.open(node, { within: lines(node) });
        return;
      case 'lambda_expression': {
        this.open(node);
        const parameters = node.childForFieldName('parameters');
        const untyped = parameters?.type === 'identifier' ? [parameters] : kids(parameters);
        for (const name of untyped) if (name.type === 'identifier') this.bind(name.text);
        return;
      }
      case 'instanceof_expression':
        this.bind(
          node.childForFieldName('name')?.text,
          typeName(node.childForFieldName('right')),
        );
        return;
      case 'type_pattern':
      case 'record_pattern_component':
        this.bind(kids(node).find((c) => c.type === 'identifier')?.text, typeName(kids(node)[0]));
        return;
      case 'resource':
        this.bind(
          node.childForFieldName('name')?.text,
          typeName(node.childForFieldName('type')) ?? created(node.childForFieldName('value')),
        );
        return;
      case 'class_body':
        // An anonymous class: its fields stay inside it.
        if (node.parent?.type === 'object_creation_expression') this.open(node);
        return;
      case 'field_declaration':
      case 'local_variable_declaration': {
        const type = typeName(node.childForFieldName('type'));
        for (const declarator of node.childrenForFieldName('declarator')) {
          if (!declarator?.isNamed) continue;
          const value = declarator.childForFieldName('value');
          this.bind(declarator.childForFieldName('name')?.text, type ?? created(value));
        }
        return;
      }
      case 'formal_parameter':
        this.bind(node.childForFieldName('name')?.text, typeName(node.childForFieldName('type')));
        return;
      case 'enhanced_for_statement':
        // The loop variable holds in the body, which is inside the statement.
        this.open(node);
        this.bind(
          node.childForFieldName('name')?.text,
          typeName(node.childForFieldName('type')),
          node.childForFieldName('value')?.endIndex,
        );
        return;
      case 'spread_parameter':
      case 'catch_formal_parameter': {
        const declarator = kids(node).find((c) => c.type === 'variable_declarator');
        const name = node.childForFieldName('name') ?? declarator?.childForFieldName('name');
        const type = kids(node).find((c) => c.type !== 'modifiers');
        this.bind(name?.text, typeName(kids(type)[0] ?? type));
        return;
      }
      case 'method_invocation':
      case 'object_creation_expression':
        this.site(node, (scope) => this.shape(node, scope));
        return;
      default:
        if (CLASSES.includes(node.type)) this.declareClass(node);
    }
  }

  private declareClass(node: Node): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const path = this.scope.owner ? `${this.scope.owner}.${name}` : name;
    const base = typeName(kids(node.childForFieldName('superclass'))[0]);
    this.classes[path] = { fields: {}, returns: {}, ...(base ? { extends: base } : {}) };
    this.open(node, { owner: path, members: true });
  }

  private shape(node: Node, scope: Scope): Shape | null {
    if (node.type === 'object_creation_expression') {
      const type = typeName(node.childForFieldName('type'));
      return type ? { name: type, isNew: true } : null;
    }
    const name = node.childForFieldName('name')?.text;
    if (!name) return null;
    const object = node.childForFieldName('object');
    const own = named(scope.owner);
    if (!object) return { name, type: own };
    if (object.type === 'this' || object.type === 'super') {
      return { name, method: true, receiver: object.type, type: own };
    }
    if (object.type === 'identifier') {
      const declared = this.lookup(scope, object.text)?.type;
      return { name, method: true, receiver: object.text, type: named(declared) };
    }
    // `this.field.m()` is typed by the field.
    const field =
      object.type === 'field_access' && object.childForFieldName('object')?.type === 'this'
        ? this.field(scope, object.childForFieldName('field')?.text ?? '')
        : undefined;
    const receiver = isChain(object) ? '.' : undefined;
    return { name, method: true, receiver, type: named(field) };
  }
}

export const readJavaCalls = (root: Node): TreeCalls => new JavaCalls(root).read();
