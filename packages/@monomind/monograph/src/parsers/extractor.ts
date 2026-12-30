import type Parser from 'web-tree-sitter';
import { isAnonymousClosure } from '../storage/anonymous-closure.js';
import type { MonographEdge, MonographNode } from '../types.js';
import { CONFIDENCE_SCORE, fileId, makeId, symbolId, toNormLabel } from '../types.js';
import { bindingDeclarator } from './js-bindings.js';
import type { LanguageConfig } from './language-config.js';
import type { ParseResult } from './loader.js';
import { type ModuleRecord, readModuleRecord } from './module-record.js';
import { readTreeCalls } from './tree-calls.js';

export function extractSymbols(
  tree: Parser.Tree,
  source: string,
  repoPath: string,
  config: LanguageConfig,
  ext: string,
): ParseResult {
  const nodes: MonographNode[] = [];
  const edges: MonographEdge[] = [];
  const parseErrors: string[] = [];
  const language = config.name;

  // Same (scope, name, kind) can legitimately recur in one file — C++/Java
  // overloads, conditionally compiled or repeated definitions. Count occurrences
  // in walk order (deterministic) so each gets a distinct overload discriminator.
  const overloadCounts = new Map<string, number>();

  function symbolNodeId(scope: readonly string[], name: string, kind: string): string {
    const first = symbolId({ filePath: repoPath, scope, name, kind });
    const overload = overloadCounts.get(first) ?? 0;
    overloadCounts.set(first, overload + 1);
    return overload === 0 ? first : symbolId({ filePath: repoPath, scope, name, kind, overload });
  }

  const fileNodeId = fileId(repoPath);
  nodes.push({
    id: fileNodeId,
    label: 'File',
    name: repoPath.split('/').pop() ?? repoPath,
    normLabel: toNormLabel(repoPath.split('/').pop() ?? repoPath),
    filePath: repoPath,
    isExported: false,
    language,
  });

  /**
   * Emit one Variable node per name bound by a variable/constant spec. A single
   * spec can bind several names (Go's `var a, b = 1, 2`), and a grouped
   * `var ( … )` / `const ( … )` block holds one spec per line — each is its own
   * symbol, at its own line. Only file-scope specs are indexed; locals declared
   * inside a function would bury the package-level API in noise.
   */
  function emitVariableSpec(
    node: Parser.Node,
    parentId: string | undefined,
    scope: readonly string[],
  ): void {
    if (scope.length > 0 || config.variableFilter?.(node) === false) return;
    // childrenForFieldName() also yields the anonymous separators between the
    // names (the commas), so keep only the named identifier nodes.
    const nameNodes = node
      .childrenForFieldName(config.nameField)
      .filter((n): n is Parser.Node => Boolean(n?.isNamed));
    for (const nameNode of nameNodes) {
      const name = nameNode.text;
      if (!name) continue;
      const id = symbolNodeId(scope, name, 'Variable');
      nodes.push({
        id,
        label: 'Variable',
        name,
        normLabel: toNormLabel(name),
        filePath: repoPath,
        startLine: nameNode.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        isExported: config.exportDetector
          ? config.exportDetector(nameNode, source)
          : isNodeExported(nameNode, source),
        language,
      });

      const containerId = parentId ?? fileNodeId;
      edges.push({
        id: makeId(containerId, id, 'contains'),
        sourceId: containerId,
        targetId: id,
        relation: 'CONTAINS',
        confidence: 'EXTRACTED',
        confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
      });
    }
  }

  function walk(node: Parser.Node, parentId?: string, scope: readonly string[] = []): void {
    // Skip anonymous keyword tokens — some grammars type them identically to
    // declaration nodes (tree-sitter-ruby's class keyword is a node of type
    // 'class'), which would otherwise produce spurious symbols named after the
    // keyword.
    if (!node.isNamed) return;

    const { type } = node;

    if (config.importNodeTypes.has(type)) {
      handleImport(node, fileNodeId, source, config, edges, repoPath);
      return;
    }

    if (config.variableNodeTypes?.has(type)) {
      emitVariableSpec(node, parentId, scope);
      // Fall through to the generic recursion below: a value expression can
      // still hold declarations worth indexing.
    }

    const isClass = config.classNodeTypes.has(type);
    const isStruct = config.structNodeTypes.has(type);
    const isEnum = config.enumNodeTypes.has(type);
    const isFunction = config.functionNodeTypes.has(type);
    const isMethod = config.methodNodeTypes.has(type);
    const isInterface = config.interfaceNodeTypes.has(type);
    const isConstructor = config.constructorNodeTypes.has(type);

    if (isClass || isStruct || isEnum || isFunction || isMethod || isInterface || isConstructor) {
      // A function or class expression bound to a name is that binding's symbol: it
      // takes the name and the first line of the declarator.
      const binding = bindingDeclarator(node);
      const nameNode = binding
        ? binding.childForFieldName('name')
        : node.childForFieldName(config.nameField);
      const rawName = nameNode?.text ?? node.text.split('\n')[0].slice(0, 40);
      const name = config.nameRefiner ? config.nameRefiner(node, rawName) : rawName;
      if (
        !nameNode &&
        (isFunction || isMethod) &&
        isAnonymousClosure({ label: 'Function', name })
      ) {
        // An anonymous closure is not a symbol: its calls fold into the enclosing named
        // callable (the scope-resolution index only holds nodes that exist).
        for (let i = 0; i < node.childCount; i++) walk(node.child(i)!, parentId, scope);
        return;
      }
      // When a node type is in BOTH functionNodeTypes and methodNodeTypes (e.g. Python
      // `function_definition`), check parent chain to disambiguate: a function_definition
      // whose grandparent is a class_definition is a method, otherwise it's a function.
      const isBothFunctionAndMethod = isFunction && isMethod;
      const isActuallyMethod = isBothFunctionAndMethod
        ? config.classNodeTypes.has(node.parent?.parent?.type ?? '')
        : isMethod;
      const rawLabel = isClass
        ? 'Class'
        : isStruct
          ? 'Struct'
          : isEnum
            ? 'Enum'
            : isInterface
              ? 'Interface'
              : isActuallyMethod
                ? 'Method'
                : isConstructor
                  ? 'Constructor'
                  : 'Function';
      // A function held by a class field is a method of the class.
      const field = isFunction && binding?.type === 'public_field_definition';
      const refined = config.labelRefiner ? config.labelRefiner(node, rawLabel) : rawLabel;
      const label = field ? 'Method' : refined;
      const id = symbolNodeId(scope, name, label);
      const isExported = config.exportDetector
        ? config.exportDetector(node, source)
        : isNodeExported(node, source);

      nodes.push({
        id,
        label,
        name,
        normLabel: toNormLabel(name),
        filePath: repoPath,
        startLine: (binding ?? node).startPosition.row + 1,
        endLine: (binding ?? node).endPosition.row + 1,
        isExported,
        language,
      });

      const containerId = parentId ?? fileNodeId;
      edges.push({
        id: makeId(containerId, id, 'contains'),
        sourceId: containerId,
        targetId: id,
        relation: 'CONTAINS',
        confidence: 'EXTRACTED',
        confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
      });

      const childScope = [...scope, name];
      for (let i = 0; i < node.childCount; i++) {
        walk(node.child(i)!, id, childScope);
      }
      return;
    }

    for (let i = 0; i < node.childCount; i++) {
      walk(node.child(i)!, parentId, scope);
    }
  }

  walk(tree.rootNode);

  // Re-export detection: export { ... } from '...' or export * from '...'
  // These create RE_EXPORTS edges from this file to the re-exported module.
  // Only applicable for TypeScript/JavaScript files.
  const isModule = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext);
  if (isModule) {
    for (const targetPath of extractReExportSpecifiers(source)) {
      // Use same placeholder convention as handleImport so cross-file resolution applies
      const targetId = makeId('import', targetPath);
      edges.push({
        id: makeId(fileNodeId, targetId, 'reexports'),
        sourceId: fileNodeId,
        targetId,
        relation: 'RE_EXPORTS',
        confidence: 'EXTRACTED',
        confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
      });
    }
  }

  const module = isModule ? readModuleRecord(tree) : callRecord(tree, language);
  return { nodes, edges, parseErrors, module };
}

const EXPORT_HEAD_RE = /\bexport\s+/g;
const RE_EXPORT_FROM_RE = /\s+from\s+['"]([^'"]+)['"]/y;

/** Extract module specifiers from `export * from '...'` and `export { ... } from '...'` in linear time. */
export function extractReExportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const headRe = new RegExp(EXPORT_HEAD_RE.source, 'g');
  const fromRe = new RegExp(RE_EXPORT_FROM_RE.source, 'y');
  let nextBrace = -2;
  let nextBraceFailed = false;
  let m: RegExpExecArray | null;
  while ((m = headRe.exec(source)) !== null) {
    let pos = m.index + m[0].length;
    const ch = source[pos];
    if (ch === '*') {
      pos++;
    } else if (ch === '{') {
      if (nextBrace === -1) continue;
      if (nextBrace <= pos) {
        nextBrace = source.indexOf('}', pos + 1);
        nextBraceFailed = false;
      }
      if (nextBrace === -1 || nextBraceFailed) continue;
      pos = nextBrace + 1;
    } else {
      continue;
    }
    fromRe.lastIndex = pos;
    const fromMatch = fromRe.exec(source);
    if (fromMatch) {
      specifiers.push(fromMatch[1]!);
      headRe.lastIndex = fromRe.lastIndex;
    } else if (ch === '{') {
      nextBraceFailed = true;
    }
  }
  return specifiers;
}

/** Python, Go, Java, Rust, C# and C: a record of the file's calls alone (#916). */
function callRecord(tree: Parser.Tree, language: string): ModuleRecord | undefined {
  const read = readTreeCalls(tree, language);
  if (!read) return undefined;
  const { calls, owned, classes, namespaces, usings, includes, functions } = read;
  return {
    specifiers: [],
    imports: [],
    exports: [],
    calls,
    values: [],
    declarations: { classes, shapes: {}, functions: {}, values: {} },
    types: [],
    ...(owned.length > 0 ? { owned } : {}),
    ...(namespaces ? { namespaces } : {}),
    ...(usings ? { usings } : {}),
    ...(includes ? { includes } : {}),
    ...(functions ? { functions } : {}),
  };
}

function isNodeExported(node: Parser.Node, _source: string): boolean {
  const parent = node.parent;
  if (!parent) return false;
  return parent.type === 'export_statement' || parent.type === 'export_default_declaration';
}

function handleImport(
  node: Parser.Node,
  fileNodeId: string,
  source: string,
  config: LanguageConfig,
  edges: MonographEdge[],
  _repoPath: string,
): void {
  const targetPath = config.importExtractor ? config.importExtractor(source, node) : null;
  const targetId = makeId('import', targetPath ?? node.text.slice(0, 60));
  edges.push({
    id: makeId(fileNodeId, targetId, 'imports'),
    sourceId: fileNodeId,
    targetId,
    relation: 'IMPORTS',
    confidence: 'EXTRACTED',
    confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
  });
}
