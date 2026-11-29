/**
 * Ground truth from the TypeScript type checker (#873): which declaration each
 * call resolves to, and which source files each test file imports. It runs the
 * checker that ships with the pinned `typescript` dev dependency, offline, over
 * the sources alone (workspace specifiers point at source, not build output).
 */

import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Node } from 'typescript/unstable/ast';
import { SyntaxKind } from 'typescript/unstable/ast';
import { API, type NodeHandle, type Project, SymbolFlags } from 'typescript/unstable/sync';
import { readWorkspace, type Workspace, workspacePaths } from './workspace.js';

/** The key a `CALLS` edge is compared by: caller file, target file, target name. */
export interface CallKey {
  from: string;
  to: string;
  name: string;
}

export interface TruthCall extends CallKey {
  /**
   * The target is a declaration the graph has a node for (function, class, class
   * method, function-valued binding). Recall counts only these; precision also
   * accepts the rest, such as a function held by an object literal property.
   */
  modelled: boolean;
  /**
   * How the call site names its target: a plain name (local or statically
   * imported), a property access (`x.f()`), or a local binding the checker had
   * to look through (`const { f } = await import(..)`).
   */
  via: 'name' | 'member' | 'binding';
}

export interface TestImport {
  test: string;
  target: string;
  dynamic: boolean;
}

export interface Truth {
  workspace: Workspace;
  calls: TruthCall[];
  testImports: TestImport[];
}

/** Same files as `testPathSql` in the tests-edges phase. */
export const isTestPath = (file: string): boolean =>
  /\.test\.|\.spec\.|\/__tests__\/|\/tests\/|\/test\/|_test\.|^test_/i.test(file);

// The AST handed back by the API is walked by `kind`; this is the shape read here.
type Ast = any;

const CONFIG = 'tsconfig.accuracy-gate.json';

function unwrap(node: Ast): Ast {
  while (
    node &&
    (node.kind === SyntaxKind.ParenthesizedExpression ||
      node.kind === SyntaxKind.NonNullExpression ||
      node.kind === SyntaxKind.AsExpression ||
      node.kind === SyntaxKind.SatisfiesExpression)
  )
    node = node.expression;
  return node;
}

const isClass = (node: Ast): boolean =>
  node?.kind === SyntaxKind.ClassDeclaration || node?.kind === SyntaxKind.ClassExpression;

/** The graph-facing name of a callable declaration, or null when it is not one. */
function callable(decl: Ast): Pick<TruthCall, 'name' | 'modelled'> | null {
  switch (decl?.kind) {
    case SyntaxKind.FunctionDeclaration:
    case SyntaxKind.ClassDeclaration:
      return { name: decl.name?.text ?? 'default', modelled: true };
    case SyntaxKind.MethodDeclaration:
      return decl.name?.text ? { name: decl.name.text, modelled: isClass(decl.parent) } : null;
    case SyntaxKind.Constructor:
      return decl.parent?.name?.text ? { name: decl.parent.name.text, modelled: true } : null;
    case SyntaxKind.PropertyDeclaration:
    case SyntaxKind.PropertyAssignment:
      // `handler = () => ..`: the property is what the call site names.
      return decl.initializer ? callable(decl.initializer) : null;
    case SyntaxKind.ArrowFunction:
    case SyntaxKind.FunctionExpression: {
      const holder = decl.parent;
      const name = holder?.name?.text;
      if (!name) return null;
      if (
        holder.kind === SyntaxKind.VariableDeclaration ||
        holder.kind === SyntaxKind.PropertyDeclaration
      )
        return { name, modelled: true };
      return holder.kind === SyntaxKind.PropertyAssignment ? { name, modelled: false } : null;
    }
    default:
      return null;
  }
}

interface Site {
  call: Ast;
  callee: Ast;
}

/** Calls (`f()`, `x.f()`, `new F()`) and `import()`/`import from` specifiers of one file. */
function collect(file: Ast): { sites: Site[]; imports: { spec: Ast; dynamic: boolean }[] } {
  const sites: Site[] = [];
  const imports: { spec: Ast; dynamic: boolean }[] = [];
  const visit = (node: Ast): undefined => {
    if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
      if (node.expression?.kind === SyntaxKind.ImportKeyword) {
        const spec = node.arguments?.[0];
        if (spec?.kind === SyntaxKind.StringLiteral) imports.push({ spec, dynamic: true });
      } else {
        const target = unwrap(node.expression);
        const callee =
          target?.kind === SyntaxKind.Identifier
            ? target
            : target?.kind === SyntaxKind.PropertyAccessExpression
              ? target.name
              : null;
        if (callee) sites.push({ call: node, callee });
      }
    } else if (
      (node.kind === SyntaxKind.ImportDeclaration ||
        node.kind === SyntaxKind.ExportDeclaration) &&
      node.moduleSpecifier
    ) {
      imports.push({ spec: node.moduleSpecifier, dynamic: false });
    }
    node.forEachChild(visit);
    return undefined;
  };
  file.forEachChild(visit);
  return { sites, imports };
}

function resolveCalls(
  project: Project,
  sites: Site[],
  from: string,
  relOf: (path: string) => string | undefined,
): TruthCall[] {
  const { checker } = project;
  const symbols = checker.getSymbolAtLocation(sites.map((s) => s.callee as Node));
  const calls: TruthCall[] = [];
  sites.forEach(({ call, callee }, i) => {
    let symbol = symbols[i];
    if (!symbol) return;
    if (symbol.flags & SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    let handle: NodeHandle | undefined = symbol.valueDeclaration ?? symbol.declarations[0];
    if (!handle) return;
    // A local binding (`const { f } = await import(..)`) names what its signature declares.
    const bound = handle.kind;
    const binding =
      bound === SyntaxKind.VariableDeclaration || bound === SyntaxKind.BindingElement;
    if (binding) {
      handle = checker.getResolvedSignature(call as Node)?.declaration;
      if (!handle) return;
    }
    const to = relOf(handle.path);
    if (!to) return; // outside the repository
    const decl = handle.resolve(project) as Ast;
    const target = callable(decl);
    if (!target) return;
    // The graph keeps no self edge, so recursion is not a miss.
    if (to === from && call.pos >= decl.pos && call.end <= decl.end) return;
    // A function-valued `const f = () => ..` is called by its own name.
    const own =
      bound === SyntaxKind.VariableDeclaration &&
      (decl.kind === SyntaxKind.ArrowFunction || decl.kind === SyntaxKind.FunctionExpression);
    const via =
      callee.parent?.kind === SyntaxKind.PropertyAccessExpression
        ? 'member'
        : binding && !own
          ? 'binding'
          : 'name';
    calls.push({ from, to, ...target, via });
  });
  return calls;
}

/** Of several sites with one key, the modelled and then the directly named one speaks for it. */
const rank = (c: TruthCall): number => (c.modelled ? 2 : 0) + (c.via === 'binding' ? 0 : 1);

export function computeTruth(root: string): Truth {
  const real = realpathSync(root);
  const workspace = readWorkspace(real);
  const byPath = new Map(workspace.files.map((f) => [join(real, f).toLowerCase(), f]));
  const relOf = (path: string): string | undefined => byPath.get(path.toLowerCase());
  const configPath = join(real, CONFIG);
  writeFileSync(
    configPath,
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
        allowJs: true,
        allowImportingTsExtensions: true,
        noEmit: true,
        skipLibCheck: true,
        strict: false,
        types: [],
        paths: { ...rootPaths(real), ...workspacePaths(workspace) },
      },
      files: workspace.files.map((f) => `./${f}`),
    }),
  );
  const api = new API({ cwd: real });
  try {
    const project = api
      .updateSnapshot({ openProjects: [configPath] })
      .getProject(configPath);
    if (!project) throw new Error(`type checker did not load ${configPath}`);
    const calls = new Map<string, TruthCall>();
    const testImports = new Map<string, TestImport>();
    for (const file of workspace.files) {
      const source = project.program.getSourceFile(join(real, file));
      if (!source) throw new Error(`type checker has no source for ${file}`);
      const { sites, imports } = collect(source);
      if (/tsx?$/.test(file) && sites.length > 0) {
        for (const call of resolveCalls(project, sites, file, relOf)) {
          const key = `${call.from}\0${call.to}\0${call.name}`;
          const kept = calls.get(key);
          if (!kept || rank(call) > rank(kept)) calls.set(key, call);
        }
      }
      if (!isTestPath(file) || imports.length === 0) continue;
      const modules = project.checker.getSymbolAtLocation(imports.map((i) => i.spec as Node));
      imports.forEach(({ dynamic }, i) => {
        const path = modules[i]?.declarations[0]?.path;
        const target = path ? relOf(path) : undefined;
        if (!target || isTestPath(target)) return;
        const key = `${file}\0${target}\0${dynamic}`;
        testImports.set(key, { test: file, target, dynamic });
      });
    }
    return { workspace, calls: [...calls.values()], testImports: [...testImports.values()] };
  } finally {
    api.close();
    rmSync(configPath, { force: true });
  }
}

/** `compilerOptions.paths` of the repository's own root tsconfig, when it is plain JSON. */
function rootPaths(root: string): Record<string, string[]> {
  try {
    const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
    return config.compilerOptions?.paths ?? {};
  } catch {
    return {};
  }
}
