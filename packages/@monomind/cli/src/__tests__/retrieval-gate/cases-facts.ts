/**
 * Changed facts (#905 for the knowledge graph), multi-hop questions, and a
 * corpus in which only some documents have vectors.
 */

import { expect } from 'vitest';
import { searchKnowledge } from '../../knowledge/document-pipeline.js';
import { kgIngest, kgSearch } from '../../memory/memory-kg.js';
import type { GateCase } from './gate.js';
import { ingestText, type Mode, useMode } from './store.js';

async function assertEdge(
  source: string,
  relation: string,
  target: string,
  originRef: string,
  description: string,
): Promise<void> {
  const res = await kgIngest({
    nodes: [],
    edges: [{ source, relation, target, description }],
    originRef,
    method: 'asserted',
  });
  expect(res.success).toBe(true);
}

async function triplets(query: string) {
  const res = await kgSearch({ query });
  expect(res.success).toBe(true);
  return res.triplets;
}

/**
 * How the fixture says "this replaced that": a newer asserted value of a
 * relation a database has one of. #905 may require the relation to be declared
 * single-valued, or the new claim to name what it supersedes: change this
 * function to say so when it lands.
 */
async function changeDatabase(): Promise<void> {
  await assertEdge('Billing', 'primary_database', 'MySQL', 'gate:old', 'Billing uses MySQL');
  await assertEdge(
    'Billing',
    'primary_database',
    'PostgreSQL',
    'gate:new',
    'Billing migrated to PostgreSQL',
  );
}

const supersededFact: GateCase = {
  id: 'facts/graph-old-value-hidden',
  wants: 'after a fact changes, the old value no longer surfaces from the knowledge graph',
  knownFailure: 905,
  async run() {
    await useMode('semantic');
    await changeDatabase();
    const found = await triplets('which database does Billing use');
    expect(found.map((t) => t.target)).toContain('PostgreSQL');
    return {
      holds: !found.some((t) => t.target === 'MySQL'),
      observed: found.map((t) => `${t.relation} ${t.target}@${t.score.toFixed(2)}`).join(', '),
    };
  },
};

const reworded: GateCase = {
  id: 'facts/graph-rewording-keeps-score',
  wants: 'a second origin rewording a fact leaves its score unchanged',
  knownFailure: 905,
  async run() {
    await useMode('semantic');
    await assertEdge('Checkout', 'depends_on', 'Ledger', 'gate:a', 'Checkout depends on Ledger');
    const [before] = await triplets('Checkout Ledger');
    await assertEdge('Checkout', 'depends_on', 'Ledger', 'gate:b', 'Checkout relies on Ledger');
    const [after] = await triplets('Checkout Ledger');
    expect(before && after).toBeDefined();
    return {
      holds: Math.abs(after.score - before.score) < 1e-9 && !after.conflict,
      observed: `score ${before.score.toFixed(3)} -> ${after.score.toFixed(3)}, conflict=${after.conflict === true}`,
    };
  },
};

const multiValued: GateCase = {
  id: 'facts/graph-multi-valued-kept',
  wants: 'a relation with several true values keeps all of them',
  async run() {
    await useMode('semantic');
    await assertEdge('Billing', 'depends_on', 'Redis', 'gate:a', 'Billing caches in Redis');
    await assertEdge('Billing', 'depends_on', 'Kafka', 'gate:b', 'Billing publishes to Kafka');
    const targets = (await triplets('what does Billing depend on')).map((t) => t.target);
    return {
      holds: targets.includes('Redis') && targets.includes('Kafka'),
      observed: targets.join(', '),
    };
  },
};

function changedDocument(mode: Mode): GateCase {
  return {
    id: `facts/document-old-value-hidden-${mode}`,
    wants: `after a document changes, the old value no longer surfaces (${mode} mode)`,
    async run(store) {
      await useMode(mode);
      const text = (db: string) =>
        `# Billing\n\nThe primary database of the billing service is ${db}.\n`;
      await ingestText(store, 'billing.md', text('MySQL'));
      await ingestText(store, 'billing.md', text('PostgreSQL'));
      const joined = (
        await searchKnowledge('primary database of the billing service', { rootDir: store.root })
      )
        .map((h) => h.text)
        .join(' ');
      return {
        holds: joined.includes('PostgreSQL') && !joined.includes('MySQL'),
        observed: joined || 'nothing',
      };
    },
  };
}

const DISTRACTORS: Record<string, string> = {
  'search.md': '# Search service\n\nThe search service indexes the product catalogue every hour.',
  'mail.md': '# Mail service\n\nThe mail service sends receipts through a queue.',
  'auth.md': '# Auth service\n\nThe auth service issues refresh tokens that rotate weekly.',
  'images.md': '# Image service\n\nThe image service resizes uploads and stores them in a bucket.',
  'billing.md': '# Billing service\n\nThe billing service creates invoices every month.',
};

function multiHop(mode: Mode): GateCase {
  return {
    id: `multihop/two-documents-${mode}`,
    wants: `a two-hop question retrieves both documents it needs in the top 5 (${mode} mode)`,
    async run(store) {
      await useMode(mode);
      await ingestText(
        store,
        'checkout.md',
        '# Checkout service\n\nThe checkout service writes its orders to the Ledger database.',
      );
      await ingestText(
        store,
        'ledger.md',
        '# Ledger database\n\nThe Ledger database is hosted in the eu-west-3 region.',
      );
      for (const [name, text] of Object.entries(DISTRACTORS)) await ingestText(store, name, text);
      const hits = await searchKnowledge(
        'in which region is the database that stores checkout orders hosted',
        { rootDir: store.root, limit: 5 },
      );
      const names = hits.map((h) => h.filePath.split('/').pop() ?? '');
      return {
        holds: names.includes('checkout.md') && names.includes('ledger.md'),
        observed: names.join(', ') || 'nothing',
      };
    },
  };
}

const mixedCorpus: GateCase = {
  id: 'mixed/embedded-and-unembedded',
  wants: 'in a half-embedded corpus, documents with and without vectors are both found first',
  async run(store) {
    await useMode('keyword');
    await ingestText(store, 'mail.md', DISTRACTORS['mail.md']);
    await ingestText(store, 'images.md', DISTRACTORS['images.md']);
    await useMode('semantic');
    await ingestText(store, 'auth.md', DISTRACTORS['auth.md']);
    await ingestText(store, 'search.md', DISTRACTORS['search.md']);
    const top = async (query: string) =>
      (await searchKnowledge(query, { rootDir: store.root }))[0]?.filePath.split('/').pop();
    const unembedded = await top('mail service receipts queue');
    const embedded = await top('refresh tokens issued by the auth service');
    return {
      holds: unembedded === 'mail.md' && embedded === 'auth.md',
      observed: `unembedded query -> ${unembedded}; embedded query -> ${embedded}`,
    };
  },
};

export const FACT_CASES: GateCase[] = [
  supersededFact,
  reworded,
  multiValued,
  changedDocument('semantic'),
  changedDocument('keyword'),
  multiHop('semantic'),
  multiHop('keyword'),
  mixedCorpus,
];
