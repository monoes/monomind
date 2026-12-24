/** C++ call sites from the syntax tree (#916). */
import type { Node } from 'web-tree-sitter';
import {
  type CFunction,
  kids,
  lines,
  MAX_CHAIN,
  named,
  type Scope,
  type Shape,
  type TreeCalls,
} from './tree-call-walker.js';
import {
  CCalls,
  declaratorName,
  functionDeclarator,
  isFunctionDeclarator,
} from './tree-calls-c.js';

/** Class templates a `->` goes through: the type is the first argument. */
const SMART_POINTERS = new Set(['unique_ptr', 'shared_ptr', 'weak_ptr']);

const last = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

/** The type a declaration names: `T`, `a::T`, `T<U>`, `std::unique_ptr<T>`; nothing for `auto` or a primitive. */
function typeName(node: Node | null | undefined, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  switch (node.type) {
    case 'type_identifier':
      return node.text;
    case 'qualified_identifier': {
      const leaf = node.childForFieldName('name');
      const inner = typeName(leaf, depth + 1);
      if (!inner || leaf?.type === 'template_type') return inner;
      const scope = node.childForFieldName('scope')?.text;
      return scope ? `${scope}::${inner}` : inner;
    }
    case 'template_type': {
      const base = typeName(node.childForFieldName('name'), depth + 1);
      if (!base || !SMART_POINTERS.has(last(base))) return base;
      const argument = node.childForFieldName('arguments')?.namedChildren[0];
      return typeName(argument?.childForFieldName('type'), depth + 1);
    }
    case 'struct_specifier':
    case 'class_specifier':
      return typeName(node.childForFieldName('name'), depth + 1);
    default:
      return undefined;
  }
}

/** The name of the function symbol: what the extractor's name refiner reads. */
function symbolName(declarator: Node): string | undefined {
  let at = declarator.childForFieldName('declarator');
  while (at?.childForFieldName('declarator')) at = at.childForFieldName('declarator');
  return at?.text;
}

/** `a::b::f` as the scope `a::b::` and the leaf `f`. */
function qualified(node: Node): { scope: string; leaf: Node } | undefined {
  const scopes: string[] = [];
  let at: Node | null = node;
  for (let depth = 0; at?.type === 'qualified_identifier' && depth <= MAX_CHAIN; depth++) {
    scopes.push(at.childForFieldName('scope')?.text ?? '');
    at = at.childForFieldName('name');
  }
  return at && at.type !== 'qualified_identifier'
    ? { scope: `${scopes.join('::')}::`, leaf: at }
    : undefined;
}

/** The name a call or a definition goes by: `f`, `f<T>`. */
const leafName = (leaf: Node | null | undefined): string | undefined =>
  leaf?.type === 'template_function' || leaf?.type === 'template_method'
    ? leaf.childForFieldName('name')?.text
    : leaf?.text;

const isChain = (node: Node | null | undefined, depth = 0): boolean =>
  !!node &&
  depth <= MAX_CHAIN &&
  (node.type === 'identifier' ||
    node.type === 'this' ||
    (node.type === 'field_expression' && isChain(node.childForFieldName('argument'), depth + 1)));

const BLOCKS = [
  'compound_statement',
  'for_statement',
  'for_range_loop',
  'if_statement',
  'while_statement',
  'switch_statement',
  'catch_clause',
];

class CppCalls extends CCalls {
  protected override readonly blocks: string[] = BLOCKS;
  protected override readonly visited: string[] = [
    'function_definition',
    'declaration',
    'field_declaration',
    'parameter_declaration',
    'call_expression',
    'new_expression',
    'preproc_include',
    'class_specifier',
    'struct_specifier',
    'lambda_expression',
    'for_range_loop',
    ...BLOCKS,
  ];

  protected override visit(node: Node): void {
    switch (node.type) {
      case 'class_specifier':
      case 'struct_specifier':
        this.declareClass(node);
        return;
      case 'field_declaration':
        this.dataMember(node);
        return;
      case 'lambda_expression':
        this.open(node);
        return;
      case 'for_range_loop':
        // The loop variable holds in the body, which is inside the statement.
        this.open(node);
        this.bind(
          declaratorName(node.childForFieldName('declarator')),
          typeName(node.childForFieldName('type')),
          node.childForFieldName('right')?.endIndex,
        );
        return;
      case 'parameter_declaration':
        if (this.ofDefinition(node)) {
          const name = declaratorName(node.childForFieldName('declarator'));
          this.bind(name, typeName(node.childForFieldName('type')));
        }
        return;
      case 'new_expression': {
        const type = typeName(node.childForFieldName('type'));
        if (type) this.site(node, () => ({ name: last(type), isNew: true }));
        return;
      }
      default:
        super.visit(node);
    }
  }

  /** A parameter of a definition, a lambda or a `catch`. */
  protected override ofDefinition(node: Node): boolean {
    const at = node.parent?.parent;
    return (
      super.ofDefinition(node) ||
      (at?.type === 'abstract_function_declarator' && at.parent?.type === 'lambda_expression') ||
      at?.type === 'catch_clause'
    );
  }

  private declareClass(node: Node): void {
    const name = typeName(node.childForFieldName('name'));
    if (!name || !node.childForFieldName('body')) return;
    const clause = node.children.find((c) => c?.type === 'base_class_clause');
    const base = typeName(kids(clause).find((c) => c.type !== 'access_specifier'));
    const own = last(name);
    this.classes[own] = { fields: {}, returns: {}, ...(base ? { extends: base } : {}) };
    this.open(node, { owner: own, members: true });
  }

  /** A data member of the class around, typed by its declaration. */
  private dataMember(node: Node): void {
    const type = typeName(node.childForFieldName('type'));
    for (const declarator of node.childrenForFieldName('declarator')) {
      if (!declarator?.isNamed || isFunctionDeclarator(declarator)) continue;
      const name = declaratorName(declarator);
      this.bind(name, type);
      const own = this.scope.owner;
      if (name && own && this.classes[own])
        this.classes[own].fields[name] = type ? { name: type } : null;
    }
  }

  protected override variable(declarator: Node, target: Node | null): void {
    const declared = typeName(this.declarationOf(declarator)?.childForFieldName('type'));
    const value =
      declarator.type === 'init_declarator' ? declarator.childForFieldName('value') : null;
    const created =
      value?.type === 'new_expression' ? typeName(value.childForFieldName('type')) : undefined;
    this.bind(declaratorName(target), declared ?? created);
  }

  private declarationOf(declarator: Node): Node | null {
    return declarator.parent;
  }

  protected override definition(node: Node): void {
    const symbol = functionDeclarator(node.childForFieldName('declarator'));
    const name = symbol ? symbolName(symbol) : undefined;
    const callee = symbol?.childForFieldName('declarator');
    const where = callee?.type === 'qualified_identifier' ? qualified(callee) : undefined;
    const written = where?.scope.slice(0, -2).split('::').pop();
    const type = written || this.scope.owner;
    const method = type ? (where ? leafName(where.leaf) : name) : undefined;
    this.open(node, {
      ...(symbol ? { within: lines(symbol) } : {}),
      ...(type ? { owner: type } : {}),
    });
    if (!symbol || !name) return;
    const space = this.space(node);
    const fn: CFunction = {
      name,
      line: symbol.startPosition.row + 1,
      defined: true,
      internal: this.isStatic(node) || space.anonymous,
      ...(type ? { type } : {}),
      ...(space.path ? { space: space.path } : {}),
      ...(type && method ? { method } : {}),
    };
    this.functions.push(fn);
  }

  protected override prototype(symbol: Node, name: string, declaration: Node): CFunction {
    const { path, anonymous } = this.space(declaration);
    const base = super.prototype(symbol, name, declaration);
    return { ...base, internal: base.internal || anonymous, ...(path ? { space: path } : {}) };
  }

  /** The namespaces around a node, and whether one of them has no name. */
  private space(node: Node): { path: string; anonymous: boolean } {
    const names: string[] = [];
    let anonymous = false;
    for (let at = node.parent; at; at = at.parent) {
      if (at.type !== 'namespace_definition') continue;
      const name = at.childForFieldName('name')?.text;
      if (name) names.unshift(name);
      else anonymous = true;
    }
    return { path: names.join('::'), anonymous };
  }

  protected override call(node: Node): void {
    const callee = node.childForFieldName('function');
    if (!callee) return;
    if (callee.type === 'identifier' || callee.type === 'template_function') {
      const name = leafName(callee);
      if (name) this.site(node, (scope) => ({ name, type: named(scope.owner) }));
    } else if (callee.type === 'qualified_identifier') {
      const path = qualified(callee);
      const name = leafName(path?.leaf);
      if (path && name) {
        this.site(node, (scope) => ({
          name,
          method: true,
          receiver: path.scope,
          owner: scope.owner,
        }));
      }
    } else if (callee.type === 'field_expression') {
      this.site(node, (scope) => this.member(callee, scope));
    }
  }

  /** `object.name()` and `object->name()`: what the receiver is, as far as the file says. */
  private member(callee: Node, scope: Scope): Shape | null {
    const name = leafName(callee.childForFieldName('field'));
    if (!name) return null;
    const object = callee.childForFieldName('argument');
    if (object?.type === 'this') {
      return { name, method: true, receiver: 'this', type: named(scope.owner) };
    }
    if (object?.type === 'identifier') {
      const found = this.lookup(scope, object.text);
      const shape: Shape = { name, method: true, receiver: object.text, type: named(found?.type) };
      if (!found?.type && scope.owner) shape.owner = scope.owner;
      return shape;
    }
    // `this->field.m()` is typed by the field.
    const inner = object?.type === 'field_expression' ? object : undefined;
    const fieldType =
      inner?.childForFieldName('argument')?.type === 'this'
        ? this.field(scope, leafName(inner.childForFieldName('field')) ?? '')
        : undefined;
    return {
      name,
      method: true,
      receiver: isChain(object) ? '.' : undefined,
      type: named(fieldType),
    };
  }
}

export const readCppCalls = (root: Node): TreeCalls => new CppCalls(root).read();
