/**
 * One file's chunks are written in one transaction and one flush. The version
 * is still committed only when every chunk stored, and a row the store refuses
 * does not take the others with it.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteBackend } from '@monoes/memory';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ingestDirectory, ingestDocument, listDocuments } from '../knowledge/document-pipeline.js';
import { shutdownBridge } from '../memory/memory-bridge.js';
import { getBackend } from '../memory/memory-bridge-backend.js';

const ORIGINAL_CWD = process.cwd();
const savedNoEmbed = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mm-batch-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = '1';
  process.chdir(root);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await shutdownBridge();
  process.chdir(ORIGINAL_CWD);
  if (savedNoEmbed === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = savedNoEmbed;
  rmSync(root, { recursive: true, force: true });
});

/** Several chunks long (a chunk is at most 3200 characters). */
function document(path: string, marker: string): string {
  const para = `${marker} paragraph about widget calibration and the sprocket bench. `;
  writeFileSync(path, `# ${marker}\n\n${para.repeat(200)}\n`);
  return path;
}

const chunkRows = async (content: string): Promise<number> => {
  const backend = await getBackend();
  const rows: Array<{ content: string }> = await backend.query({
    type: 'exact',
    namespace: 'knowledge:shared',
    limit: 10_000,
  });
  return rows.filter((r) => r.content.includes(content)).length;
};

describe('doc ingest writes a file in one transaction', () => {
  it('flushes once for all the chunks of a file', async () => {
    const file = document(join(root, 'one.md'), 'alpha');
    const bulk = vi.spyOn(SQLiteBackend.prototype, 'bulkInsert');
    const single = vi.spyOn(SQLiteBackend.prototype, 'store');
    const flush = vi.spyOn(SQLiteBackend.prototype, 'persist');
    const onChunk = vi.fn();

    const result = await ingestDocument(file, 'shared', root, undefined, { onChunk });

    expect(result.error).toBeUndefined();
    expect(result.chunksIndexed).toBeGreaterThan(1);
    expect(bulk).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(onChunk).toHaveBeenCalledTimes(result.chunksIndexed);
    expect(await chunkRows('alpha')).toBe(result.chunksIndexed);
  });

  it('keeps the other chunks and commits nothing when one row is refused', async () => {
    const file = document(join(root, 'two.md'), 'bravo');
    vi.spyOn(SQLiteBackend.prototype, 'bulkInsert').mockRejectedValue(new Error('refused'));
    const real = SQLiteBackend.prototype.store;
    vi.spyOn(SQLiteBackend.prototype, 'store').mockImplementation(async function (
      this: SQLiteBackend,
      entry,
    ) {
      if (entry.key.endsWith(':1')) throw new Error('disk full (simulated)');
      return real.call(this, entry);
    });

    const result = await ingestDocument(file, 'shared', root);

    expect(result.partial).toBe(true);
    expect(result.chunksIndexed).toBeGreaterThan(0);
    expect(await chunkRows('bravo')).toBe(result.chunksIndexed);
    expect(listDocuments(root, 'shared').map((d) => d.filePath)).not.toContain(file);
  });

  it('reports the files of a folder and each chunk as they are done', async () => {
    const dir = join(root, 'folder');
    mkdirSync(dir);
    const files = ['c', 'd'].map((n) => document(join(dir, `${n}.md`), `charlie-${n}`));
    const onFiles = vi.fn();
    const onChunk = vi.fn();

    const result = await ingestDirectory(dir, 'shared', { rootDir: root, onFiles, onChunk });

    expect(onFiles).toHaveBeenCalledWith(files);
    expect(onChunk).toHaveBeenCalledTimes(result.totalChunks);
  });
});
