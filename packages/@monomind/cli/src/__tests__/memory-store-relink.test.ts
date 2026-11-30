/**
 * A project's store is keyed by its path. Renaming the project, changing HOME
 * or reaching the root through a symlink gave an empty store while the document
 * log still said every file was "unchanged" and doctor said healthy.
 *
 * Ingest now checks the chunks exist, a symlinked root shares its target's
 * store (an existing store stays where it is), doctor names a store left behind
 * and `memory relink` moves it, only when asked and never deleting one.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkMemoryStoreLink } from '../commands/doctor-memory-link-checks.js';
import { relinkCommand } from '../commands/memory-relink.js';
import {
  ingestDocument,
  listDocuments,
  listDocumentVersions,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import {
  bridgeDeleteByKeyPrefix,
  bridgeGetEntry,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { projectDataDir } from '../memory/memory-bridge-paths.js';
import { findRelinkCandidates, relinkStore } from '../memory/memory-store-link.js';
import type { CommandContext } from '../types.js';

const ENV = [
  'MONOMIND_CWD',
  'MONOMIND_PROJECTS_DIR',
  'MONOMIND_GLOBAL_BRAIN_DIR',
  'MONOMIND_NO_LOCAL_EMBEDDINGS',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let root = '';
let projects = '';

const makeProject = (name: string): string => {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'guide.md'),
    '# Guide\n\nThe rollback procedure reverts the release tag.\n',
  );
  return dir;
};

/** What a new process started in `dir` sees. */
async function enter(dir: string): Promise<void> {
  await shutdownBridge();
  process.env.MONOMIND_CWD = dir;
}

const ingest = (dir: string) => ingestDocument(path.join(dir, 'guide.md'), 'shared', dir);
const found = async (dir: string) =>
  (await searchKnowledge('rollback procedure', { rootDir: dir, store: 'project' })).length;
const keyOf = (dir: string) =>
  path.join(
    projects,
    `${path.basename(dir)}-${createHash('sha256').update(dir).digest('hex').slice(0, 16)}`,
  );

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'mm-relink-')));
  projects = path.join(root, 'projects');
  process.env.MONOMIND_PROJECTS_DIR = projects;
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = path.join(root, 'global-brain');
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
});

afterEach(async () => {
  await shutdownBridge();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ingest checks the store before calling a file unchanged', () => {
  it('leaves an indexed file unchanged', async () => {
    const dir = makeProject('acme');
    await enter(dir);
    await ingest(dir);
    expect(await ingest(dir)).toMatchObject({ skipped: true, unchanged: true });
  });

  it('indexes it again, at the same version, when the store is a new one', async () => {
    const dir = makeProject('acme');
    await enter(dir);
    const first = await ingest(dir);
    // A new HOME: the project and its document log are here, the store is not.
    process.env.MONOMIND_PROJECTS_DIR = path.join(root, 'new-home');
    await enter(dir);
    expect(await found(dir)).toBe(0);

    const again = await ingest(dir);
    expect(again).toMatchObject({ skipped: false, chunksIndexed: first.chunksIndexed, version: 1 });
    expect(again.supersedes).toBeUndefined();
    expect(await found(dir)).toBeGreaterThan(0);
    expect(listDocumentVersions(dir)).toHaveLength(1);
  });

  it('indexes it again when only some chunks are there', async () => {
    const dir = makeProject('acme');
    const long = Array.from({ length: 12 }, (_, i) => `## Part ${i}\n\n${`word${i} `.repeat(400)}`);
    fs.writeFileSync(path.join(dir, 'guide.md'), long.join('\n\n'));
    await enter(dir);
    const first = await ingest(dir);
    expect(first.chunksIndexed).toBeGreaterThan(1);
    const [record] = listDocuments(dir);
    await bridgeDeleteByKeyPrefix({
      namespace: 'knowledge:shared',
      prefix: `doc:${record.contentHash}:0`,
    });
    expect(await ingest(dir)).toMatchObject({
      skipped: false,
      chunksIndexed: first.chunksIndexed,
    });
    expect(await ingest(dir)).toMatchObject({ unchanged: true });
  });
});

describe('a symlinked project root', () => {
  it('shares the store of the directory it points at', async () => {
    const real = makeProject('acme');
    const link = path.join(root, 'acme-link');
    fs.symlinkSync(real, link);
    await enter(link);
    expect(projectDataDir()).toBe(keyOf(real));
    await ingest(real);
    await enter(real);
    expect(projectDataDir()).toBe(keyOf(real));
    expect(await found(real)).toBeGreaterThan(0);
  });

  it('keeps using a store already kept under the symlink path', async () => {
    const real = makeProject('acme');
    const link = path.join(root, 'acme-link');
    fs.symlinkSync(real, link);
    // What an earlier release created.
    fs.mkdirSync(keyOf(link), { recursive: true });
    await enter(link);
    expect(projectDataDir()).toBe(keyOf(link));
    await bridgeStoreEntry({ key: 'k', value: 'kept' });
    const origin = JSON.parse(fs.readFileSync(path.join(keyOf(link), 'origin.json'), 'utf-8'));
    expect(origin.path).toBe(link);
    expect(fs.existsSync(keyOf(real))).toBe(false);

    await enter(real);
    expect(findRelinkCandidates(real).candidates).toMatchObject([
      { dir: keyOf(link), match: 'alias' },
    ]);
  });
});

describe('a renamed project', () => {
  async function renamed(): Promise<{ before: string; after: string; oldStore: string }> {
    const before = makeProject('acme');
    await enter(before);
    await ingest(before);
    await bridgeStoreEntry({ key: 'decision', value: 'We deploy on Tuesdays' });
    const oldStore = projectDataDir();
    await shutdownBridge();
    const after = path.join(root, 'acme-renamed');
    fs.renameSync(before, after);
    await enter(after);
    return { before, after, oldStore };
  }

  it('is reported by doctor with the command that re-links it', async () => {
    const { oldStore } = await renamed();
    const check = await checkMemoryStoreLink();
    expect(check.status).toBe('warn');
    expect(check.message).toContain(oldStore);
    expect(check.fix).toContain(`monomind memory relink --from "${oldStore}"`);
  });

  it('gets its memory and documents back from `memory relink`', async () => {
    const { before, after, oldStore } = await renamed();
    // A command already ran here and left an empty store.
    await bridgeGetEntry({ key: 'decision' });
    const newStore = projectDataDir();
    await shutdownBridge();

    const result = await relinkCommand.action!({
      args: [],
      flags: { _: [], from: oldStore },
      cwd: after,
      interactive: false,
    } as CommandContext);

    expect(result?.success).toBe(true);
    expect(fs.existsSync(oldStore)).toBe(false);
    const origin = JSON.parse(fs.readFileSync(path.join(newStore, 'origin.json'), 'utf-8'));
    expect(origin).toMatchObject({ path: after, relinkedFrom: before });
    expect((await bridgeGetEntry({ key: 'decision' }))?.entry?.content).toBe(
      'We deploy on Tuesdays',
    );
    // The empty store was set aside, not deleted.
    expect(fs.readdirSync(projects).filter((n) => n.includes('.replaced-'))).toHaveLength(1);
    await ingest(after);
    expect(await found(after)).toBeGreaterThan(0);
    expect((await checkMemoryStoreLink()).status).toBe('pass');
  });

  it('does not replace a store that has entries without --force', async () => {
    const { oldStore } = await renamed();
    await bridgeStoreEntry({ key: 'newer', value: 'written after the rename' });
    await shutdownBridge();
    expect(() => relinkStore(oldStore)).toThrow(/--force/);
    expect(fs.existsSync(oldStore)).toBe(true);

    const { setAside } = relinkStore(oldStore, { force: true });
    expect(fs.existsSync(path.join(setAside!, 'lancedb', 'memory.db'))).toBe(true);
    expect((await bridgeGetEntry({ key: 'decision' }))?.found).toBe(true);
  });

  it("refuses another live project's store and anything outside the projects dir", async () => {
    const other = makeProject('other');
    await enter(other);
    await bridgeStoreEntry({ key: 'k', value: 'theirs' });
    const otherStore = projectDataDir();
    const here = makeProject('here');
    await enter(here);
    expect(() => relinkStore(otherStore, { force: true })).toThrow(/still exists/);
    expect(() => relinkStore(here)).toThrow(/not a project store/);
    expect(fs.existsSync(otherStore)).toBe(true);
  });
});

describe('doctor', () => {
  it('says when indexed documents have no chunks in the store', async () => {
    const dir = makeProject('acme');
    await enter(dir);
    await ingest(dir);
    expect((await checkMemoryStoreLink()).status).toBe('pass');
    process.env.MONOMIND_PROJECTS_DIR = path.join(root, 'new-home');
    await enter(dir);
    const check = await checkMemoryStoreLink();
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/1 of 1 indexed document/);
    expect(check.fix).toContain('monomind doc ingest');
  });
});
