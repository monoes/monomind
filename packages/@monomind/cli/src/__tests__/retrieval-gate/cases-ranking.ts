/**
 * #895: keyword-only hits replacing semantic ones, keyword scores that never
 * abstain, incomparable scores across stores, and routing that skips documents.
 */

import { expect } from 'vitest';
import { searchKnowledge } from '../../knowledge/document-pipeline.js';
import { knowledgeTools } from '../../mcp-tools/knowledge-tools.js';
import { bridgeSearchEntries } from '../../memory/memory-bridge.js';
import { kgIngest } from '../../memory/memory-kg.js';
import { routeQuery } from '../../memory/query-router.js';
import type { GateCase } from './gate.js';
import { type GateStore, ingestText, type Mode, REAL_MODEL, storeEntry, useMode } from './store.js';

const NS = 'gate-ranking';
const QUERY = 'refresh token rotation schedule';
const CLIENTS = ['web', 'mobile', 'desktop', 'partner', 'internal', 'batch'];

async function storeRelevant(): Promise<void> {
  for (const client of CLIENTS)
    await storeEntry(
      NS,
      `auth/${client}`,
      `The refresh token rotation schedule for the ${client} client is weekly.`,
    );
}

async function search(query: string, limit = 5) {
  const res = await bridgeSearchEntries({ query, namespace: NS, limit });
  expect(res?.searchMethod).toBe('semantic');
  return res?.results ?? [];
}

const junkSlots: GateCase = {
  id: 'ranking/junk-keyword-slots',
  wants: 'semantic hits lead and fill most of the page beside near-empty keyword-only entries',
  knownFailure: 895,
  async run() {
    await useMode('semantic');
    await storeRelevant();
    for (let i = 0; i < 6; i++)
      await storeEntry(NS, `refresh token rotation schedule stub ${i}`, 'tbd', { embed: false });
    const results = await search(QUERY);
    const relevant = results.filter((r) => r.key.startsWith('auth/'));
    return {
      holds: results[0]?.key.startsWith('auth/') === true && relevant.length >= 3,
      observed: `${relevant.length}/${results.length} relevant: ${results.map((r) => `${r.key}@${r.score.toFixed(2)}`).join(', ')}`,
    };
  },
};

const exactUnembedded: GateCase = {
  id: 'ranking/exact-unembedded-entry',
  wants: 'an entry without a vector whose key is the query still appears beside semantic hits',
  async run() {
    await useMode('semantic');
    await storeRelevant();
    await storeEntry(NS, QUERY, 'Owner of the refresh token rotation schedule: platform team.', {
      embed: false,
    });
    const keys = (await search(QUERY)).map((r) => r.key);
    return { holds: keys.includes(QUERY), observed: keys.join(', ') };
  },
};

const CORPUS: Record<string, string> = {
  'api.md':
    '# Orders API\n\nWhat the endpoint returns is a list of orders. Our clients page through it ' +
    'with the cursor parameter. A limit of 100 requests per minute is enforced.',
  'runbook.md':
    '# Deploy runbook\n\nThe rollback procedure is owned by the platform team. It is run from the ' +
    'release console when a health check fails.',
  'config.md':
    '# Configuration\n\nSet ORBIT_REGION to choose where data is stored. The default is eu-west-3 ' +
    'and it can be changed per project.',
};

const UNANSWERABLE = [
  'what is our parental leave policy',
  'who won the chess tournament in the office',
  'how do I claim travel expenses from finance',
];

async function ingestCorpus(store: GateStore): Promise<void> {
  for (const [name, text] of Object.entries(CORPUS)) await ingestText(store, name, text);
}

function abstains(mode: Mode): GateCase {
  return {
    id: `abstain/unanswerable-${mode}`,
    wants: `an unanswerable question returns nothing (${mode} mode)`,
    knownFailure: 895,
    async run(store) {
      await useMode(mode);
      await ingestCorpus(store);
      const answered: string[] = [];
      for (const query of UNANSWERABLE) {
        const hits = await searchKnowledge(query, { rootDir: store.root });
        if (hits.length)
          answered.push(
            `"${query}" -> ${hits.length} hit(s), top ${hits[0].similarity.toFixed(2)}`,
          );
      }
      return {
        holds: answered.length === 0,
        observed: answered.length ? answered.join('; ') : 'nothing returned',
      };
    },
  };
}

function noOverlap(mode: Mode): GateCase {
  return {
    id: `abstain/no-shared-word-${mode}`,
    wants: `a query sharing no word with any document returns nothing (${mode} mode)`,
    // The real model scores unrelated text above the default floor.
    ...(REAL_MODEL && mode === 'semantic' ? { knownFailure: 895 as const } : {}),
    async run(store) {
      await useMode(mode);
      await ingestCorpus(store);
      const hits = await searchKnowledge('zzqx flumph vorpal', { rootDir: store.root });
      return { holds: hits.length === 0, observed: `${hits.length} hit(s)` };
    },
  };
}

function exactTerm(mode: Mode): GateCase {
  return {
    id: `ranking/exact-term-${mode}`,
    wants: `an exact-term query finds its document first at the default floor (${mode} mode)`,
    async run(store) {
      await useMode(mode);
      await ingestCorpus(store);
      const hits = await searchKnowledge('rollback procedure platform team', {
        rootDir: store.root,
      });
      return {
        holds: hits[0]?.filePath.endsWith('runbook.md') === true,
        observed: hits.map((h) => h.filePath.split('/').pop()).join(', ') || 'nothing',
      };
    },
  };
}

const crossStore: GateCase = {
  id: 'ranking/weak-global-keyword-hit',
  wants: 'a weak global keyword hit does not outrank a strong project semantic hit',
  knownFailure: 895,
  async run(store) {
    // The global document is stored without vectors and mentions the words in passing.
    await useMode('keyword');
    await ingestText(
      store,
      'global-note.md',
      '# Meeting note\n\nSomeone asked about rotation of the lunch schedule; a token of thanks ' +
        'followed. Please refresh the coffee supplies.',
      'global',
    );
    await useMode('semantic');
    await ingestText(
      store,
      'auth.md',
      '# Refresh token rotation schedule\n\nThe refresh token rotation schedule is weekly.',
    );
    const hits = await searchKnowledge(QUERY, { rootDir: store.root });
    expect(hits.map((h) => h.filePath.split('/').pop())).toContain('auth.md');
    return {
      holds: hits[0]?.scope !== 'global',
      observed: hits
        .map((h) => `${h.scope}:${h.filePath.split('/').pop()}@${h.similarity.toFixed(2)}`)
        .join(', '),
    };
  },
};

interface ToolPayload {
  retrieval: { executed: string[] };
  results: Array<{ kind: string; text?: string }>;
}

/** `knowledge_search` as an MCP client calls it. */
async function knowledgeSearchTool(query: string, limit = 5): Promise<ToolPayload> {
  const tool = knowledgeTools.find((t) => t.name === 'knowledge_search');
  expect(tool).toBeDefined();
  const res = (await tool?.handler({ query, limit }, {} as never)) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(res.content[0].text) as ToolPayload;
}

function routed(
  id: string,
  query: string,
  surface: 'memory' | 'kg',
  seed: () => Promise<void>,
  doc: string,
  answer: string,
): GateCase {
  return {
    id: `routing/${id}`,
    wants: `a query routed to ${surface} still searches documents`,
    knownFailure: 895,
    async run(store) {
      await useMode('semantic');
      await ingestText(store, `${id}.md`, doc);
      await seed();
      const payload = await knowledgeSearchTool(query);
      // The routed surface must answer, or the empty-route fallback hides the defect.
      expect(payload.retrieval.executed).toContain(surface === 'kg' ? 'memory_graph' : 'memory');
      const answered = payload.results.some((r) => r.text?.includes(answer));
      return {
        holds: payload.retrieval.executed.includes('documents') && answered,
        observed:
          `routed ${routeQuery(query).surfaces.join('+')}; executed ` +
          `${payload.retrieval.executed.join('+')}; answer returned: ${answered}`,
      };
    },
  };
}

export const RANKING_CASES: GateCase[] = [
  junkSlots,
  exactUnembedded,
  abstains('semantic'),
  abstains('keyword'),
  noOverlap('semantic'),
  noOverlap('keyword'),
  exactTerm('semantic'),
  exactTerm('keyword'),
  crossStore,
  routed(
    'decision-question',
    'decision about LanceDB removal',
    'memory',
    () =>
      storeEntry(
        'patterns',
        'style-decision',
        'A decision about code style: LanceDB naming was left alone.',
      ),
    '# LanceDB removal\n\nThe decision about LanceDB removal: SQLite replaced it entirely.',
    'SQLite replaced it',
  ),
  routed(
    'dependency-question',
    'how does ingest depend on chunking',
    'kg',
    async () => {
      const res = await kgIngest({
        nodes: [{ name: 'Ingest', type: 'Component', description: 'ingest and chunking stage' }],
        edges: [],
        originRef: 'gate:routing',
      });
      expect(res.success).toBe(true);
    },
    '# Ingest and chunking\n\nIngest depends on chunking: it stores one row per chunk it receives.',
    'one row per chunk',
  ),
];
