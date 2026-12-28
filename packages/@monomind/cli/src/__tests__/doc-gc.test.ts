/**
 * #896: `doc gc` purges superseded document chunks, orphan full-text rows and an
 * unused ANN cache from a seeded store, and never removes current content.
 *
 * Real bridge and store in a temp project, no embedding model.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDefaultEntry } from '@monoes/memory';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { docCommand } from '../commands/doc.js';
import { ingestDocument } from '../knowledge/document-pipeline.js';
import { bridgeGetDbPath, shutdownBridge } from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';
import { output } from '../output.js';
import type { CommandContext, CommandResult } from '../types.js';

const ORIGINAL_CWD = process.cwd();
const ENV = [
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
  'MONOMIND_DOC_KEEP_VERSIONS',
  'MONOMIND_CWD',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-docgc-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  delete process.env.MONOMIND_DOC_KEEP_VERSIONS;
  delete process.env.MONOMIND_CWD;
  process.chdir(root);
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

async function gc(flags: Record<string, unknown> = {}): Promise<CommandResult> {
  const command = docCommand.subcommands?.find((c) => c.name === 'gc');
  if (!command?.action) throw new Error('doc gc is not registered');
  const ctx = { args: [], flags: { _: [], ...flags }, cwd: root, interactive: false };
  const result = await command.action(ctx as unknown as CommandContext);
  if (!result) throw new Error('doc gc returned nothing');
  return result;
}

async function contents(): Promise<string> {
  const backend = await getBackend();
  const entries = await backend.query({
    type: 'exact',
    namespace: 'knowledge:shared',
    limit: 10_000,
  });
  return entries.map((e: { content: string }) => e.content).join('\n');
}

async function seed(hash: string, text: string, ageMs: number, src?: string) {
  const backend = await getBackend();
  const entry = createDefaultEntry({
    key: `doc:${hash.padEnd(64, '0')}:0`,
    content: text,
    namespace: 'knowledge:shared',
    tags: ['document', ...(src ? [`src:${src}`] : [])],
  });
  entry.updatedAt = Date.now() - ageMs;
  await backend.store(entry);
  return entry;
}

const DAY = 86_400_000;
const body = (marker: string) => `# Guide\n\n${`${marker} calibration notes. `.repeat(60)}\n`;

describe('doc gc', () => {
  it('refuses to judge document rows when there is no metadata log', async () => {
    await seed('cafe', 'unjudged row', DAY);
    await gc({ apply: true });
    expect(await contents()).toContain('unjudged row');
    const backend = await getBackend();
    const row = await backend.getByKey('knowledge:shared', `doc:${'cafe'.padEnd(64, '0')}:0`);
    await backend.delete(row.id);
  });

  it('shrinks a seeded store and keeps current content', async () => {
    const guide = join(root, 'guide.md');
    process.env.MONOMIND_DOC_KEEP_VERSIONS = '100';
    for (let v = 1; v <= 40; v++) {
      writeFileSync(guide, body(`edition-${v}`));
      await ingestDocument(guide, 'shared', root);
    }
    delete process.env.MONOMIND_DOC_KEEP_VERSIONS;
    // Left over from a long-gone version the log no longer mentions.
    await seed('dead', 'forgotten-orphan row', DAY);
    // Chunks of an ingest that has not committed yet.
    await seed('beef', 'in-flight row', 0);
    // Another knowledge root whose chunks landed in this store.
    const nested = join(root, 'nested');
    mkdirSync(join(nested, '.monomind', 'knowledge'), { recursive: true });
    writeFileSync(
      join(nested, '.monomind', 'knowledge', 'doc-metadata.jsonl'),
      `${JSON.stringify({
        filePath: join(nested, 'own.md'),
        contentHash: 'f00d'.padEnd(64, '0'),
        chunkCount: 1,
        scope: 'shared',
        indexedAt: new Date().toISOString(),
        size: 1,
      })}\n`,
    );
    await seed('f00d', 'nested-root row', DAY, join(nested, 'own.md'));
    await seed('abad', 'outside-root row', DAY, join(dirname(root), 'elsewhere', 'x.md'));

    const backend = await getBackend();
    (backend as any).driver.run(
      'INSERT INTO memory_entries_fts(entry_id, key, content) VALUES (?, ?, ?)',
      ['entry_vanished', 'doc:vanished:0', 'orphan full text'],
    );
    const dir = bridgeGetDbPath();
    const annCache = join(dir, 'hnsw-index.json');
    writeFileSync(annCache, JSON.stringify({ stale: true, filler: 'x'.repeat(10_000) }));
    const db = join(dir, 'memory.db');
    const size = () =>
      [db, `${db}-wal`].reduce((n, f) => n + (existsSync(f) ? statSync(f).size : 0), 0);
    const ftsOrphans = () =>
      Number(
        (backend as any).driver.get(
          'SELECT COUNT(*) AS c FROM memory_entries_fts WHERE entry_id NOT IN (SELECT id FROM memory_entries)',
        ).c,
      );

    const dry = await gc({ 'dry-run': true });
    expect(dry.success).toBe(true);
    expect(dry.data).toMatchObject({ applied: false, supersededRows: 40 });
    expect(await contents()).toContain('edition-1 ');
    expect(existsSync(annCache)).toBe(true);
    expect(ftsOrphans()).toBe(1);

    const before = size();
    const applied = await gc({ apply: true });
    expect(applied.success).toBe(true);
    expect(applied.data).toMatchObject({
      applied: true,
      supersededRows: 40,
      keptRecentRows: 1,
      keptForeignRows: 2,
    });

    const left = await contents();
    expect(left).toContain('edition-40 ');
    expect(left).not.toContain('edition-39 ');
    expect(left).not.toContain('forgotten-orphan');
    expect(left).toContain('in-flight row');
    expect(left).toContain('nested-root row');
    expect(left).toContain('outside-root row');
    expect(ftsOrphans()).toBe(0);
    expect(existsSync(annCache)).toBe(false);
    expect(size()).toBeLessThan(before);

    // Idempotent.
    const again = await gc({ apply: true });
    expect(again.data).toMatchObject({ supersededRows: 0 });
  }, 120_000);

  it('rejects --apply together with --dry-run', async () => {
    const result = await gc({ apply: true, 'dry-run': true });
    expect(result.success).toBe(false);
  });

  it('repairs existing FTS orphans and duplicate index rows once on --apply and counts them without deleting entries', async () => {
    const backend = await getBackend();
    const kept = createDefaultEntry({
      key: 'plain-kept-entry',
      content: 'precious user entry',
      namespace: 'default',
    });
    await backend.store(kept);

    // Plant one vanished-id FTS orphan (as left by a pre-fix (namespace,key) replace)
    // and one stale duplicate FTS row for the live entry (as left by an older release).
    const driver = (backend as any).driver;
    driver.run('INSERT INTO memory_entries_fts(entry_id, key, content) VALUES (?, ?, ?)', [
      'vanished-prior-id',
      'plain-kept-entry',
      'old vanished content',
    ]);
    driver.run('INSERT INTO memory_entries_fts(entry_id, key, content) VALUES (?, ?, ?)', [
      kept.id,
      'plain-kept-entry',
      'stale duplicate content',
    ]);

    const ftsRows = () =>
      driver.all('SELECT entry_id FROM memory_entries_fts WHERE key = ?', ['plain-kept-entry']);
    expect(ftsRows()).toHaveLength(3);

    const dry = await gc({ 'dry-run': true });
    expect(dry.success).toBe(true);
    expect((dry.data as { orphans: { fts: number } }).orphans.fts).toBe(2);
    expect(ftsRows()).toHaveLength(3);

    const listSpy = vi.spyOn(output, 'printList');
    try {
      const applied = await gc({ apply: true });
      expect(applied.success).toBe(true);
      expect((applied.data as { orphans: { fts: number } }).orphans.fts).toBe(2);
      expect(listSpy.mock.calls.flat(2).join('\n')).toContain('2 orphan full-text row(s)');
    } finally {
      listSpy.mockRestore();
    }
    expect(ftsRows()).toHaveLength(1);
    // Live entry itself must never be touched.
    const reloaded = await backend.getByKey('default', 'plain-kept-entry');
    expect(reloaded?.id).toBe(kept.id);
    expect(reloaded?.content).toBe('precious user entry');

    // Second run finds zero orphans.
    const second = await gc({ apply: true });
    expect((second.data as { orphans: { fts: number } }).orphans.fts).toBe(0);
  });
});
