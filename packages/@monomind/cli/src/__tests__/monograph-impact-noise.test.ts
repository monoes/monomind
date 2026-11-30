/**
 * What monograph_impact and monograph_context print about a type: implementers
 * and subclasses first, type uses marked, and documents and type-only
 * dependents apart from the callers.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allMonographTools } from '../mcp-tools/monograph/index.js';
import type { MCPToolResult } from '../mcp-tools/types.js';

const FILES: Record<string, string> = {
  'src/shape.ts': 'export interface Shape {\n  sides: number;\n}\n',
  'src/a-describe.ts':
    "import type { Shape } from './shape';\n" +
    'export function describeShape(shape: Shape): string {\n  return String(shape.sides);\n}\n',
  'src/report.ts':
    "import { describeShape } from './a-describe';\n" +
    'export function report(): string {\n  return describeShape({ sides: 5 });\n}\n',
  'src/square.ts':
    "import type { Shape } from './shape';\n" +
    'export class Square implements Shape {\n  sides = 4;\n}\n',
  'docs/shapes.md': '# Shapes\n\n## Shape\n\nSee `Shape` in src/shape.ts.\n',
};

let root: string;
let prevCwd: string | undefined;

async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const tool = allMonographTools.find((t) => t.name === name);
  const result = (await tool?.handler(input, undefined)) as MCPToolResult;
  return (result.content[0] as { text: string }).text;
}

beforeAll(async () => {
  prevCwd = process.env.MONOMIND_CWD;
  root = mkdtempSync(join(tmpdir(), 'mg-impact-noise-'));
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const { buildAsync } = await import('@monoes/monograph');
  await buildAsync(root, { onProgress: () => {} });
  process.env.MONOMIND_CWD = root;
}, 120_000);

afterAll(() => {
  if (prevCwd === undefined) delete process.env.MONOMIND_CWD;
  else process.env.MONOMIND_CWD = prevCwd;
  rmSync(root, { recursive: true, force: true });
});

describe('monograph_impact of a type', () => {
  it('lists the implementer before the type user, and marks both', async () => {
    const out = await call('monograph_impact', { name: 'Shape', filePath: 'src/shape.ts' });
    expect(out).toContain('Blast radius: 2 symbols across 2 files');
    expect(out).toContain('1 subclass or implementer, 1 by type only');
    const square = out.indexOf('src/square.ts:Square ');
    const user = out.indexOf('src/a-describe.ts:describeShape ');
    expect(square).toBeGreaterThan(-1);
    expect(user).toBeGreaterThan(square);
    expect(out).toMatch(/Square .*\[implements\]/);
    expect(out).toMatch(/describeShape .*\[type use\]/);
  });

  it('keeps type-only dependents and documents apart from the callers', async () => {
    const out = await call('monograph_impact', { name: 'Shape', filePath: 'src/shape.ts' });
    expect(out).toMatch(/Type-only dependents \(1, [^\n]*\):\n[^\n]*report/);
    expect(out).toContain('Mentioned in documents (1, not callers):\n  docs/shapes.md');
    const callers = out.slice(out.indexOf('Callers ('), out.indexOf('Type-only dependents'));
    expect(callers).not.toContain('report');
    expect(callers).not.toContain('docs/shapes.md');
  });

  it('pages the type-only dependents and the documents by category', async () => {
    const types = await call('monograph_impact', {
      name: 'Shape',
      filePath: 'src/shape.ts',
      category: 'types',
    });
    expect(types).toContain('report');
    expect(types).not.toContain('Callers (');
    const documents = await call('monograph_impact', {
      name: 'Shape',
      filePath: 'src/shape.ts',
      category: 'documents',
    });
    expect(documents).toContain('docs/shapes.md');
    expect(documents).not.toContain('Callers (');
  });
});

describe('monograph_context of a type', () => {
  it('lists the implementers first, then the users of the type', async () => {
    const out = await call('monograph_context', { name: 'Shape', filePath: 'src/shape.ts' });
    const implementers = out.indexOf('Implemented by (1):');
    const users = out.indexOf('Used as a type by (1):');
    expect(implementers).toBeGreaterThan(-1);
    expect(users).toBeGreaterThan(implementers);
    expect(out.slice(users)).toContain('describeShape');
  });
});
