/**
 * #897: entries stored without a vector get one — from `memory backfill`, for the
 * project, global, profile and org stores, or from a re-ingest of an unchanged
 * document — and doctor and `memory stats` show the coverage.
 *
 * Real bridge and stores in a temp project; the runtime is a fake that either
 * fails to load the model or embeds deterministically.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ modelLoads: false, poison: false }));

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => ({
    pipeline: async () => {
      if (!runtime.modelLoads) throw new Error('mocked: no embedding model');
      return async (text: string) => {
        if (runtime.poison && text.includes('poison')) throw new Error('mocked: bad input');
        return { data: new Float32Array([1, 0, 0, 0]) };
      };
    },
  }),
}));

import { checkEmbeddingCoverage } from '../commands/doctor-embedding-checks.js';
import { memoryCommand } from '../commands/memory.js';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import {
  bridgeSearchEntries,
  bridgeStoreEntry,
  GLOBAL_BRAIN,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';
import { BRIDGE_EMBEDDING_MODEL, FAST_EMBEDDING_MODEL } from '../memory/memory-bridge-core.js';
import { orgMemoryDbPath } from '../orgrt/org-memory.js';
import type { CommandContext, CommandResult } from '../types.js';

const ORIGINAL_CWD = process.cwd();
const ENV = ['MONOMIND_GLOBAL_BRAIN_DIR', 'MONOMIND_NO_LOCAL_EMBEDDINGS', 'MONOMIND_CWD'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';
let doc = '';

beforeAll(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'mm-backfill-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  delete process.env.MONOMIND_CWD;
  process.chdir(root);
  doc = join(root, 'runbook.md');
  writeFileSync(doc, '# Runbook\n\nThe rollback procedure is owned by the platform team.\n');
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

async function memory(name: string, flags: Record<string, unknown> = {}): Promise<CommandResult> {
  const command = memoryCommand.subcommands?.find((c) => c.name === name);
  if (!command?.action) throw new Error(`memory ${name} is not registered`);
  const ctx = { args: [], flags: { _: [], ...flags }, cwd: root, interactive: false };
  const result = await command.action(ctx as unknown as CommandContext);
  if (!result) throw new Error(`memory ${name} returned nothing`);
  return result;
}

/** Restart the bridge so the next call loads (or fails to load) the model. */
async function model(loads: boolean) {
  await shutdownBridge();
  runtime.modelLoads = loads;
}

type Vector = { namespace: string; key: string; model: string | null; dimensions: number | null };
async function vectors(dbPath?: string): Promise<Vector[]> {
  const backend = await getBackend(dbPath);
  const has = (backend as any).driver
    .all('PRAGMA table_info(memory_embeddings)')
    .some((c: { name: string }) => c.name === 'model');
  if (!has) return [];
  return (backend as any).driver.all(
    `SELECT e.namespace, e.key, emb.model, emb.dimensions FROM memory_entries e
      JOIN memory_embeddings emb ON emb.entry_id = e.id ORDER BY e.namespace, e.key`,
  );
}

const stores = () => [undefined, GLOBAL_BRAIN, profileDir(), orgMemoryDbPath(root)];
const profileDir = () => join(root, 'global-brain', 'profiles', 'work');
const backfilled = (r: CommandResult) =>
  (r.data as { stores: Array<{ store: string; embedded: number; failed: number }> }).stores;

describe('vectors for entries stored without one', () => {
  it('seeds every kind of store while no model loads', async () => {
    await model(false);
    expect((await ingestDocument(doc, 'shared', root)).unembeddedChunks).toBe(1);
    expect((await ingestDocument(doc, 'global', root)).unembeddedChunks).toBe(1);
    expect((await ingestDocument(doc, 'profile:work', root)).unembeddedChunks).toBe(1);
    const store = (namespace: string, key: string, extra: Record<string, unknown> = {}) =>
      bridgeStoreEntry({ key, value: `${key} says something`, namespace, ...extra });
    await store('patterns', 'p1');
    await store('kg:edges', 'e1', { generateEmbeddingFlag: false });
    await store('sessions', 's1', { generateEmbeddingFlag: false });
    // A superseded chunk is never searched, so never embedded.
    await store('knowledge:shared', `doc:${'0'.repeat(64)}:0`);
    await store('org:alpha', 'run-1', { dbPath: orgMemoryDbPath(root) });

    const check = await checkEmbeddingCoverage();
    expect(check.status).toBe('warn');
    expect(check.message).toContain('project 0% (0/2)');
    expect(check.message).toContain('org 0% (0/1)');
    expect(check.fix).toContain('monomind memory backfill');
  });

  it('refuses to backfill without a model', async () => {
    await model(false);
    const result = await memory('backfill');
    expect(result.success).toBe(false);
    expect(await vectors()).toEqual([]);
  });

  it('says how many chunks of an unchanged document still lack a vector (#894)', async () => {
    await model(false);
    const again = await ingestDocument(doc, 'shared', root);
    expect(again).toMatchObject({ skipped: true, unchanged: true, unembeddedChunks: 1 });
    expect(again.reembeddedChunks).toBeUndefined();
  });

  it('embeds an unchanged document once a model is available', async () => {
    await model(true);
    const again = await ingestDocument(doc, 'shared', root);
    expect(again).toMatchObject({ unchanged: true, reembeddedChunks: 1 });
    expect((await vectors()).map((v) => v.namespace)).toEqual(['knowledge:shared']);
    const third = await ingestDocument(doc, 'shared', root);
    expect(third.unchanged).toBe(true);
    expect(third.reembeddedChunks).toBeUndefined();
  });

  it('reports without writing on a dry run', async () => {
    await model(true);
    const result = await memory('backfill', { 'dry-run': true });
    expect(result.success).toBe(true);
    expect(await vectors(orgMemoryDbPath(root))).toEqual([]);
  });

  it('resumes after failures and finishes on a later run', async () => {
    await model(true);
    await bridgeStoreEntry({
      key: 'p2',
      value: 'poison entry',
      namespace: 'patterns',
      generateEmbeddingFlag: false,
    });
    runtime.poison = true;
    const first = await memory('backfill');
    runtime.poison = false;
    expect(first.success).toBe(false);
    expect(backfilled(first).find((s) => s.store === 'project')).toMatchObject({
      embedded: 1,
      failed: 1,
    });

    const second = await memory('backfill');
    expect(second.success).toBe(true);
    expect(backfilled(second).find((s) => s.store === 'project')?.embedded).toBe(1);
  });

  it('embeds entries again whose vectors came from another model', async () => {
    await model(true);
    const backend = await getBackend();
    const query = { query: 'zebra crossing', namespace: 'patterns', threshold: 0.3 };
    const driver = (backend as unknown as { driver: { run(sql: string, p: unknown[]): void } })
      .driver;
    const where = "entry_id IN (SELECT id FROM memory_entries WHERE namespace = 'patterns')";
    // What the 384d default of 2.33.2 to 2.34.0 left behind.
    driver.run(
      `UPDATE memory_embeddings SET model = ?, embedding = zeroblob(1536), dimensions = 384 WHERE ${where}`,
      [FAST_EMBEDDING_MODEL],
    );
    expect(await bridgeSearchEntries(query)).toMatchObject({
      searchMethod: 'keyword-fallback',
      fallbackReason: 'other-model-vectors',
    });
    expect((await checkEmbeddingCoverage()).status).toBe('warn');

    await model(true);
    const again = await memory('backfill');
    expect(backfilled(again).find((s) => s.store === 'project')?.embedded).toBe(2);
    expect(await bridgeSearchEntries(query)).toMatchObject({ searchMethod: 'semantic' });
  });

  it('leaves every entry of the embedding namespaces with a described vector', async () => {
    await model(true);
    const all = (await Promise.all(stores().map((s) => vectors(s)))).flat();
    expect(all.map((v) => v.namespace).sort()).toEqual([
      'knowledge:global',
      'knowledge:profile:work',
      'knowledge:shared',
      'org:alpha',
      'patterns',
      'patterns',
    ]);
    expect(all.every((v) => v.model === BRIDGE_EMBEDDING_MODEL && v.dimensions === 4)).toBe(true);
    expect(all.some((v) => v.key.startsWith(`doc:${'0'.repeat(64)}`))).toBe(false);

    const again = await memory('backfill');
    expect(backfilled(again).every((s) => s.embedded === 0 && s.failed === 0)).toBe(true);
    expect(backfilled(again).map((s) => s.store)).toEqual([
      'project',
      'global',
      'profile:work',
      'org',
    ]);
  });

  it('shows full coverage in doctor and memory stats', async () => {
    await model(true);
    const check = await checkEmbeddingCoverage();
    expect(check.status).toBe('pass');
    expect(check.message).toContain('project 100% (3/3)');

    await model(true);
    const stats = await memory('stats', { format: 'json' });
    const data = stats.data as {
      entries: { vectors: number };
      embeddingCoverage: Array<{ store: string; total: number; embedded: number }>;
    };
    expect(data.entries.vectors).toBe(3);
    expect(data.embeddingCoverage.every((c) => c.total === c.embedded)).toBe(true);
  });
});
