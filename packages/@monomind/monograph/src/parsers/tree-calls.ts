/**
 * Call sites of Python, Go, Java, Rust, C#, C and C++, read from the syntax tree (#916) in
 * one walk: what each call names, its receiver and the type the file gives it,
 * whether a bare name is a parameter or variable, and the lines of the function
 * symbol it is in. Taken at parse time and kept in the parse cache.
 */
import type { Node, Tree } from 'web-tree-sitter';
import type { TreeCalls } from './tree-call-walker.js';
import { readCCalls } from './tree-calls-c.js';
import { readCppCalls } from './tree-calls-cpp.js';
import { readCsharpCalls } from './tree-calls-csharp.js';
import { readGoCalls } from './tree-calls-go.js';
import { readJavaCalls } from './tree-calls-java.js';
import { readPythonCalls } from './tree-calls-python.js';
import { readRustCalls } from './tree-calls-rust.js';

/** The languages whose call sites come from here. */
const READERS: Record<string, (root: Node) => TreeCalls> = {
  python: readPythonCalls,
  go: readGoCalls,
  java: readJavaCalls,
  rust: readRustCalls,
  csharp: readCsharpCalls,
  c: readCCalls,
  cpp: readCppCalls,
};

export function readTreeCalls(tree: Tree, language: string): TreeCalls | undefined {
  return Object.hasOwn(READERS, language) ? READERS[language]!(tree.rootNode) : undefined;
}
