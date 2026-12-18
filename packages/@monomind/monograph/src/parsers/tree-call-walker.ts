/**
 * The walk the call readers of Python, Go, Java and Rust share (#916): scopes
 * kept by source offset, and each call judged once the whole file is read, so a
 * Java field declared below its use still types it.
 */
import type { Node } from 'web-tree-sitter';
import type { CallRecord, Declarations } from './call-record.js';
import type { TypeRef } from './type-record.js';

/** A function a Go method declaration or a Rust `impl` or `trait` block declares for a type. */
export interface Owned {
  name: string;
  /** First line of the function symbol. */
  line: number;
  type: string;
}

/** A value a name is given: its type, and the offset it holds from. */
export interface Value {
  type?: string;
  from: number;
}

export interface Scope {
  end: number;
  parent?: Scope;
  /** Parameters and variables declared here, with each value they are given. */
  names: Map<string, Value[]>;
  /** Lines of the function symbol around, as `CallRecord.within`. */
  within?: [number, number];
  /** The class, `impl` type or method receiver type the code is in; Java: `Outer.Inner`. */
  owner?: string;
  /** Go: the name of the method's receiver parameter. */
  self?: string;
  /** Java: the body of a class, whose names are its fields. */
  members?: boolean;
  /** Python: a class body, whose names its methods do not see. */
  hidden?: boolean;
}

/** A `using` of a file: a namespace, a type of a `using static`, or an alias for either. */
export interface Using {
  name: string;
  alias?: string;
  static?: boolean;
  global?: boolean;
}

/** A `#include` of a C or C++ file. */
export interface Include {
  path: string;
  /** Written with angle brackets. */
  system?: boolean;
}

/** A function a C or C++ file declares or defines, as the symbol the graph holds for it. */
export interface CFunction {
  name: string;
  /** First line of the function symbol. */
  line: number;
  /** It has a body; a declaration alone is no callee. */
  defined: boolean;
  /** `static`, or in an anonymous namespace: reached only from its own file. */
  internal: boolean;
  /** C++: the class a method belongs to, or the scope its out-of-line definition names. */
  type?: string;
  /** C++: the namespaces around the definition, `a::b`. */
  space?: string;
  /** C++: the name a method is called by, where the symbol is `Type::name`. */
  method?: string;
}

/** What a call names, before where it is. */
export type Shape = Omit<CallRecord, 'at' | 'within' | 'local'>;

export interface TreeCalls {
  calls: CallRecord[];
  owned: Owned[];
  classes: Declarations['classes'];
  /** C#: the top-level types each namespace of the file declares. */
  namespaces?: Record<string, string[]>;
  /** C#: the `using` directives of the file. */
  usings?: Using[];
  /** C and C++: the `#include`s of the file. */
  includes?: Include[];
  /** C and C++: the functions the file declares or defines. */
  functions?: CFunction[];
}

/** How far a receiver written as a chain is followed. */
export const MAX_CHAIN = 8;

export const lines = (node: Node): [number, number] => [
  node.startPosition.row + 1,
  node.endPosition.row + 1,
];

export const kids = (node: Node | null | undefined): Node[] =>
  (node?.namedChildren.filter((c) => c !== null) ?? []) as Node[];

export const named = (type: string | undefined): TypeRef | undefined =>
  type ? { name: type } : undefined;

/** The type every value of a name has; a type is never picked among several. */
const agreed = (values: Value[]): string | undefined =>
  values.every((value) => value.type === values[0]!.type) ? values[0]?.type : undefined;

interface Site {
  node: Node;
  scope: Scope;
  shape: (scope: Scope) => Shape | null;
}

/** The walk every language shares: scopes by source offset, calls judged after it. */
export abstract class CallWalker {
  readonly owned: Owned[] = [];
  readonly classes: Declarations['classes'] = {};
  protected scope: Scope;
  private readonly top: Scope;
  private readonly sites: Site[] = [];
  /** Node types the walk visits. */
  protected abstract readonly visited: string[];
  /** A bare name can be a parameter or variable holding a function. */
  protected readonly callableLocals: boolean = true;
  /** A declaration holds from where it ends, inside its block; Python's holds in its function. */
  protected readonly lexical: boolean = true;
  /** Node types, among `visited`, that are a scope and nothing more. */
  protected readonly blocks: string[] = [];
  /** The node being visited, and the offset of the call being judged. */
  private visiting = 0;
  private judging = 0;

  constructor(private readonly root: Node) {
    this.top = { end: Number.MAX_SAFE_INTEGER, names: new Map() };
    this.scope = this.top;
  }

  protected abstract visit(node: Node): void;

  read(): TreeCalls {
    for (const node of this.root.descendantsOfType(this.visited)) {
      if (!node?.isNamed) continue;
      while (node.startIndex >= this.scope.end) this.scope = this.scope.parent!;
      this.visiting = node.endIndex;
      if (this.blocks.includes(node.type)) this.open(node);
      this.visit(node);
    }
    const calls = this.sites.flatMap((site) => this.record(site) ?? []);
    return { calls, owned: this.owned, classes: this.classes };
  }

  /** A scope over `node` that keeps what it does not set from the one around. */
  protected open(node: Node, fields: Partial<Scope> = {}): Scope {
    const { within, owner, self } = this.scope;
    this.scope = {
      within,
      owner,
      self,
      ...fields,
      end: node.endIndex,
      parent: this.scope,
      names: new Map(),
    };
    return this.scope;
  }

  protected bind(name: string | undefined, type?: string, from = this.visiting): void {
    if (name) this.declare(name).push({ type, from });
  }

  /** The values of `name` in this scope; none yet leaves its type to the others. */
  protected declare(name: string): Value[] {
    let values = this.scope.names.get(name);
    if (!values) this.scope.names.set(name, (values = []));
    return values;
  }

  /** The declaration of `name` seen from `scope`, and whether it is inside a function. */
  protected lookup(scope: Scope, name: string): { type?: string; inner: boolean } | undefined {
    for (let at: Scope | undefined = scope; at; at = at.parent) {
      if (at.hidden && at !== scope) continue;
      const values = at.names.get(name);
      if (!values) continue;
      const inner = at !== this.top;
      if (!this.lexical || !inner || at.members) return { type: agreed(values), inner };
      const last = values.filter((value) => value.from <= this.judging).at(-1);
      if (last) return { type: last.type, inner };
    }
    return undefined;
  }

  /** A field of the class around `scope`. */
  protected field(scope: Scope, name: string): string | undefined {
    for (let at: Scope | undefined = scope; at; at = at.parent) {
      const values = at.members ? at.names.get(name) : undefined;
      if (values) return agreed(values);
      if (at.members) return undefined;
    }
    return undefined;
  }

  protected site(node: Node, shape: (scope: Scope) => Shape | null): void {
    this.sites.push({ node, scope: this.scope, shape });
  }

  private record({ node, scope, shape }: Site): CallRecord | null {
    this.judging = node.startIndex;
    const read = shape(scope);
    if (!read) return null;
    const call: CallRecord = { at: node.startIndex, name: read.name };
    for (const [key, value] of Object.entries(read)) {
      if (value !== undefined) Object.assign(call, { [key]: value });
    }
    if (scope.within) call.within = scope.within;
    const bare = !call.method && !call.isNew;
    if (bare && this.callableLocals && this.lookup(scope, call.name)?.inner) call.local = true;
    return call;
  }
}
