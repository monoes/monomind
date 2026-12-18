/** C# call sites from the syntax tree (#916). */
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
  type Using,
} from './tree-call-walker.js';

const CLASSES = [
  'class_declaration',
  'struct_declaration',
  'interface_declaration',
  'record_declaration',
  'record_struct_declaration',
];

/** The type a declaration names: `T`, `T<U>`, `T?`, `a.T`; nothing for `var`, an array or a keyword. */
function typeName(node: Node | null | undefined, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  switch (node.type) {
    case 'identifier':
      return node.text;
    case 'generic_name':
      return kids(node).find((c) => c.type === 'identifier')?.text;
    case 'nullable_type':
      return typeName(kids(node)[0], depth + 1);
    case 'qualified_name': {
      const qualifier = typeName(node.childForFieldName('qualifier'), depth + 1);
      const name = typeName(node.childForFieldName('name'), depth + 1);
      return qualifier && name ? `${qualifier}.${name}` : undefined;
    }
    default:
      return undefined;
  }
}

/** `new T()` and `(T)x` give a `var` its type. */
function created(value: Node | null | undefined): string | undefined {
  if (value?.type === 'object_creation_expression') {
    return typeName(value.childForFieldName('type'));
  }
  return value?.type === 'cast_expression' ? typeName(value.childForFieldName('type')) : undefined;
}

/** `a.b.c`, `this.b` as a chain of names and member accesses. */
function isChain(node: Node | null | undefined, depth = 0): boolean {
  if (!node || depth > MAX_CHAIN) return false;
  if (node.type === 'identifier' || node.type === 'this') return true;
  return node.type === 'member_access_expression' && isChain(node.child(0), depth + 1);
}

const BLOCKS = [
  'block',
  'for_statement',
  'foreach_statement',
  'using_statement',
  'while_statement',
  'lock_statement',
  'fixed_statement',
  'catch_clause',
  'switch_section',
  'switch_expression_arm',
];

/** Nodes whose parameter list is a scope the walk opens. */
const FUNCTIONS = [
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
  ...CLASSES,
];

/** The name a member access or invocation ends in: `M`, `M<T>`. */
const memberName = (node: Node | null | undefined): string | undefined =>
  node?.type === 'identifier' ? node.text : typeName(node);

class CsharpCalls extends CallWalker {
  protected readonly blocks = BLOCKS;
  protected readonly visited = [
    ...CLASSES,
    ...FUNCTIONS.filter((type) => !CLASSES.includes(type)),
    'parameter',
    'implicit_parameter',
    'variable_declarator',
    'property_declaration',
    'declaration_pattern',
    'declaration_expression',
    'catch_declaration',
    'from_clause',
    'let_clause',
    'foreach_statement',
    'using_directive',
    'file_scoped_namespace_declaration',
    'invocation_expression',
    'object_creation_expression',
    ...BLOCKS,
  ];
  private readonly namespaces: Record<string, string[]> = {};
  private readonly usings: Using[] = [];
  private fileNamespace = '';

  protected visit(node: Node): void {
    switch (node.type) {
      case 'method_declaration':
      case 'constructor_declaration':
      case 'local_function_statement':
        this.open(node, { within: lines(node) });
        return;
      case 'destructor_declaration':
      case 'operator_declaration':
      case 'conversion_operator_declaration':
      case 'anonymous_method_expression':
        this.open(node);
        return;
      case 'lambda_expression':
        this.open(node);
        // `x => x.M()`: a lone parameter has no type.
        this.bind(node.childForFieldName('parameters')?.text);
        return;
      case 'file_scoped_namespace_declaration':
        this.fileNamespace = node.childForFieldName('name')?.text ?? '';
        return;
      case 'using_directive':
        this.usings.push(...this.using(node));
        return;
      case 'parameter':
        if (FUNCTIONS.includes(node.parent?.parent?.type ?? '')) {
          this.bind(node.childForFieldName('name')?.text, typeName(node.childForFieldName('type')));
          if (this.scope.members) this.member(node.childForFieldName('name')?.text);
        }
        return;
      case 'implicit_parameter':
        this.bind(node.text);
        return;
      case 'variable_declarator':
        this.declarator(node);
        return;
      case 'property_declaration': {
        const name = node.childForFieldName('name')?.text;
        this.bind(name, typeName(node.childForFieldName('type')));
        this.member(name);
        return;
      }
      case 'declaration_pattern':
      case 'declaration_expression':
      case 'catch_declaration':
        this.bind(node.childForFieldName('name')?.text, typeName(node.childForFieldName('type')));
        return;
      case 'from_clause':
      case 'let_clause':
        this.bind(
          node.childForFieldName('name')?.text ??
            kids(node).find((c) => c.type === 'identifier')?.text,
        );
        return;
      case 'foreach_statement':
        // The loop variable holds in the body, which is inside the statement.
        this.open(node);
        this.bind(
          node.childForFieldName('left')?.text,
          typeName(node.childForFieldName('type')),
          node.childForFieldName('right')?.endIndex,
        );
        return;
      case 'invocation_expression':
      case 'object_creation_expression':
        this.site(node, (scope) => this.shape(node, scope));
        return;
      default:
        if (CLASSES.includes(node.type)) this.declareClass(node);
    }
  }

  override read(): TreeCalls {
    const read = super.read();
    const found = Object.keys(this.namespaces).length > 0;
    return {
      ...read,
      ...(found ? { namespaces: this.namespaces } : {}),
      ...(this.usings.length > 0 ? { usings: this.usings } : {}),
    };
  }

  private using(node: Node): Using[] {
    const parts = kids(node);
    const target = typeName(parts.at(-1));
    if (!target) return [];
    const has = (token: string): boolean => node.children.some((c) => c?.type === token);
    const alias = parts.length > 1 ? parts[0]!.text : undefined;
    return [
      {
        name: target,
        ...(alias ? { alias } : {}),
        ...(has('static') ? { static: true } : {}),
        ...(has('global') ? { global: true } : {}),
      },
    ];
  }

  /** A field, a local, or a name `using` holds: typed by its declaration or by `new T()`. */
  private declarator(node: Node): void {
    const declaration = node.parent;
    if (declaration?.type !== 'variable_declaration') return;
    const name = node.childForFieldName('name')?.text;
    const declared = typeName(declaration.childForFieldName('type'));
    const value = kids(node).find(
      (c) => c.type !== 'identifier' || c.id !== node.childForFieldName('name')?.id,
    );
    this.bind(name, declared ?? created(value));
    if (declaration.parent?.type === 'field_declaration') this.member(name);
  }

  /** A field or property of the class around: the walk's record of its members. */
  private member(name: string | undefined): void {
    const owner = this.scope.owner;
    if (name && owner && this.classes[owner]) this.classes[owner].fields[name] = null;
  }

  private namespaceOf(node: Node): string {
    const names: string[] = [];
    for (let at = node.parent; at; at = at.parent) {
      if (at.type === 'namespace_declaration')
        names.unshift(at.childForFieldName('name')?.text ?? '');
    }
    return [this.fileNamespace, ...names].filter(Boolean).join('.');
  }

  private declareClass(node: Node): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const owner = this.scope.owner;
    const path = owner ? `${owner}.${name}` : name;
    const bases = kids(node.children.find((c) => c?.type === 'base_list'));
    // The first base that is not named like an interface (`IFoo`) is the superclass.
    const base = bases.map(typeName).find((b) => b && !/^I[A-Z]/.test(b));
    this.classes[path] = { fields: {}, returns: {}, ...(base ? { extends: base } : {}) };
    if (!owner) {
      const space = this.namespaceOf(node);
      (this.namespaces[space] ??= []).push(name);
    }
    this.open(node, { owner: path, members: true });
  }

  private shape(node: Node, scope: Scope): Shape | null {
    if (node.type === 'object_creation_expression') {
      const type = typeName(node.childForFieldName('type'));
      return type ? { name: type, isNew: true } : null;
    }
    const own = named(scope.owner);
    const callee = node.childForFieldName('function');
    if (!callee) return null;
    if (callee.type === 'identifier' || callee.type === 'generic_name') {
      const name = memberName(callee);
      return name ? { name, type: own } : null;
    }
    if (callee.type === 'conditional_access_expression') {
      // `x?.M()`: the receiver is the condition.
      const name = memberName(
        kids(callee)
          .find((c) => c.type === 'member_binding_expression')
          ?.childForFieldName('name'),
      );
      return name ? this.onReceiver(name, callee.childForFieldName('condition'), scope) : null;
    }
    if (callee.type !== 'member_access_expression') return null;
    const name = memberName(callee.childForFieldName('name'));
    if (!name) return null;
    const first = callee.child(0);
    if (first?.type === 'this' || first?.type === 'base') {
      return { name, method: true, receiver: first.type, type: own };
    }
    return this.onReceiver(name, callee.childForFieldName('expression'), scope);
  }

  /** `object.name()`: what the receiver is, as far as the file says. */
  private onReceiver(name: string, object: Node | null | undefined, scope: Scope): Shape {
    if (object?.type === 'identifier') {
      const found = this.lookup(scope, object.text);
      const shape: Shape = { name, method: true, receiver: object.text, type: named(found?.type) };
      // A capitalized name the file does not declare is a type, or a member a base class has.
      if (!found && /^[A-Z]/.test(object.text)) shape.owner = scope.owner;
      return shape;
    }
    // `this.field.M()` is typed by the field.
    const field =
      object?.type === 'member_access_expression' && object.child(0)?.type === 'this'
        ? this.field(scope, memberName(object.childForFieldName('name')) ?? '')
        : undefined;
    const receiver = isChain(object) ? '.' : undefined;
    return { name, method: true, receiver, type: named(field) };
  }
}

export const readCsharpCalls = (root: Node): TreeCalls => new CsharpCalls(root).read();
