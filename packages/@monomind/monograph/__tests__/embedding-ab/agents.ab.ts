/**
 * Builds the audit corpus again with tool assets, so that it has Agent and
 * Skill nodes, and adds the agent questions on it as the `agents` split. Then
 * embed what it adds (`MG_AB_CORPUS=tools`) and rank (`MG_AB_SPLIT=agents`).
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readResult, writeResult } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { buildAsync } from '../../src/pipeline/orchestrator.js';
import { extract } from './extract.js';
import { rankOf } from './fusion.js';
import { agentQueries, type Query } from './queries.js';
import { corpusDir, openCorpus } from './units.js';

it('builds the tool-asset corpus and its agent questions', async () => {
  const root = corpusDir('tools');
  if (!existsSync(join(root, 'package.json'))) extract(root);
  const result = await buildAsync(root, { includeToolAssets: true, onProgress: () => {} });
  expect(result.status, JSON.stringify(result)).toBe('built');
  const db = openCorpus('tools');
  const nodes = db.prepare('SELECT id, name, file_path filePath, label FROM nodes').all() as {
    id: string;
    name: string;
    filePath: string | null;
    label: string;
  }[];
  db.close();
  const definitions = nodes.filter((n) => n.label === 'Agent' || n.label === 'Skill');
  expect(definitions.length).toBeGreaterThan(0);
  const added = agentQueries();
  // How many questions have a node that would answer them, with and without tool assets.
  const answerable = added.filter((q) => rankOf(nodes, q) !== null).length;
  const audit = openCorpus('audit');
  const plain = audit
    .prepare('SELECT id, name, file_path filePath FROM nodes')
    .all() as typeof nodes;
  audit.close();
  const answerableWithout = added.filter((q) => rankOf(plain, q) !== null).length;
  const others = readResult<Query[]>('queries')!.filter((q) => q.split !== 'agents');
  writeResult('queries', [...others, ...added]);
  const counts = {
    definitions: definitions.length,
    nodes: nodes.length,
    questions: added.length,
    answerable,
    answerableWithout,
  };
  console.log(counts);
  writeResult('corpus-tools', counts);
});
