/**
 * The heritage clauses and type references of a JavaScript or TypeScript module
 * (#877), taken in the walk that reads its call sites and kept in the parse
 * cache with them. Names are kept as written; scope resolution follows them.
 */
import type { Node } from 'web-tree-sitter';
import { bindingDeclarator } from './js-bindings.js';
import { lines, named } from './type-record.js';

export interface TypeUse {
  /** The type as named here: `Foo`, `ns.Foo`. */
  name: string;
  /** Source offset, for the import bindings that hold only in a block. */
  at: number;
  line: number;
  /** `import('x').Name` names its module in place. */
  module?: string;
  /** A heritage clause rather than a type reference. */
  heritage?: 'EXTENDS' | 'IMPLEMENTS';
  /** Lines of the class or interface whose heritage this is. */
  of?: [number, number];
}

/** Node types the walk visits for this alone. */
export const TYPE_NODES = [
  'type_identifier',
  'nested_type_identifier',
  'infer_type',
  'mapped_type_clause',
];

const DECLARATIONS = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'class',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
]);

/** Where `import('x').Name` is a type: anywhere else it is a member that is read. */
const IMPORT_TYPE_HOLDERS = new Set([
  'type_annotation',
  'type_arguments',
  'type_alias_declaration',
  'union_type',
  'intersection_type',
  'array_type',
  'constraint',
  'default_type',
  'function_type',
  'readonly_type',
]);
/** `x as import('x').Name`: the type is what follows the value. */
const CASTS = new Set(['as_expression', 'satisfies_expression']);

/** A plain or dotted name: a base class built by a call names no type. */
const PLAIN_NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$.\s]*$/u;

const compact = (text: string): string => text.replace(/\s+/g, '');
const head = (name: string): string => name.split('.')[0]!;

export class TypeUses {
  private readonly uses: TypeUse[] = [];
  /** Starts of the type names that are no reference: declared names and heritage. */
  private readonly taken = new Set<number>();
  /** Type parameter name → the source ranges in which it hides that name. */
  private readonly hidden = new Map<string, [number, number][]>();
  private readonly declared = new Set<string>();
  /** One reference per name and line is enough for an edge. */
  private readonly seen = new Set<string>();

  visit(node: Node): void {
    const { type } = node;
    if (type === 'type_identifier' || type === 'nested_type_identifier') this.reference(node);
    else if (DECLARATIONS.has(type)) this.declaration(node);
    else if (type === 'type_parameter')
      this.hide(node.childForFieldName('name'), node.parent?.parent);
    else if (type === 'mapped_type_clause')
      this.hide(node.childForFieldName('name'), node.parent?.parent);
    else if (type === 'infer_type') {
      let within = node.parent;
      while (within && within.type !== 'conditional_type') within = within.parent;
      this.hide(named(node)[0], within);
    } else if (type === 'call_expression') this.importType(node);
  }

  /** The uses that can resolve: of an imported name, or of a type declared here. */
  known(imported: string[]): TypeUse[] {
    const names = new Set([...this.declared, ...imported]);
    return this.uses.filter((use) => {
      if (use.module !== undefined) return true;
      const name = head(use.name);
      return (
        names.has(name) &&
        !this.hidden.get(name)?.some(([from, to]) => use.at >= from && use.at < to)
      );
    });
  }

  private declaration(node: Node): void {
    const name = node.childForFieldName('name');
    if (name) this.taken.add(name.startIndex);
    const binding = bindingDeclarator(node);
    const declared = name?.text ?? binding?.childForFieldName('name')?.text;
    if (declared) this.declared.add(declared);
    const of = lines(binding ?? node);
    const add = (targets: (Node | null)[], relation: 'EXTENDS' | 'IMPLEMENTS'): void => {
      for (const target of targets) if (target) this.heritage(target, relation, of);
    };
    for (const child of named(node)) {
      if (child.type === 'extends_type_clause') add(child.childrenForFieldName('type'), 'EXTENDS');
      if (child.type !== 'class_heritage') continue;
      for (const clause of named(child)) {
        if (clause.type === 'extends_clause') add(clause.childrenForFieldName('value'), 'EXTENDS');
        else if (clause.type === 'implements_clause') add(named(clause), 'IMPLEMENTS');
      }
    }
  }

  private heritage(node: Node, relation: 'EXTENDS' | 'IMPLEMENTS', of: [number, number]): void {
    const target = node.type === 'generic_type' ? node.childForFieldName('name') : node;
    if (!target?.isNamed || !PLAIN_NAME.test(target.text)) return;
    this.taken.add(target.startIndex);
    const line = target.startPosition.row + 1;
    this.uses.push({
      name: compact(target.text),
      at: target.startIndex,
      line,
      heritage: relation,
      of,
    });
  }

  private reference(node: Node): void {
    // The last word of `ns.Foo` is part of it, not a reference of its own.
    if (node.type === 'nested_type_identifier') {
      const last = node.childForFieldName('name');
      if (last) this.taken.add(last.startIndex);
    }
    if (this.taken.has(node.startIndex)) return;
    this.add({ name: compact(node.text), at: node.startIndex, line: node.startPosition.row + 1 });
  }

  private importType(call: Node): void {
    if (call.childForFieldName('function')?.type !== 'import') return;
    const member = call.parent;
    const holder = member?.type === 'member_expression' ? member.parent : null;
    if (!member || !holder) return;
    const cast = CASTS.has(holder.type) && named(holder)[0]?.id !== member.id;
    if (!cast && !IMPORT_TYPE_HOLDERS.has(holder.type)) return;
    const [specifier] = named(call.childForFieldName('arguments'));
    const name = member.childForFieldName('property')?.text;
    if (specifier?.type !== 'string' || !name) return;
    const module = specifier.text.slice(1, -1);
    this.add({ name, module, at: call.startIndex, line: call.startPosition.row + 1 });
  }

  private add(use: TypeUse): void {
    const key = `${use.module ?? ''}\0${use.name}\0${use.line}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.uses.push(use);
  }

  private hide(name: Node | null | undefined, within: Node | null | undefined): void {
    if (!name || !within) return;
    this.taken.add(name.startIndex);
    const ranges = this.hidden.get(name.text) ?? [];
    ranges.push([within.startIndex, within.endIndex]);
    this.hidden.set(name.text, ranges);
  }
}
