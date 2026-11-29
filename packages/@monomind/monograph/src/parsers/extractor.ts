import type Parser from 'web-tree-sitter';
import { isAnonymousClosure } from '../storage/anonymous-closure.js';
import type { MonographEdge, MonographNode } from '../types.js';
import { CONFIDENCE_SCORE, fileId, makeId, symbolId, toNormLabel } from '../types.js';
import { bindingDeclarator } from './js-bindings.js';
import type { LanguageConfig } from './language-config.js';
import type { ParseResult } from './loader.js';
import { readModuleRecord } from './module-record.js';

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
      const label = config.labelRefiner ? config.labelRefiner(node, rawLabel) : rawLabel;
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

      handleInheritance(node, id, edges, repoPath, config, source);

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
  const isModule = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext);
  if (isModule) {
    const reExportPattern = /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
    let reMatch: RegExpExecArray | null;
    while ((reMatch = reExportPattern.exec(source)) !== null) {
      const targetPath = reMatch[1];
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

  return { nodes, edges, parseErrors, module: isModule ? readModuleRecord(tree) : undefined };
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

function handleInheritance(
  node: Parser.Node,
  nodeId: string,
  edges: MonographEdge[],
  _repoPath: string,
  _config: LanguageConfig,
  _source: string,
): void {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)!;
    if (child.type === 'extends_clause') {
      const targetId = makeId('import', child.text.replace(/extends?\s+/, '').trim());
      edges.push({
        id: makeId(nodeId, targetId, 'extends'),
        sourceId: nodeId,
        targetId,
        relation: 'EXTENDS',
        confidence: 'EXTRACTED',
        confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
      });
    }
    if (child.type === 'implements_clause') {
      const targetId = makeId('import', child.text.replace(/implements\s+/, '').trim());
      edges.push({
        id: makeId(nodeId, targetId, 'implements'),
        sourceId: nodeId,
        targetId,
        relation: 'IMPLEMENTS',
        confidence: 'EXTRACTED',
        confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
      });
    }
    // class_heritage is the direct child; implements_clause is nested inside it
    if (child.type === 'class_heritage') {
      for (let j = 0; j < child.childCount; j++) {
        const grandChild = child.child(j)!;
        if (grandChild.type === 'extends_clause') {
          const targetId = makeId('import', grandChild.text.replace(/extends?\s+/, '').trim());
          edges.push({
            id: makeId(nodeId, targetId, 'extends'),
            sourceId: nodeId,
            targetId,
            relation: 'EXTENDS',
            confidence: 'EXTRACTED',
            confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
          });
        }
        if (grandChild.type === 'implements_clause') {
          const targetId = makeId('import', grandChild.text.replace(/implements\s+/, '').trim());
          edges.push({
            id: makeId(nodeId, targetId, 'implements'),
            sourceId: nodeId,
            targetId,
            relation: 'IMPLEMENTS',
            confidence: 'EXTRACTED',
            confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
          });
        }
      }
    }
  }
}
