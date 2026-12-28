import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const loadLocalEmbedderSpy = vi.hoisted(() => vi.fn(async () => null));

vi.mock('../memory/local-embedder.js', async (original) => ({
  ...(await original<object>()),
  loadLocalEmbedder: () => loadLocalEmbedderSpy(),
}));

import { createDefaultEntry } from '@monoes/memory';
import { getBackend, shutdownBridge } from '../memory/memory-bridge-backend.js';
import { bridgeDeleteEntry, bridgeGetHNSWStatus } from '../memory/memory-bridge-entries.js';
import {
  bridgeApplyFeedback,
  bridgeRecordAccess,
  bridgeRecordSearch,
  bridgeRecordUsage,
  bridgeSearchUsage,
} from '../memory/memory-bridge-feedback.js';
import {
  bridgeCompactStore,
  bridgeDeleteByKeyPrefix,
  bridgeDiscardDeleted,
  bridgeListKeyGroups,
} from '../memory/memory-bridge-maintenance.js';
import { deleteEntry } from '../memory/memory-crud.js';

describe('non-embedding bridge operations skip loading the local embedder', () => {
  const originalCwd = process.cwd();
  const originalMmCwd = process.env.MONOMIND_CWD;
  const originalNoLocal = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
  let root = '';
  let dbPath = '';

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'mm-skip-emb-')));
    dbPath = join(root, '.monomind', 'memory');
    fs.mkdirSync(dbPath, { recursive: true });
    process.env.MONOMIND_CWD = root;
    delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    process.chdir(root);
  });

  afterAll(async () => {
    await shutdownBridge();
    process.chdir(originalCwd);
    if (originalMmCwd === undefined) delete process.env.MONOMIND_CWD;
    else process.env.MONOMIND_CWD = originalMmCwd;
    if (originalNoLocal === undefined) delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
    else process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = originalNoLocal;
  });

  beforeEach(() => {
    loadLocalEmbedderSpy.mockClear();
  });

  it('never invokes loadLocalEmbedder on delete, usage, maintenance, feedback, or count ops', async () => {
    const backend = await getBackend(dbPath, { loadEmbedder: false });
    expect(backend).toBeTruthy();

    const vec = new Float32Array([0.25, 0.5, -0.75, 0.125]);
    const e1 = createDefaultEntry({
      key: 'doc:group1:chunk0',
      content: 'kept entry with vector',
      namespace: 'default',
    });
    e1.embedding = vec;
    const e2 = createDefaultEntry({
      key: 'doc:group2:chunk0',
      content: 'entry to delete by prefix',
      namespace: 'default',
    });
    const e3 = createDefaultEntry({
      key: 'single-key',
      content: 'entry to delete directly',
      namespace: 'default',
    });
    const e4 = createDefaultEntry({
      key: 'crud-delete-key',
      content: 'entry deleted via memory-crud',
      namespace: 'default',
    });
    const expired = createDefaultEntry({
      key: 'expired-entry-key',
      content: 'already expired entry',
      namespace: 'default',
      expiresAt: Date.now() - 10_000,
    });
    for (const e of [e1, e2, e3, e4, expired]) await backend.store(e);

    loadLocalEmbedderSpy.mockClear();

    await bridgeRecordUsage({ entryIds: [e1.id], dbPath });
    await bridgeRecordAccess({ entryIds: [e1.id], dbPath });
    await bridgeRecordSearch({ surface: 'test', method: 'keyword', zeroHit: false, dbPath });
    await bridgeSearchUsage({ dbPath });
    await bridgeListKeyGroups({ namespace: 'default', prefix: 'doc:', dbPath });
    await bridgeDeleteByKeyPrefix({ namespace: 'default', prefix: 'doc:group2:', dbPath });
    await bridgeDeleteEntry({ key: 'single-key', namespace: 'default', dbPath });
    await bridgeGetHNSWStatus(dbPath);
    await bridgeDiscardDeleted({ erase: false, dbPath });
    await bridgeCompactStore({ apply: false, dbPath });

    const fb = await bridgeApplyFeedback({
      entryIds: [e1.id],
      score: 0.9,
      ledgerKey: 'fb-run-1',
      dbPath,
    });
    expect(fb?.success).toBe(true);
    expect(fb?.applied).toBe(1);

    // Stored vector must remain byte-identical after apply-feedback.
    const reloaded = await backend.get(e1.id);
    expect(Array.from(reloaded.embedding as Float32Array)).toEqual(Array.from(vec));

    // deleteEntry counts remaining entries via bridgeCountEntries (not 100k list).
    const countSpy = vi.spyOn(backend, 'count');
    const delRes = await deleteEntry({ key: 'crud-delete-key', namespace: 'default', dbPath });
    expect(delRes.deleted).toBe(true);
    expect(delRes.remainingEntries).toBe(1);
    expect(countSpy).toHaveBeenCalledWith('default', { excludeExpired: true });

    expect(loadLocalEmbedderSpy).toHaveBeenCalledTimes(0);
  });
});
