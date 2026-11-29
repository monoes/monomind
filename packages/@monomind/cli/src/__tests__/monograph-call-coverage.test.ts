/**
 * #883: monograph_impact and monograph_context say when call edges are not
 * extracted for the queried symbol's language, so "0 callers" there is not read
 * as "unused". Checked on the tool list the MCP server registers.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MCPTool, MCPToolResult } from '../mcp-tools/types.js';

vi.mock('../mcp-tools/monograph/semantic.js', () => ({
  getEmbedder: async () => null,
  semanticModelAvailable: async () => false,
  semanticEmbedder: async () => null,
  triggerBackgroundEmbed: () => false,
}));

const FILES: Record<string, string> = {
  'src/native.c': 'void c_helper(void) {}\nvoid c_run(void) { c_helper(); }\n',
  'src/App.java': 'class App {\n  void javaHelper() {}\n}\n',
  'src/web.ts': 'export function tsHelper() {}\nexport function tsRun() { tsHelper(); }\n',
};

const ANY_NOTICE = /call edges are (not|only partly) extracted/;

describe('monograph call coverage notice', () => {
  let root: string;
  let tools: MCPTool[];

  async function run(tool: string, input: Record<string, unknown>): Promise<MCPToolResult> {
    const found = tools.find((t) => t.name === tool);
    if (!found) throw new Error(`tool not registered: ${tool}`);
    return (await found.handler(input, undefined)) as MCPToolResult;
  }

  const answer = async (tool: string, input: Record<string, unknown>) =>
    (await run(tool, input)).content.map((c) => c.text).join('\n');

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

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mg-call-notice-'));
    for (const [file, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    vi.stubEnv('MONOMIND_CWD', root);
    const { buildAsync } = await import('@monoes/monograph');
    await buildAsync(root, { codeOnly: true, onProgress: () => {} });
    tools = (await import('../mcp-tools/monograph-tools.js')).allMonographTools;
  }, 120_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  describe.each(['monograph_impact', 'monograph_context'])('%s', (tool) => {
    it('names the language whose calls are not extracted', async () => {
      const text = await answer(tool, { name: 'c_helper' });
      expect(text).toContain('c_helper');
      expect(text).toContain('call edges are not extracted for C,');
    });

    it('says so for a query by node id alone', async () => {
      const text = await answer(tool, { nodeId: await functionId('c_helper') });
      expect(text).toContain('call edges are not extracted for C,');
    });

    it('says which calls a partly read language misses', async () => {
      const text = await answer(tool, { name: 'javaHelper' });
      expect(text).toContain('call edges are only partly extracted for Java');
    });

    it('says nothing for a language with call edges', async () => {
      const text = await answer(tool, { name: 'tsHelper', filePath: 'src/web.ts' });
      expect(text).toContain('tsRun');
      expect(text).not.toMatch(ANY_NOTICE);
    });

    it('leaves a missing symbol and a missing argument as they are', async () => {
      expect(await answer(tool, { name: 'no_such_symbol' })).not.toMatch(ANY_NOTICE);
      const missing = await run(tool, {});
      expect(missing.isError).toBe(true);
      expect(missing.content).toHaveLength(1);
      expect(missing.content[0]!.text).not.toMatch(ANY_NOTICE);
    });
  });

  it('is on the tool list the server registers', async () => {
    const { monographTools } = await import('../mcp-tools/monograph-tools.js');
    const impact = monographTools.find((t) => t.name === 'monograph_impact')!;
    const result = (await impact.handler({ name: 'c_helper' }, undefined)) as MCPToolResult;
    expect(result.content[0]!.text).toContain('call edges are not extracted for C,');
  });

  it('adds nothing to the other tools', async () => {
    const text = await answer('monograph_neighbors', { name: 'c_helper' });
    expect(text).not.toMatch(ANY_NOTICE);
  });
});
