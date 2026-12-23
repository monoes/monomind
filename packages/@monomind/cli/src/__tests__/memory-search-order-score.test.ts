// `memory search` orders rows by a rank value (vector score and word coverage,
// discounted for age) and showed only the measured score, so a row with a lower
// shown score stood above one with a higher score.
//
// Real backend, fake embedder: text containing "partial" is a weaker semantic
// match (cosine 0.9) than anything else (cosine 1).

import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { searchCommand } from '../commands/memory-crud.js';
import { bridgeStoreEntry, shutdownBridge } from '../memory/memory-bridge.js';
import { withOrderScores } from '../memory/memory-bridge-age.js';
import { output } from '../output.js';
import type { CommandContext } from '../types.js';

vi.mock('../utils/transformers-loader.js', async (orig) => ({
  ...(await orig<typeof import('../utils/transformers-loader.js')>()),
  loadTransformers: async () => ({
    pipeline: async () => async (text: string) => ({
      data: text.includes('partial') ? [0.9, Math.sqrt(0.19)] : [1, 0],
    }),
  }),
}));

const NS = `order-score-${process.pid}`;

beforeAll(async () => {
  await shutdownBridge();
  const root = mkdtempSync(join(tmpdir(), 'mm-order-score-'));
  mkdirSync(join(root, '.monomind'), { recursive: true });
  vi.stubEnv('MONOMIND_CWD', root);
  vi.stubEnv('MONOMIND_NO_LOCAL_EMBEDDINGS', '');
  vi.stubEnv('MONOMIND_RERANKER', '0');
});

afterAll(async () => {
  await shutdownBridge();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Row = { key: string; score: number; rank: number };

describe('memory search', () => {
  it('shows the value its rows are ordered by', async () => {
    await bridgeStoreEntry({ key: 'worded', value: 'zeppelin partial', namespace: NS });
    await bridgeStoreEntry({ key: 'close', value: 'airship', namespace: NS });
    const table = vi.spyOn(output, 'printTable').mockImplementation(() => {});

    const result = await searchCommand.action?.({
      args: [],
      flags: { _: [], query: 'zeppelin', namespace: NS },
      cwd: process.cwd(),
      interactive: false,
    } as unknown as CommandContext);

    const rows = result?.data as Row[];
    // The order is unchanged: the worded entry first, on the lower score.
    expect(rows.map((r) => r.key)).toEqual(['worded', 'close']);
    expect(rows[0].score).toBeLessThan(rows[1].score);
    expect(rows[0].rank).toBeGreaterThan(rows[1].rank);
    const shown = table.mock.calls[0][0];
    expect(shown.columns.map((c) => c.header)).toEqual([
      'Key',
      'Rank',
      'Score',
      'Namespace',
      'Preview',
    ]);
    expect(shown.data).toEqual(rows);
  });
});

describe('withOrderScores', () => {
  const day = 86_400_000;
  const value = (r: { rankScore: number }) => r.rankScore;

  it('discounts old entries as the ranking does', () => {
    const [fresh, old] = withOrderScores(
      [
        { rankScore: 0.8, score: 0.8, namespace: 'notes', _lastUsed: Date.now() },
        { rankScore: 0.9, score: 0.9, namespace: 'notes', _lastUsed: Date.now() - 3650 * day },
      ],
      30,
      value,
    );

    expect(fresh.orderScore).toBeCloseTo(0.8, 5);
    expect(old.orderScore).toBeCloseTo(0.72, 5);
  });

  it('never shows a row above the one before it', () => {
    const rows = withOrderScores(
      [
        { rankScore: 0.5, score: 0.5 },
        { rankScore: 0.7, score: 0.7 },
      ],
      0,
      value,
    );

    expect(rows.map((r) => r.orderScore)).toEqual([0.5, 0.5]);
  });
});
