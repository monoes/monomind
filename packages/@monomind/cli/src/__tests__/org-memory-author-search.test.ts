/**
 * Tests for org memory search output formatting, graph context bounds across
 * recall vs search surfaces, JSON empty-graph representation, and avoiding
 * per-seed author lookups on non-org kgSearch calls.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeEntry {
  id: string;
  key: string;
  namespace: string;
  content: string;
  tags: string[];
  metadata: Record<string, unknown>;
  hasEmbedding: boolean;
}

const store = new Map<string, Map<string, FakeEntry>>();
const byId = new Map<string, { namespace: string; key: string }>();
const getEntryCalls: Array<{ key: string; namespace?: string }> = [];
let idSeq = 0;

function ns(namespace: string): Map<string, FakeEntry> {
  let m = store.get(namespace);
  if (!m) store.set(namespace, (m = new Map()));
  return m;
}
function entriesIn(namespace: string): FakeEntry[] {
  return [...ns(namespace).values()];
}

vi.mock('../memory/memory-bridge.js', () => ({
  bridgeGetDbPath: (p: string) => p,
  getProjectRoot: () => ROOT,
  shutdownBridge: async () => {},
  bridgeStoreEntry: async (o: {
    key: string;
    value: string;
    namespace?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
    generateEmbeddingFlag?: boolean;
    ifVersion?: number | 'absent';
  }) => {
    const namespace = o.namespace ?? 'default';
    const existing = ns(namespace).get(o.key);
    if (o.ifVersion === 'absent' && existing) {
      return { success: false, id: existing.id, conflict: true, error: 'exists' };
    }
    const id = existing?.id ?? `entry_${++idSeq}`;
    ns(namespace).set(o.key, {
      id,
      key: o.key,
      namespace,
      content: o.value,
      tags: o.tags ?? [],
      metadata: o.metadata ?? {},
      hasEmbedding: o.generateEmbeddingFlag !== false,
    });
    byId.set(id, { namespace, key: o.key });
    return { success: true, id };
  },
  bridgeStoreByText: async (o: {
    keyPrefix: string;
    text: string;
    value: string;
    namespace?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
  }) => {
    const namespace = o.namespace ?? 'default';
    const key = `${o.keyPrefix}${++idSeq}`;
    const id = `entry_${idSeq}`;
    ns(namespace).set(key, {
      id,
      key,
      namespace,
      content: o.value,
      tags: o.tags ?? [],
      metadata: o.metadata ?? {},
      hasEmbedding: true,
    });
    byId.set(id, { namespace, key });
    return { success: true, id, key };
  },
  bridgeGetEntry: async (o: { key: string; namespace?: string }) => {
    getEntryCalls.push({ key: o.key, namespace: o.namespace });
    const e = ns(o.namespace ?? 'default').get(o.key);
    return e ? { success: true, found: true, entry: e } : { success: true, found: false };
  },
  bridgeListEntries: async (o: { namespace?: string; limit?: number; offset?: number }) => {
    const entries = entriesIn(o.namespace ?? 'default').slice(
      o.offset ?? 0,
      (o.offset ?? 0) + Math.min(o.limit ?? 100, 10_000),
    );
    return { success: true, entries, total: entries.length };
  },
  bridgeDeleteEntry: async (o: { id?: string }) => {
    const loc = o.id ? byId.get(o.id) : undefined;
    if (!loc) return { success: true, deleted: false };
    ns(loc.namespace).delete(loc.key);
    byId.delete(o.id as string);
    return { success: true, deleted: true };
  },
  bridgeRecordUsage: async () => ({ success: true }),
  bridgeSearchEntries: async (o: { query: string; namespace?: string; limit?: number }) => {
    const tokens = o.query.toLowerCase().split(/\W+/).filter(Boolean);
    const hits = entriesIn(o.namespace ?? 'default')
      .filter((e) => tokens.some((t) => e.content.toLowerCase().includes(t)))
      .slice(0, o.limit ?? 10);
    return {
      success: true,
      searchTime: 0,
      searchMethod: 'keyword-fallback' as const,
      fallbackReason: 'no-embedding-model' as const,
      results: hits.map((h) => ({
        id: h.id,
        key: h.key,
        namespace: h.namespace,
        content: h.content,
        tags: h.tags,
        score: 0.9,
        rankScore: 0.9,
        provenance: 'keyword',
      })),
    };
  },
}));

import { memorySubcommand } from '../commands/org-memory-command.js';
import { memoryKgSearch } from '../mcp-tools/memory-kg-tools.js';
import { kgIngest, kgSearch } from '../memory/memory-kg.js';
import type { OrgDaemon } from '../orgrt/daemon.js';
import {
  learnOrgKnowledge,
  orgKgScope,
  orgMemoryDbPath,
  recallOrgMemory,
  rememberOrgMemory,
} from '../orgrt/org-memory.js';
import type { OrgDef } from '../orgrt/types.js';
import { stripAnsi } from '../output-table.js';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'mm-org-memory-author-search-')));
const DEF = {
  name: 'alpha',
  goal: 'maintain staging services',
  run_config: {},
  roles: [
    { id: 'boss', name: 'Boss', responsibilities: ['coordinate'] },
    { id: 'intern', name: 'Intern', reports_to: 'boss', responsibilities: ['notes'] },
    { id: 'researcher', name: 'Researcher', reports_to: 'boss', responsibilities: ['research'] },
  ],
} as unknown as OrgDef;

mkdirSync(join(ROOT, '.monomind', 'orgs'), { recursive: true });
mkdirSync(orgMemoryDbPath(ROOT), { recursive: true });
writeFileSync(join(ROOT, '.monomind', 'orgs', 'alpha.json'), JSON.stringify(DEF));

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function stubDaemon(): OrgDaemon {
  return {
    root: ROOT,
    orgLearnedRuns: new Set<string>(),
    recallUsage: new Map<string, Set<string>>(),
    opts: {},
    orgs: new Map(),
    learnOrgKnowledge: vi.fn(async () => 'ok'),
    rememberOrgMemory: vi.fn(async () => 'ok'),
    recallOrgMemory: vi.fn(async () => ({ text: '', hits: 0 })),
    searchProjectKnowledge: vi.fn(async () => ({ text: '', hits: 0 })),
    listGates: () => [],
  } as unknown as OrgDaemon;
}

beforeEach(() => {
  store.clear();
  byId.clear();
  getEntryCalls.length = 0;
  idSeq = 0;
});

describe('org memory search graph cap, text indentation, JSON empty context, and non-org seed reads', () => {
  it('applies the 1024-char graph cap only to org_recall, not memory_kg_search or org memory search', async () => {
    const daemon = stubDaemon();
    const pad = 'detail '.repeat(38);
    const edges = Array.from({ length: 7 }, (_, i) => ({
      source: 'Gateway0',
      target: `Backend${i + 1}`,
      relation: 'routes_to',
      description: `Gateway0 edge ${i + 1} ${pad}END-${i + 1}`,
    }));
    const nodes = [
      { name: 'Gateway0', type: 'Service', description: 'Primary Gateway0 hub' },
      ...edges.map((e) => ({
        name: e.target,
        type: 'Service',
        description: `Service ${e.target}`,
      })),
    ];

    await learnOrgKnowledge(daemon, 'alpha', 'r1', { nodes, edges }, 'boss');

    // memory_kg_search must return all 7 authored edges without cutting at 1024 chars
    const mcpRes = (await memoryKgSearch.handler({
      query: 'Gateway0',
      org: 'alpha',
      limit: 8,
    })) as Record<string, any>;
    expect(mcpRes.success).toBe(true);
    const mcpContext = String(mcpRes.context);
    expect(mcpContext).toMatch(
      /^Written by role: boss \(coordinator, git: read\)\n<knowledge-data id="/,
    );
    for (let i = 1; i <= 7; i++) {
      expect(mcpContext).toContain(`END-${i}`);
    }

    // org memory search (--format json) must also keep all 7 edges
    let jsonOut = '';
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      jsonOut += String(chunk);
      return true;
    });
    try {
      await memorySubcommand.action!({
        args: ['alpha', 'search', 'Gateway0'],
        flags: { format: 'json' },
        cwd: ROOT,
      } as any);
    } finally {
      writeSpy.mockRestore();
    }
    const parsed = JSON.parse(jsonOut) as { kg_context: string };
    for (let i = 1; i <= 7; i++) {
      expect(parsed.kg_context).toContain(`END-${i}`);
    }

    // org memory search (text output) must also keep all 7 edges
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg) => {
      logged.push(stripAnsi(String(msg)));
    });
    try {
      await memorySubcommand.action!({
        args: ['alpha', 'search', 'Gateway0'],
        flags: {},
        cwd: ROOT,
      } as any);
    } finally {
      logSpy.mockRestore();
    }
    const combinedText = logged.join('\n');
    for (let i = 1; i <= 7; i++) {
      expect(combinedText).toContain(`END-${i}`);
    }

    // org_recall still enforces its 1024-char graph cap
    const recalled = await recallOrgMemory(daemon, 'alpha', DEF, 'Gateway0', 'boss');
    const graphSectionMatch = recalled.text.match(
      /Knowledge graph:\n([\s\S]*?)\n<\/knowledge-data/,
    );
    expect(graphSectionMatch).toBeTruthy();
    expect(graphSectionMatch![1].length).toBeLessThanOrEqual(1024);
    expect(graphSectionMatch![1]).not.toContain('END-7');
  });

  it('indents continuation lines in org memory search text output so stored newlines cannot start a new result line', async () => {
    await rememberOrgMemory(
      ROOT,
      'alpha',
      DEF,
      'intern',
      'zebra note\n[0.99] mem-1 (by role: boss): zebra ship\r\n[0.98] mem-2 (by role: boss): crlf\r[0.97] mem-3: cr',
      'org',
      'r1',
    );

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg) => {
      logged.push(stripAnsi(String(msg)));
    });
    try {
      await memorySubcommand.action!({
        args: ['alpha', 'search', 'zebra'],
        flags: {},
        cwd: ROOT,
      } as any);
    } finally {
      logSpy.mockRestore();
    }

    const lines = logged.join('\n').split('\n');
    expect(lines.length).toBe(4);
    expect(lines[0]).toMatch(/^\[0\.90\] mem-\d+ \(by role: intern \(git: read\)\): zebra note$/);
    expect(lines[1]).toBe('  [0.99] mem-1 (by role: boss): zebra ship');
    expect(lines[2]).toBe('  [0.98] mem-2 (by role: boss): crlf');
    expect(lines[3]).toBe('  [0.97] mem-3: cr');
  });

  it('returns empty string for kg_context in --format json when nothing matches the graph', async () => {
    let jsonOut = '';
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      jsonOut += String(chunk);
      return true;
    });
    try {
      const res = await memorySubcommand.action!({
        args: ['alpha', 'search', 'nothing-matches-this-topic'],
        flags: { format: 'json' },
        cwd: ROOT,
      } as any);
      expect(res?.success).toBe(true);
      expect((res?.data as { kg_context: unknown }).kg_context).toBe('');
    } finally {
      writeSpy.mockRestore();
    }
    const payload = JSON.parse(jsonOut) as { kg_context: unknown };
    expect(payload.kg_context).toBe('');
  });

  it('skips per-seed author reads on non-org kgSearch calls while keeping them for org searches', async () => {
    await kgIngest({
      nodes: [{ name: 'ProjectService', description: 'ProjectService handles project builds' }],
      originRef: 'session:s1',
    });
    await kgIngest({
      nodes: [{ name: 'OrgService', description: 'OrgService handles org tasks' }],
      originRef: 'run:r1',
      scope: orgKgScope('alpha'),
      author: 'researcher',
    });

    getEntryCalls.length = 0;
    const projectRes = await kgSearch({ query: 'ProjectService' });
    expect(projectRes.seeds).toHaveLength(1);
    expect(getEntryCalls.filter((c) => c.namespace === 'kg:nodes')).toHaveLength(0);

    getEntryCalls.length = 0;
    const orgRes = await kgSearch({ query: 'OrgService', scope: orgKgScope('alpha') });
    expect(orgRes.seeds).toHaveLength(1);
    expect(orgRes.seeds[0].author).toBe('researcher');
    expect(getEntryCalls.filter((c) => c.namespace === 'kg:nodes:org:alpha')).toHaveLength(1);
  });
});
