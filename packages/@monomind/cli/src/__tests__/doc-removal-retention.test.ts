/**
 * `doc remove` deletes what the store holds for the document, `--purge` also
 * compacts the store's files, and `includeSuperseded` covers earlier versions of
 * indexed documents.
 *
 * Real bridge and store in a temp project, with a fake embedder.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => ({
    pipeline: async () => async () => ({ data: new Float32Array([1, 0, 0, 0]) }),
  }),
}));

import { docCommand } from '../commands/doc.js';
import {
  findDocumentRecord,
  ingestDocument,
  listDocumentVersions,
  reconcileIndex,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { highlightKey } from '../knowledge/highlights.js';
import { knowledgeTools } from '../mcp-tools/knowledge-tools.js';
import type { MCPToolResult } from '../mcp-tools/types.js';
import {
  bridgeGetDbPath,
  bridgeGetEntry,
  bridgeListEntries,
  bridgeSearchEntries,
  bridgeStoreEntry,
  shutdownBridge,
} from '../memory/memory-bridge.js';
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
  root = mkdtempSync(join(tmpdir(), 'mm-removal-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
  for (const k of ENV.slice(1)) delete process.env[k];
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

async function remove(args: string[], flags: Record<string, unknown> = {}): Promise<CommandResult> {
  const command = docCommand.subcommands?.find((c) => c.name === 'remove');
  const ctx = { args, flags: { _: args, ...flags }, cwd: root, interactive: false };
  const result = await command?.action?.(ctx as unknown as CommandContext);
  if (!result) throw new Error('doc remove returned nothing');
  return result;
}

function write(name: string, marker: string): string {
  const path = join(root, name);
  writeFileSync(path, `# Notes\n\nThe ${marker} ledger is reconciled by the platform team.\n`);
  return path;
}

/** What the store's read calls return. */
async function readSurfaces(keys: string[]): Promise<string> {
  const query = 'ledger reconciled platform team';
  const found: unknown[] = [
    await searchKnowledge(query, { rootDir: root, limit: 50, minScore: 0.01 }),
    await searchKnowledge(query, {
      rootDir: root,
      limit: 50,
      minScore: 0.01,
      includeSuperseded: true,
    }),
    await bridgeSearchEntries({ query, limit: 50, rootDir: root }),
    await bridgeSearchEntries({ query, namespace: 'knowledge:shared', limit: 50, rootDir: root }),
    await bridgeSearchEntries({
      query,
      namespace: 'knowledge:shared',
      limit: 50,
      rootDir: root,
      includeSuperseded: true,
    }),
    await bridgeListEntries({ limit: 1000 }),
    await bridgeListEntries({ namespace: 'knowledge:shared', limit: 1000 }),
  ];
  for (const key of keys) {
    found.push(await bridgeGetEntry({ key, namespace: 'knowledge:shared' }));
  }
  return JSON.stringify(found);
}

async function storedKeys(): Promise<string[]> {
  const listed = await bridgeListEntries({ namespace: 'knowledge:shared', limit: 1000 });
  return (listed?.entries ?? []).map((e) => e.key);
}

/** The bytes of every file in the store directory. */
function storeBytes(): string {
  const dir = bridgeGetDbPath();
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, 'latin1'))
    .join('\n');
}

describe('removing a document', () => {
  it('deletes its chunks, earlier versions and highlight notes', async () => {
    process.env.MONOMIND_DOC_KEEP_VERSIONS = '3';
    const keep = write('keep.md', 'heron');
    const drop = write('drop.md', 'quokka-first');
    await ingestDocument(keep, 'shared', root);
    await ingestDocument(drop, 'shared', root);
    write('drop.md', 'quokka-second');
    await ingestDocument(drop, 'shared', root);
    delete process.env.MONOMIND_DOC_KEEP_VERSIONS;
    const hash = findDocumentRecord(root, drop)?.contentHash as string;
    await bridgeStoreEntry({
      key: highlightKey(hash, 'h1'),
      value: 'Highlight: the quokka-second ledger',
      namespace: 'knowledge:shared',
      upsert: true,
    });
    const keys = await storedKeys();
    expect(keys).toHaveLength(4);

    const result = await remove([drop]);
    expect(result.success).toBe(true);
    rmSync(drop);

    expect(await storedKeys()).toHaveLength(1);
    const surfaces = await readSurfaces(keys);
    expect(surfaces).toContain('heron');
    expect(surfaces).not.toContain('quokka');
    expect(findDocumentRecord(root, drop)).toBeUndefined();
    expect(listDocumentVersions(root, drop)).toEqual([]);
  });

  it('deletes rows stored under its path that the log no longer names', async () => {
    const path = write('legacy.md', 'tapir-current');
    await ingestDocument(path, 'shared', root);
    await bridgeStoreEntry({
      key: `doc:${'a'.repeat(64)}:0`,
      value: 'The tapir-older ledger',
      namespace: 'knowledge:shared',
      tags: [`src:${path}`],
      upsert: true,
    });
    expect((await remove([path])).data).toMatchObject({ deletedRows: 2 });
    expect(await readSurfaces([])).not.toContain('tapir');
  });

  it('keeps chunks another indexed document still uses', async () => {
    const a = write('twin-a.md', 'ibis');
    const b = write('twin-b.md', 'ibis');
    await ingestDocument(a, 'shared', root);
    await ingestDocument(b, 'shared', root);
    expect((await remove([a])).success).toBe(true);
    expect(await readSurfaces([])).toContain('ibis');
    expect((await remove([b])).success).toBe(true);
    expect(await readSurfaces([])).not.toContain('ibis');
  });

  it('--purge compacts the store files', async () => {
    const path = write('secret.md', 'axolotlmarker');
    await ingestDocument(path, 'shared', root);
    writeFileSync(join(bridgeGetDbPath(), 'hnsw-index.json'), '{"entries":["axolotlmarker"]}');
    expect(storeBytes()).toContain('axolotlmarker');

    expect((await remove([path], { purge: true })).success).toBe(true);

    // The full-text index holds stemmed words.
    expect(storeBytes().toLowerCase()).not.toContain('axolotlmark');
    expect(existsSync(join(bridgeGetDbPath(), 'hnsw-index.json'))).toBe(false);
    expect(await readSurfaces([])).toContain('heron');
  });

  it('does the same through knowledge_remove with purge', async () => {
    const path = write('mcp.md', 'narwhalmarker');
    await ingestDocument(path, 'shared', root);
    const tool = knowledgeTools.find((t) => t.name === 'knowledge_remove');
    const res = (await tool?.handler({ path, purge: true })) as MCPToolResult;
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({
      success: true,
      purged: true,
      deletedRows: 1,
    });
    expect(storeBytes().toLowerCase()).not.toContain('narwhalmark');
  });

  // The other ways a document leaves the index keep its rows until `doc gc`.
  it.each([
    [
      'emptied',
      'okapimarker',
      async (path: string) => {
        writeFileSync(path, '');
        await ingestDocument(path, 'shared', root);
      },
    ],
    [
      'excluded',
      'dugongmarker',
      async (path: string) => {
        writeFileSync(join(root, '.monomindignore'), `${basename(path)}\n`);
        await reconcileIndex(root, { apply: true });
        rmSync(join(root, '.monomindignore'));
      },
    ],
  ])('keeps an %s document out of both searches', async (name, marker, forget) => {
    const path = write(`${name}.md`, marker);
    await ingestDocument(path, 'shared', root);
    await forget(path);
    expect(findDocumentRecord(root, path)).toBeUndefined();

    for (const includeSuperseded of [false, true]) {
      const hits = await searchKnowledge(`${marker} ledger reconciled`, {
        rootDir: root,
        limit: 50,
        minScore: 0.01,
        includeSuperseded,
      });
      expect(JSON.stringify(hits)).not.toContain(marker);
    }
    const unscoped = await bridgeSearchEntries({ query: `${marker} ledger`, rootDir: root });
    expect(JSON.stringify(unscoped?.results)).not.toContain(marker);
  });

  it('limits includeSuperseded to indexed documents', async () => {
    const path = write('gone.md', 'pangolin');
    await ingestDocument(path, 'shared', root);
    rmSync(path);
    // Reconcile only drops the index record.
    await reconcileIndex(root, { apply: true });
    expect(await storedKeys()).toEqual(expect.arrayContaining([expect.stringMatching(/^doc:/)]));

    for (const includeSuperseded of [false, true]) {
      const hits = await searchKnowledge('ledger reconciled', {
        rootDir: root,
        limit: 50,
        minScore: 0.01,
        includeSuperseded,
      });
      expect(JSON.stringify(hits)).not.toContain('pangolin');
    }
    const unscoped = await bridgeSearchEntries({ query: 'pangolin ledger', rootDir: root });
    expect(JSON.stringify(unscoped?.results)).not.toContain('pangolin');
  });
});
