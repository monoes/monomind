/**
 * Knowledge retrieval quality gate, behaviour cases (#893).
 *
 * Runs in the PR gate with a deterministic fake embedder: no model, no network.
 *
 *   MONOMIND_RETRIEVAL_GATE_MODEL=real   use the local embedding model (weights
 *                                        must be on disk; nothing is downloaded)
 *   MONOMIND_RETRIEVAL_GATE_STRICT=1     fail on known failures too
 *   MONOMIND_RETRIEVAL_GATE_OUT=<dir>    also write JSON reports there
 *
 * Retrieval metrics over real questions: knowledge-retrieval-questions.test.ts.
 */

import { vi } from 'vitest';
import { EXCERPT_CASES } from './retrieval-gate/cases-excerpts.js';
import { FACT_CASES } from './retrieval-gate/cases-facts.js';
import { HOOK_CASES } from './retrieval-gate/cases-hook.js';
import { RANKING_CASES } from './retrieval-gate/cases-ranking.js';
import { VERSION_CASES } from './retrieval-gate/cases-versions.js';
import { runCases } from './retrieval-gate/gate.js';

vi.mock('../utils/transformers-loader.js', async (original) => {
  const actual = await original<typeof import('../utils/transformers-loader.js')>();
  if (process.env.MONOMIND_RETRIEVAL_GATE_MODEL === 'real') return actual;
  const { fakeTransformers } = await import('./retrieval-gate/fake-embedder.js');
  return { ...actual, loadTransformers: async () => fakeTransformers() };
});

runCases('knowledge retrieval gate', [
  ...RANKING_CASES,
  ...VERSION_CASES,
  ...EXCERPT_CASES,
  ...FACT_CASES,
  ...HOOK_CASES,
]);
