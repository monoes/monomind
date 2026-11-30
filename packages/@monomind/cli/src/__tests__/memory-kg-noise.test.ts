// #906: a run summary used to turn every capitalised word into an entity
// ("After", "All", "Never"), hang them all off a session hub, name rule nodes
// by the whole rule text and keep every spelling of a relation apart.

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';

import { bridgeListEntries, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import {
  heuristicExtract,
  kgGlossary,
  kgIngest,
  kgIngestRules,
  kgKnownNames,
  kgNamespaces,
  kgSearch,
} from '../memory/memory-kg.js';
import { legacyRuleKey, ruleKey } from '../memory/memory-kg-model.js';
import type { OrgDaemon } from '../orgrt/daemon.js';
import {
  learnOrgKnowledge,
  orgKgScope,
  orgMemoryDbPath,
  recallOrgMemory,
  storeRunMemory,
} from '../orgrt/org-memory.js';
import type { RunSummary } from '../orgrt/reporting.js';
import type { OrgDef } from '../orgrt/types.js';
import { tempStoreDir } from './temp-store.js';

const stores: string[] = [];
const newStore = () => {
  const dir = tempStoreDir('kg-noise-');
  stores.push(dir);
  return dir;
};

afterAll(async () => {
  await shutdownBridge();
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
});

const rows = async (namespace: string, dbPath: string) =>
  (await bridgeListEntries({ namespace, limit: 1000, dbPath }))!.entries;

const names = (text: string, known?: Parameters<typeof heuristicExtract>[1]) =>
  heuristicExtract(text, known)
    .nodes.map((n) => n.name)
    .sort();

const SUMMARY = [
  'After the review All checks passed. Every test in `billing/ledger.test.ts` is green.',
  'Never skip the Billing gate. However Some customers saw errors. Next We verify PostgreSQL.',
  'The coder fixed `retryCharge()` in src/billing/charge.ts and set MAX_RETRIES in billing_config.yaml.',
].join(' ');

describe('heuristic extraction keeps identifiers and known names only', () => {
  it('yields no dictionary-word entities from a run summary', () => {
    // "PostgreSQL" is neither shaped like an identifier nor known here.
    expect(names(SUMMARY)).toEqual([
      'MAX_RETRIES',
      'billing/ledger.test.ts',
      'billing_config.yaml',
      'retryCharge',
      'src/billing/charge.ts',
    ]);
  });

  it('leaves out plain words, commands, prose punctuation, URLs and versions', () => {
    const text =
      'Run `all` and `After` then `pnpm run build`, e.g. the read/write and/or paths. ' +
      'See https://example.com/a/b.html for 2.29.6 and v2.29.6. Done.';
    expect(names(text)).toEqual([]);
  });

  it('keeps backticked identifiers of other shapes', () => {
    expect(names('Use `org.run`, `@monoes/memory`, `src/memory` and `OrgDaemon`.')).toEqual([
      '@monoes/memory',
      'OrgDaemon',
      'org.run',
      'src/memory',
    ]);
  });

  it('names no credential or address, and repeats none in a description', () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    const { nodes, edges } = heuristicExtract(
      `Pushed with ${token} and \`${token}\` for jane_doe@example.com via \`retryCharge()\`.`,
    );
    expect(nodes.map((n) => n.name)).toEqual(['retryCharge']);
    expect(JSON.stringify({ nodes, edges })).not.toContain(token);
  });

  it('matches known names as whole words, case-sensitively, without describing them', () => {
    const known = [{ name: 'Billing' }, { name: 'Ledger' }, { name: 'Done' }];
    const { nodes, edges } = heuristicExtract(
      'Billing calls the Ledger. billing is done. See Billing-old and Ledgers.',
      { known: [...known.slice(0, 2), { name: 'Done', ambiguous: true }] },
    );
    expect(nodes).toEqual([
      { name: 'Billing', type: 'entity', description: '' },
      { name: 'Ledger', type: 'entity', description: '' },
    ]);
    expect(edges).toEqual([
      expect.objectContaining({ source: 'Billing', target: 'Ledger', relation: 'mentioned_with' }),
    ]);
  });

  it('refers a spelling variant of a known name to that entity, and skips an ambiguous one', () => {
    expect(names('`retry_charge` failed.', { known: [{ name: 'retryCharge' }] })).toEqual([
      'retryCharge',
    ]);
    expect(
      names('`charge.ts` failed.', { known: [{ name: 'charge.ts', ambiguous: true }] }),
    ).toEqual([]);
  });

  it('makes no session hub and no mentioned_in edge', () => {
    const { nodes, edges } = heuristicExtract(SUMMARY);
    expect(nodes.filter((n) => n.type === 'Session')).toEqual([]);
    expect(edges.filter((e) => e.relation === 'mentioned_in')).toEqual([]);
  });
});

const DEF = {
  goal: 'Keep the Billing service healthy. Every release must pass.',
  run_config: {},
} as unknown as OrgDef;

const daemonAt = (root: string) =>
  ({ root, orgLearnedRuns: new Set(), recallUsage: new Map() }) as unknown as OrgDaemon;

const summary = (text: string) =>
  ({
    endedAt: 1000,
    outcome: { status: 'achieved', summary: text },
    assets: ['src/billing/charge.ts'],
    crashes: [],
    messages: 1,
  }) as unknown as RunSummary;

describe('the end-of-run fallback', () => {
  it('adds no dictionary words and does not reword or retype what was stated', async () => {
    const root = newStore();
    const daemon = daemonAt(root);
    const dbPath = orgMemoryDbPath(root);
    const ns = kgNamespaces(orgKgScope('demo'));
    await learnOrgKnowledge(daemon, 'demo', 'r0', {
      nodes: [{ name: 'Billing', type: 'Service' }, { name: 'PostgreSQL' }],
    });
    const before = await rows(ns.nodes, dbPath);

    await storeRunMemory(daemon, 'demo', DEF, 'r1', summary(SUMMARY));

    const after = await rows(ns.nodes, dbPath);
    expect(after.map((n) => n.metadata.name).sort()).toEqual([
      'Billing',
      'MAX_RETRIES',
      'PostgreSQL',
      'billing/ledger.test.ts',
      'billing_config.yaml',
      'retryCharge',
      'src/billing/charge.ts',
    ]);
    for (const old of before) {
      const now = after.find((n) => n.key === old.key)!;
      expect(now.content).toBe(old.content);
      expect(now.metadata).toMatchObject({
        type: old.metadata.type,
        description: '',
        method: 'asserted',
      });
    }
    expect((await rows(ns.edges, dbPath)).map((e) => e.metadata.relation)).not.toContain(
      'mentioned_in',
    );
  });

  it('does not learn names from earlier guesses', async () => {
    const dbPath = newStore();
    await kgIngest({ nodes: [{ name: 'After' }], originRef: 'run:1', method: 'heuristic', dbPath });
    await kgIngest({ nodes: [{ name: 'Billing' }], originRef: 'run:2', dbPath });
    await kgIngest({ nodes: [{ name: 'Alex', type: 'Person' }], originRef: 'run:3', dbPath });
    await kgIngest({ nodes: [{ name: 'Alex', type: 'Service' }], originRef: 'run:4', dbPath });

    const known = await kgKnownNames({ dbPath });
    expect(known.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'Alex', ambiguous: true },
      { name: 'Billing' },
    ]);
    // Nor does a coordinator get them offered as names to reuse.
    expect(await kgGlossary({ dbPath })).not.toContain('After');
  });
});

const RULE = 'Always run the database migrations inside the maintenance window before a release.';

describe('rule nodes', () => {
  it('have a short id as name, keep the whole text, and are reinforced in place', async () => {
    const dbPath = newStore();
    const ns = kgNamespaces();
    await kgIngestRules({ rules: [{ rule: RULE }], originRef: 'run:A', dbPath });
    const again = await kgIngestRules({ rules: [{ rule: RULE }], originRef: 'run:B', dbPath });
    expect(again.verdicts[0].verdict).toBe('already_known');

    const nodes = await rows(ns.nodes, dbPath);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].metadata.name).toMatch(/^rule-[0-9a-f]{12}$/);
    expect(nodes[0].metadata.description).toBe(RULE);
    expect(nodes[0].metadata.origin_refs).toEqual(['run:A', 'run:B']);
    expect((await rows(ns.rules, dbPath)).map((r) => r.content)).toEqual([RULE]);
  });

  it('reinforce the full-text node an earlier release wrote', async () => {
    const dbPath = newStore();
    const ns = kgNamespaces();
    await bridgeStoreEntry({
      key: legacyRuleKey(RULE),
      value: RULE,
      namespace: ns.rules,
      dbPath,
      metadata: { origin_refs: ['run:old'], rule: RULE },
    });
    await kgIngest({
      nodes: [{ name: RULE, type: 'Rule', description: RULE, nodeSet: 'rules' }],
      originRef: 'run:old',
      dbPath,
    });

    await kgIngestRules({ rules: [{ rule: RULE }], originRef: 'run:new', dbPath });

    const nodes = await rows(ns.nodes, dbPath);
    expect(nodes.map((n) => n.metadata.origin_refs)).toEqual([['run:old', 'run:new']]);
    expect((await rows(ns.rules, dbPath)).map((r) => r.key)).not.toContain(ruleKey(RULE));
  });

  it('seed a graph search only when the rules node set is asked for', async () => {
    const dbPath = newStore();
    // More rules than one seed page, so filtering them must not starve entities.
    const rules = Array.from({ length: 20 }, (_, i) => ({
      rule: `Database migrations rule number ${i}: run the database migrations carefully.`,
    }));
    await kgIngestRules({ rules, originRef: 'run:A', dbPath });
    await kgIngest({
      nodes: [{ name: 'Migrator', description: 'The Migrator runs database migrations.' }],
      originRef: 'run:B',
      dbPath,
    });

    const plain = await kgSearch({ query: 'database migrations', dbPath });
    expect(plain.seeds.map((s) => s.name)).toEqual(['Migrator']);

    const only = await kgSearch({ query: 'database migrations', dbPath, nodeSet: 'rules' });
    expect(only.seeds.length).toBeGreaterThan(0);
    expect(only.seeds.every((s) => s.type === 'rule')).toBe(true);
  });

  it('still reach an org through org_recall, from the rules namespace', async () => {
    const root = newStore();
    const daemon = daemonAt(root);
    await learnOrgKnowledge(daemon, 'demo', 'r0', { rules: [{ rule: RULE }] });

    const res = await recallOrgMemory(daemon, 'demo', DEF, 'database migrations release');

    expect(res.text).toContain('Org rules:');
    expect(res.text).toContain(RULE);
    expect(res.hits).toBeGreaterThan(0);
    expect(daemon.recallUsage.get('demo')?.size).toBeGreaterThan(0);
  });
});
