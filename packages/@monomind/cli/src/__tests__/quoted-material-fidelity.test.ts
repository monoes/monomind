/**
 * Fidelity checks for stored text returned through MCP `knowledge_search`,
 * org runtime `knowledge_search` (`searchProjectKnowledge`), and `org_recall`
 * (`recallOrgMemory`).
 */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

import { ingestDocument } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import { bridgeStoreEntry } from '../memory/memory-bridge.js';
import type { OrgDaemon } from '../orgrt/daemon.js';
import { recallOrgMemory, rememberOrgMemory, searchProjectKnowledge } from '../orgrt/org-memory.js';
import type { OrgDef } from '../orgrt/types.js';
import { markKnowledgeResults, QUOTED_MATERIAL_NOTICE } from '../utils/quoted-material.js';

const BLOCK_WRAPPER_RE =
  /^<knowledge-data id="([0-9a-f]{12})">\n([^\n]+)\n([\s\S]*)\n<\/knowledge-data id="\1">$/;

function unwrapQuotedBlock(text: string): string {
  const match = BLOCK_WRAPPER_RE.exec(text);
  expect(match).not.toBeNull();
  expect(match![2]).toBe(QUOTED_MATERIAL_NOTICE);
  return match![3];
}

describe('quoted-material whitespace preservation', () => {
  const ORIGINAL_CWD = process.cwd();
  const ORIGINAL_GLOBAL = process.env.MONOMIND_GLOBAL_BRAIN_DIR;
  const ORIGINAL_MM_CWD = process.env.MONOMIND_CWD;
  let root = '';
  let codeDocPath = '';
  const DEF = { goal: 'verify formatting preservation', run_config: {} } as unknown as OrgDef;

  const PYTHON_SNIPPET = 'if pressure > 5:\n    open_valve()\nclose()';
  const YAML_SNIPPET = 'valve:\n  threshold: 5\n  steps:\n    - check\n    - open';
  const CRLF_TAB_SNIPPET = 'col1\tcol2\r\n\tindented\tvalue';

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mm-qm-fidelity-')));
    mkdirSync(join(root, '.monomind'), { recursive: true });
    process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
    delete process.env.MONOMIND_CWD;
    process.chdir(root);

    codeDocPath = join(root, 'valve-code.md');
    writeFileSync(codeDocPath, `${PYTHON_SNIPPET}\n`);
    const ing = await ingestDocument(codeDocPath, 'shared', root);
    expect(ing.error).toBeUndefined();

    await bridgeStoreEntry({
      key: 'yaml-mem',
      value: YAML_SNIPPET,
      namespace: 'default',
    });
  }, 60_000);

  afterAll(() => {
    process.chdir(ORIGINAL_CWD);
    if (ORIGINAL_GLOBAL === undefined) delete process.env.MONOMIND_GLOBAL_BRAIN_DIR;
    else process.env.MONOMIND_GLOBAL_BRAIN_DIR = ORIGINAL_GLOBAL;
    if (ORIGINAL_MM_CWD !== undefined) process.env.MONOMIND_CWD = ORIGINAL_MM_CWD;
  });

  function stubDaemon(): OrgDaemon {
    return {
      root,
      orgLearnedRuns: new Set<string>(),
      recallUsage: new Map<string, Set<string>>(),
    } as unknown as OrgDaemon;
  }

  it('preserves newlines, indentation, CRLF, and tabs in markKnowledgeResults and MCP knowledge_search', async () => {
    const marked = markKnowledgeResults([
      { id: 'doc:1', kind: 'excerpt', filePath: 'a.py', text: PYTHON_SNIPPET },
      { id: 'doc:2', kind: 'excerpt', filePath: 'b.md', text: '§ Section\n  line 1\n    line 2' },
      { id: 'mem:1', kind: 'memory', key: 'k1', text: CRLF_TAB_SNIPPET },
    ]);
    expect(marked.results[0].text).toBe(PYTHON_SNIPPET);
    expect(marked.results[1].text).toBe('§ Section\n  line 1\n    line 2');
    expect(marked.results[2].text).toBe(CRLF_TAB_SNIPPET);

    const tool = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
    const res = (await tool.handler(
      { query: 'pressure open_valve close valve threshold steps', surfaces: ['chunks', 'memory'], store: 'project' },
      {} as never,
    )) as MCPToolResult;
    const payload = JSON.parse(String(res.content[0].text)) as {
      results: Array<{ kind: string; filePath?: string; key?: string; text?: string }>;
    };
    const excerpt = payload.results.find((r) => r.kind === 'excerpt' && r.filePath === codeDocPath);
    expect(excerpt?.text).toContain(PYTHON_SNIPPET);
    const mem = payload.results.find((r) => r.kind === 'memory' && r.key === 'yaml-mem');
    expect(mem?.text).toBe(YAML_SNIPPET);
  });

  it('preserves newlines and indentation in org searchProjectKnowledge and recallOrgMemory', async () => {
    const searchRes = await searchProjectKnowledge(root, 'pressure open_valve close');
    expect(searchRes.hits).toBeGreaterThan(0);
    const [block] = searchRes.text.split('\n\nSearched:');
    const unwrappedSearch = unwrapQuotedBlock(block);
    expect(unwrappedSearch).toContain(`1. [${codeDocPath}] (`);
    expect(unwrappedSearch).toContain(`\n${PYTHON_SNIPPET}`);

    const daemon = stubDaemon();
    await rememberOrgMemory(root, 'fmt-org', DEF, 'analyst', YAML_SNIPPET, 'org', 'run-1');
    const recallRes = await recallOrgMemory(
      daemon,
      'fmt-org',
      DEF,
      'valve threshold steps check open',
      'analyst',
    );
    expect(recallRes.hits).toBeGreaterThan(0);
    const [recallBlock] = recallRes.text.split('\n\nOrg memory search method:');
    const unwrappedRecall = unwrapQuotedBlock(recallBlock);
    expect(unwrappedRecall).toContain(YAML_SNIPPET);
    expect(unwrappedRecall).toMatch(/^1\. \[mem-/);
  });
});
