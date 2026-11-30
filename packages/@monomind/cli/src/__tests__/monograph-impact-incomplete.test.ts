/**
 * #875: monograph_impact does not report a plain "LOW, 0 callers" while a file
 * imports the symbol in a way no call was traced from, and says how its test
 * list was found.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MCPTool } from '../mcp-tools/types.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

const FILES: Record<string, string> = {
  'src/work.ts':
    'export function asCallback(x: string) { return x; }\nexport function lonely() {}\n',
  'src/passes.ts':
    "import { asCallback } from './work.js';\n" +
    'export function run(items: string[]) { return items.map(asCallback); }\n',
};

describe('monograph_impact completeness', () => {
  let root: string;
  let tools: MCPTool[];

  async function answer(tool: string, input: Record<string, unknown>): Promise<string> {
    const found = tools.find((t) => t.name === tool);
    if (!found) throw new Error(`tool not registered: ${tool}`);
    const result = (await found.handler(input, undefined)) as { content: { text: string }[] };
    return result.content.map((c) => c.text).join('\n');
  }

  /** The id of a function: its name alone also matches the entry-point process of it. */
  async function functionId(name: string): Promise<string> {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const db = openDb(join(root, '.monomind', 'monograph.db'), { fileMustExist: true });
    try {
      const find = db.prepare("SELECT id FROM nodes WHERE name = ? AND label = 'Function'");
      return (find.get(name) as { id: string }).id;
    } finally {
      closeDb(db);
    }
  }

  const impact = async (name: string) =>
    answer('monograph_impact', { name, nodeId: await functionId(name) });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-incomplete-'));
    for (const [file, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    vi.stubEnv('MONOMIND_CWD', root);
    const { buildAsync } = await import('@monoes/monograph');
    await buildAsync(root, { codeOnly: true, onProgress: () => {} });
    tools = (await import('../mcp-tools/monograph/index.js')).allMonographTools;
  }, 120_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('says possibly incomplete and names the importer', async () => {
    const text = await impact('asCallback');
    // `run` passes it on: listed as that, not as a call, and calls may still be missing.
    expect(text).toMatch(/Risk: LOW \(0\.10\), possibly incomplete/);
    expect(text).toContain('src/passes.ts');
    expect(text).toMatch(/passes\.ts:run .*\[value reference\]/);
    expect(text).toContain('Tests to run: none found by static analysis');
  });

  it('says so in the brief too', async () => {
    const text = await answer('monograph_brief', { task: 'asCallback' });
    expect(text).toMatch(/Blast radius of asCallback: risk LOW .*possibly incomplete/);
  });

  it('keeps a plain risk level for a symbol nothing imports', async () => {
    const text = await impact('lonely');
    // The index freshness footer has its own "possibly incomplete".
    expect(text).toMatch(/Risk: LOW \(0\.00\)\n/);
    expect(text).not.toContain('Imported with no call traced');
    expect(text).toContain('Tests to run: none found by static analysis');
  });
});
