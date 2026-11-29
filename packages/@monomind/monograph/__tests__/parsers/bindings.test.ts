/**
 * #876: variables and function-valued bindings come from the tree-sitter pass:
 * one node per binding, on the line that names it, with the right export flag.
 */
import { describe, expect, it } from 'vitest';
import { parseFile } from '../../src/parsers/loader.js';
import type { MonographNode } from '../../src/types.js';

async function symbols(source: string, file = 'src/a.ts'): Promise<MonographNode[]> {
  const result = await parseFile(`/repo/${file}`, source, file);
  return result.nodes.filter((n) => n.label !== 'File');
}

const shape = (nodes: MonographNode[], name: string) =>
  nodes
    .filter((n) => n.name === name)
    .map((n) => ({ label: n.label, line: n.startLine, exported: n.isExported }));

const TRICKY = `/* A multi-line header comment.
 * It's here to carry an apostrophe.
 */
const banner = \`
a multi-line
template literal
\`;

// don't lose count of the lines
export const exportedArrow = (): string => banner;
export const SCOPE_LABELS = [
  'code',
];
`;

describe('bindings (#876)', () => {
  it('starts every node on the line that names it', async () => {
    const nodes = await symbols(TRICKY);
    expect(shape(nodes, 'banner')).toEqual([{ label: 'Variable', line: 4, exported: false }]);
    expect(shape(nodes, 'SCOPE_LABELS')).toEqual([{ label: 'Variable', line: 11, exported: true }]);
  });

  it('makes one exported Function node for an exported arrow', async () => {
    const nodes = await symbols(TRICKY);
    expect(shape(nodes, 'exportedArrow')).toEqual([
      { label: 'Function', line: 10, exported: true },
    ]);
  });

  it('starts a wrapped binding on the line of its name and ends it with its body', async () => {
    const nodes = await symbols(
      'export const load =\n  async <T,>(x: T): Promise<T> => {\n    return x;\n  };\n',
    );
    expect(nodes.map((n) => [n.label, n.name, n.startLine, n.endLine])).toEqual([
      ['Function', 'load', 1, 4],
    ]);
  });

  it('names function and class expressions after their binding', async () => {
    const nodes = await symbols(
      'const plain = function () {};\nexport const named = function inner() {};\n' +
        'export const Model = class {};\n',
    );
    expect(nodes.map((n) => [n.label, n.name, n.isExported])).toEqual([
      ['Function', 'plain', false],
      ['Function', 'named', true],
      ['Class', 'Model', true],
    ]);
  });

  it('keeps one node, with its line, for a function bound inside a function', async () => {
    const nodes = await symbols(
      'export function walk(root: string) {\n' +
        '  const visit = (dir: string): void => {\n    visit(dir);\n  };\n' +
        '  const local = 1;\n  visit(root);\n}\n',
    );
    expect(shape(nodes, 'visit')).toEqual([{ label: 'Function', line: 2, exported: false }]);
    // Other locals stay out of the graph.
    expect(shape(nodes, 'local')).toEqual([]);
  });

  it('indexes module-level variables only, one per declared name', async () => {
    const nodes = await symbols(
      'const a = 1, b = 2;\nlet c: string;\nif (a) { const inBlock = 3; }\n' +
        'run(() => { const inCallback = 4; });\nconst { d } = obj;\n' +
        'export const wrapped = memo((x: number) => x);\n',
    );
    expect(nodes.map((n) => [n.label, n.name])).toEqual([
      ['Variable', 'a'],
      ['Variable', 'b'],
      ['Variable', 'c'],
      ['Variable', 'wrapped'],
    ]);
  });

  it('marks symbols exported by a later export statement', async () => {
    const nodes = await symbols(
      'const first = () => 1;\nfunction second() {}\nconst third = 3;\nclass Fourth {}\n' +
        'const kept = () => 2;\nexport { first, second as renamed, third };\n' +
        'export default Fourth;\n',
    );
    expect(Object.fromEntries(nodes.map((n) => [n.name, n.isExported]))).toEqual({
      first: true,
      second: true,
      third: true,
      Fourth: true,
      kept: false,
    });
  });

  it('exports the public methods of an exported class only', async () => {
    const nodes = await symbols(
      'export class Open {\n  constructor() {}\n  run() {}\n  private hide() {}\n' +
        '  protected guard() {}\n  #secret() {}\n}\n' +
        'class Closed {\n  walk() {}\n}\n' +
        'export const handlers = { on() {} };\n',
    );
    const methods = nodes.filter((n) => n.label === 'Method');
    expect(Object.fromEntries(methods.map((n) => [n.name, n.isExported]))).toEqual({
      constructor: true,
      run: true,
      hide: false,
      guard: false,
      '#secret': false,
      walk: false,
      on: false,
    });
  });

  it('reads plain, module and TSX JavaScript the same way', async () => {
    for (const file of ['src/a.js', 'src/a.mjs', 'src/a.cjs', 'src/a.jsx', 'src/a.tsx']) {
      const nodes = await symbols("// it's\nexport const f = () => 1;\nconst g = 2;\n", file);
      expect(
        nodes.map((n) => [n.label, n.name, n.startLine]),
        file,
      ).toEqual([
        ['Function', 'f', 2],
        ['Variable', 'g', 3],
      ]);
    }
  });

  it('counts the lines of a Vue file from its top', async () => {
    const nodes = await symbols(
      '<template>\n  <p>hi</p>\n</template>\n<script setup lang="ts">\n' +
        'const greet = () => 1;\n</script>\n',
      'src/App.vue',
    );
    expect(shape(nodes, 'greet').map((n) => n.line)).toEqual([5]);
  });

  it('gives C# namespaces their line', async () => {
    const { parsePhase } = await import('../../src/pipeline/phases/parse.js');
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'mg-cs-'));
    try {
      writeFileSync(join(root, 'A.cs'), '// header\nnamespace Acme.Tools;\nclass A {}\n');
      const fileNodes = [{ id: 'f', label: 'File', name: 'A.cs', filePath: 'A.cs' }];
      const output = await parsePhase.execute(
        { repoPath: root, options: { maxFileSizeBytes: 1e6, force: true } } as never,
        new Map([['structure', { fileNodes }]]),
      );
      const namespaces = output.symbolNodes.filter((n) => n.label === 'Namespace');
      expect(namespaces.map((n) => [n.name, n.startLine])).toContainEqual(['Acme.Tools', 2]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
