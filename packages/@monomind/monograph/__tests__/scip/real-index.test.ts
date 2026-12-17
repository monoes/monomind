/**
 * A index written by the real scip-typescript 0.6.2 (Apache-2.0) for the two
 * files beside it, kept as a fixture (#891): the import is meant for what that
 * indexer writes, and a reader tested only on the encoder of the test could
 * agree with itself and miss the real encoding. The indexer ran with a
 * `package.json` named `fixture` and a `tsconfig.json` of `nodenext` modules.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { decodeDocuments, decodeMetadata } from '../../src/scip/decode.js';
import { importScip } from '../../src/scip/index.js';
import { closeDb, openDb } from '../../src/storage/db.js';

const fixture = fileURLToPath(new URL('../fixtures/scip/', import.meta.url));
const bytes = readFileSync(join(fixture, 'index.scip'));

describe('an index written by scip-typescript', () => {
  it('decodes: tool, documents and the lines of the references', () => {
    expect(decodeMetadata(bytes)).toMatchObject({ toolName: 'scip-typescript', toolVersion: '0.6.2' });
    const docs = [...decodeDocuments(bytes)];
    expect(docs.map((d) => d.relativePath)).toEqual(['src/a.ts', 'src/b.ts']);
    const calls = docs[1]?.occurrences.filter((o) => o.symbol.endsWith('/helper().') && o.roles === 0);
    expect(calls?.map((o) => o.line)).toEqual([0, 2, 5]);
  });

  it('confirms the calls tree-sitter found and adds nothing it already has', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mg-scip-real-'));
    try {
      cpSync(join(fixture, 'src'), join(root, 'src'), { recursive: true });
      await buildAsync(root, { codeOnly: true });
      const db = openDb(join(root, '.monomind', 'monograph.db'));
      try {
        expect(importScip(db, bytes)).toEqual({
          tool: 'scip-typescript 0.6.2',
          documents: 2,
          documentsNotInGraph: 0,
          references: 9,
          pairs: 6,
          added: 0,
          fileLevelSkipped: 1, // the names of the import statement
          confirmed: 5,
          unconfirmed: 0,
          upgraded: 5,
          replaced: 0,
          unresolvedSymbol: 0,
          unresolvedDefinition: 2, // a parameter and a module, which the graph has no node for
        });
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
