/**
 * Builds the two graphs from the commit the accuracy gate pins: the repository
 * as it was (`audit`), and a copy with the docstring targets' comments blanked
 * (`stripped`); then writes the queries with their splits.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  load,
  readResult,
  timed,
  writeResult,
} from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { AUDIT_COMMIT } from '../accuracy-gate/repo.js';
import { type CorpusName, docstringQueries, docstringTargets, goldQueries, stripComments } from './queries.js';
import { corpusDir, dbFile, openCorpus, unitsOf } from './units.js';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));

function extract(root: string): void {
  const git = { cwd: PACKAGE, maxBuffer: 1 << 30 };
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], git).toString().trim();
  const archive = execFileSync('git', ['archive', AUDIT_COMMIT], { ...git, cwd: top });
  execFileSync('tar', ['-x', '-C', root], { input: archive });
}

async function build(name: CorpusName) {
  const root = corpusDir(name);
  const loadStart = load();
  const t = await timed(() => buildAsync(root, { onProgress: () => {} }));
  expect(t.value.status, JSON.stringify(t.value)).toBe('built');
  const summaries = unitsOf('summaries', name);
  const bodies = unitsOf('bodies', name);
  const db = openCorpus(name);
  const indexed = db.prepare('SELECT COUNT(*) n FROM node_bodies').get() as { n: number };
  db.close();
  // The harness embeds exactly the chunks the product indexes.
  expect(bodies.length).toBe(indexed.n);
  const chars = (xs: { text: string }[]) => xs.reduce((n, u) => n + u.text.length, 0);
  return {
    buildMs: Math.round(t.wallMs),
    buildCpuMs: Math.round(t.cpuMs),
    databaseBytes: statSync(dbFile(name)).size,
    summaries: summaries.length,
    summaryChars: chars(summaries),
    bodies: bodies.length,
    bodyChars: chars(bodies),
    firstBodies: bodies.filter((u) => u.ordinal === 0).length,
    load: { start: loadStart, end: load() },
  };
}

it('builds the corpora and the query splits', async () => {
  if (readResult('queries')) throw new Error('queries.json exists: use a fresh MONOMIND_AB_DIR');
  for (const name of ['audit', 'stripped'] as const)
    if (!existsSync(join(corpusDir(name), 'package.json'))) extract(corpusDir(name));
  const audit = await build('audit');
  const db = openCorpus('audit');
  const targets = docstringTargets(db, corpusDir('audit'));
  db.close();
  const blanked = stripComments(corpusDir('stripped'), targets);
  const stripped = await build('stripped');
  const strippedDb = openCorpus('stripped');
  const present = strippedDb.prepare('SELECT 1 FROM nodes WHERE id = ?');
  const missing = targets.filter((t) => !present.get(t.nodeId));
  strippedDb.close();
  expect(missing.map((t) => t.nodeId)).toEqual([]);
  const queries = [...goldQueries(), ...docstringQueries(targets)];
  writeResult('queries', queries);
  const counts: Record<string, number> = {};
  for (const q of queries)
    counts[`${q.split}/${q.group}`] = (counts[`${q.split}/${q.group}`] ?? 0) + 1;
  const result = { commit: AUDIT_COMMIT, audit, stripped, targets: targets.length, blanked, counts };
  console.log(result);
  writeResult('corpus', result);
});
