/** #896: superseded document versions crowd out the current one and pile up. */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect } from 'vitest';
import { listDocuments, searchKnowledge } from '../../knowledge/document-pipeline.js';
import { bridgeListEntries, bridgeSearchEntries } from '../../memory/memory-bridge.js';
import type { GateCase } from './gate.js';
import { type GateStore, ingestText, useMode } from './store.js';

const NS = 'knowledge:shared';
/** A fix may keep a bounded history; this is generous for any such bound. */
const MAX_RETAINED_ROWS = 32;
const CURRENT_MARK = 'paging windows';

/**
 * `count` versions of a one-chunk file. The newest one has grown, as edited
 * documents do, so it matches the query less tightly than its predecessors.
 */
async function ingestVersions(store: GateStore, count: number): Promise<void> {
  for (let i = 1; i <= count; i++) {
    const growth =
      i === count
        ? ` It also lists escalation contacts, ${CURRENT_MARK}, the change freeze calendar, ` +
          'dashboard links and the checklist used after every release.'
        : '';
    await ingestText(
      store,
      'runbook.md',
      `# Deploy runbook\n\nThe rollback procedure is owned by the platform team. Revision ${i}.${growth}`,
    );
  }
}

const manyVersionsSearch: GateCase = {
  id: 'versions/320-semantic',
  wants: 'after 320 versions of one file, search returns the current one',
  knownFailure: 896,
  async run(store) {
    await useMode('semantic');
    await ingestVersions(store, 320);
    const hits = await searchKnowledge('who owns the rollback procedure', { rootDir: store.root });
    return {
      holds: hits.some((h) => h.text.includes(CURRENT_MARK)),
      observed: `${hits.length} hit(s)`,
    };
  },
};

const manyVersionsRows: GateCase = {
  id: 'versions/320-retained-rows',
  wants: `after 320 versions of one file, at most ${MAX_RETAINED_ROWS} chunk rows remain`,
  knownFailure: 896,
  async run(store) {
    await useMode('keyword');
    await ingestVersions(store, 320);
    const listed = await bridgeListEntries({ namespace: NS, limit: 1000 });
    const rows = listed?.entries.length ?? 0;
    expect(rows).toBeGreaterThan(0);
    return { holds: rows <= MAX_RETAINED_ROWS, observed: `${rows} rows for 1 live document` };
  },
};

const keywordPath: GateCase = {
  id: 'versions/30-keyword-bridge',
  wants:
    'after 30 versions, the keyword path behind `memory search` and embeddings_search returns the current one',
  knownFailure: 896,
  async run(store) {
    await useMode('keyword');
    await ingestVersions(store, 30);
    const res = await bridgeSearchEntries({ query: 'rollback procedure', namespace: NS, limit: 5 });
    const results = res?.results ?? [];
    return {
      holds: results.some((r) => r.content.includes(CURRENT_MARK)),
      observed: `${results.length} result(s) at limit 5`,
    };
  },
};

const currentAfterEdit: GateCase = {
  id: 'versions/few-keyword',
  wants: 'after a few versions, knowledge search returns only the current one (keyword mode)',
  async run(store) {
    await useMode('keyword');
    await ingestVersions(store, 5);
    const hits = await searchKnowledge('rollback procedure', { rootDir: store.root });
    return {
      holds: hits.length === 1 && hits[0].text.includes(CURRENT_MARK),
      observed: hits.map((h) => h.text.match(/Revision \d+/)?.[0]).join(', ') || 'nothing',
    };
  },
};

const readOnlyReads: GateCase = {
  id: 'versions/reads-leave-metadata-log',
  wants: 'reading the document index never rewrites its metadata log',
  knownFailure: 896,
  async run(store) {
    const dir = path.join(store.root, '.monomind', 'knowledge');
    const log = path.join(dir, 'doc-metadata.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    const record = (i: number) =>
      JSON.stringify({
        filePath: `/docs/${'section/'.repeat(12)}page-${i}.md`,
        contentHash: i.toString(16).padStart(64, '0'),
        chunkCount: 1,
        scope: 'shared',
        indexedAt: '2026-01-01T00:00:00.000Z',
        size: 100,
      });
    fs.writeFileSync(log, `${Array.from({ length: 3800 }, (_, i) => record(i)).join('\n')}\n`);
    const before = fs.statSync(log);
    expect(before.size).toBeGreaterThan(1024 * 1024);
    const inodes = [before.ino];
    for (let i = 0; i < 4; i++) {
      expect(listDocuments(store.root)).toHaveLength(3800);
      inodes.push(fs.statSync(log).ino);
    }
    const rewrites = inodes.filter((ino, i) => i > 0 && ino !== inodes[i - 1]).length;
    return { holds: rewrites === 0, observed: `${rewrites} rewrite(s) in 4 reads` };
  },
};

export const VERSION_CASES: GateCase[] = [
  manyVersionsSearch,
  manyVersionsRows,
  keywordPath,
  currentAfterEdit,
  readOnlyReads,
];
