// #884: god nodes are code symbols, never processes, prose or test helpers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, openDb } from '../../src/storage/db.js';
import { insertEdge } from '../../src/storage/edge-store.js';
import { queryGodNodes } from '../../src/storage/god-node-query.js';
import { insertNode } from '../../src/storage/node-store.js';
import type { NodeLabel } from '../../src/types.js';

let dir: string;
let db: ReturnType<typeof openDb>;

/** [id, label, name, path, how many leaf nodes link to it] */
const NODES: Array<[string, NodeLabel, string, string, number]> = [
  ['proc', 'Process', 'runAction', 'src/run.ts', 20],
  ['sec', 'Section', '[Unreleased]', 'CHANGELOG.md', 19],
  ['doc', 'Document', 'CHANGELOG', 'CHANGELOG.md', 18],
  ['helper', 'Function', 'mkdtempSync', 'src/__tests__/tmp-track.ts', 17],
  ['helper2', 'Function', 'makeRepo', 'tests/helpers.ts', 16],
  ['closure', 'Function', '(a, b) => {', 'src/run.ts', 15],
  ['file', 'File', 'types.ts', 'src/types.ts', 14],
  ['tool', 'Tool', 'search', 'src/tools.ts', 13],
  ['cls', 'Class', 'OrgDaemon', 'src/daemon.ts', 12],
  ['fn', 'Function', 'openDb', 'src/db.ts', 11],
];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mg-god-nodes-'));
  db = openDb(join(dir, 'g.db'));
  const add = (id: string, label: NodeLabel, name: string, filePath: string) =>
    insertNode(db, {
      id,
      label,
      name,
      normLabel: name.toLowerCase(),
      filePath,
      startLine: 3,
      isExported: false,
    });
  for (const [id, label, name, path, links] of NODES) {
    add(id, label, name, path);
    for (let i = 0; i < links; i++) {
      add(`${id}_${i}`, 'Folder', 'leaf', 'src');
      insertEdge(db, {
        id: `e_${id}_${i}`,
        sourceId: `${id}_${i}`,
        targetId: id,
        relation: 'CALLS',
        confidence: 'EXTRACTED',
        confidenceScore: 1,
      });
    }
  }
});

afterAll(() => {
  closeDb(db);
  rmSync(dir, { recursive: true, force: true });
});

describe('queryGodNodes', () => {
  it('ranks production code symbols only', () => {
    expect(queryGodNodes(db, 10).map((n) => n.name)).toEqual(['OrgDaemon', 'openDb']);
  });

  it('reports degrees and location', () => {
    expect(queryGodNodes(db, 1)).toEqual([
      {
        id: 'cls',
        label: 'Class',
        name: 'OrgDaemon',
        filePath: 'src/daemon.ts',
        startLine: 3,
        degree: 12,
        inDegree: 12,
        outDegree: 0,
      },
    ]);
  });

  it('can include files', () => {
    expect(queryGodNodes(db, 10, { includeFiles: true }).map((n) => n.name)).toEqual([
      'types.ts',
      'OrgDaemon',
      'openDb',
    ]);
  });
});
