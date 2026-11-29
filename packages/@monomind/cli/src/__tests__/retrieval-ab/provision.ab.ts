/**
 * The only step that uses the network: fetch the pinned model files into
 * `<MONOMIND_AB_DIR>/models`, load each model once, and check that it ranks an
 * obvious pair correctly.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { ETTIN_HEAD_FILES } from '../../memory/reranker-head.js';
import { loadTransformers } from '../../utils/transformers-loader.js';
import { loadEmbed } from './embed-model.js';
import { modelsDir, writeResult } from './env.js';
import { downloadBytes, EMBEDDERS, pick, RERANKERS, type RerankerSpec } from './models.js';
import { ettinHeadDir, loadScorer } from './scorer.js';

const wanted = (name: string, all: string[]) =>
  process.env[name] ? (process.env[name] as string).split(',') : all;

const QUERY = 'Which planet is known as the Red Planet?';
const RIGHT = 'Mars, known for its reddish appearance, is often referred to as the Red Planet.';
const WRONG = 'A cross-encoder reorders search results when its weights are present.';

async function runtime() {
  const hf = await loadTransformers({ install: false });
  hf.env.cacheDir = modelsDir();
  return hf;
}

const size = (spec: Parameters<typeof downloadBytes>[0]) =>
  `${(downloadBytes(spec) / 1e6).toFixed(0)} MB`;

for (const key of wanted('MONOMIND_AB_PROVISION_EMBEDDERS', Object.keys(EMBEDDERS)))
  it(`embedder ${key}`, async () => {
    const spec = pick(EMBEDDERS, key);
    const hf = await runtime();
    const embed = await loadEmbed(hf, spec, true);
    const q = await embed(spec.queryPrefix + QUERY);
    const cosine = async (text: string) =>
      (await embed(spec.documentPrefix + text)).reduce((sum, x, i) => sum + x * q[i], 0);
    const scores = { dims: q.length, right: await cosine(RIGHT), wrong: await cosine(WRONG) };
    console.log(key, scores, size(spec));
    writeResult(`provision-embedder-${key}`, { ...spec, ...scores });
    expect(scores.right).toBeGreaterThan(scores.wrong);
  });

async function fetchHead(spec: RerankerSpec): Promise<void> {
  for (const file of ETTIN_HEAD_FILES) {
    const url = `https://huggingface.co/${spec.id}/resolve/${spec.revision}/${file}`;
    const res = await fetch(url);
    expect(res.ok, `${res.status} ${url}`).toBe(true);
    const dest = join(ettinHeadDir(), file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  }
}

for (const key of wanted('MONOMIND_AB_PROVISION_RERANKERS', Object.keys(RERANKERS)))
  it(`reranker ${key}`, async () => {
    const spec = pick(RERANKERS, key);
    if (spec.kind === 'ettin-head') await fetchHead(spec);
    const score = await loadScorer(await runtime(), spec, true);
    const scores = { right: await score(QUERY, RIGHT), wrong: await score(QUERY, WRONG) };
    console.log(key, scores, size(spec));
    writeResult(`provision-reranker-${key}`, { ...spec, ...scores });
    expect(scores.right).toBeGreaterThan(scores.wrong);
  });
