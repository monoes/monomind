/** Go call sites from the syntax tree (#916). */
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

/** The named type of a declaration: `T`, `*T`, `pkg.T`, `T[U]`. */
function typeName(node: Node | null, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text;
    case 'pointer_type':
      return typeName(kids(node)[0] ?? null, depth + 1);
    case 'qualified_type': {
      const pkg = node.childForFieldName('package')?.text;
      const name = node.childForFieldName('name')?.text;
      return pkg && name ? `${pkg}.${name}` : undefined;
    }
    case 'generic_type':
      return typeName(node.childForFieldName('type'), depth + 1);
    default:
      return undefined;
  }
}

/** The type of a value the file spells out: `T{}`, `&T{}`, `new(T)`. */
function valueType(node: Node | null): string | undefined {
  if (node?.type === 'composite_literal') return typeName(node.childForFieldName('type'));
  if (node?.type === 'unary_expression') return valueType(node.childForFieldName('operand'));
  if (node?.type === 'call_expression' && node.childForFieldName('function')?.text === 'new') {
    return typeName(kids(node.childForFieldName('arguments'))[0] ?? null);
  }
  return undefined;
}

/** `a.b.c` as a chain of names and selectors. */
function isChain(node: Node | null, depth = 0): boolean {
  if (!node || depth > MAX_CHAIN) return false;
  if (node.type === 'identifier') return true;
  return (
    node.type === 'selector_expression' && isChain(node.childForFieldName('operand'), depth + 1)
  );
}

const BLOCKS = [
  'block',
  'if_statement',
  'for_statement',
  'select_statement',
  'expression_switch_statement',
  'type_switch_statement',
  'expression_case',
  'type_case',
  'default_case',
  'communication_case',
];

class GoCalls extends CallWalker {
  protected readonly blocks = BLOCKS;
  protected readonly visited = [
    'function_declaration',
    'method_declaration',
    'func_literal',
    'parameter_declaration',
    'variadic_parameter_declaration',
    'short_var_declaration',
    'var_spec',
    'range_clause',
    'receive_statement',
    'call_expression',
    ...BLOCKS,
  ];

  protected visit(node: Node): void {
    switch (node.type) {
      case 'function_declaration':
        this.open(node, { within: lines(node), owner: undefined, self: undefined });
        return;
      case 'method_declaration':
        this.method(node);
        return;
      case 'func_literal':
        this.open(node);
        return;
      case 'parameter_declaration':
      case 'variadic_parameter_declaration': {
        const type = node.type === 'parameter_declaration' ? node.childForFieldName('type') : null;
        for (const name of node.childrenForFieldName('name')) {
          if (name?.isNamed) this.bind(name.text, typeName(type));
        }
        return;
      }
      case 'short_var_declaration':
        this.assign(kids(node.childForFieldName('left')), node.childForFieldName('right'));
        return;
      case 'var_spec': {
        const names = node.childrenForFieldName('name').filter((n): n is Node => !!n?.isNamed);
        const type = typeName(node.childForFieldName('type'));
        if (type) for (const name of names) this.bind(name.text, type);
        else this.assign(names, node.childForFieldName('value'));
        return;
      }
      case 'type_switch_statement':
        for (const name of kids(node.childForFieldName('alias'))) {
          this.bind(name.text, undefined, name.endIndex);
        }
        return;
      case 'receive_statement':
        // `v, ok := <-ch` declares; `v = <-ch` does not.
        if (node.children.some((c) => c?.type === ':=')) this.declareEach(node);
        return;
      case 'range_clause':
        this.declareEach(node);
        return;
      case 'call_expression':
        this.site(node, (scope) => this.shape(node, scope));
    }
  }

  /** The names on the left, with a type the file does not give. */
  private declareEach(node: Node): void {
    for (const name of kids(node.childForFieldName('left'))) {
      if (name.type === 'identifier') this.bind(name.text);
    }
  }

  private method(node: Node): void {
    const receiver = kids(node.childForFieldName('receiver'))[0];
    const owner = typeName(receiver?.childForFieldName('type') ?? null);
    const self = receiver?.childForFieldName('name')?.text;
    const name = node.childForFieldName('name')?.text;
    const within = lines(node);
    if (owner && name) this.owned.push({ name, line: within[0], type: owner });
    this.open(node, { within, owner, self });
  }

  /** `a, b := x, y`: each name with the type of its value. */
  private assign(names: Node[], values: Node | null): void {
    const list = kids(values);
    names.forEach((name, i) => {
      if (name.type === 'identifier') {
        this.bind(name.text, names.length === list.length ? valueType(list[i]!) : undefined);
      }
    });
  }

  private shape(node: Node, scope: Scope): Shape | null {
    const callee = node.childForFieldName('function');
    if (callee?.type === 'identifier') return { name: callee.text };
    if (callee?.type !== 'selector_expression') return null;
    const name = callee.childForFieldName('field')?.text;
    const operand = callee.childForFieldName('operand');
    if (!name || !operand) return null;
    if (operand.type === 'identifier') {
      // The method's own receiver is what `this` is elsewhere.
      if (scope.self && operand.text === scope.self && scope.owner) {
        return { name, method: true, receiver: 'this', type: named(scope.owner) };
      }
      const declared = this.lookup(scope, operand.text);
      // A variable is never the package of its name.
      const receiver = declared && !declared.type ? '.' : operand.text;
      return { name, method: true, receiver, type: named(declared?.type) };
    }
    const receiver = isChain(operand) ? '.' : undefined;
    return { name, method: true, receiver, type: named(valueType(operand)) };
  }
}

export const readGoCalls = (root: Node): TreeCalls => new GoCalls(root).read();
