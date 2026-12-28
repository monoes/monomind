/**
 * Prompt injection does not rerank. The prompt hook waits a fraction of a
 * second for the warm search route and drops hits under a 0.65 floor calibrated
 * on similarities, so the cross-encoder runs only for a caller of the route
 * that asks for it and sets no deadline: the dashboard's own search box.
 */
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Options = Record<string, unknown>;

const calls = vi.hoisted(() => ({
  search: [] as Array<Record<string, unknown>>,
  graph: [] as Array<Record<string, unknown>>,
  seeds: [] as Array<Record<string, unknown>>,
}));

// What the real graph search asks of the bridge.
vi.mock('../memory/memory-bridge.js', async (original) => ({
  ...(await original<object>()),
  bridgeSearchEntries: async (options: Record<string, unknown>) => {
    calls.seeds.push(options);
    return { success: true, results: [] };
  },
}));

// Every surface of the route, whatever the query says.
vi.mock('../memory/query-router.js', async (original) => ({
  ...(await original<object>()),
  routeQuery: () => ({ confident: false, surfaces: [] }),
}));
vi.mock('../memory/memory-kg.js', async (original) => ({
  ...(await original<object>()),
  kgSearch: async (options: Record<string, unknown>) => {
    calls.graph.push(options);
    return { success: true, triplets: [] };
  },
}));

import { handleOrgKnowledgeRoutes } from '../ui/routes-org-knowledge.mjs';

/** Scores a hit as the bridge would: the reranker's score replaces the similarity. */
const bridge = {
  bridgeSearchEntries: async (options: Options) => {
    calls.search.push(options);
    return {
      success: true,
      searchMethod: 'semantic',
      results:
        options.namespace === 'knowledge:shared'
          ? [{ id: 'e1', key: 'k1', content: 'text', score: options.skipRerank ? 0.5 : 0.99 }]
          : [],
    };
  },
};

async function post(payload: Options) {
  const req = Object.assign(new EventEmitter(), { method: 'POST' });
  let answer!: (body: string) => void;
  const body = new Promise<string>((resolve) => {
    answer = resolve;
  });
  const res = { writeHead: () => {}, end: (text: string) => answer(text) };
  await handleOrgKnowledgeRoutes(req, res, '/api/knowledge/search', null, {
    _getKnowledgeBridge: async () => bridge,
  });
  req.emit('data', JSON.stringify(payload));
  req.emit('end');
  return JSON.parse(await body) as { results: Array<{ score: number }> };
}

beforeEach(() => {
  calls.search = [];
  calls.graph = [];
  calls.seeds = [];
});

describe('the warm search route', () => {
  // The body earlier installed copies of route-handler.cjs send.
  const hook = { query: 'how are invoices sent', namespace: 'knowledge:shared', limit: 3 };
  // The body the current copy sends.
  const deadlined = { ...hook, deadlineMs: 400, excerptChars: 160, excludeCaptures: true };

  it('reranks nothing for the prompt hook, on any surface', async () => {
    const answer = await post(hook);
    expect(calls.search.map((c) => c.namespace).sort()).toEqual([
      'default',
      'knowledge:global',
      'knowledge:shared',
      'patterns',
      'rules',
    ]);
    expect(calls.search.every((c) => c.skipRerank === true)).toBe(true);
    expect(calls.graph).toHaveLength(1);
    expect(calls.graph[0].skipRerank).toBe(true);
    // The similarity plus the project boost: what the 0.65 floor is applied to.
    expect(answer.results[0].score).toBeCloseTo(0.55);
  });

  it.each([
    ['the prompt hook', deadlined],
    ['a caller with a deadline, even one that asks', { ...deadlined, rerank: true }],
  ])('reranks nothing for %s', async (_caller, payload) => {
    const answer = await post(payload);
    expect(calls.search.length).toBeGreaterThan(0);
    expect(calls.search.every((c) => c.skipRerank === true)).toBe(true);
    expect(calls.graph.every((c) => c.skipRerank === true)).toBe(true);
    expect(answer.results[0].score).toBeCloseTo(0.55);
  });

  it('reranks for a caller that asks', async () => {
    const answer = await post({ ...hook, rerank: true });
    expect(calls.search.every((c) => c.skipRerank === false)).toBe(true);
    expect(calls.graph[0].skipRerank).toBe(false);
    expect(answer.results[0].score).toBeCloseTo(1.04);
  });

  it.each(['true', 1, null])('does not take %j for asking', async (rerank) => {
    await post({ ...hook, rerank });
    expect(calls.search.every((c) => c.skipRerank === true)).toBe(true);
  });
});

describe('graph search', () => {
  it.each([true, undefined])('passes skipRerank %j to its seed search', async (skipRerank) => {
    const { kgSearch } = await import('../memory/memory-kg-search.js');
    await kgSearch({ query: 'alpha', skipRerank });
    expect(calls.seeds).toHaveLength(1);
    expect(calls.seeds[0].skipRerank).toBe(skipRerank);
  });
});

describe('the callers of the route', () => {
  const file = (path: string) =>
    readFileSync(join(fileURLToPath(new URL('../../../../../', import.meta.url)), path), 'utf8');
  const requestBody = (source: string) => {
    // The quoted path of the request itself, not a mention in a comment.
    const at = source.indexOf("/api/knowledge/search'");
    expect(at).toBeGreaterThan(-1);
    return /body: JSON\.stringify\(\{[^}]*\}\)/.exec(source.slice(at))?.[0];
  };

  it('the dashboard search box asks for reranking', () => {
    expect(requestBody(file('packages/@monomind/cli/src/ui/dashboard.html'))).toContain(
      'rerank: true',
    );
  });

  it('the prompt hook does not, and sets a deadline', () => {
    const body = requestBody(file('.claude/helpers/handlers/route-handler.cjs'));
    expect(body).toBeDefined();
    expect(body).not.toContain('rerank');
    expect(body).toContain('deadlineMs');
  });
});
