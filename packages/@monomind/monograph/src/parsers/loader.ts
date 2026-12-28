import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';
import type { MonographEdge, MonographNode, NodeLabel } from '../types.js';
import { CONFIDENCE_SCORE, fileId, makeId, symbolId, toNormLabel } from '../types.js';
import type { LanguageConfig } from './language-config.js';
import type { SymbolExtract } from './language-parsers.js';
import { extractSymbolsForLanguage, LANGUAGE_EXTENSIONS } from './language-parsers.js';

const parserCache = new Map<string, Parser>();
const configCache = new Map<string, LanguageConfig>();
// MEM-2: records why a grammar failed to load for a given extension, so
// parseFile() can report a diagnostic instead of silently returning 0 nodes.
const loadErrors = new Map<string, string>();
// web-tree-sitter requires a one-time async init before any Parser/Language
// use; guarded so repeated calls share the same initialization.
let parserInit: Promise<unknown> | null = null;
function ensureParserInit(): Promise<unknown> {
  parserInit ??= Parser.init();
  return parserInit;
}
// Languages are cached by wasm filename (e.g. .ts and .vue share
// tree-sitter-typescript.wasm).
const languageCache = new Map<string, Language>();

/**
 * Resolve a vendored wasm filename to an absolute path. Defaults to the
 * package's wasm/ directory (copied into dist/wasm at build time, so from
 * compiled output this is dist/wasm/). MONOMIND_WASM_DIR overrides the base
 * directory — used by tests to simulate a broken/missing grammar.
 */
export function resolveWasmPath(wasmFile: string): string {
  const base =
    process.env.MONOMIND_WASM_DIR ?? fileURLToPath(new URL('../../wasm/', import.meta.url));
  return join(base, wasmFile);
}

async function loadLanguage(wasmFile: string): Promise<Language> {
  const cached = languageCache.get(wasmFile);
  if (cached) return cached;
  // Read the bytes ourselves rather than handing Language.load a path — the
  // Uint8Array entry point behaves identically in Node and bundled contexts.
  const bytes = await readFile(resolveWasmPath(wasmFile));
  const lang = await Language.load(bytes);
  languageCache.set(wasmFile, lang);
  return lang;
}

export async function loadConfig(ext: string): Promise<LanguageConfig | null> {
  if (configCache.has(ext)) return configCache.get(ext)!;

  let config: LanguageConfig | null = null;
  if (
    ext === '.ts' ||
    ext === '.tsx' ||
    ext === '.mts' ||
    ext === '.cts' ||
    ext === '.js' ||
    ext === '.jsx' ||
    ext === '.mjs' ||
    ext === '.cjs'
  ) {
    const { typescriptConfig, tsxConfig } = await import('./typescript.js');
    config = ext === '.tsx' || ext === '.jsx' ? tsxConfig : typescriptConfig;
  } else if (ext === '.py') {
    const { pythonConfig } = await import('./python.js');
    config = pythonConfig;
  } else if (ext === '.go') {
    const { goConfig } = await import('./go.js');
    config = goConfig;
  } else if (ext === '.rs') {
    const { rustConfig } = await import('./rust.js');
    config = rustConfig;
  } else if (ext === '.java') {
    const { javaConfig } = await import('./java.js');
    config = javaConfig;
  } else if (ext === '.c' || ext === '.h') {
    const { cConfig } = await import('./c.js');
    config = cConfig;
  } else if (
    ext === '.cpp' ||
    ext === '.cc' ||
    ext === '.cxx' ||
    ext === '.hpp' ||
    ext === '.hxx'
  ) {
    const { cppConfig } = await import('./cpp.js');
    config = cppConfig;
  } else if (ext === '.cs') {
    const { csharpConfig } = await import('./csharp.js');
    config = csharpConfig;
  } else if (ext === '.rb') {
    const { rubyConfig } = await import('./ruby.js');
    config = rubyConfig;
  } else if (ext === '.swift') {
    const { swiftConfig } = await import('./swift.js');
    config = swiftConfig;
  } else if (ext === '.php') {
    const { phpConfig } = await import('./php.js');
    config = phpConfig;
  } else if (ext === '.vue') {
    const { vueConfig } = await import('./vue.js');
    config = vueConfig;
  } else if (ext === '.kt' || ext === '.kts') {
    const { kotlinConfig } = await import('./kotlin.js');
    config = kotlinConfig;
  } else if (ext === '.dart') {
    const { dartConfig } = await import('./dart.js');
    config = dartConfig;
  }

  if (config) {
    for (const e of config.extensions) configCache.set(e, config);
  }
  return config;
}

export async function getParser(
  ext: string,
): Promise<{ parser: Parser; config: LanguageConfig } | null> {
  const config = await loadConfig(ext);
  if (!config) return null;

  if (parserCache.has(ext)) {
    return { parser: parserCache.get(ext)!, config };
  }

  try {
    await ensureParserInit();
    // Validate the loaded Language before trusting it by binding it to a
    // fresh Parser — the bind is what proves the wasm grammar is usable
    // under this web-tree-sitter runtime (ABI check happens here).
    const lang = await loadLanguage(config.wasm);
    const parser = new Parser();
    parser.setLanguage(lang);
    parserCache.set(ext, parser);
    loadErrors.delete(ext);
    return { parser, config };
  } catch (err) {
    // Grammar unavailable at runtime (wasm load/ABI failure, missing file).
    // Record why so callers can report a diagnostic instead of silently
    // returning 0 nodes.
    loadErrors.set(
      ext,
      `${config.treeSitterModule ?? config.name}: ${err instanceof Error ? err.message : err}`,
    );
    return null;
  }
}

/** Every extension a build parses; the README's call edge matrix has a row for each. */
export const SUPPORTED_EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.cxx',
  '.hpp',
  '.hxx',
  '.cs',
  '.rb',
  '.swift',
  '.php',
  '.vue',
  '.kt',
  '.kts',
  '.dart',
  // Regex-based extractors (no tree-sitter grammar required) — see extractSymbolsForLanguage.
  '.scala',
  '.sc',
  '.lua',
  '.zig',
  '.ps1',
  '.psm1',
  '.ex',
  '.exs',
];

export function isSupportedExtension(ext: string): boolean {
  return SUPPORTED_EXTENSIONS.includes(ext);
}

export function getLanguageForExt(ext: string): string {
  const map: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.py': 'python',
    '.go': 'go',
    '.rs': 'rust',
    '.java': 'java',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.cxx': 'cpp',
    '.hpp': 'cpp',
    '.hxx': 'cpp',
    '.cs': 'csharp',
    '.rb': 'ruby',
    '.swift': 'swift',
    '.php': 'php',
    '.vue': 'vue',
    '.kt': 'kotlin',
    '.kts': 'kotlin',
    '.dart': 'dart',
    '.scala': 'scala',
    '.sc': 'scala',
    '.lua': 'lua',
    '.zig': 'zig',
    '.ps1': 'powershell',
    '.psm1': 'powershell',
    '.ex': 'elixir',
    '.exs': 'elixir',
  };
  return map[ext] ?? 'unknown';
}

export interface ParseResult {
  nodes: import('../types.js').MonographNode[];
  edges: import('../types.js').MonographEdge[];
  parseErrors: string[];
  /** Imports and exports of a JavaScript or TypeScript module. */
  module?: import('./module-record.js').ModuleRecord;
}

export async function parseFile(
  absolutePath: string,
  sourceText: string,
  repoRelativePath: string,
): Promise<ParseResult> {
  const ext = absolutePath.slice(absolutePath.lastIndexOf('.'));
  const config = await loadConfig(ext);
  const entry = config ? await getParser(ext) : null;

  // MONO-2: Tree-sitter grammar expected (config exists) but failed to load at
  // runtime (ABI mismatch, native build failure). Surface a parseError so the
  // build doesn't silently emit a successful-looking empty result for that
  // language family.
  if (config && !entry) {
    const reason = loadErrors.get(ext);
    const message = reason
      ? `${repoRelativePath}: ${config.name} grammar load failed (${reason})`
      : `${repoRelativePath}: ${config.name} grammar load failed`;

    // MEM-2: Dart has no alternate native grammar to fall back to (unlike Vue,
    // which falls back to tree-sitter-typescript). Rather than silently
    // returning an empty result, fall back to the regex-based extractor and
    // still report the underlying grammar failure so callers know real
    // tree-sitter parsing did not happen.
    if (config.name === 'dart') {
      try {
        const result = convertSymbolExtracts(
          extractSymbolsForLanguage(sourceText, repoRelativePath, 'dart'),
          repoRelativePath,
          'dart',
        );
        result.parseErrors.push(`${message} — fell back to regex extraction`);
        return result;
      } catch (err) {
        return {
          nodes: [],
          edges: [],
          parseErrors: [message, `${repoRelativePath}: regex fallback also failed: ${err}`],
        };
      }
    }

    return { nodes: [], edges: [], parseErrors: [message] };
  }

  // No tree-sitter grammar available — try the regex-based extractor for the
  // languages in LANGUAGE_EXTENSIONS (Scala/Lua/Zig/PowerShell/Elixir). If even
  // that doesn't apply, return empty (truly unsupported file type).
  if (!entry) {
    const lang = LANGUAGE_EXTENSIONS[ext];
    if (!lang) return { nodes: [], edges: [], parseErrors: [] };
    try {
      return convertSymbolExtracts(
        extractSymbolsForLanguage(sourceText, repoRelativePath, lang),
        repoRelativePath,
        lang,
      );
    } catch (err) {
      return { nodes: [], edges: [], parseErrors: [`${repoRelativePath}: ${err}`] };
    }
  }

  const { parser, config: parserConfig } = entry;
  try {
    // For .vue files, extract only the <script> block: the TypeScript grammar
    // (which backs vueConfig's wasm) would choke on the HTML <template> and
    // <style> sections. tree-sitter-vue itself is not vendored — its external
    // scanner cannot build to wasm without emscripten (see vue.ts).
    let source = sourceText;
    if (ext === '.vue') {
      const { extractVueScriptContent } = await import('./vue.js');
      const { content } = extractVueScriptContent(sourceText);
      if (content) {
        // Pad with the lines above the block, so symbol lines are the file's.
        const above = sourceText.slice(0, sourceText.indexOf(content)).split('\n').length - 1;
        source = '\n'.repeat(above) + content;
      }
    }
    const tree = parser.parse(source);
    if (!tree) {
      return {
        nodes: [],
        edges: [],
        parseErrors: [`${repoRelativePath}: parser returned no tree`],
      };
    }
    try {
      const { extractSymbols } = await import('./extractor.js');
      const result = extractSymbols(tree, source, repoRelativePath, parserConfig, ext);
      // MONO-2: tree-sitter inserts ERROR/MISSING nodes when the input is malformed
      // but still produces a best-effort tree. The extractor walk yields partial results
      // from that recovered tree (which is fine), but we also surface a parseError so
      // callers can tell recovery happened instead of seeing a silently-degraded graph.
      if (tree.rootNode.hasError) {
        result.parseErrors.push(
          `${repoRelativePath}: tree-sitter reported parse errors (recovered)`,
        );
      }
      return result;
    } finally {
      if (typeof (tree as { delete?: unknown }).delete === 'function') {
        tree.delete();
      }
    }
  } catch (err) {
    return { nodes: [], edges: [], parseErrors: [`${repoRelativePath}: ${err}`] };
  }
}

/**
 * Convert regex-extracted symbols (from language-parsers.ts) into the same
 * MonographNode/MonographEdge shape the tree-sitter extractor emits: a File
 * node plus one symbol node per extract, linked by CONTAINS edges.
 */
function convertSymbolExtracts(
  extracts: SymbolExtract[],
  repoRelativePath: string,
  language: string,
): ParseResult {
  const nodes: MonographNode[] = [];
  const edges: MonographEdge[] = [];

  const fileNodeId = fileId(repoRelativePath);
  const fileName = repoRelativePath.split('/').pop() ?? repoRelativePath;
  nodes.push({
    id: fileNodeId,
    label: 'File',
    name: fileName,
    normLabel: toNormLabel(fileName),
    filePath: repoRelativePath,
    isExported: false,
    language,
  });

  // Regex extraction is flat — it recovers no enclosing scope — so the overload
  // discriminator is what separates repeated `name`/`label` pairs in one file.
  const overloadCounts = new Map<string, number>();

  for (const ex of extracts) {
    const label = ex.label as NodeLabel;
    const first = symbolId({ filePath: repoRelativePath, scope: [], name: ex.name, kind: label });
    const overload = overloadCounts.get(first) ?? 0;
    overloadCounts.set(first, overload + 1);
    const id =
      overload === 0
        ? first
        : symbolId({
            filePath: repoRelativePath,
            scope: [],
            name: ex.name,
            kind: label,
            overload,
          });
    nodes.push({
      id,
      label,
      name: ex.name,
      normLabel: toNormLabel(ex.name),
      filePath: repoRelativePath,
      startLine: ex.line,
      isExported: ex.isExported,
      language,
    });
    edges.push({
      id: makeId(fileNodeId, id, 'contains'),
      sourceId: fileNodeId,
      targetId: id,
      relation: 'CONTAINS',
      confidence: 'EXTRACTED',
      confidenceScore: CONFIDENCE_SCORE.EXTRACTED,
    });
  }

  return { nodes, edges, parseErrors: [] };
}
