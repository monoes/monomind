/**
 * The call sites of a JavaScript or TypeScript module, from its syntax tree,
 * with what the file says about each receiver (#874). Comments, strings,
 * declarations and comparisons are not calls here. Taken at parse time and kept
 * in the parse cache with the module record.
 */
import type { Node, Tree } from 'web-tree-sitter';
import { bindingDeclarator, isModuleLoad, patternNames } from './js-bindings.js';
import {
  BUILTIN,
  type Declared,
  lines,
  type Members,
  named,
  returnType,
  shapeOf,
  type TypeRef,
  typeOfAnnotation,
  typeOfValue,
  unwrap,
} from './type-record.js';
import { TYPE_NODES, TypeUses } from './type-uses.js';
import { exportedValues, type Used, type ValueRecord, valueNodes } from './value-refs.js';

export interface CallRecord {
  /** Source offset of the call expression. */
  at: number;
  /** The called name; `''` for a computed member (`a[b]()`). */
  name: string;
  /** `x.name()` rather than `name()`. */
  method?: boolean;
  isNew?: boolean;
  /**
   * The receiver: its one word (`x`, `this`, `super`), `.` for a longer name
   * (`a.b`), `''` for `(await import(..))`; absent for any other expression.
   */
  receiver?: string;
  /** What the receiver is, as far as the file says. */
  type?: TypeRef;
  /** A bare call of a parameter or a variable that holds no declared function. */
  local?: boolean;
  /** C# and C++: the class around a call on a name the file does not declare (a type, a field or an inherited member). */
  owner?: string;
  /** Lines of the innermost function symbol around the call; absent at module level. */
  within?: [number, number];
}

/** What a module declares, for following a receiver's type into it. */
export interface Declarations {
  classes: Record<string, Members>;
  /** Interfaces and type aliases: a value of one may be any implementation. */
  shapes: Record<string, Members>;
  /** Top-level functions and what they return. */
  functions: Declared;
  /** Top-level variables and what they hold. */
  values: Declared;
}

interface CallRead {
  calls: CallRecord[];
  /** Names used as values that no parameter or variable holds. */
  values: ValueRecord[];
  declarations: Declarations;
  /** Heritage and type names, read in the same walk (#877). */
  types: TypeUses;
}

interface Local {
  type: () => TypeRef | undefined;
  /** A parameter or variable, not a function or class declared under this name. */
  value: boolean;
  /** The lines of the function symbol declared under this name. */
  fn?: [number, number];
}

interface ClassScope {
  name: string;
  record: Members;
}

interface Scope {
  end: number;
  parent?: Scope;
  names: Map<string, Local>;
  /** What `this` is here. */
  self?: TypeRef;
  cls?: ClassScope;
  /** Lines of the function symbol around, as `CallRecord.within`. */
  within?: [number, number];
}

const CLASSES = ['class_declaration', 'abstract_class_declaration', 'class'];
const FUNCTIONS = [
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'generator_function',
  'arrow_function',
  'method_definition',
];
const BLOCKS = ['statement_block', 'for_statement', 'for_in_statement', 'catch_clause'];
const SCOPES = new Set([...CLASSES, ...FUNCTIONS, ...BLOCKS, 'switch_body']);
const OTHERS = [
  'call_expression',
  'new_expression',
  'variable_declarator',
  'required_parameter',
  'optional_parameter',
  'public_field_definition',
  'assignment_expression',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
  'type_parameter',
];
const VISITED = [...SCOPES, ...OTHERS, ...TYPE_NODES];

const field = (node: Node, name: string): Node | null => node.childForFieldName(name);

/** How many steps of members and calls a type is kept through. */
const MAX_CHAIN = 5;

const depthOf = (type: TypeRef): number =>
  'on' in type && type.on ? 1 + depthOf(type.on) : 'promise' in type ? depthOf(type.promise) : 0;

/** `this` in a method of an object literal is that object. */
const objectSelf = (holder: Node | null): Partial<Scope> =>
  holder?.type === 'object' ? { self: { object: lines(holder) } } : {};

const lookup = (scope: Scope, name: string): Local | undefined => {
  for (let at: Scope | undefined = scope; at; at = at.parent) {
    const local = at.names.get(name);
    if (local) return local;
  }
  return undefined;
};

class Reader {
  private readonly declarations: Declarations = {
    classes: {},
    shapes: {},
    functions: {},
    values: {},
  };
  private readonly parameters = new Set<string>();
  private readonly types = new TypeUses();
  private readonly calls: [Node, Scope][] = [];
  private readonly values: [Used, Scope][] = [];
  private readonly exported = new Set<number>();
  /** Types are read once every name is declared, so order does not matter. */
  private readonly later: (() => void)[] = [];
  private readonly assigned = new Map<Local, () => TypeRef | undefined>();
  private scope: Scope;
  private readonly top: Scope;

  constructor(private readonly root: Node) {
    this.top = { end: Number.MAX_SAFE_INTEGER, names: new Map() };
    this.scope = this.top;
  }

  read(used: Used[]): CallRead {
    let next = 0;
    /** The values before `offset`, each in the scope around it. */
    const valuesBefore = (offset: number): void => {
      for (; next < used.length && used[next]!.at < offset; next++) {
        this.leave(used[next]!.at);
        this.values.push([used[next]!, this.scope]);
      }
    };
    for (const node of this.root.descendantsOfType(VISITED)) {
      if (!node?.isNamed) continue;
      const at = node.startIndex;
      valuesBefore(at);
      this.leave(at);
      this.visit(node);
    }
    valuesBefore(Number.MAX_SAFE_INTEGER);
    for (const run of this.later) run();
    const calls = this.calls.flatMap(([node, scope]) => this.call(node, scope) ?? []);
    const values = this.values.flatMap(([value, scope]) => this.value(value, scope) ?? []);
    return { calls, values, declarations: this.declarations, types: this.types };
  }

  /** Back to the scope that holds `offset`. */
  private leave(offset: number): void {
    while (offset >= this.scope.end) this.scope = this.scope.parent!;
  }

  private value({ node, at }: Used, scope: Scope): ValueRecord | null {
    const name = node.text;
    const local = lookup(scope, name);
    // A parameter, variable or class says nothing about a function of that name.
    if (this.exported.has(at) || (local && !local.fn)) return null;
    return { at, name, declared: local?.fn, within: scope.within };
  }

  private visit(node: Node): void {
    const { type } = node;
    this.types.visit(node);
    if (TYPE_NODES.includes(type)) return;
    if (type === 'call_expression' || type === 'new_expression') {
      this.calls.push([node, this.scope]);
    } else if (CLASSES.includes(type)) this.enterClass(node);
    else if (FUNCTIONS.includes(type)) this.enterFunction(node);
    else if (SCOPES.has(type)) this.enterBlock(node);
    else if (type === 'variable_declarator') this.variable(node);
    else if (type.endsWith('_parameter') && type !== 'type_parameter') this.parameter(node);
    else if (type === 'public_field_definition') this.classField(node);
    else if (type === 'assignment_expression') this.assignment(node);
    else if (type === 'type_parameter') this.parameters.add(field(node, 'name')?.text ?? '');
    else {
      const name = field(node, 'name')?.text;
      if (!name) return;
      if (type === 'enum_declaration') this.declare(name, () => undefined, false);
      else this.shape(name, node);
    }
  }

  /** An interface or type alias: its members type what is read through it. */
  private shape(name: string, node: Node): void {
    const value = field(node, 'body') ?? field(node, 'value');
    const heritage = named(node).find((c) => c.type === 'extends_type_clause');
    const base = heritage ? named(heritage)[0]?.text : undefined;
    const object = value?.type === 'interface_body' || value?.type === 'object_type';
    this.declarations.shapes[name] = { fields: {}, returns: {} };
    this.later.push(() => {
      const members = shapeOf(object ? value : null, this.parameters);
      const alias =
        value?.type === 'union_type' ? typeOfAnnotation(value, this.parameters) : undefined;
      const union = alias && ('union' in alias ? alias.union : [alias]);
      this.declarations.shapes[name] = { ...members, extends: base, union };
    });
  }

  private push(node: Node, changes: Partial<Scope> = {}): void {
    const { self, cls, within } = this.scope;
    this.scope = {
      end: node.endIndex,
      parent: this.scope,
      names: new Map(),
      self,
      cls,
      within,
      ...changes,
    };
  }

  private declare(name: string, type: Local['type'], value: boolean): Local {
    let reading = false;
    let known: { type?: TypeRef } | undefined;
    const local: Local = {
      value,
      // Read once, after the whole file is declared: chains of locals stay linear.
      type: () => {
        if (known) return known.type;
        if (reading) return undefined; // `const a = b, b = a`
        reading = true;
        const found = type() ?? this.assigned.get(local)?.();
        reading = false;
        known = { type: found && depthOf(found) <= MAX_CHAIN ? found : undefined };
        return known.type;
      },
    };
    this.scope.names.set(name, local);
    return local;
  }

  /** The type of an expression, read in `scope`. */
  private typeOf(node: Node | null, scope: Scope): TypeRef | undefined {
    const typeOfName = (name: string) => {
      const local = lookup(scope, name);
      return local ? local.type() : { name };
    };
    return typeOfValue(node, typeOfName, this.parameters, scope.self);
  }

  /** A declaration's annotation, else its initial value. */
  private declaredType(node: Node, scope: Scope): () => TypeRef | undefined {
    const annotation = field(node, 'type');
    const value = field(node, 'value');
    return () =>
      annotation ? typeOfAnnotation(annotation, this.parameters) : this.typeOf(value, scope);
  }

  private enterClass(node: Node): void {
    const bound = node.parent?.type === 'variable_declarator' ? field(node.parent, 'name') : null;
    const name = field(node, 'name')?.text ?? bound?.text ?? '';
    if (name && node.type !== 'class') this.declare(name, () => ({ name }), false);
    const record: Members = { fields: {}, returns: {} };
    const heritage = named(node).find((c) => c.type === 'class_heritage');
    const clause = heritage ? named(heritage).find((c) => c.type === 'extends_clause') : null;
    const base = clause ? field(clause, 'value')?.text : undefined;
    if (base) record.extends = base;
    if (name) this.declarations.classes[name] = record;
    this.push(node, { self: name ? { name } : undefined, cls: { name, record } });
  }

  private enterFunction(node: Node): void {
    const name = field(node, 'name')?.text;
    const { type } = node;
    // The functions the extractor gives a node: the rest fold into the one around.
    const binding = bindingDeclarator(node);
    const own = name || binding ? { within: lines(binding ?? node) } : {};
    if (type === 'method_definition') {
      const cls = node.parent?.type === 'class_body' ? this.scope.cls : undefined;
      // A getter is read like a field.
      if (cls && name && node.children.some((c) => c?.type === 'get'))
        this.setField(cls, name, () => returnType(node, this.parameters));
      else if (cls && name) this.returns(cls.record.returns, name, node);
      this.push(node, { ...own, ...objectSelf(node.parent) });
      return;
    }
    if (type.endsWith('_declaration') && name) {
      this.declare(name, () => BUILTIN, false).fn = lines(node);
      if (this.scope === this.top) this.returns(this.declarations.functions, name, node);
    }
    // A `function` has a `this` of its own; an arrow keeps the one around it.
    const holder = node.parent?.type === 'pair' ? node.parent.parent : null;
    this.push(
      node,
      type === 'arrow_function' ? own : { ...own, self: undefined, ...objectSelf(holder) },
    );
    const only = field(node, 'parameter');
    if (only) this.declare(only.text, () => undefined, true);
  }

  private returns(into: Declared, name: string, fn: Node): void {
    into[name] = null;
    this.later.push(() => {
      into[name] = returnType(fn, this.parameters) ?? null;
    });
  }

  private enterBlock(node: Node): void {
    this.push(node);
    const bound =
      node.type === 'catch_clause'
        ? field(node, 'parameter')
        : node.type === 'for_in_statement'
          ? field(node, 'left')
          : null;
    for (const name of bound ? patternNames(bound) : []) this.declare(name, () => undefined, true);
  }

  private variable(node: Node): void {
    const pattern = field(node, 'name');
    const value = field(node, 'value');
    if (!pattern || (value && isModuleLoad(value))) return;
    if (pattern.type !== 'identifier') {
      this.destructure(pattern, this.declaredType(node, this.scope));
      return;
    }
    const name = pattern.text;
    const scope = this.scope;
    const isClass = value?.type === 'class';
    const isFunction = value !== null && FUNCTIONS.includes(value.type);
    const type = isClass ? () => ({ name }) : this.declaredType(node, scope);
    const local = this.declare(name, type, !isClass && !isFunction);
    if (isFunction && !isClass) local.fn = lines(node);
    if (scope !== this.top || isClass) return;
    if (isFunction) this.returns(this.declarations.functions, name, value);
    else {
      this.later.push(() => {
        this.declarations.values[name] = local.type() ?? null;
      });
    }
  }

  /** `{ a, b: c }` takes the members of `from`; other shapes bind unknown values. */
  private destructure(pattern: Node, from: () => TypeRef | undefined): void {
    for (const name of patternNames(pattern)) this.declare(name, () => undefined, true);
    if (pattern.type !== 'object_pattern') return;
    for (const property of named(pattern)) {
      const isPair = property.type === 'pair_pattern';
      const local = isPair ? field(property, 'value') : property;
      if (local?.type !== (isPair ? 'identifier' : 'shorthand_property_identifier_pattern'))
        continue;
      const key = isPair ? field(property, 'key')?.text : local.text;
      if (!key) continue;
      const type = (): TypeRef | undefined => {
        const on = from();
        return on ? { field: key, on } : undefined;
      };
      this.declare(local.text, type, true);
    }
  }

  private parameter(node: Node): void {
    const pattern = field(node, 'pattern');
    // A parameter of a function type or signature declares nothing here.
    if (!pattern || !FUNCTIONS.includes(node.parent?.parent?.type ?? '')) return;
    const type = this.declaredType(node, this.scope);
    // `function f(this: Foo)` says what `this` is.
    if (pattern.type === 'this') {
      this.scope.self = typeOfAnnotation(field(node, 'type'), this.parameters);
      return;
    }
    if (pattern.type !== 'identifier') {
      this.destructure(pattern, type);
      return;
    }
    this.declare(pattern.text, type, true);
    // `constructor(private db: Db)` declares a field as well.
    const isProperty = node.children.some(
      (c) => c?.type === 'accessibility_modifier' || c?.type === 'readonly',
    );
    if (isProperty && this.scope.cls) this.setField(this.scope.cls, pattern.text, type);
  }

  private setField(cls: ClassScope, name: string, type: () => TypeRef | undefined): void {
    cls.record.fields[name] ??= null;
    this.later.push(() => {
      cls.record.fields[name] ??= type() ?? null;
    });
  }

  private classField(node: Node): void {
    const name = field(node, 'name')?.text;
    const cls = this.scope.cls;
    if (!name || !cls) return;
    this.setField(cls, name, this.declaredType(node, this.scope));
    const value = field(node, 'value');
    if (value && FUNCTIONS.includes(value.type)) this.returns(cls.record.returns, name, value);
  }

  /** `x = new Foo()` for an `x` declared bare, and `this.x = ..` for a field. */
  private assignment(node: Node): void {
    const left = field(node, 'left');
    const right = field(node, 'right');
    const scope = this.scope;
    for (const value of exportedValues(node)) this.exported.add(value.startIndex);
    if (left?.type === 'identifier') {
      const local = lookup(scope, left.text);
      // `x = await import(..)` binds the name, as the module record has it.
      const loaded = right !== null && isModuleLoad(right);
      if (local && (loaded || !this.assigned.has(local))) {
        const read = () => (loaded ? { name: left.text } : this.typeOf(right, scope));
        this.assigned.set(local, read);
      }
    } else if (left?.type === 'member_expression' && field(left, 'object')?.type === 'this') {
      const name = field(left, 'property')?.text;
      if (name && scope.cls) this.setField(scope.cls, name, () => this.typeOf(right, scope));
    }
  }

  private call(node: Node, scope: Scope): CallRecord | null {
    const isNew = node.type === 'new_expression' || undefined;
    let callee = field(node, isNew ? 'constructor' : 'function');
    // A tagged template is not counted as a call.
    if (!callee || field(node, 'arguments')?.type === 'template_string') return null;
    callee = unwrap(callee);
    // `await f<T>()` parses as a call of `await f`.
    if (callee.type === 'await_expression') callee = named(callee)[0] ?? callee;
    const at = node.startIndex;
    const { within } = scope;
    if (callee.type === 'identifier') {
      const local = lookup(scope, callee.text)?.value || undefined;
      return { at, name: callee.text, isNew, local, within };
    }
    if (callee.type === 'subscript_expression') return { at, name: '', within };
    if (callee.type !== 'member_expression') return null;
    const name = field(callee, 'property')?.text;
    const object = field(callee, 'object');
    if (!name || !object) return null;
    const on = unwrap(object);
    const base = { at, name, method: true, isNew, within };
    if (on.type === 'super') {
      const parent = scope.cls?.record.extends;
      return { ...base, receiver: 'super', type: parent ? { name: parent } : undefined };
    }
    if (isModuleLoad(on) && on.type !== 'member_expression') return { ...base, receiver: '' };
    const receiver =
      on.type === 'identifier' || on.type === 'this'
        ? on.text
        : on.type === 'member_expression'
          ? '.'
          : undefined;
    const type = this.typeOf(object, scope);
    // Nothing could resolve these: keep them out of the parse cache.
    if (!type && receiver === undefined) return null;
    if (type && 'builtin' in type && !type.element) return null;
    return { ...base, receiver, type };
  }
}

export function readCalls(tree: Tree): CallRead {
  return new Reader(tree.rootNode).read(valueNodes(tree));
}
