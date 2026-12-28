/**
 * `knowledge_search` following the graph's citations (#907), from the ids a
 * search returns, through `memory_kg_ingest`, back to the cited text.
 *
 * Real store and search code, a deterministic embedder, a temporary project.
 */

import { describe, expect, it, vi } from 'vitest';
import { removeDocument } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import { memoryKgIngest } from '../mcp-tools/memory-kg-tools.js';
import { type GateStore, ingestText, useMode, withStore } from './retrieval-gate/store.js';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

const CHECKOUT = '# Checkout service\n\nThe checkout service takes customer orders.\n';
/** Shares no word with the question, so only the graph can bring it. */
const ORION = '# Maintainers\n\nTeam Falcon keeps Orion running.\n';
const QUESTION = 'what does the checkout service depend on';
const LINE = 'Checkout —depends_on→ Orion';

interface Result {
  id: string;
  kind: string;
  text?: string;
  filePath?: string;
  relations?: string[];
  via?: string;
}
interface Answer {
  results: Result[];
  excerpts: { id: string; filePath: string }[];
  graphSources?: { relations: number; relationTokens: number; addedExcerpts: number };
}

async function ask(input: Record<string, unknown> = {}): Promise<Answer> {
  const tool = knowledgeTools.find((t) => t.name === 'knowledge_search');
  const res = (await tool?.handler({ query: QUESTION, store: 'project', ...input })) as {
    content: { text: string }[];
  };
  return JSON.parse(res.content[0].text) as Answer;
}

/** The corpus, and the id a search gives for the cited chunk. */
async function seed(store: GateStore): Promise<{ orion: string; chunkId: string }> {
  await useMode('semantic');
  await ingestText(store, 'checkout.md', CHECKOUT);
  const orion = await ingestText(store, 'orion.md', ORION);
  const found = await ask({ query: 'Falcon keeps Orion running', surfaces: ['chunks'] });
  const hit = found.results.find((r) => r.filePath === orion);
  expect(hit, 'the cited chunk').toBeDefined();
  return { orion, chunkId: hit?.id ?? '' };
}

async function assert(chunkIds: string[], originRef = 'run-1'): Promise<void> {
  const edge = { source: 'Checkout', relation: 'depends_on', target: 'Orion', chunkIds };
  const res = (await memoryKgIngest.handler({ originRef, edges: [edge] })) as Record<
    string,
    unknown
  >;
  expect(res.success).toBe(true);
  expect(res.chunkIdsUnresolved).toBeUndefined();
}

const triplets = (a: Answer) => a.results.filter((r) => r.kind === 'triplet');
const cited = (a: Answer) => a.results.find((r) => r.text?.includes('Falcon'));

describe('knowledge_search follows the sources of a fact', () => {
  it('brings the cited chunk, with the fact on it and its size reported', async () => {
    await withStore(async (store) => {
      const { orion, chunkId } = await seed(store);
      await assert([]);
      const before = await ask();
      expect(cited(before)).toBeUndefined();
      expect(triplets(before)).toHaveLength(1);
      expect(before.graphSources).toBeUndefined();

      await assert([chunkId], 'run-2');
      const after = await ask();
      const hit = cited(after);
      expect(hit).toMatchObject({ kind: 'excerpt', filePath: orion, via: 'knowledge-graph' });
      expect(hit?.relations).toEqual([LINE]);
      expect(hit?.text).not.toContain('depends_on');
      expect(triplets(after)).toHaveLength(0);
      expect(after.excerpts.map((e) => e.filePath)).toContain(orion);
      expect(after.graphSources).toEqual({
        relations: 1,
        relationTokens: Math.ceil(LINE.length / 4),
        addedExcerpts: 1,
      });
    });
  });

  it('follows a fact one step beyond the result to its text', async () => {
    await withStore(async (store) => {
      const { orion, chunkId } = await seed(store);
      await assert([]);
      const edge = { source: 'Falcon', relation: 'maintains', target: 'Orion' };
      await memoryKgIngest.handler({
        originRef: 'run-2',
        edges: [{ ...edge, chunkIds: [chunkId] }],
      });
      const answer = await ask();
      // Only the first fact touches what the question names.
      expect(triplets(answer)).toHaveLength(1);
      expect(cited(answer)).toMatchObject({
        filePath: orion,
        via: 'knowledge-graph',
        relations: ['Falcon —maintains→ Orion'],
      });
    });
  });

  it('shows a chunk both stores hold once, with the fact on it', async () => {
    await withStore(async (store) => {
      // The project's copy has no vector, so the search ranks the global one
      // first while the citation names the same chunk in both.
      await useMode('keyword');
      await ingestText(store, 'checkout.md', CHECKOUT);
      await ingestText(store, 'orion.md', ORION);
      await useMode('semantic');
      await ingestText(store, 'orion.md', ORION, 'global');
      const query = 'maintainers team Falcon keeps Orion running checkout';
      const copy = async (input: Record<string, unknown>) =>
        (await ask({ query, ...input })).results.filter((r) => r.text?.includes('Falcon'));
      const [own] = await copy({ surfaces: ['chunks'] });
      const [shared] = await copy({ surfaces: ['chunks'], store: 'all' });
      expect(shared.id).not.toBe(own.id);
      await assert([own.id]);
      const copies = await copy({ store: 'all', surfaces: ['chunks', 'kg'] });
      expect(copies.map((c) => [c.id, c.relations])).toEqual([[shared.id, [LINE]]]);
    });
  });

  it('adds nothing under a score floor', async () => {
    await withStore(async (store) => {
      const { chunkId } = await seed(store);
      await assert([chunkId]);
      expect(cited(await ask({ minScore: 0.3 }))).toBeUndefined();
    });
  });

  it('does not show a version the document has replaced', async () => {
    await withStore(async (store) => {
      const { chunkId } = await seed(store);
      await assert([chunkId]);
      await ingestText(store, 'orion.md', '# Maintainers\n\nTeam Heron keeps Orion running.\n');
      for (const input of [{}, { includeSuperseded: true }]) {
        const answer = await ask(input);
        expect(answer.results.some((r) => r.via === 'knowledge-graph')).toBe(false);
        expect(JSON.stringify(answer.results)).not.toContain('Falcon');
        expect(triplets(answer)).toHaveLength(1);
      }
    });
  });

  it('does not show a removed document', async () => {
    await withStore(async (store) => {
      const { orion, chunkId } = await seed(store);
      await assert([chunkId]);
      await removeDocument(orion, 'shared', store.root);
      const answer = await ask();
      expect(JSON.stringify(answer.results)).not.toContain('Falcon');
      expect(triplets(answer)).toHaveLength(1);
    });
  });

  it('does not show a chunk that is gone from the store', async () => {
    await withStore(async (store) => {
      await seed(store);
      await assert([`doc:${'0'.repeat(64)}:0`]);
      const answer = await ask();
      expect(cited(answer)).toBeUndefined();
      expect(triplets(answer)).toHaveLength(1);
    });
  });

  it('never searches unverified notes, whatever they cite', async () => {
    await withStore(async (store) => {
      const { chunkId } = await seed(store);
      const stripId = (rows: Result[]) =>
        rows.map((r) => ({
          ...r,
          ...(r.text
            ? { text: r.text.replace(/knowledge-data id="[0-9a-f]{12}"/g, 'knowledge-data id="X"') }
            : {}),
        }));
      const before = await ask();
      await assert([chunkId], 'session-distill:abc12345');
      expect(stripId((await ask()).results)).toEqual(stripId(before.results));
    });
  });

  it('answers a global-only search without the project graph', async () => {
    await withStore(async (store) => {
      const { chunkId } = await seed(store);
      await assert([chunkId]);
      const answer = await ask({ store: 'global' });
      expect(answer.results).toEqual([]);
      expect(answer.graphSources).toBeUndefined();
    });
  });
});
