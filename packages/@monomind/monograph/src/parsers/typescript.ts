import { isExportedJs, isModuleVariable } from './js-bindings.js';
import type { LanguageConfig } from './language-config.js';

function createTypeScriptConfig(
  extensions: string[],
  grammar: 'typescript' | 'tsx',
): LanguageConfig {
  return {
    // Keep the public language identity stable: downstream graph consumers
    // treat TS and TSX files as TypeScript, even though they use different
    // tree-sitter grammars.
    name: 'typescript',
    extensions,
    treeSitterModule: 'tree-sitter-typescript',
    wasm: grammar === 'tsx' ? 'tree-sitter-tsx.wasm' : 'tree-sitter-typescript.wasm',
    classNodeTypes: new Set(['class_declaration', 'abstract_class_declaration', 'class']),
    structNodeTypes: new Set([]),
    enumNodeTypes: new Set(['enum_declaration']),
    functionNodeTypes: new Set([
      'function_declaration',
      'function',
      'arrow_function',
      'function_expression',
      'generator_function_declaration',
      'generator_function',
    ]),
    methodNodeTypes: new Set([
      'method_definition',
      'method_signature',
      'abstract_method_signature',
    ]),
    constructorNodeTypes: new Set(['constructor']),
    interfaceNodeTypes: new Set(['interface_declaration', 'type_alias_declaration']),
    variableNodeTypes: new Set(['variable_declarator']),
    variableFilter: isModuleVariable,
    importNodeTypes: new Set(['import_statement', 'import_declaration']),
    callNodeTypes: new Set(['call_expression', 'new_expression']),
    decoratorNodeTypes: new Set(['decorator']),
    nameField: 'name',
    importExtractor: (_source, node) => {
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i)!;
        if (child.type === 'string') {
          return child.text.replace(/['"]/g, '');
        }
      }
      return null;
    },
    exportDetector: isExportedJs,
  };
}

/** Plain TypeScript and JavaScript use the TypeScript grammar. */
export const typescriptConfig = createTypeScriptConfig(
  ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'],
  'typescript',
);

/** JSX syntax needs tree-sitter-typescript's separate TSX grammar. */
export const tsxConfig = createTypeScriptConfig(['.tsx', '.jsx'], 'tsx');
