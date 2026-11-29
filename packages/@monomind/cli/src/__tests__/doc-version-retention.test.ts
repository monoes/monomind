/**
 * #896: a re-ingest deletes the version it replaces (keeping an optional bounded
 * history), search filters superseded rows inside the store query, and the walk
 * skips generated reports.
 *
 * Real bridge and store in a temp project; the embedder is a deterministic fake
 * that ranks OLDER revisions closer to the query than the current one.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ modelLoads: true }));

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => ({
    pipeline: async () => {
      if (!runtime.modelLoads) throw new Error('mocked: no embedding model');
      return async (text: string) => {
        const revision = Number(/revision-(\d+)/.exec(text)?.[1] ?? 0);
        const angle = revision * 0.003;
        return { data: new Float32Array([Math.cos(angle), Math.sin(angle), 0, 0]) };
      };
    },
  }),
}));

import {
  ingestDirectory,
  ingestDocument,
  listDocumentVersions,
  searchKnowledge,
} from '../knowledge/document-pipeline.js';
import { bridgeSearchEntries, bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';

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
  root = mkdtempSync(join(tmpdir(), 'mm-retention-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_GLOBAL_BRAIN_DIR = join(root, 'global-brain');
  delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  delete process.env.MONOMIND_DOC_KEEP_VERSIONS;
  delete process.env.MONOMIND_CWD;
  process.chdir(root);
});

afterEach(() => {
  delete process.env.MONOMIND_DOC_KEEP_VERSIONS;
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

async function rows(scope: string): Promise<Array<{ key: string; content: string }>> {
  const backend = await getBackend();
  return backend.query({ type: 'exact', namespace: `knowledge:${scope}`, limit: 10_000 });
}

const runbook = (n: number) =>
  `# Runbook\n\nThe rollback procedure at revision-${n} is owned by the platform team.\n`;

async function ingestRevisions(path: string, scope: string, from: number, to: number) {
  for (let n = from; n <= to; n++) {
    writeFileSync(path, runbook(n));
    const result = await ingestDocument(path, scope, root);
    expect(result.error).toBeUndefined();
  }
}

const search = (scope: string) =>
  searchKnowledge('who owns the rollback procedure', {
    scope,
    rootDir: root,
    limit: 5,
    store: 'project',
    skipRerank: true,
  });

const rawSearch = (scope: string) =>
  bridgeSearchEntries({
    query: 'rollback procedure',
    namespace: `knowledge:${scope}`,
    limit: 5,
    rootDir: root,
    skipRerank: true,
  });

describe('superseded document versions', () => {
  it('after 320 ingests only the current version remains, in both search modes', async () => {
    const path = join(root, 'runbook.md');
    await ingestRevisions(path, 'many', 1, 320);

    const stored = await rows('many');
    expect(stored.map((r) => r.content.includes('revision-320'))).toEqual([true]);

    const semantic = await search('many');
    expect(semantic.map((e) => e.text).join('\n')).toContain('revision-320');
    const raw = await rawSearch('many');
    expect(raw?.searchMethod).toBe('semantic');
    expect(raw?.results.map((r) => r.content).join('\n')).toContain('revision-320');

    // Version history stays addressable in the metadata log.
    expect(listDocumentVersions(root, path, 'many').length).toBeGreaterThan(1);

    await shutdownBridge();
    runtime.modelLoads = false;
    try {
      const keyword = await rawSearch('many');
      expect(keyword?.searchMethod).toBe('keyword');
      expect(keyword?.results.map((r) => r.content).join('\n')).toContain('revision-320');
    } finally {
      await shutdownBridge();
      runtime.modelLoads = true;
    }
  }, 300_000);

  it('keeps a bounded history when MONOMIND_DOC_KEEP_VERSIONS is set', async () => {
    process.env.MONOMIND_DOC_KEEP_VERSIONS = '2';
    await ingestRevisions(join(root, 'bounded.md'), 'bounded', 1, 6);

    const revisions = (await rows('bounded'))
      .map((r) => Number(/revision-(\d+)/.exec(r.content)?.[1]))
      .sort();
    expect(revisions).toEqual([4, 5, 6]);

    const current = await search('bounded');
    expect(current.map((e) => e.text).join('\n')).not.toContain('revision-5');
    expect(current.map((e) => e.text).join('\n')).toContain('revision-6');
  });

  it('keeps chunks that another live document still uses', async () => {
    const a = join(root, 'twin-a.md');
    const b = join(root, 'twin-b.md');
    writeFileSync(a, runbook(1));
    writeFileSync(b, runbook(1));
    await ingestDocument(a, 'twins', root);
    await ingestDocument(b, 'twins', root);

    await ingestRevisions(a, 'twins', 2, 2);

    const contents = (await rows('twins')).map((r) => r.content).sort();
    expect(contents).toHaveLength(2);
    expect(contents.join('\n')).toContain('revision-1');
    expect(contents.join('\n')).toContain('revision-2');
  });

  it('re-stores a version the document returns to', async () => {
    const path = join(root, 'flip.md');
    for (const n of [1, 2, 1]) await ingestRevisions(path, 'flip', n, n);
    const contents = (await rows('flip')).map((r) => r.content);
    expect(contents).toHaveLength(1);
    expect(contents[0]).toContain('revision-1');
  });

  it('is not crowded out by superseded rows a store already holds', async () => {
    const path = join(root, 'legacy.md');
    await ingestRevisions(path, 'legacy', 320, 320);
    for (let n = 0; n < 320; n++) {
      await bridgeStoreEntry({
        key: `doc:${String(n).padStart(64, '0')}:0`,
        value: `${runbook(n)} rollback procedure rollback procedure`,
        namespace: 'knowledge:legacy',
        upsert: true,
      });
    }

    const semantic = await search('legacy');
    expect(semantic.map((e) => e.text)).toHaveLength(1);
    expect(semantic[0].text).toContain('revision-320');
    const raw = await rawSearch('legacy');
    expect(raw?.results).toHaveLength(1);

    await shutdownBridge();
    runtime.modelLoads = false;
    try {
      const keyword = await rawSearch('legacy');
      expect(keyword?.searchMethod).toBe('keyword');
      expect(keyword?.results.map((r) => r.content).join('\n')).toContain('revision-320');
      expect(keyword?.results).toHaveLength(1);
    } finally {
      await shutdownBridge();
      runtime.modelLoads = true;
    }
  }, 300_000);

  it('leaves generated reports out of a directory sweep', async () => {
    const dir = join(root, 'sweep');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'GRAPH_REPORT.md'), '# Graph report\n\nGenerated.\n');
    writeFileSync(join(dir, 'notes.md'), '# Notes\n\nWritten by hand.\n');

    const batch = await ingestDirectory(dir, 'sweep', { rootDir: root });

    expect(batch.results.map((r) => r.filePath)).toEqual([join(dir, 'notes.md')]);
  });
});
