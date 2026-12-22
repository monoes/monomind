/**
 * An incremental sync writes a changed file's rows after all the others, a full
 * build writes them in scan order: what ties must not depend on which.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { processesPhase } from '../../src/pipeline/phases/processes.js';
import type { PipelineContext } from '../../src/pipeline/types.js';
import { searchGraph } from '../../src/search/hybrid-query.js';
import { openDb } from '../../src/storage/db.js';
import { insertNodes } from '../../src/storage/node-store.js';
import type { MonographNode } from '../../src/types.js';

const symbol = (i: number): MonographNode => ({
  id: `sym_${String(i).padStart(2, '0')}`,
  label: 'Function',
  name: `handleThing${String(i).padStart(2, '0')}`,
  normLabel: `handlething${String(i).padStart(2, '0')}`,
  filePath: `src/f${i}.ts`,
  isExported: true,
});
const SYMBOLS = Array.from({ length: 40 }, (_, i) => symbol(i));

const root = mkdtempSync(join(tmpdir(), 'mg-order-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let built = 0;

function graph(nodes: MonographNode[]) {
  const db = openDb(join(root, `${built++}.db`));
  insertNodes(db, nodes);
  return db;
}

describe('ties do not depend on row order', () => {
  it('picks the same processes among equally scored entry points', async () => {
    const chosen = async (nodes: MonographNode[]) => {
      const db = graph(nodes);
      await processesPhase.execute({ db, repoPath: '.' } as PipelineContext, new Map());
      return db.prepare("SELECT name FROM nodes WHERE label = 'Process' ORDER BY name").all();
    };
    expect(await chosen([...SYMBOLS].reverse())).toEqual(await chosen(SYMBOLS));
  });

  it.each(['bm25', 'hybrid'] as const)('returns equal %s hits in the same order', (mode) => {
    const found = (nodes: MonographNode[]) =>
      searchGraph(graph(nodes), 'handleThing', { limit: 5, mode }).map((h) => h.id);
    expect(found([...SYMBOLS].reverse())).toEqual(found(SYMBOLS));
  });
});
