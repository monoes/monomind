/** Rust call sites from the syntax tree, the token trees of macros included (#916). */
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

/** The type a declaration names: `T`, `&mut T`, `T<U>`, `a::T`. */
function typeName(node: Node | null | undefined, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text;
    case 'reference_type':
      return typeName(node.childForFieldName('type'), depth + 1);
    case 'generic_type':
      return typeName(node.childForFieldName('type'), depth + 1);
    case 'scoped_type_identifier':
      return node.childForFieldName('name')?.text;
    default:
      return undefined;
  }
}

/** A path as written, generics left out: `crate::a`, `Vec`, `super::m`. */
function path(node: Node | null, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  switch (node.type) {
    case 'identifier':
    case 'crate':
    case 'super':
    case 'self':
    case 'metavariable':
      return node.text;
    case 'generic_type':
    case 'type_identifier':
    case 'scoped_type_identifier':
      return typeName(node);
    case 'scoped_identifier': {
      const head = node.childForFieldName('path');
      const name = node.childForFieldName('name')?.text;
      const before = head ? path(head, depth + 1) : '';
      return name && before !== undefined ? (before ? `${before}::${name}` : name) : undefined;
    }
    default:
      return undefined;
  }
}

const BINDINGS = ['identifier', 'shorthand_field_identifier'];

/** Names a pattern binds: `a`, `(a, b)`, `mut a`, `S { a }`. */
const bound = (node: Node | null): string[] =>
  !node
    ? []
    : node.type === 'identifier'
      ? [node.text]
      : node.descendantsOfType(BINDINGS).flatMap((n) => (n ? [n.text] : []));

/** The type a value the file spells out has: `T { .. }`, `T::new()`, `T::default()`. */
function valueType(node: Node | null): string | undefined {
  if (node?.type === 'struct_expression') return typeName(node.childForFieldName('name'));
  if (node?.type !== 'call_expression') return undefined;
  const callee = node.childForFieldName('function');
  if (callee?.type !== 'scoped_identifier') return undefined;
  const name = callee.childForFieldName('name')?.text;
  const type = path(callee.childForFieldName('path'));
  return (name === 'new' || name === 'default') && type && /^[A-Z]\w*$/.test(type)
    ? type
    : undefined;
}

/** `a.b.c` as a chain of names and fields. */
function isChain(node: Node | null, depth = 0): boolean {
  if (!node || depth > MAX_CHAIN) return false;
  if (node.type === 'identifier' || node.type === 'self') return true;
  return node.type === 'field_expression' && isChain(node.childForFieldName('value'), depth + 1);
}

/** The block of an `impl` or `trait` that declares this function, if it is one of its members. */
function memberOf(fn: Node): boolean {
  const list = fn.parent;
  return (
    list?.type === 'declaration_list' &&
    ['impl_item', 'trait_item'].includes(list.parent?.type ?? '')
  );
}

const BLOCKS = ['block', 'if_expression', 'while_expression'];

class RustCalls extends CallWalker {
  protected readonly blocks = BLOCKS;
  protected readonly visited = [
    'impl_item',
    'trait_item',
    'function_item',
    'closure_expression',
    'parameter',
    'let_declaration',
    'let_condition',
    'for_expression',
    'match_arm',
    'call_expression',
    'macro_invocation',
    ...BLOCKS,
  ];

  protected visit(node: Node): void {
    switch (node.type) {
      case 'impl_item':
        this.open(node, { owner: typeName(node.childForFieldName('type')) });
        return;
      case 'trait_item':
        this.open(node, { owner: node.childForFieldName('name')?.text });
        return;
      case 'function_item':
        this.function(node);
        return;
      case 'closure_expression': {
        this.open(node);
        for (const parameter of kids(node.childForFieldName('parameters'))) {
          if (parameter.type !== 'parameter') for (const name of bound(parameter)) this.bind(name);
        }
        return;
      }
      case 'parameter': {
        const type = typeName(node.childForFieldName('type'));
        for (const name of bound(node.childForFieldName('pattern'))) this.bind(name, type);
        return;
      }
      case 'let_declaration': {
        const type =
          typeName(node.childForFieldName('type')) ?? valueType(node.childForFieldName('value'));
        for (const name of bound(node.childForFieldName('pattern'))) this.bind(name, type);
        return;
      }
      case 'let_condition':
        for (const name of bound(node.childForFieldName('pattern'))) this.bind(name);
        return;
      case 'for_expression':
      case 'match_arm': {
        // The pattern holds in the body, which is inside the node.
        this.open(node);
        const pattern = node.childForFieldName('pattern');
        // A `match_pattern` may carry a guard, which binds nothing.
        const binding = pattern?.type === 'match_pattern' ? (kids(pattern)[0] ?? null) : pattern;
        for (const name of bound(binding)) this.bind(name, undefined, binding!.endIndex);
        return;
      }
      case 'macro_invocation':
        this.macro(node);
        return;
      case 'call_expression':
        this.site(node, (scope) => this.shape(node.childForFieldName('function'), scope));
    }
  }

  private function(node: Node): void {
    const within = lines(node);
    const member = memberOf(node);
    const name = node.childForFieldName('name')?.text;
    if (member && this.scope.owner && name) {
      this.owned.push({ name, line: within[0], type: this.scope.owner });
    }
    // A function declared inside another has no `self`.
    this.open(node, { within, ...(member ? {} : { owner: undefined }) });
  }

  private shape(callee: Node | null, scope: Scope): Shape | null {
    if (callee?.type === 'identifier') return { name: callee.text };
    if (callee?.type === 'generic_function') {
      return this.shape(callee.childForFieldName('function'), scope);
    }
    if (callee?.type === 'field_expression') {
      const name = callee.childForFieldName('field')?.text;
      const value = callee.childForFieldName('value');
      if (!name || !value) return null;
      if (value.type === 'self') {
        return { name, method: true, receiver: 'self', type: named(scope.owner) };
      }
      if (value.type === 'identifier') {
        return this.onVariable(name, value.text, scope);
      }
      return { name, method: true, receiver: isChain(value) ? '.' : undefined };
    }
    if (callee?.type !== 'scoped_identifier') return null;
    const name = callee.childForFieldName('name')?.text;
    const receiver = path(callee.childForFieldName('path'));
    if (!name || !receiver) return null;
    const own = receiver === 'Self' ? named(scope.owner) : undefined;
    return { name, method: true, receiver, type: own };
  }

  /** `x.name()`: `x` is a value, never the module of its name (that is `x::name()`). */
  private onVariable(name: string, variable: string, scope: Scope): Shape {
    const type = this.lookup(scope, variable)?.type;
    return { name, method: true, receiver: type ? variable : '.', type: named(type) };
  }

  /**
   * A macro's arguments are tokens: `name(` is read as a call, and so is
   * `x.name(` on a name or `self`. A path inside a macro is not followed.
   */
  private macro(node: Node): void {
    for (const tree of node.descendantsOfType('token_tree')) {
      const tokens = tree?.children ?? [];
      tokens.forEach((token, i) => {
        const next = tokens[i + 1];
        if (token?.type !== 'identifier' || next?.type !== 'token_tree') return;
        if (next.child(0)?.type !== '(') return;
        const before = tokens[i - 1]?.type;
        // A path, and an item the macro declares (`fn name(`, `struct Name(`), are not calls.
        if (before === '::' || before === 'fn' || before === 'struct') return;
        const object = before === '.' ? tokens[i - 2] : undefined;
        if (before === '.' && object?.type !== 'identifier' && object?.type !== 'self') return;
        this.site(token, (scope) => {
          if (!object) return { name: token.text };
          if (object.type === 'self') {
            return { name: token.text, method: true, receiver: 'self', type: named(scope.owner) };
          }
          return this.onVariable(token.text, object.text, scope);
        });
      });
    }
  }
}

export const readRustCalls = (root: Node): TreeCalls => new RustCalls(root).read();
