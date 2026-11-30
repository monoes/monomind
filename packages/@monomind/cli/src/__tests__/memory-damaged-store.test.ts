/**
 * A damaged memory.db looked like an empty one: search succeeded with no
 * results, ingest said "skipped", store pointed at `memory init` and later
 * wrote to the legacy `.swarm/memory.db`, and doctor only looked at legacy
 * paths. Every path must now say the store cannot be used, write nowhere else
 * and leave the damaged file alone.
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { searchDocCommand } from '../commands/doc-search.js';
import { checkMemoryDatabase } from '../commands/doctor-memory-checks.js';
import { ingestDocument, searchKnowledge } from '../knowledge/document-pipeline.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import {
  bridgeGetDbPath,
  bridgeSearchEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { deleteEntry } from '../memory/memory-crud.js';
import { storeEntry } from '../memory/memory-crud-store.js';
import { getEntry, listEntries, searchEntries } from '../memory/memory-read.js';
import { inspectStore } from '../memory/memory-store-health.js';
import type { CommandContext } from '../types.js';

const ENV = [
  'MONOMIND_CWD',
  'MONOMIND_PROJECTS_DIR',
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const ORIGINAL_CWD = process.cwd();
let root = '';
let project = '';
let dbFile = '';
let legacyDb = '';

beforeAll(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'mm-damaged-'));
  project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  process.env.MONOMIND_CWD = project;
  process.env.MONOMIND_PROJECTS_DIR = path.join(root, 'projects');
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = path.join(root, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  process.chdir(project);
  dbFile = path.join(bridgeGetDbPath(), 'memory.db');
  legacyDb = path.join(project, '.swarm', 'memory.db');
});

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** A real store, closed, then overwritten past its first bytes. */
async function damage(kind: 'not-a-database' | 'truncated'): Promise<Buffer> {
  await shutdownBridge();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
  if (kind === 'truncated') {
    for (let i = 0; i < 40; i++) {
      await bridgeStoreEntry({ key: `k${i}`, value: `entry ${i} `.repeat(200) });
    }
    await shutdownBridge();
    fs.truncateSync(dbFile, Math.floor(fs.statSync(dbFile).size / 3));
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
  } else {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    fs.writeFileSync(dbFile, Buffer.alloc(8192, 'garbage '));
  }
  return fs.readFileSync(dbFile);
}

describe.each(['not-a-database', 'truncated'] as const)('a %s memory.db', (kind) => {
  let before: Buffer;

  beforeEach(async () => {
    before = await damage(kind);
    // The legacy database an earlier `memory init` may have left behind.
    fs.mkdirSync(path.dirname(legacyDb), { recursive: true });
    fs.writeFileSync(legacyDb, 'legacy');
  });

  const expectNamed = (error: string | undefined) => {
    expect(error).toContain(dbFile);
    expect(error).toContain('monomind doctor -c memory');
    expect(error).not.toContain('memory init');
  };

  const expectUntouched = () => {
    expect(fs.readFileSync(dbFile).equals(before)).toBe(true);
    expect(fs.readFileSync(legacyDb, 'utf-8')).toBe('legacy');
  };

  it('is reported as damaged', () => {
    expect(inspectStore(dbFile).state).toBe('damaged');
  });

  it('refuses a store and names the damaged file', async () => {
    const r = await storeEntry({ key: 'new', value: 'new value' });
    expect(r.success).toBe(false);
    expectNamed(r.error);
    expectUntouched();
  });

  it('fails search, list, get and delete instead of answering empty', async () => {
    for (const r of [
      await searchEntries({ query: 'entry' }),
      await listEntries({}),
      await getEntry({ key: 'k1' }),
      await deleteEntry({ key: 'k1' }),
    ]) {
      expect(r.success).toBe(false);
      expectNamed(r.error);
    }
    expectUntouched();
  });

  it('fails a document ingest with the reason', async () => {
    const doc = path.join(project, 'guide.md');
    fs.writeFileSync(doc, '# Guide\n\nThe rollback procedure reverts the release tag.\n');
    const r = await ingestDocument(doc);
    expect(r.skipped).toBe(false);
    expectNamed(r.error);
  });

  it('makes `doc search` exit non-zero', async () => {
    const r = await searchDocCommand.action!({
      args: [],
      flags: { _: [], query: 'rollback' },
      cwd: project,
      interactive: false,
    } as CommandContext);
    expect(r).toMatchObject({ success: false, exitCode: 1 });
  });

  it('makes knowledge_search an error, not a success with 0 results', async () => {
    const search = knowledgeTools.find((t) => t.name === 'knowledge_search')!;
    const res = (await search.handler({ query: 'rollback procedure' })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const body = JSON.parse(res.content[0].text);
    expect(res.isError).toBe(true);
    expect(body.success).toBe(false);
    expectNamed(body.error);
  });

  it('fails doctor, with recovery steps that delete nothing', async () => {
    const r = await checkMemoryDatabase();
    expect(r.status).toBe('fail');
    expect(r.message).toContain(dbFile);
    expect(r.fix).toContain('.recover');
    expect(r.fix).not.toMatch(/\brm\b|delete the|memory init/);
    expectUntouched();
  });
});

describe('a healthy store', () => {
  it('is what doctor reports, with its entry count', async () => {
    await shutdownBridge();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
    await bridgeStoreEntry({ key: 'healthy', value: 'a healthy entry' });
    const r = await checkMemoryDatabase();
    expect(r.status).toBe('pass');
    expect(r.message).toContain(dbFile);
    expect(r.message).toContain('1 entries');
  });

  it('is left exactly as it was by the inspection', async () => {
    await shutdownBridge();
    const dir = path.dirname(dbFile);
    const listing = () =>
      fs.readdirSync(dir).map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`);
    const before = listing();
    expect(inspectStore(dbFile)).toMatchObject({ state: 'ok', entries: 1 });
    expect(listing()).toEqual(before);
  });

  it('searches without a recorded failure after the damaged one is replaced', async () => {
    const r = await bridgeSearchEntries({ query: 'healthy entry' });
    expect(r?.success).toBe(true);
    await expect(searchKnowledge('healthy')).resolves.toEqual([]);
  });
});
