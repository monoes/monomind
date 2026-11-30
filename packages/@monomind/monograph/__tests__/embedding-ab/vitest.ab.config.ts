/**
 * Code-embedding A/B for monograph search (#887): arctic-embed-xs against
 * code-capable local models, over symbol summaries and code bodies, on the
 * repository at the commit the accuracy gate pins. Not part of any test run:
 * the files are `*.ab.ts`, which no other config includes.
 *
 *   export MONOMIND_AB_DIR=/var/tmp/<dir>     # everything goes here
 *   run() { pnpm exec vitest run -c __tests__/embedding-ab/vitest.ab.config.ts "$1"; }
 *   run provision.ab                          # downloads the models (network)
 *   run corpus.ab                             # builds the two graphs and the query splits
 *   MG_AB_MODEL=arctic MG_AB_UNITS=summaries run embed.ab
 *   MG_AB_MODEL=arctic MG_AB_UNITS=bodies run embed.ab
 *   run parity.ab                             # harness ranking = shipped ranking
 *   MG_AB_MODEL=arctic MG_AB_SPLIT=dev run retrieve.ab   # choose on dev ...
 *   MG_AB_SPLIT=dev run report.ab
 *   MG_AB_MODEL=arctic MG_AB_SPLIT=test run retrieve.ab  # ... then test, once
 *   MG_AB_SPLIT=test run report.ab
 *
 * `MG_AB_BODIES=first` embeds and ranks only the first body chunk of each node.
 * Run one at a time (from packages/@monomind/monograph, after `pnpm run build`):
 * each process loads at most one model and uses four threads.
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
  XDG_RUNTIME_DIR: join(home, 'run'),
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
    root: fileURLToPath(new URL('../..', import.meta.url)),
    include: ['__tests__/embedding-ab/*.ab.ts'],
    environment: 'node',
    pool: 'forks',
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 12 * 60 * 60 * 1000,
    hookTimeout: 12 * 60 * 60 * 1000,
    disableConsoleIntercept: true,
  },
});
