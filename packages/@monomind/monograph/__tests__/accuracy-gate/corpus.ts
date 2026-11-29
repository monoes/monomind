/**
 * The checked-in corpus of the accuracy gate (#873), copied to a temporary
 * directory, indexed twice (fresh, then with nothing changed) and judged by the
 * type checker. Built from the package sources, so a test can seed a fault into
 * a pipeline module and watch the gate fail.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import { getMonographImpact, type MonographImpactResult } from '../../src/mcp-tools/impact.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { computeTruth, type Truth } from './truth.js';

const SOURCES = fileURLToPath(new URL('../../eval/accuracy/fixtures/corpus', import.meta.url));

/** A graph node by file and name; a bare file means its File node. */
export interface Ref {
  file: string;
  name?: string;
}

export interface BuildMeasure {
  ms: number;
  nodes: number;
  edges: number;
}

export interface Corpus {
  root: string;
  db: Database.Database;
  truth: Truth;
  fresh: BuildMeasure;
  noChange: BuildMeasure;
  /** The text of one corpus file. */
  source(file: string): string;
  /** Nodes of a file with this name, Process pseudo-nodes aside. */
  nodes(file: string, name: string): NodeRow[];
  /** `relation` edges between two refs; setup-asserts that both files were indexed. */
  edges(relation: string, from: Ref, to: Ref): { confidence: string }[];
  /** Impact of the one symbol `name` in `file`; setup-asserts that it was indexed. */
  impact(file: string, name: string): MonographImpactResult;
  close(): void;
}

export interface NodeRow {
  id: string;
  label: string;
  start_line: number | null;
  is_exported: number;
}

export async function buildCorpus(): Promise<Corpus> {
  const root = mkdtempSync(`${tmpdir()}/mg-accuracy-`);
  cpSync(SOURCES, root, { recursive: true });
  const dbPath = `${root}/.monomind/monograph.db`;
  const build = async (): Promise<BuildMeasure> => {
    const started = performance.now();
    const result = await buildAsync(root, { onProgress: () => {} });
    const ms = performance.now() - started;
    if (result.status !== 'built') throw new Error(`corpus build: ${result.message}`);
    return { ms, nodes: result.nodes.after, edges: result.edges.after };
  };
  const fresh = await build();
  const noChange = await build();
  const truth = computeTruth(root);
  const db = new Database(dbPath, { readonly: true });

  const nodes = (file: string, name: string): NodeRow[] =>
    db
      .prepare(
        `SELECT id, label, start_line, is_exported FROM nodes
         WHERE file_path = ? AND name = ? AND label != 'Process' ORDER BY start_line`,
      )
      .all(file, name) as NodeRow[];
  const indexed = (file: string): void => {
    const row = db.prepare("SELECT 1 FROM nodes WHERE label = 'File' AND file_path = ?").get(file);
    expect(row, `${file} is not in the corpus graph`).toBeDefined();
  };
  const match = (alias: string, ref: Ref): [string, string[]] =>
    ref.name === undefined
      ? [`${alias}.file_path = ? AND ${alias}.label = 'File'`, [ref.file]]
      : [`${alias}.file_path = ? AND ${alias}.name = ?`, [ref.file, ref.name]];

  return {
    root: truth.workspace.root,
    db,
    truth,
    fresh,
    noChange,
    source: (file) => readFileSync(`${root}/${file}`, 'utf8'),
    nodes,
    edges(relation, from, to) {
      indexed(from.file);
      indexed(to.file);
      const [source, sourceArgs] = match('s', from);
      const [target, targetArgs] = match('t', to);
      return db
        .prepare(
          `SELECT e.confidence FROM edges e
           JOIN nodes s ON s.id = e.source_id JOIN nodes t ON t.id = e.target_id
           WHERE e.relation = ? AND s.label != 'Process' AND ${source} AND ${target}`,
        )
        .all(relation, ...sourceArgs, ...targetArgs) as { confidence: string }[];
    },
    impact(file, name) {
      const found = nodes(file, name).filter((n) => n.label !== 'Variable');
      expect(found.length, `${file} has no node ${name}`).toBeGreaterThan(0);
      return getMonographImpact(db, { name, nodeId: found[0]!.id });
    },
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
