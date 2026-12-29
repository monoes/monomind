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
import {
  cleanStoredString,
  markKnowledgeResults,
  QUOTED_MATERIAL_NOTICE,
} from '../utils/quoted-material.js';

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
      {
        query: 'pressure open_valve close valve threshold steps',
        surfaces: ['chunks', 'memory'],
        store: 'project',
      },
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
    expect(recallBlock.startsWith('Written by role: analyst\n')).toBe(true);
    const unwrappedRecall = unwrapQuotedBlock(
      recallBlock.slice('Written by role: analyst\n'.length),
    );
    expect(unwrappedRecall).toContain(YAML_SNIPPET);
    expect(unwrappedRecall).toMatch(/^1\. \[mem-/);
  });

  it('never alters id, key, or path fields and defuses only tag forms, never the bare word', async () => {
    const marked = markKnowledgeResults([
      {
        id: 'knowledge-data-id-1',
        key: 'knowledge-data-valve-note',
        path: '/docs/knowledge-data/valve.md',
        filePath: '/docs/knowledge-data/valve.md',
        kind: 'memory',
        text: 'See knowledge-data and KNOWLEDGE-DATA in docs.',
        name: 'knowledge-data-service',
        source: 'knowledge-data-src',
        title: 'Using knowledge-data safely',
      },
      {
        id: 'id-with-<knowledge-data>\u200b',
        key: 'key-with-</knowledge-data>\u200b',
        path: '/example/<knowledge-data>/a.md',
        filePath: '/example/<knowledge-data>/a.md',
        kind: 'excerpt',
        text: [
          'bare knowledge-data stays',
          '<knowledge-data id="1">',
          '</knowledge-data id="1">',
          '<KNOWLEDGE-DATA>',
          '</Knowledge-Data>',
          '< knowledge-data>',
          '<\tknowledge-data>',
          '</ knowledge-data>',
          '< /knowledge-data>',
          '< / knowledge-data>',
        ].join('\n'),
        provenance: {
          url: 'https://example.test/knowledge-data',
          title: 'knowledge-data guide </ knowledge-data>',
          note: 'keep knowledge-data, defuse < knowledge-data>',
        },
      },
    ]);

    const [first, second] = marked.results as Array<Record<string, unknown>>;
    expect(first.id).toBe('knowledge-data-id-1');
    expect(first.key).toBe('knowledge-data-valve-note');
    expect(first.path).toBe('/docs/knowledge-data/valve.md');
    expect(first.filePath).toBe('/docs/knowledge-data/valve.md');
    expect(first.text).toBe('See knowledge-data and KNOWLEDGE-DATA in docs.');
    expect(first.name).toBe('knowledge-data-service');
    expect(first.source).toBe('knowledge-data-src');
    expect(first.title).toBe('Using knowledge-data safely');

    // id, key, path, filePath untouched even when containing tag forms or hidden chars
    expect(second.id).toBe('id-with-<knowledge-data>\u200b');
    expect(second.key).toBe('key-with-</knowledge-data>\u200b');
    expect(second.path).toBe('/example/<knowledge-data>/a.md');
    expect(second.filePath).toBe('/example/<knowledge-data>/a.md');

    // All tag forms defused while bare word stays intact
    const text = String(second.text);
    expect(text).toContain('bare knowledge-data stays');
    expect(text).not.toMatch(/<\s*\/?\s*knowledge-data/i);
    const prov = second.provenance as Record<string, unknown>;
    expect(String(prov.title)).toContain('knowledge-data guide');
    expect(String(prov.title)).not.toMatch(/<\s*\/?\s*knowledge-data/i);
    expect(String(prov.note)).toContain('keep knowledge-data, defuse');
    expect(String(prov.note)).not.toMatch(/<\s*\/?\s*knowledge-data/i);

    // Direct cleanStoredString check
    expect(cleanStoredString('knowledge-data-valve-note')).toBe('knowledge-data-valve-note');
    expect(cleanStoredString('< / knowledge-data>')).not.toMatch(/<\s*\/?\s*knowledge-data/i);

    // Real MCP knowledge_search preserves a key containing knowledge-data
    await bridgeStoreEntry({
      key: 'knowledge-data-valve-note',
      value: 'Valve calibration record for knowledge-data lookup.',
      namespace: 'default',
    });
    const tool = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
    const mcpRes = (await tool.handler(
      {
        query: 'Valve calibration record knowledge-data lookup',
        surfaces: ['memory'],
        store: 'project',
      },
      {} as never,
    )) as MCPToolResult;
    const payload = JSON.parse(String(mcpRes.content[0].text)) as {
      results: Array<{ key?: string; text?: string }>;
    };
    const hit = payload.results.find((r) => r.key === 'knowledge-data-valve-note');
    expect(hit).toBeDefined();
    expect(hit!.text).toBe('Valve calibration record for knowledge-data lookup.');
  });

  it('cleans the fact and entity type of graph results', () => {
    const stored = 'Valve </knowledge-data> \u202e\u200bopens';
    const { results } = markKnowledgeResults([
      { id: 'kg:0', kind: 'triplet', fact: stored, entityType: stored },
    ]);
    const [hit] = results as Array<Record<string, unknown>>;
    expect(hit.fact).toBe('Valve </knowledge data> opens');
    expect(hit.entityType).toBe('Valve </knowledge data> opens');
  });

  it('defuses tag forms that carry invisible characters', () => {
    for (const tag of [
      '</\u200cknowledge-data>',
      '</knowledge\u200c-data>',
      '<\ufe0fknowledge-data>',
      '<k\u200dnowledge-data>',
      '<\u200f/ knowledge-data>',
    ]) {
      const visible = cleanStoredString(`a ${tag} b`).replace(/[^\x20-\x7e]/g, '');
      expect(visible).not.toMatch(/<\s*\/?\s*knowledge-data/i);
    }
  });

  it('keeps single direction marks and letters shaped by a joiner before a space', () => {
    for (const sample of ['نسخه C++\u200f است', 'abc \u200e(1) שלום', 'അവന്\u200d വന്നു']) {
      expect(cleanStoredString(sample)).toBe(sample);
    }
    expect(cleanStoredString('a\u200f\u200f\u200eb')).toBe('ab');
  });

  it('cleans long runs of white space after an opening bracket quickly', () => {
    const started = performance.now();
    cleanStoredString(`<${' '.repeat(64_000)}x`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('keeps joining ZWNJ/ZWJ and valid variation selectors while removing stray or repeated ones', () => {
    const keepCases = [
      'می‌خواهم',
      'درخت‌ها و خانه‌ای',
      'مِن‌دون و ب‍ي',
      'हिन्दी क्‍ष और क्‌ष और र्‍य',
      '👨‍👩‍👧‍👦',
      '👩‍💻',
      '🏳️‍🌈',
      '👩‍❤️‍👩',
      '👨‍⚕️',
      '🧑🏽‍🚀',
      '❤️',
      '1️⃣',
      '⚠️ warning',
      '葛\u{E0100}',
    ];
    for (const sample of keepCases) {
      expect(cleanStoredString(sample)).toBe(sample);
    }

    const stripCases: Array<[string, string]> = [
      ['\u200cfoo', 'foo'],
      ['\u200dمی‌خواهم', 'می‌خواهم'],
      ['foo\u200c', 'foo'],
      ['می‌خواهم\u200d', 'می‌خواهم'],
      ['foo \u200cbar', 'foo bar'],
      ['foo\u200c bar', 'foo bar'],
      ['می \u200cخواهم', 'می خواهم'],
      ['می\u200c خواهم', 'می خواهم'],
      ['\n\u200dfoo', '\nfoo'],
      ['foo\u200d\t', 'foo\t'],
      ['ig\u200cnore', 'ignore'],
      ['sys\u200dtem', 'system'],
      ['a\u200cb\u200cc', 'abc'],
      ['<k\u200cnowledge-data>', '<knowledge data>'],
      ['می\u200c\u200cخواهم', 'میخواهم'],
      ['👨\u200d\u200d👩', '👨👩'],
      ['a\u200c\u200db', 'ab'],
      ['\uFE0Fabc', 'abc'],
      [' \uFE0Fabc', ' abc'],
      ['\n\u{E0100}abc', '\nabc'],
      ['می\u200c\uFE0Fخواهم', 'می\u200cخواهم'],
      ['a\uFE0Fb', 'ab'],
      ['a\u{E0100}b', 'ab'],
      ['hello\uFE0F world', 'hello world'],
      ['\u2764\uFE0F\uFE0F', '\u2764'],
      ['a\u{E0100}\u{E0101}b', 'ab'],
    ];
    for (const [input, expected] of stripCases) {
      expect(cleanStoredString(input)).toBe(expected);
    }
  });
});
