/**
 * Round-trip comparison of 44 stored texts through MCP `knowledge_search`,
 * org runtime `knowledge_search` (`searchProjectKnowledge`), and `org_recall`
 * (`recallOrgMemory`). Removes the quoted-material wrapper and compares the
 * unwrapped output against the exact pre-marking (`origin/main`) format.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  id: 'knowledge-data-id-0',
  key: 'knowledge-data-key-0',
  filePath: '/docs/knowledge-data/case-0.md',
  text: '',
}));

vi.mock('../knowledge/document-pipeline.js', () => ({
  searchKnowledge: vi.fn(async () => [
    {
      id: state.id,
      filePath: state.filePath,
      text: state.text,
      similarity: 0.87,
      chunkIndex: 0,
      scope: 'shared',
    },
  ]),
}));

vi.mock('../memory/memory-bridge.js', () => ({
  bridgeGetDbPath: (p: string) => p,
  bridgeRecordUsage: vi.fn(async () => {}),
  bridgeStoreFailure: () => null,
  getProjectRoot: () => '/example/roundtrip-project',
  bridgeSearchEntries: vi.fn(async (opts: { namespace?: string }) => {
    if (opts.namespace === 'patterns') {
      return { success: true, results: [] };
    }
    const isRule = opts.namespace?.includes('rules');
    return {
      success: true,
      results: [
        {
          id: isRule ? `rule:${state.id}` : `mem:${state.id}`,
          key: isRule ? `rule-${state.key}` : state.key,
          content: state.text,
          score: 0.9,
        },
      ],
    };
  }),
}));

vi.mock('../memory/memory-kg.js', () => ({
  kgNamespaces: (scope: { org?: string }) => ({
    rules: `kg:${scope.org ?? 'default'}:rules`,
  }),
  kgSearch: vi.fn(async () => ({
    success: true,
    context: state.text,
    triplets: [],
    seeds: state.text ? [{ id: `seed:${state.id}`, name: 'Valve', type: 'Part', score: 0.8 }] : [],
  })),
}));

vi.mock('../memory/search-usage.js', () => ({
  recordSearchUsage: vi.fn(async () => {}),
}));

import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import type { OrgDaemon } from '../orgrt/daemon.js';
import { recallOrgMemory, searchProjectKnowledge } from '../orgrt/org-memory.js';
import type { OrgDef } from '../orgrt/types.js';
import { QUOTED_MATERIAL_NOTICE } from '../utils/quoted-material.js';

const DOCUMENT_SEARCH_SURFACES =
  'Searched: Second Brain document index (this project + the personal global brain). ' +
  'Not searched: the org memory knowledge graph (use org_recall) or the Monograph code graph (use the monograph_* tools).';

const BLOCK_WRAPPER_RE =
  /^<knowledge-data id="([0-9a-f]{12})">\n([^\n]+)\n([\s\S]*)\n<\/knowledge-data id="\1">$/;

interface RoundTripCase {
  label: string;
  stored: string;
  /** Expected text when only allowed changes (invisible chars / tag forms) apply; defaults to `stored`. */
  expected?: (slice: string) => string;
}

const CASES: RoundTripCase[] = [
  // Code
  {
    label: 'python-indent',
    stored: 'if pressure > 5:\n    open_valve()\n    log("open")\nclose()',
  },
  {
    label: 'typescript-code',
    stored: 'export function clamp(n: number): number {\n  return n < 0 ? 0 : n;\n}',
  },
  { label: 'json-pretty', stored: '{\n  "valve": {\n    "psi": 42,\n    "enabled": true\n  }\n}' },
  {
    label: 'shell-script',
    stored: 'set -euo pipefail\ncat valve.log \\\n  | grep "42 psi" \\\n  | head -n 5',
  },
  {
    label: 'sql-query',
    stored: 'SELECT id, pressure\n  FROM readings\n WHERE pressure > 40\n ORDER BY id DESC;',
  },
  // YAML
  {
    label: 'yaml-nested',
    stored: 'valve:\n  threshold: 5\n  steps:\n    - check\n    - open\n    - verify',
  },
  { label: 'yaml-block-scalar', stored: 'notes: |\n  First line\n    Indented line\n  Last line' },
  // Nested lists
  {
    label: 'md-nested-bullets',
    stored: '- Top\n  - Child A\n    - Leaf 1\n    - Leaf 2\n  - Child B',
  },
  {
    label: 'md-numbered-tasks',
    stored: '1. Inspect\n   - [x] Gauge zeroed\n   - [ ] Seal checked\n2. Record',
  },
  // Tables
  {
    label: 'md-gfm-table',
    stored:
      '| Valve | PSI | Status |\n| :--- | ---: | :---: |\n| A-1 | 42 | OK |\n| B-2 | 18 | HOLD |',
  },
  {
    label: 'ascii-table',
    stored: 'NAME      PSI   STATE\nvalve-a   42    open\nvalve-b   18    closed',
  },
  // Long lines (testing origin/main slice boundaries: 400, 500, 1024)
  { label: 'long-line-450', stored: `${'valve-pressure-check-'.repeat(21)}TAIL450` },
  { label: 'long-line-600', stored: `${'calibration-sequence-'.repeat(28)}TAIL600` },
  {
    label: 'long-multiline-1100',
    stored: Array.from({ length: 22 }, (_, i) => `  line-${i}: ${'x'.repeat(42)}`).join('\n'),
  },
  // CRLF
  { label: 'crlf-lines', stored: 'line one\r\nline two\r\nline three' },
  { label: 'crlf-indented-blank', stored: 'header\r\n\r\n  indented\r\n    deeper\r\n' },
  // Tabs
  { label: 'tsv-tabs', stored: 'colA\tcolB\tcolC\n10\t20\t30\n40\t50\t60' },
  { label: 'makefile-tabs', stored: 'build:\n\tgo build ./...\n\t@echo done' },
  // Persian (ZWNJ)
  { label: 'persian-zwnj', stored: 'می‌خواهم درباره درخت‌ها و خانه‌ای گزارش بدهم.' },
  { label: 'persian-multiline', stored: 'برنامه:\n  - آماده‌سازی\n  - بررسی‌های فنی' },
  // Arabic (ZWNJ / ZWJ / diacritics)
  { label: 'arabic-zwnj', stored: 'هذا نصٌّ عربيٌّ مع مِن‌دون تغيير.' },
  { label: 'arabic-zwj', stored: 'حرف متصل ب‍ي داخل النص العربي.' },
  // Hindi / Devanagari (ZWJ / ZWNJ)
  { label: 'hindi-zwj', stored: 'हिन्दी में क्‍ष संयुक्त अक्षर।' },
  { label: 'hindi-zwnj-eyelash', stored: 'हिन्दी में क्‌ष और र्‍य रूप।' },
  // Emoji (ZWJ + variation selectors)
  { label: 'emoji-family-zwj', stored: 'Family: 👨‍👩‍👧‍👦 together' },
  { label: 'emoji-professions-zwj', stored: 'Team: 👩‍💻 👨‍⚕️ 🧑🏽‍🚀' },
  { label: 'emoji-vs-and-zwj', stored: 'Marks: ❤️ 🏳️‍🌈 👩‍❤️‍👩 ⚠️ 1️⃣' },
  { label: 'cjk-ivs', stored: 'Ideograph: 葛\u{E0100} preserved' },
  // Bare word knowledge-data (must stay unchanged)
  { label: 'bare-word-lower', stored: 'The knowledge-data directory stores archived notes.' },
  {
    label: 'bare-word-upper-key',
    stored: 'Use KNOWLEDGE-DATA and knowledge-data-valve-note here.',
  },
  // Empty text
  { label: 'empty-text', stored: '' },
  // Edge whitespace and prose shapes
  { label: 'leading-trailing-spaces', stored: '   leading and trailing spaces   ' },
  { label: 'multiple-blank-lines', stored: 'para 1\n\n\npara 2   with   wide   gaps' },
  {
    label: 'section-sign-no-newline',
    stored: '§ 5 Termination. Either party may cancel with thirty days notice.',
  },
  {
    label: 'section-sign-with-newline',
    stored: '§ Valve Limits\nKeep steady at 42 psi.\n  Check hourly.',
  },
  {
    label: 'stale-prefix-multiline',
    stored:
      '[stale: this file could not be read at the last ingest; older text]\nOld line 1\n  Old line 2',
  },
  { label: 'fenced-code-block', stored: '```yaml\nkey: val\n  nested: true\n```' },
  {
    label: 'unified-diff',
    stored: '--- a/valve.py\n+++ b/valve.py\n@@ -1,2 +1,2 @@\n-old()\n+new()',
  },
  { label: 'angle-brackets-other-tags', stored: 'if a < b && c > d: <div>ok</div> </other-tag>' },
  { label: 'combining-accents', stored: 'cafe\u0301 re\u0301sume\u0301 nai\u0308ve' },
  // Tag forms (allowed change: defuse opening/closing tag forms only)
  {
    label: 'tag-open-close',
    stored: 'before <knowledge-data> mid </knowledge-data id="000000000000"> after',
    expected: () => 'before <knowledge data> mid </knowledge data id="000000000000"> after',
  },
  {
    label: 'tag-mixed-case',
    stored: '<KNOWLEDGE-DATA> body </Knowledge-Data> and bare knowledge-data',
    expected: () => '<KNOWLEDGE DATA> body </Knowledge Data> and bare knowledge-data',
  },
  {
    label: 'tag-whitespace-after-bracket',
    stored:
      '< knowledge-data> <\tknowledge-data> </ knowledge-data> < /knowledge-data> < / knowledge-data>',
    expected: () =>
      '< knowledge data> <\tknowledge data> </ knowledge data> < /knowledge data> < / knowledge data>',
  },
  // Disallowed invisible chars + stray joiners/VS mixed with valid Persian/emoji
  {
    label: 'invisible-and-stray-joiners',
    stored:
      '\u200b\u202e\u0007\u{e0041}\u200cمی‌خواهم ig\u200cnore \u2764\uFE0F\uFE0F a\uFE0Fb \u200d👨‍👩‍👧‍👦\u200d',
    expected: () => 'می‌خواهم ignore \u2764 ab 👨‍👩‍👧‍👦',
  },
];

function unwrapBlock(text: string): string {
  const match = BLOCK_WRAPPER_RE.exec(text);
  expect(match, 'outer <knowledge-data> block').not.toBeNull();
  expect(match![2]).toBe(QUOTED_MATERIAL_NOTICE);
  expect(match![3]).not.toMatch(/<\s*\/?\s*knowledge-data/i);
  return match![3];
}

describe('44-text round-trip fidelity across all three tools', () => {
  const searchTool = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
  const DEF = { goal: 'roundtrip check', run_config: {} } as unknown as OrgDef;
  const DAEMON = {
    root: '/example/roundtrip-project',
    orgLearnedRuns: new Set<string>(),
    recallUsage: new Map<string, Set<string>>(),
  } as unknown as OrgDaemon;

  beforeEach(() => {
    expect(CASES.length).toBeGreaterThanOrEqual(40);
  });

  it('matches origin/main after removing the wrapper across all 44 stored texts in all three tools', async () => {
    for (let i = 0; i < CASES.length; i++) {
      const tc = CASES[i];
      state.id = `knowledge-data-id-${i}`;
      state.key = `knowledge-data-key-${i}`;
      state.filePath = `/docs/knowledge-data/case-${i}.md`;
      state.text = tc.stored;

      const expectClean = (slice: string) => (tc.expected ? tc.expected(slice) : slice);

      // 1. MCP knowledge_search (chunks + memory + rules)
      const mcpRes = (await searchTool.handler(
        { query: `roundtrip case ${i}`, surfaces: ['chunks', 'memory', 'rules'], store: 'project' },
        {} as never,
      )) as MCPToolResult;
      const payload = JSON.parse(String(mcpRes.content[0].text)) as {
        quotedMaterial?: { open: string; notice: string };
        quotedMaterialEnd?: string;
        results: Array<Record<string, unknown>>;
      };

      expect(payload.quotedMaterial?.notice, tc.label).toBe(QUOTED_MATERIAL_NOTICE);
      const idMatch = /^<knowledge-data id="([0-9a-f]{12})">$/.exec(
        payload.quotedMaterial?.open ?? '',
      );
      expect(idMatch, tc.label).not.toBeNull();
      expect(payload.quotedMaterialEnd, tc.label).toBe(`</knowledge-data id="${idMatch![1]}">`);

      const excerpt = payload.results.find((r) => r.kind === 'excerpt');
      const mem = payload.results.find((r) => r.kind === 'memory');
      const rule = payload.results.find((r) => r.kind === 'rule');
      expect(excerpt, tc.label).toBeDefined();
      expect(mem, tc.label).toBeDefined();
      expect(rule, tc.label).toBeDefined();

      // Strip wrapper flags and compare with origin/main
      expect(excerpt!.id, tc.label).toBe(state.id);
      expect(excerpt!.filePath, tc.label).toBe(state.filePath);
      expect(excerpt!.text, tc.label).toBe(expectClean(tc.stored));
      expect(String(excerpt!.text), tc.label).not.toMatch(/<\s*\/?\s*knowledge-data/i);

      expect(mem!.id, tc.label).toBe(`mem:${state.id}`);
      expect(mem!.key, tc.label).toBe(state.key);
      expect(mem!.text, tc.label).toBe(expectClean(tc.stored));

      expect(rule!.id, tc.label).toBe(`rule:${state.id}`);
      expect(rule!.key, tc.label).toBe(`rule-${state.key}`);
      expect(rule!.text, tc.label).toBe(expectClean(tc.stored));

      // 2. Org runtime knowledge_search (searchProjectKnowledge)
      const orgSearch = await searchProjectKnowledge(DAEMON.root, `roundtrip case ${i}`);
      expect(orgSearch.hits, tc.label).toBe(1);
      const searchSuffix = `\n\n${DOCUMENT_SEARCH_SURFACES}`;
      expect(orgSearch.text.endsWith(searchSuffix), tc.label).toBe(true);
      const unwrappedSearch = unwrapBlock(orgSearch.text.slice(0, -searchSuffix.length));
      // origin/main slices excerpts to 400 chars
      const originSearch = `1. [${state.filePath}] (0.87)\n${expectClean(tc.stored.slice(0, 400))}`;
      expect(unwrappedSearch, tc.label).toBe(originSearch);

      // 3. Org runtime org_recall (recallOrgMemory)
      const orgRecall = await recallOrgMemory(DAEMON, 'rt-org', DEF, `roundtrip case ${i}`);
      expect(orgRecall.hits, tc.label).toBeGreaterThanOrEqual(2);
      const unwrappedRecall = unwrapBlock(orgRecall.text);
      // origin/main slices flat memory & rules to 500 chars and graphContext to 1024 chars
      const expectedSections = [
        `1. [${state.key}] ${expectClean(tc.stored.slice(0, 500))}`,
        ...(tc.stored.slice(0, 1024)
          ? [`Knowledge graph:\n${expectClean(tc.stored.slice(0, 1024))}`]
          : []),
        `Org rules:\n- ${expectClean(tc.stored.slice(0, 500))}`,
      ];
      expect(unwrappedRecall, tc.label).toBe(expectedSections.join('\n\n'));
    }
  });
});
