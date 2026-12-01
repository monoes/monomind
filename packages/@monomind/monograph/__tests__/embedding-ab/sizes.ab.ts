/**
 * Database size with each model's vectors stored: the audit graph, then its
 * summary vectors in the product's `node_embeddings` table, then the body
 * vectors in a table of the same shape. One scratch file, overwritten.
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { it } from 'vitest';
import { subDir, writeResult } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { poolings } from './encoders.js';
import { MODELS } from './models.js';
import { openCorpus, type Unit, type UnitKind, unitsOf } from './units.js';
import { storeName, VectorStore } from './vector-store.js';

const wanted =
  process.env.MG_AB_MODELS?.split(',') ?? ['arctic', 'potion', 'lateon', 'coderank', 'gemma'];

for (const model of wanted)
  it(`measures the database with ${model} vectors`, async () => {
    const s = MODELS[model];
    const file = join(subDir('sizes'), 'scratch.db');
    const graph = openCorpus('audit');
    await graph.backup(file);
    graph.close();
    const db = new Database(file);
    const size = () => {
      db.exec('VACUUM');
      db.pragma('wal_checkpoint(TRUNCATE)');
      return statSync(file).size;
    };
    db.exec('DROP TABLE IF EXISTS node_body_embeddings');
    db.exec('DELETE FROM node_embeddings');
    db.exec(
      'CREATE TABLE node_body_embeddings (node_id TEXT, ordinal INTEGER, text_hash TEXT, vec BLOB, PRIMARY KEY (node_id, ordinal))',
    );
    const result: Record<string, number> = { graphBytes: size() };
    const fill = (kind: UnitKind, units: Unit[]) => {
      const store = new VectorStore(storeName(model, poolings(s)[0], kind), s.dim);
      const matrix = store.matrix();
      const insert = db.prepare(
        kind === 'summaries'
          ? 'INSERT INTO node_embeddings (node_id, text_hash, vec) VALUES (?, ?, ?)'
          : 'INSERT INTO node_body_embeddings (ordinal, node_id, text_hash, vec) VALUES (?, ?, ?, ?)',
      );
      let vectors = 0;
      db.transaction(() => {
        for (const u of units) {
          if (!store.has(u.hash)) continue;
          const slice = store.slice(u.hash);
          const vec = Buffer.from(
            matrix.buffer,
            matrix.byteOffset + slice.at * s.dim,
            slice.vectors * s.dim,
          );
          const row = [u.nodeId, u.hash.slice(0, 16), vec] as const;
          insert.run(...(kind === 'summaries' ? row : ([u.ordinal, ...row] as const)));
          vectors += slice.vectors;
        }
      })();
      result[`${kind}Vectors`] = vectors;
    };
    fill('summaries', unitsOf('summaries', 'audit'));
    result.withSummariesBytes = size();
    const bodies = unitsOf('bodies', 'audit');
    fill(
      'bodies',
      bodies.filter((u) => u.ordinal === 0),
    );
    result.firstBodyVectors = result.bodiesVectors;
    result.withFirstBodiesBytes = size();
    fill(
      'bodies',
      bodies.filter((u) => u.ordinal > 0),
    );
    result.bodiesVectors += result.firstBodyVectors;
    result.withBodiesBytes = size();
    db.close();
    console.log(model, result);
    writeResult(`sizes-${model}`, result);
  });
