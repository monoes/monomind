// A store must never drop a distinct memory as a duplicate of a similar one.
//
// The bridge used to run a cosine gate (0.85) on every non-upsert store and
// reported success while writing nothing: the second of two similar sentences
// under different keys, "max 8 attempts" after "max 3 attempts", and "Never
// retry …" after "Retry …" were all lost.
//
// The embedder is replaced by one that returns the same vector for every text
// (cosine 1.0), the worst case for a similarity gate, so no model is needed.

import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../memory/local-embedder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory/local-embedder.js')>()),
  loadLocalEmbedder: async () => async () => new Float32Array(768).fill(1 / Math.sqrt(768)),
}));

import {
  bridgeGetEntry,
  bridgeListEntries,
  bridgeRecordFeedback,
  bridgeStoreEntry,
  bridgeStorePattern,
  shutdownBridge,
} from '../memory/memory-bridge.js';
import { rememberOrgMemory } from '../orgrt/org-memory.js';
import type { OrgDef } from '../orgrt/types.js';
import { tempStoreDir } from './temp-store.js';

const PRIOR_NO_EMBEDDINGS = process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;
delete process.env.MONOMIND_NO_LOCAL_EMBEDDINGS;

const STORE = tempStoreDir('distinct-stores-');
const ORG_ROOT = tempStoreDir('distinct-org-');

afterAll(async () => {
  await shutdownBridge();
  rmSync(STORE, { recursive: true, force: true });
  rmSync(ORG_ROOT, { recursive: true, force: true });
  if (PRIOR_NO_EMBEDDINGS !== undefined)
    process.env.MONOMIND_NO_LOCAL_EMBEDDINGS = PRIOR_NO_EMBEDDINGS;
});

const contents = async (namespace: string, dbPath = STORE) =>
  ((await bridgeListEntries({ namespace, dbPath }))?.entries ?? []).map((e) => e.content);

describe('keyed stores are never deduplicated away', () => {
  it('keeps two similar sentences stored under different keys', async () => {
    const store = (key: string, value: string) =>
      bridgeStoreEntry({ key, value, namespace: 'keyed', dbPath: STORE });
    const first = await store('deploy/staging', 'Deploy to staging with the blue script.');
    const second = await store('deploy/prod', 'Deploy to prod with the blue script.');

    expect(first?.embedding).toBeTruthy();
    expect(second?.success).toBe(true);
    expect(second?.id).not.toBe(first?.id);
    const got = await bridgeGetEntry({ key: 'deploy/prod', namespace: 'keyed', dbPath: STORE });
    expect(got?.entry?.content).toBe('Deploy to prod with the blue script.');
  });
});

describe('unkeyed pattern stores', () => {
  const patterns = [
    'Retry flaky network calls with exponential backoff, max 3 attempts',
    'Retry flaky network calls with exponential backoff, max 8 attempts',
    'Never retry flaky network calls with exponential backoff',
  ];

  it('keeps patterns that differ by a number or a negation', async () => {
    for (const pattern of patterns) {
      const res = await bridgeStorePattern({ pattern, taskType: 'error', dbPath: STORE });
      expect(res?.success).toBe(true);
      expect(res?.duplicate).toBeFalsy();
    }
    const stored = (await contents('patterns')).map((c) => JSON.parse(c).pattern);
    expect(stored.sort()).toEqual([...patterns].sort());
  });

  it('drops only identical normalised text, and returns the surviving text', async () => {
    const before = await contents('patterns');
    const res = await bridgeStorePattern({
      pattern: `  ${patterns[0].replace(' with ', '\n with  ')} `,
      taskType: 'error',
      dbPath: STORE,
    });
    expect(res?.success).toBe(true);
    expect(res?.duplicate).toBe(true);
    expect(res?.survivingText).toBe(patterns[0]);
    const survivor = await bridgeGetEntry({
      key: res!.key!,
      namespace: 'patterns',
      dbPath: STORE,
    });
    expect(survivor?.entry?.id).toBe(res?.id);
    expect(await contents('patterns')).toHaveLength(before.length);
  });

  it('keeps the same text under another task type, and a case difference', async () => {
    const other = await bridgeStorePattern({
      pattern: patterns[0],
      taskType: 'review',
      dbPath: STORE,
    });
    const cased = await bridgeStorePattern({
      pattern: patterns[0].toUpperCase(),
      taskType: 'error',
      dbPath: STORE,
    });
    expect(other?.duplicate).toBeFalsy();
    expect(cased?.duplicate).toBeFalsy();
  });

  it('keeps every feedback record, including similar ones in the same millisecond', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      for (const action of ['edit a.ts', 'edit b.ts']) {
        const res = await bridgeRecordFeedback({
          taskType: 'coder',
          action,
          outcome: 'success',
          dbPath: STORE,
        });
        expect(res?.success).toBe(true);
      }
    } finally {
      now.mockRestore();
    }
    expect(await contents('feedback')).toHaveLength(2);
  });
});

describe('org_remember', () => {
  const def = { name: 'acme', goal: 'ship', roles: [], run_config: {} } as unknown as OrgDef;
  const remember = (content: string) =>
    rememberOrgMemory(ORG_ROOT, 'acme', def, 'lead', content, 'org', 'run-1');

  it('keeps similar memories, and reports the surviving text of an identical one', async () => {
    expect(await remember('The release branch is frozen on Fridays.')).toMatch(/^Remembered/);
    expect(await remember('The release branch is not frozen on Fridays.')).toMatch(/^Remembered/);
    const again = await remember('The release branch is  frozen on Fridays.');
    expect(again).toContain('identical');
    expect(again).toContain('The release branch is frozen on Fridays.');
  });
});
