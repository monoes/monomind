/** C call sites from the syntax tree (#916). */
import type { Node } from 'web-tree-sitter';
import {
  CallWalker,
  type CFunction,
  type Include,
  kids,
  lines,
  MAX_CHAIN,
  type TreeCalls,
} from './tree-call-walker.js';

/** The name a declarator declares: `x`, `*x`, `(*x)(int)`, `x[3]`. */
export function declaratorName(node: Node | null | undefined, depth = 0): string | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  if (node.type === 'identifier' || node.type === 'field_identifier') return node.text;
  const next = node.childForFieldName('declarator') ?? kids(node)[0];
  return next && next.id !== node.id ? declaratorName(next, depth + 1) : undefined;
}

/** `int f(int)`: a function named by a plain identifier, not a variable of function pointer type. */
export const isFunctionDeclarator = (node: Node | null | undefined): node is Node =>
  node?.type === 'function_declarator' &&
  ['identifier', 'field_identifier'].includes(node.childForFieldName('declarator')?.type ?? '');

/** The function_declarator a definition's declarator wraps in pointers: the symbol the graph holds. */
export function functionDeclarator(node: Node | null | undefined, depth = 0): Node | undefined {
  if (!node || depth > MAX_CHAIN) return undefined;
  if (node.type === 'function_declarator') return node;
  return functionDeclarator(node.childForFieldName('declarator') ?? kids(node)[0], depth + 1);
}

const BLOCKS = ['compound_statement', 'for_statement'];

export class CCalls extends CallWalker {
  protected readonly blocks: string[] = BLOCKS;
  protected readonly visited: string[] = [
    'function_definition',
    'declaration',
    'parameter_declaration',
    'call_expression',
    'preproc_include',
    ...BLOCKS,
  ];
  protected readonly includes: Include[] = [];
  protected readonly functions: CFunction[] = [];

  protected visit(node: Node): void {
    switch (node.type) {
      case 'function_definition':
        this.definition(node);
        return;
      case 'declaration':
        this.declaration(node);
        return;
      case 'parameter_declaration':
        if (this.ofDefinition(node))
          this.bind(declaratorName(node.childForFieldName('declarator')));
        return;
      case 'preproc_include':
        this.include(node);
        return;
      case 'call_expression':
        this.call(node);
        return;
    }
  }

  override read(): TreeCalls {
    const read = super.read();
    return {
      ...read,
      ...(this.includes.length > 0 ? { includes: this.includes } : {}),
      ...(this.functions.length > 0 ? { functions: this.functions } : {}),
    };
  }

  private include(node: Node): void {
    const path = node.childForFieldName('path');
    if (!path) return;
    const system = path.type === 'system_lib_string';
    const text = system ? path.text.slice(1, -1) : path.text.replace(/^"|"$/g, '');
    if (text) this.includes.push({ path: text, ...(system ? { system } : {}) });
  }

  protected isStatic(node: Node): boolean {
    return kids(node).some((c) => c.type === 'storage_class_specifier' && c.text === 'static');
  }

  /** Whether a parameter belongs to the definition whose scope is open. */
  protected ofDefinition(node: Node): boolean {
    let at: Node | null = node.parent?.parent ?? null;
    if (at?.type !== 'function_declarator') return false;
    while (
      at.parent &&
      ['pointer_declarator', 'parenthesized_declarator'].includes(at.parent.type)
    ) {
      at = at.parent;
    }
    return at.parent?.type === 'function_definition';
  }

  protected definition(node: Node): void {
    const symbol = functionDeclarator(node.childForFieldName('declarator'));
    this.open(node, symbol ? { within: lines(symbol) } : {});
    const name = declaratorName(symbol?.childForFieldName('declarator'));
    if (!symbol || !name || !this.indexed(symbol, name)) return;
    this.functions.push({
      name,
      line: symbol.startPosition.row + 1,
      defined: true,
      internal: this.isStatic(node),
    });
  }

  /** Whether the function is one the graph holds a symbol for; subclasses may name it otherwise. */
  protected indexed(_symbol: Node, _name: string): boolean {
    return true;
  }

  /** A prototype is a function; any other declarator is a variable of this block. */
  protected declaration(node: Node): void {
    for (const declarator of node.childrenForFieldName('declarator')) {
      if (!declarator?.isNamed) continue;
      const target =
        declarator.type === 'init_declarator'
          ? declarator.childForFieldName('declarator')
          : declarator;
      if (isFunctionDeclarator(target)) {
        const name = declaratorName(target.childForFieldName('declarator'));
        if (name && !this.scope.within && this.indexed(target, name)) {
          this.functions.push(this.prototype(target, name, node));
        }
        continue;
      }
      this.variable(declarator, target);
    }
  }

  /** A function the file declares without a body. */
  protected prototype(symbol: Node, name: string, declaration: Node): CFunction {
    return {
      name,
      line: symbol.startPosition.row + 1,
      defined: false,
      internal: this.isStatic(declaration),
    };
  }

  /** A variable of this block: its declarator, and the name it is declared under. */
  protected variable(_declarator: Node, target: Node | null): void {
    this.bind(declaratorName(target));
  }

  protected call(node: Node): void {
    const callee = node.childForFieldName('function');
    if (callee?.type === 'identifier') this.site(node, () => ({ name: callee.text }));
  }
}

export const readCCalls = (root: Node): TreeCalls => new CCalls(root).read();
