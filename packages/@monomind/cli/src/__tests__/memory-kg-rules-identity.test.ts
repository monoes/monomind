// A rule is the same rule only when its normalised text is identical. The graph
// used to treat any rule within 0.78 cosine similarity as `already_known`: "Use
// npm, not pnpm" was rejected after "Use pnpm, not npm", "Never run …"
// reinforced "Always run …", and the rejected run was recorded as support for
// the rule it contradicted.
//
// The embedder returns one vector for every text (cosine 1.0), the worst case
// for a similarity gate, so no model is needed.

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../memory/local-embedder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory/local-embedder.js')>()),
  loadLocalEmbedder: async () => async () => new Float32Array(768).fill(1 / Math.sqrt(768)),
}));

import {
  bridgeGetEntry,
  bridgeListEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { kgIngestRules, RULES_NS } from '../memory/memory-kg.js';
import { KG_NODES_NS, legacyRuleKey, ruleKey } from '../memory/memory-kg-model.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

const stores: string[] = [];
const newStore = () => {
  const dir = tempStoreDir('kg-rules-identity-');
  stores.push(dir);
  return dir;
};

afterAll(async () => {
  await shutdownBridge();
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
  if (PRIOR_NO_EMBEDDINGS !== undefined)
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

const ingest = (dbPath: string, rule: string, originRef: string) =>
  kgIngestRules({ rules: [{ rule }], originRef, dbPath });

const ruleEntry = async (dbPath: string, rule: string) =>
  (await bridgeGetEntry({ key: ruleKey(rule), namespace: RULES_NS, dbPath }))?.entry;

describe.each([
  [
    // #897: a paraphrase above the 0.78 cosine threshold is not `already_known`.
    // Only identical normalised text is. The paraphrase is kept as its own rule
    // and the near match is listed, which doc/concepts/memory.md documents.
    'a paraphrase above the similarity threshold',
    'Run the smoke suite before every release goes out',
    'Prior to shipping, always execute our quick checks',
  ],
  ['an opposite rule', 'Use pnpm, not npm', 'Use npm, not pnpm'],
  [
    'a negated rule',
    'Always run database migrations in a maintenance window',
    'Never run database migrations in a maintenance window',
  ],
  [
    // These two share an entity merge key, which ignores punctuation.
    'a rule differing only in punctuation',
    'Assert that status != ready before retrying',
    'Assert that status == ready before retrying',
  ],
])('%s', (_name, first, second) => {
  it('is stored as its own rule and node, and reports the near match', async () => {
    const dbPath = newStore();
    await ingest(dbPath, first, 'run:A');
    const res = await ingest(dbPath, second, 'run:B');

    expect(res.verdicts[0].verdict).toBe('accepted');
    expect(res.verdicts[0].nearMatches).toEqual([
      expect.objectContaining({ key: ruleKey(first), rule: first }),
    ]);
    expect((await ruleEntry(dbPath, first))?.metadata.origin_refs).toEqual(['run:A']);
    expect((await ruleEntry(dbPath, second))?.metadata.origin_refs).toEqual(['run:B']);

    const nodes = (await bridgeListEntries({ namespace: KG_NODES_NS, dbPath }))!.entries;
    // Nodes are named by a short id and describe themselves with the rule text.
    const support = Object.fromEntries(
      nodes.map((n) => [n.metadata.description, n.metadata.origin_refs]),
    );
    expect(support).toEqual({ [first]: ['run:A'], [second]: ['run:B'] });
  });
});

describe('identical normalised text', () => {
  it('is already_known and adds the new origin as support', async () => {
    const dbPath = newStore();
    await ingest(dbPath, 'Use pnpm, not npm', 'run:A');
    const res = await ingest(dbPath, '  use pnpm,   not NPM ', 'run:B');

    expect(res.verdicts[0]).toMatchObject({
      verdict: 'already_known',
      similarTo: ruleKey('Use pnpm, not npm'),
    });
    const entry = await ruleEntry(dbPath, 'Use pnpm, not npm');
    expect(entry?.metadata.origin_refs).toEqual(['run:A', 'run:B']);
    expect((await bridgeListEntries({ namespace: RULES_NS, dbPath }))!.entries).toHaveLength(1);
  });

  it('does not adopt a legacy row whose text only shares the truncated key', async () => {
    const dbPath = newStore();
    const prefix = 'When deploying the billing service to the production cluster '.repeat(3);
    const old = `${prefix}always drain the queue first`;
    const incoming = `${prefix}never drain the queue first`;
    expect(legacyRuleKey(old)).toBe(legacyRuleKey(incoming));
    await bridgeStoreEntry({
      key: legacyRuleKey(old),
      value: old,
      namespace: RULES_NS,
      dbPath,
      upsert: true,
      metadata: { rule: old, origin_refs: ['run:old'] },
    });

    const res = await ingest(dbPath, incoming, 'run:new');

    expect(res.verdicts[0].verdict).toBe('accepted');
    const kept = await bridgeGetEntry({ key: legacyRuleKey(old), namespace: RULES_NS, dbPath });
    expect(kept?.entry?.content).toBe(old);
    expect(kept?.entry?.metadata.origin_refs).toEqual(['run:old']);
    expect((await ruleEntry(dbPath, incoming))?.content).toBe(incoming);
  });
});
