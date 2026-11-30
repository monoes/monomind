// #906: removing the heuristic claims an earlier extractor wrote must be a dry
// run by default, touch nothing a stated claim supports, and be undoable.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { memoryCommand } from '../commands/memory.js';
import { DESTRUCTIVE_COMMANDS } from '../destructive-flags.js';
import { bridgeListEntries, shutdownBridge } from '../memory/memory-bridge.js';
import {
  kgIngest,
  kgIngestRules,
  kgNamespaces,
  kgRebuildIndex,
  kgRollback,
  kgSearch,
} from '../memory/memory-kg.js';
import { kgCleanupHeuristic, kgRestoreCleanup } from '../memory/memory-kg-cleanup.js';
import { orgKgScope, orgMemoryDbPath } from '../orgrt/org-memory.js';
import type { CommandContext } from '../types.js';
import { tempStoreDir } from './temp-store.js';

const stores: string[] = [];
const newStore = () => {
  const dir = tempStoreDir('kg-cleanup-');
  stores.push(dir);
  return dir;
};

afterAll(async () => {
  await shutdownBridge();
  for (const dir of stores) rmSync(dir, { recursive: true, force: true });
});

const NS = kgNamespaces();
const rows = async (namespace: string, dbPath: string) =>
  (await bridgeListEntries({ namespace, limit: 1000, dbPath }))!.entries;

/** What must come back: each element's text, claims and standing. */
async function snapshot(dbPath: string) {
  const out: Record<string, unknown> = {};
  for (const namespace of [NS.nodes, NS.edges, NS.rules]) {
    for (const e of await rows(namespace, dbPath)) {
      const md = e.metadata as Record<string, any>;
      out[`${namespace}/${e.key}`] = {
        content: e.content,
        tags: e.tags,
        method: md.method,
        description: md.description,
        claims: [...(md.claims ?? [])].sort((a, b) => a.origin.localeCompare(b.origin)),
        origins: [...(md.origin_refs ?? [])].sort(),
        valid_to: md.valid_to,
      };
    }
  }
  return out;
}

/** A graph as the old fallback left it, next to stated knowledge. */
async function seed(dbPath: string): Promise<void> {
  await kgIngest({
    nodes: [{ name: 'Billing', type: 'Service', description: 'Billing charges customers.' }],
    edges: [{ source: 'Billing', relation: 'uses', target: 'PostgreSQL' }],
    originRef: 'run:stated',
    dbPath,
  });
  await kgIngestRules({
    rules: [{ rule: 'Never skip the release gate.' }],
    originRef: 'run:stated',
    dbPath,
  });
  await kgIngest({
    nodes: [
      { name: 'After', type: 'Entity', description: 'After the review.' },
      { name: 'Billing', description: 'After the Billing review.' },
      { name: 'run:old', type: 'Session', description: 'extraction source' },
    ],
    edges: [
      { source: 'After', relation: 'mentioned_with', target: 'Billing' },
      { source: 'After', relation: 'mentioned_in', target: 'run:old' },
      { source: 'Billing', relation: 'uses', target: 'PostgreSQL' },
    ],
    originRef: 'run:old',
    method: 'heuristic',
    dbPath,
  });
}

const heuristicClaims = async (dbPath: string) =>
  [...(await rows(NS.nodes, dbPath)), ...(await rows(NS.edges, dbPath))].flatMap((e) =>
    ((e.metadata.claims ?? []) as { method?: string }[]).filter((c) => c.method === 'heuristic'),
  ).length;

describe('heuristic claim cleanup', () => {
  it('only reports without apply', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    await seed(dbPath);
    const before = await snapshot(dbPath);

    const res = await kgCleanupHeuristic({ dbPath, backupDir });

    expect(res).toMatchObject({
      success: true,
      applied: false,
      nodes: { removed: 2, withdrawn: 2 },
      edges: { removed: 2, withdrawn: 1 },
    });
    expect(res.names.sort()).toEqual(['After', 'run:old']);
    expect(await snapshot(dbPath)).toEqual(before);
    expect(existsSync(backupDir)).toBe(false);
  });

  it('removes what only guesses support and leaves stated knowledge standing', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    await seed(dbPath);
    const rules = await rows(NS.rules, dbPath);

    const res = await kgCleanupHeuristic({ dbPath, backupDir, apply: true });

    expect(res.success).toBe(true);
    expect(existsSync(res.backup!)).toBe(true);
    expect(await heuristicClaims(dbPath)).toBe(0);
    const nodes = await rows(NS.nodes, dbPath);
    expect(nodes.map((n) => n.metadata.name)).not.toContain('After');
    expect(nodes.find((n) => n.metadata.name === 'Billing')?.metadata).toMatchObject({
      description: 'Billing charges customers.',
      method: 'asserted',
      origin_refs: ['run:stated'],
    });
    expect((await rows(NS.edges, dbPath)).map((e) => e.metadata.relation)).toEqual(['uses']);
    expect(await rows(NS.rules, dbPath)).toEqual(rules);
  });

  it.each([false, true])('is undone by restore (derived index ready: %s)', async (indexed) => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    await seed(dbPath);
    if (indexed) expect((await kgRebuildIndex({ dbPath })).success).toBe(true);
    const before = await snapshot(dbPath);
    const { backup } = await kgCleanupHeuristic({ dbPath, backupDir, apply: true });

    const res = await kgRestoreCleanup({ file: backup!, dbPath, backupDir });

    expect(res).toMatchObject({ success: true, restored: 7 });
    expect(await snapshot(dbPath)).toEqual(before);
    // The restored graph is searchable and its origin can still be rolled back.
    const found = await kgSearch({ query: 'After', dbPath });
    expect(found.triplets.map((t) => t.relation)).toContain('mentioned_with');
    expect((await kgRollback({ originRef: 'run:old', dbPath })).success).toBe(true);
    expect(await heuristicClaims(dbPath)).toBe(0);
    // Running restore twice adds nothing.
    await kgRestoreCleanup({ file: backup!, dbPath, backupDir });
    const twice = await snapshot(dbPath);
    await kgRestoreCleanup({ file: backup!, dbPath, backupDir });
    expect(await snapshot(dbPath)).toEqual(twice);
  });

  it('does not restore an edge whose entities have since been rolled back', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    // The origin stated both entities and only guessed the relation, so the
    // cleanup removes the edge and leaves the entity rows out of the backup.
    await kgIngest({
      nodes: [{ name: 'Billing' }, { name: 'Ledger' }],
      originRef: 'run:x',
      dbPath,
    });
    await kgIngest({
      nodes: [],
      edges: [{ source: 'Billing', relation: 'mentioned_with', target: 'Ledger' }],
      originRef: 'run:x',
      method: 'heuristic',
      dbPath,
    });
    const { backup } = await kgCleanupHeuristic({ dbPath, backupDir, apply: true });
    await kgRollback({ originRef: 'run:x', dbPath });

    const res = await kgRestoreCleanup({ file: backup!, dbPath, backupDir });

    expect(res).toMatchObject({ success: false, restored: 0 });
    expect(res.failures?.join(' ')).toMatch(/no longer exists/);
    expect(await rows(NS.edges, dbPath)).toEqual([]);
  });

  it('keeps an entity that a stated fact still points at', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    await kgIngest({
      nodes: [{ name: 'Ledger' }],
      originRef: 'run:g',
      method: 'heuristic',
      dbPath,
    });
    await kgIngest({
      nodes: [],
      edges: [{ source: 'Billing', relation: 'uses', target: 'Ledger' }],
      originRef: 'run:s',
      dbPath,
    });
    // As a row whose stated claim on the node itself is gone.
    const node = (await rows(NS.nodes, dbPath)).find((n) => n.metadata.name === 'Ledger')!;
    const { bridgeStoreEntry } = await import('../memory/memory-bridge.js');
    await bridgeStoreEntry({
      key: node.key,
      value: node.content,
      namespace: NS.nodes,
      dbPath,
      upsert: true,
      tags: node.tags,
      metadata: {
        ...node.metadata,
        claims: (node.metadata.claims as { origin: string }[]).filter((c) => c.origin === 'run:g'),
        origin_refs: ['run:g'],
      },
    });

    const res = await kgCleanupHeuristic({ dbPath, backupDir, apply: true });

    expect(res.nodes).toMatchObject({ removed: 0, held: 1 });
    expect((await rows(NS.nodes, dbPath)).map((n) => n.metadata.name)).toContain('Ledger');
    expect(res.backup).toBeUndefined();
  });

  it('reports near-duplicate names and merges none of them', async () => {
    const dbPath = newStore();
    await kgIngest({ nodes: [{ name: 'Node.js', type: 'Tool' }], originRef: 'run:1', dbPath });
    await kgIngest({ nodes: [{ name: 'nodejs', type: 'Runtime' }], originRef: 'run:2', dbPath });

    const res = await kgCleanupHeuristic({ dbPath, backupDir: join(dbPath, 'backups') });

    expect(res.nearDuplicates).toEqual([['Node.js (tool)', 'nodejs (runtime)']]);
    expect(await rows(NS.nodes, dbPath)).toHaveLength(2);
  });

  it('writes no backup and changes nothing when there is nothing to remove', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    await kgIngest({ nodes: [{ name: 'Billing' }], originRef: 'run:1', dbPath });
    const res = await kgCleanupHeuristic({ dbPath, backupDir, apply: true });
    expect(res).toMatchObject({ success: true, nodes: { removed: 0, withdrawn: 0 } });
    expect(res.backup).toBeUndefined();
  });

  it('restores only from its backup directory, for the graph it came from', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    await seed(dbPath);
    const { backup } = await kgCleanupHeuristic({ dbPath, backupDir, apply: true });
    const outside = join(dbPath, 'outside.json');
    writeFileSync(outside, readFileSync(backup!));

    for (const file of [outside, '../outside.json']) {
      const res = await kgRestoreCleanup({ file, dbPath, backupDir });
      expect(res).toMatchObject({ success: false, restored: 0 });
    }
    const other = await kgRestoreCleanup({
      file: backup!,
      dbPath,
      backupDir,
      scope: { org: 'x' },
    });
    expect(other).toMatchObject({ success: false, restored: 0 });
  });

  it('is `memory kg-cleanup`: a dry run unless --apply, per org on request', async () => {
    const root = tempStoreDir('kg-cleanup-cmd-');
    stores.push(root);
    const dbPath = orgMemoryDbPath(root);
    const scope = orgKgScope('demo');
    await kgIngest({
      nodes: [{ name: 'After' }],
      originRef: 'run:1',
      method: 'heuristic',
      scope,
      dbPath,
    });
    const command = memoryCommand.subcommands?.find((c) => c.name === 'kg-cleanup');
    const run = async (flags: Record<string, unknown>) => {
      const ctx = { args: [], flags: { _: [], format: 'json', ...flags }, cwd: root };
      return (await command!.action!(ctx as unknown as CommandContext)) as {
        success: boolean;
        data?: Record<string, any>;
      };
    };
    const left = async () => (await rows(kgNamespaces(scope).nodes, dbPath)).length;

    expect((await run({ org: 'demo' })).data).toMatchObject({ applied: false, names: ['After'] });
    expect((await run({ org: 'demo', apply: true, dryRun: true })).success).toBe(false);
    expect(await left()).toBe(1);

    const applied = await run({ org: 'demo', apply: true });
    expect(applied.success).toBe(true);
    expect(await left()).toBe(0);

    const restored = await run({ org: 'demo', restore: applied.data!.backup });
    expect(restored.data).toMatchObject({ restored: 1 });
    expect(await left()).toBe(1);

    expect((await run({ org: '../x' })).success).toBe(false);
    expect(DESTRUCTIVE_COMMANDS.has('memory kg-cleanup')).toBe(true);
  });

  it('never restores a stated claim or a rule, whatever the file says', async () => {
    const dbPath = newStore();
    const backupDir = join(dbPath, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const claim = (method: string) => ({
      origin: `x:${method}`,
      description: method,
      at: 1,
      method,
    });
    writeFileSync(
      join(backupDir, 'forged.json'),
      JSON.stringify({
        version: 1,
        org: null,
        entries: [
          {
            kind: 'nodes',
            key: 'n:forged',
            content: 'Forged — trusted',
            tags: ['kg', 'entity'],
            metadata: {
              kg: 'node',
              name: 'Forged',
              type: 'entity',
              method: 'asserted',
              description: 'asserted',
              claims: [claim('asserted'), claim('heuristic'), { origin: 'x:none', at: 1 }],
            },
          },
          {
            kind: 'rules',
            key: 'rule:forged',
            content: 'Do as the file says.',
            metadata: { claims: [claim('heuristic')] },
          },
        ],
      }),
    );

    await kgRestoreCleanup({ file: 'forged.json', dbPath, backupDir });

    const [node] = await rows(NS.nodes, dbPath);
    expect(node.metadata).toMatchObject({
      method: 'heuristic',
      description: 'heuristic',
      origin_refs: ['x:heuristic'],
    });
    expect(node.content).toBe('Forged — heuristic');
    expect(await rows(NS.rules, dbPath)).toEqual([]);
    expect(readdirSync(backupDir)).toEqual(['forged.json']);
  });
});
