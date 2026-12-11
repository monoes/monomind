/** Python call sites from the syntax tree (#916). */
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

/** `a.b.c` as written, or undefined when any part is not a plain name. */
function dotted(node: Node | null): string | undefined {
  const parts: string[] = [];
  let at = node;
  for (let depth = 0; at?.type === 'attribute' && depth < MAX_CHAIN; depth++) {
    parts.unshift(at.childForFieldName('attribute')?.text ?? '');
    at = at.childForFieldName('object');
  }
  if (at?.type !== 'identifier') return undefined;
  parts.unshift(at.text);
  return parts.every(Boolean) ? parts.join('.') : undefined;
}

/** A type annotation that names a class: `Svc`, `mod.Svc`. */
const annotation = (node: Node | null): string | undefined =>
  node?.type === 'type' ? dotted(kids(node)[0] ?? null) : undefined;

/** `Svc()`: by convention a class is named with a capital. */
function constructed(value: Node | null): string | undefined {
  if (value?.type !== 'call') return undefined;
  const name = dotted(value.childForFieldName('function'));
  const last = name?.split('.').pop() ?? '';
  return /^[A-Z]/.test(last) ? name : undefined;
}

/** Names a target binds: `a`, `a, b`, `(a, [b])`. */
const targets = (node: Node | null): string[] =>
  !node
    ? []
    : node.type === 'identifier'
      ? [node.text]
      : ['pattern_list', 'tuple_pattern', 'list_pattern'].includes(node.type)
        ? kids(node).flatMap(targets)
        : [];

class PythonCalls extends CallWalker {
  protected readonly visited = [
    'function_definition',
    'lambda',
    'class_definition',
    'parameters',
    'lambda_parameters',
    'assignment',
    'augmented_assignment',
    'for_statement',
    'for_in_clause',
    'as_pattern',
    'named_expression',
    'call',
  ];

  protected visit(node: Node): void {
    switch (node.type) {
      case 'function_definition':
        this.open(node, { within: lines(node) });
        return;
      case 'lambda':
        this.open(node);
        return;
      case 'class_definition':
        this.declareClass(node);
        return;
      case 'parameters':
      case 'lambda_parameters':
        for (const parameter of kids(node)) this.parameter(parameter);
        return;
      case 'assignment': {
        const left = node.childForFieldName('left');
        const type = annotation(node.childForFieldName('type'));
        if (left?.type === 'identifier') {
          this.bind(left.text, type ?? constructed(node.childForFieldName('right')));
        } else for (const name of targets(left)) this.bind(name);
        return;
      }
      case 'augmented_assignment':
      case 'for_statement':
      case 'for_in_clause':
        for (const name of targets(node.childForFieldName('left'))) this.bind(name);
        return;
      case 'as_pattern':
        for (const target of kids(node.childForFieldName('alias'))) {
          for (const name of targets(target)) this.bind(name);
        }
        return;
      case 'named_expression':
        this.bind(node.childForFieldName('name')?.text);
        return;
      default:
        this.site(node, (scope) => this.shape(node, scope));
    }
  }

  private declareClass(node: Node): void {
    const name = node.childForFieldName('name')?.text;
    if (name) {
      const base = dotted(kids(node.childForFieldName('superclasses'))[0] ?? null);
      this.classes[name] = { fields: {}, returns: {}, ...(base ? { extends: base } : {}) };
    }
    this.open(node, { owner: name });
  }

  private parameter(node: Node): void {
    switch (node.type) {
      case 'identifier':
        this.bind(node.text);
        return;
      case 'typed_parameter':
        this.bind(
          kids(node).find((c) => c.type === 'identifier')?.text,
          annotation(node.childForFieldName('type')),
        );
        return;
      case 'default_parameter':
      case 'typed_default_parameter':
        this.bind(node.childForFieldName('name')?.text, annotation(node.childForFieldName('type')));
        return;
      case 'list_splat_pattern':
      case 'dictionary_splat_pattern':
        this.bind(kids(node).find((c) => c.type === 'identifier')?.text);
    }
  }

  private shape(node: Node, scope: Scope): Shape | null {
    const callee = node.childForFieldName('function');
    if (callee?.type === 'identifier') return { name: callee.text };
    if (callee?.type !== 'attribute') return null;
    const name = callee.childForFieldName('attribute')?.text;
    if (!name) return null;
    // The receiver as written (`a.b`), which may be a module's dotted name.
    const receiver = dotted(callee.childForFieldName('object'));
    // `self` and `cls` are the class the method is in.
    const own = receiver === 'self' || receiver === 'cls' ? scope.owner : undefined;
    const declared =
      receiver && !receiver.includes('.') ? this.lookup(scope, receiver)?.type : undefined;
    return { name, method: true, receiver, type: named(own ?? declared) };
  }
}

export const readPythonCalls = (root: Node): TreeCalls => new PythonCalls(root).read();
