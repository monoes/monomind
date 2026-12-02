/**
 * Chunks read by key (#907) show only what a search of the same store could
 * return: current versions of indexed documents, rows that have not expired and
 * rows a namespace's opt-in age cut keeps.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const DAY = 86_400_000;
const live = new Set(['live']);
let metadataPresent = true;
let staleDays = new Map<string, number>();

vi.mock('../knowledge/document-index.js', () => ({
  hasKnowledgeMetadata: () => metadataPresent,
  liveContentHashes: () => live,
  isSupersededKey: (key: string, hashes: Set<string>, present: boolean) =>
    key.startsWith('doc:') && present && !hashes.has(key.split(':')[1] ?? ''),
}));
vi.mock('../knowledge/document-sources.js', () => ({
  citeLiveSources: <T>(rows: T[]) => rows,
}));
vi.mock('../memory/memory-bridge-core.js', () => ({
  getAutomemConfig: () => ({ staleDays }),
}));

const { chunkRows } = await import('../knowledge/chunk-rows.js');

type Entry = {
  id: string;
  content: string;
  tags: string[];
  expiresAt?: number;
  updatedAt?: string;
};

function bridgeOf(entries: Record<string, Entry>) {
  const read = vi.fn(async ({ key }: { key: string }) =>
    entries[key] ? { found: true, entry: entries[key] } : { found: false },
  );
  return { bridge: { bridgeGetEntry: read } as never, read };
}

const target = { ns: 'knowledge:shared', root: '/project' };
const entry = (id: string, extra: Partial<Entry> = {}): Entry => ({
  id,
  content: `text ${id}`,
  tags: [],
  ...extra,
});

beforeEach(() => {
  metadataPresent = true;
  staleDays = new Map();
});

describe('chunkRows', () => {
  it('returns a current version of an indexed document', async () => {
    const { bridge } = bridgeOf({ 'doc:live:0': entry('a') });
    const out = await chunkRows(bridge, target, ['doc:live:0']);
    expect(out.results.map((r) => r.key)).toEqual(['doc:live:0']);
  });

  it('skips an earlier or removed version without reading it', async () => {
    const { bridge, read } = bridgeOf({ 'doc:old:0': entry('b'), 'doc:live:0': entry('a') });
    const out = await chunkRows(bridge, target, ['doc:old:0', 'doc:live:0']);
    expect(out.results.map((r) => r.key)).toEqual(['doc:live:0']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('skips every row once the last document was removed', async () => {
    live.clear();
    try {
      const { bridge } = bridgeOf({ 'doc:live:0': entry('a') });
      const out = await chunkRows(bridge, target, ['doc:live:0']);
      expect(out.results).toEqual([]);
    } finally {
      live.add('live');
    }
  });

  it('skips an expired row', async () => {
    const { bridge } = bridgeOf({ 'doc:live:0': entry('a', { expiresAt: Date.now() - 1000 }) });
    expect((await chunkRows(bridge, target, ['doc:live:0'])).results).toEqual([]);
  });

  it('skips a row past the age cut of its namespace and keeps a newer one', async () => {
    staleDays = new Map([['knowledge:shared', 30]]);
    const { bridge } = bridgeOf({
      'doc:live:0': entry('old', { updatedAt: new Date(Date.now() - 31 * DAY).toISOString() }),
      'doc:live:1': entry('new', { updatedAt: new Date(Date.now() - DAY).toISOString() }),
    });
    const out = await chunkRows(bridge, target, ['doc:live:0', 'doc:live:1']);
    expect(out.results.map((r) => r.key)).toEqual(['doc:live:1']);
  });
});
