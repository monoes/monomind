/**
 * Retrieval A/B (#908): embedding model, reranker and chunk prefix, measured on
 * the #893 gate and on the golden-set documents. Not part of any test run: the
 * files are `*.ab.ts`, which no other config includes.
 *
 *   export MONOMIND_AB_DIR=/var/tmp/<dir>     # everything goes here
 *   run() { pnpm exec vitest run -c src/__tests__/retrieval-ab/vitest.ab.config.ts "$1"; }
 *   run provision.ab                          # downloads the models (network)
 *   MONOMIND_AB_EMBEDDER=gte run golden.ab    # first: it fixes the reference scale
 *   MONOMIND_AB_EMBEDDER=granite run golden.ab
 *   MONOMIND_AB_CHUNKS=title-path run golden.ab
 *   MONOMIND_AB_EMBEDDER=gte run gate.ab      # after its golden run
 *   MONOMIND_AB_RERANKER=ettin-fp32 run rerank.ab
 *   MONOMIND_AB_SPLIT=dev run report.ab       # choose on dev, then SPLIT=test
 *   MONOMIND_AB_NO_FLOOR=1 run golden.ab      # diagnostic, saved apart (gate.ab too)
 *   MONOMIND_AB_DENSE_WEIGHT=0.8 run golden.ab  # tuning on dev, saved apart
 *
 * Run one at a time (from packages/@monomind/cli): each process loads one model
 * and uses four threads.
 *
 * HOME, the XDG directories and TMPDIR are moved under MONOMIND_AB_DIR, so no
 * real store is read or written. Nothing is deleted afterwards.
 */

import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const dir = process.env.MONOMIND_AB_DIR;
if (!dir) throw new Error('set MONOMIND_AB_DIR to a scratch directory');
const base = resolve(dir);
process.env.MONOMIND_AB_DIR = base;
const home = join(base, 'home');
const moved: Record<string, string> = {
  HOME: home,
  USERPROFILE: home,
  XDG_DATA_HOME: join(home, 'data'),
  XDG_STATE_HOME: join(home, 'state'),
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_CACHE_HOME: join(home, 'cache'),
  XDG_RUNTIME_DIR: join(home, 'runtime'),
  TMPDIR: join(base, 'tmp'),
};
for (const [name, value] of Object.entries(moved)) {
  mkdirSync(value, { recursive: true, mode: 0o700 });
  process.env[name] = value;
}
for (const name of ['MONOMIND_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MONOMIND_MODEL_CACHE'])
  delete process.env[name];

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('../../..', import.meta.url)),
    include: ['src/__tests__/retrieval-ab/*.ab.ts'],
    environment: 'node',
    pool: 'forks',
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 6 * 60 * 60 * 1000,
    hookTimeout: 6 * 60 * 60 * 1000,
    disableConsoleIntercept: true,
  },
});
