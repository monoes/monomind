// `memory export` then `memory import` must reproduce the store: keys that
// differ only in punctuation or case get their own files, values come back byte
// for byte, TTL survives, the default merge never overwrites, and the counts
// say what happened. Real bridge, two projects under the test HOME; the
// embedder returns one vector for every text, so similarity cannot hide a loss.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Command, CommandResult } from '../types.js';

vi.mock('../memory/local-embedder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory/local-embedder.js')>()),
  loadLocalEmbedder: async () => async () => new Float32Array(768).fill(1 / Math.sqrt(768)),
}));

import { exportCommand, importCommand } from '../commands/memory-transfer.js';
import { bridgeGetEntry, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';

const PRIOR = {
  cwd: process.env.MONOMIND_CWD,
  embeddings: process.env.MONOMIND_NO_LOCAL_EMBEDDINGS,
};
delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

const dirs: string[] = [];
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mm-fidelity-${name}-`));
  dirs.push(dir);
  return dir;
};
/** Point the memory bridge at the project in `dir`. */
const useProject = (dir: string) => {
  process.env.MONOMIND_CWD = dir;
};

afterAll(async () => {
  await shutdownBridge();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of [
    ['MONOMIND_CWD', PRIOR.cwd],
    ['MONOMIND_NO_LOCAL_EMBEDDINGS', PRIOR.embeddings],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const run = async (cmd: Command, flags: Record<string, unknown>) =>
  (await cmd.action?.({
    args: [],
    flags: { _: [], ...flags },
    cwd: process.cwd(),
    interactive: false,
  })) as CommandResult;

const store = async (key: string, value: string, extra: Record<string, unknown> = {}) => {
  const res = await bridgeStoreEntry({ key, value, namespace: 'prefs', ...extra });
  expect(res, `${key}: ${res?.error}`).toMatchObject({ success: true });
};
const read = async (key: string, namespace = 'prefs') =>
  (await bridgeGetEntry({ key, namespace }))?.entry;
const data = (res: CommandResult) => res.data as Record<string, number>;

const VALUES: Record<string, string> = {
  'pref/editor': 'the editor preference with a slash',
  'pref:editor': 'the editor preference with a colon',
  'pref-editor': 'the editor preference with a dash',
  'Pref-Editor': 'the editor preference in capitals',
  padded: '  leading spaces, trailing newline\n\n',
  'leading-newlines': '\n\nstarts blank',
  frontmatter: '---\nkey: "not-a-key"\n---\n\nbody',
  'quote"and\\slash': 'odd key',
  'line\nbreak': 'a key with a newline',
  '[draft] note [1]': 'a key that looks like a list',
  ['long/'.repeat(100)]: 'a key longer than a file name',
};

describe('export then import into an empty project', () => {
  const bundle = tempDir('bundle');
  const source = tempDir('source');

  beforeEach(() => useProject(source));

  it('restores every entry exactly, with tags and TTL', async () => {
    for (const [key, value] of Object.entries(VALUES)) await store(key, value);
    const tags = ['plain', 'src:/docs/notes, [v1].md', ' spaced '];
    await store('tagged', 'tagged value', { tags });
    await store('expiring', 'goes away', { ttl: 3600 });
    const expiresAt = (await read('expiring'))?.expiresAt;
    expect(expiresAt).toBeGreaterThan(Date.now());

    const exported = await run(exportCommand, { output: bundle });
    const total = Object.keys(VALUES).length + 2;
    expect(exported.success).toBe(true);
    expect(data(exported).written).toBe(total);
    expect(readdirSync(join(bundle, 'prefs'))).toHaveLength(total);

    useProject(tempDir('target'));
    const imported = await run(importCommand, { input: bundle, merge: true });
    expect(imported.success).toBe(true);
    expect(data(imported)).toMatchObject({ imported: total, skipped: 0, failed: 0 });
    for (const [key, value] of Object.entries(VALUES))
      expect((await read(key))?.content, key).toBe(value);
    expect((await read('tagged'))?.tags.sort()).toEqual([...tags].sort());
    expect((await read('expiring'))?.expiresAt).toBe(expiresAt);
  });
});

describe('import into a project that has newer values', () => {
  const bundle = tempDir('merge-bundle');
  const project = tempDir('merge-project');

  beforeEach(() => useProject(project));

  it('--merge skips existing keys and counts them; --merge=false overwrites', async () => {
    await store('colour', 'blue', { tags: ['old'] });
    await store('size', 'small');
    await run(exportCommand, { output: bundle });
    await store('colour', 'green', { upsert: true, tags: ['new'] });

    const merged = await run(importCommand, { input: bundle, merge: true });
    expect(merged.success).toBe(true);
    expect(data(merged)).toMatchObject({ imported: 0, skipped: 2, existing: 2, failed: 0 });
    expect(await read('colour')).toMatchObject({ content: 'green', tags: ['new'] });

    const replaced = await run(importCommand, { input: bundle, merge: false });
    expect(data(replaced)).toMatchObject({ imported: 2, skipped: 0 });
    expect(await read('colour')).toMatchObject({ content: 'blue', tags: ['old'] });
  });
});

describe('older and hand-written files', () => {
  const file = (meta: string, body: string) => `---\ntype: Memory\n${meta}---\n\n${body}`;

  it('imports the previous export format', async () => {
    const bundle = tempDir('old-bundle');
    mkdirSync(join(bundle, 'old'));
    writeFileSync(
      join(bundle, 'old', 'a-b.md'),
      file('key: "a/b"\nnamespace: "old"\ntags: [x, y]\ntimestamp: 2026-01-01\n', 'old value'),
    );
    writeFileSync(join(bundle, 'old', 'bare.md'), 'no frontmatter\n');

    useProject(tempDir('old-target'));
    const res = await run(importCommand, { input: bundle, merge: true });
    expect(data(res)).toMatchObject({ imported: 2, skipped: 0, failed: 0 });
    expect(await read('a/b', 'old')).toMatchObject({ content: 'old value', tags: ['x', 'y'] });
    expect((await read('bare', 'old'))?.content).toBe('no frontmatter');
  });

  it('prefers the newer file when two name the same entry', async () => {
    const bundle = tempDir('twice-bundle');
    mkdirSync(join(bundle, 'old'));
    const meta = 'key: "a/b"\nnamespace: "old"\n';
    writeFileSync(join(bundle, 'old', 'a-b.md'), file(meta, 'stale'));
    writeFileSync(join(bundle, 'old', 'a-b~1.md'), file(`okf_version: 2\n${meta}`, 'current'));

    useProject(tempDir('twice-target'));
    const res = await run(importCommand, { input: bundle, merge: true });
    expect(data(res)).toMatchObject({ imported: 1, skipped: 1, duplicates: 1 });
    expect((await read('a/b', 'old'))?.content).toBe('current');
  });

  it('counts expired and rejected files, and fails when a file could not be stored', async () => {
    const bundle = tempDir('bad-bundle');
    mkdirSync(join(bundle, 'old'));
    const meta = (key: string) => `okf_version: 2\nkey: "${key}"\nnamespace: "old"\n`;
    writeFileSync(join(bundle, 'old', 'gone.md'), file(`${meta('gone')}expires_at: 1000\n`, 'x'));
    writeFileSync(join(bundle, 'old', 'huge.md'), file(meta('huge'), 'x'.repeat(20_000)));
    writeFileSync(join(bundle, 'old', 'ok.md'), file(meta('ok'), 'fine'));

    useProject(tempDir('bad-target'));
    const res = await run(importCommand, { input: bundle, merge: true });
    expect(res.success).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(data(res)).toMatchObject({ imported: 1, skipped: 1, expired: 1, failed: 1 });
    expect(await read('gone', 'old')).toBeUndefined();
  });
});

describe('export file names', () => {
  it('round-trips namespaces with unusual characters', async () => {
    useProject(tempDir('ns-project'));
    await bridgeStoreEntry({ key: 'k', value: 'v', namespace: '../escape' });
    const out = join(tempDir('ns-bundle'), 'out');
    const res = await run(exportCommand, { output: out });
    expect(data(res).written).toBe(1);
    expect(readdirSync(join(out, '..'))).toEqual(['out']);

    useProject(tempDir('ns-target'));
    await run(importCommand, { input: out, merge: true });
    expect((await read('k', '../escape'))?.content).toBe('v');
  });
});
