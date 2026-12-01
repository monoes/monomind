/**
 * What gets embedded: the summaries the product embeds today (cut at 400
 * characters, as `embedPending` cuts them) and the body chunks the keyword body
 * lane indexes (#886), cut by the same function.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import Database from 'better-sqlite3';
import { abDir, subDir } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { isSupportedExtension } from '../../src/parsers/loader.js';
import { bodiesByOwner, type OwnerSpan } from '../../src/search/body-chunks.js';
import { CODE_SCOPE_LABELS } from '../../src/search/hybrid-query.js';
import { indexTerms } from '../../src/search/identifier-terms.js';
import { type CorpusName, groupBy } from './queries.js';

export const SUMMARY_CHARS = 400;
export const CORPORA: CorpusName[] = ['audit', 'stripped'];
export type UnitKind = 'summaries' | 'bodies';

export interface Unit {
  nodeId: string;
  /** 0 for a summary and for a node's first body chunk. */
  ordinal: number;
  text: string;
  /** Key of the text in the vector store. */
  hash: string;
}

export const corpusDir = (name: CorpusName): string => subDir('corpus', name);
export const dbFile = (name: CorpusName): string =>
  join(abDir(), 'corpus', name, '.monomind', 'monograph.db');
export const openCorpus = (name: CorpusName): Database.Database =>
  new Database(dbFile(name), { readonly: true });

export const textHash = (text: string): string => createHash('sha1').update(text).digest('hex');

function unit(nodeId: string, ordinal: number, text: string): Unit {
  return { nodeId, ordinal, text, hash: textHash(text) };
}

export function summaryUnits(db: Database.Database): Unit[] {
  const rows = db.prepare('SELECT node_id nodeId, text FROM node_summaries_fts').all() as {
    nodeId: string;
    text: string;
  }[];
  return rows.map((r) => unit(r.nodeId, 0, r.text.slice(0, SUMMARY_CHARS)));
}

interface Row {
  id: string;
  label: string;
  name: string;
  file: string;
  startLine: number | null;
  endLine: number | null;
}

/** The chunks `summariesPhase` puts in the body index, with their text as written. */
export function bodyUnits(db: Database.Database, root: string): Unit[] {
  const labels = [...CODE_SCOPE_LABELS, 'Document'];
  const rows = db
    .prepare(
      `SELECT id, label, name, file_path file, start_line startLine, end_line endLine FROM nodes
       WHERE label IN (${labels.map(() => '?').join(',')}) AND file_path IS NOT NULL
       ORDER BY file_path`,
    )
    .all(...labels) as Row[];
  const units: Unit[] = [];
  for (const [file, all] of groupBy(rows, (r) => r.file)) {
    const list = all.filter((r) => r.label !== 'Document' && !/\.(md|mdx)$/i.test(file));
    if (!list.length || !isSupportedExtension(extname(file).toLowerCase())) continue;
    let lines: string[];
    try {
      lines = readFileSync(join(root, file), 'utf8').split('\n');
    } catch {
      continue;
    }
    const spans: OwnerSpan[] = list.flatMap((r) =>
      r.startLine && r.endLine ? [{ ...r, startLine: r.startLine, endLine: r.endLine }] : [],
    );
    const known = new Set(list.map((r) => r.id));
    const fileId = list.find((r) => r.label === 'File')?.id ?? null;
    const seen = new Map<string, number>();
    for (const chunk of bodiesByOwner(lines, spans, fileId)) {
      if (!known.has(chunk.nodeId) || !indexTerms(chunk.text)) continue;
      const ordinal = seen.get(chunk.nodeId) ?? 0;
      seen.set(chunk.nodeId, ordinal + 1);
      units.push(unit(chunk.nodeId, ordinal, chunk.text));
    }
  }
  return units;
}

/** `MG_AB_BODIES=first` restricts a run to each node's first body chunk. */
export const bodiesWanted = (): 'all' | 'first' =>
  process.env.MG_AB_BODIES === 'first' ? 'first' : 'all';

export function unitsOf(kind: UnitKind, name: CorpusName): Unit[] {
  const db = openCorpus(name);
  try {
    if (kind === 'summaries') return summaryUnits(db);
    const units = bodyUnits(db, corpusDir(name));
    return bodiesWanted() === 'first' ? units.filter((u) => u.ordinal === 0) : units;
  } finally {
    db.close();
  }
}
