import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createTransformersEmbedder } from '../../embeddings/transformers-embedder.js';
import { type EvalCase, type EvalMatch, evaluateRetrieval } from '../../search/eval.js';

// Live-graph retrieval benchmark. Skipped unless MONOGRAPH_EVAL_DB points at a
// built monograph.db of this repository (with vectors from `monomind monograph
// embed` for the semantic variant):
//   MONOGRAPH_EVAL_DB=.monomind/monograph.db \
//   MONOGRAPH_EVAL_HF=<path to @huggingface/transformers/dist/transformers.node.mjs> \
//   MONOGRAPH_EVAL_OUT=/tmp/eval.json  pnpm vitest run eval-live
// MONOGRAPH_EVAL_GOLD points at another gold file (eval/gold-monote.json is for a different repository).
const dbPath = process.env.MONOGRAPH_EVAL_DB;

describe.skipIf(!dbPath)('live retrieval benchmark', () => {
  it('reports recall and MRR: lexical only vs lexical + semantic', async () => {
    const cases = JSON.parse(
      readFileSync(
        process.env.MONOGRAPH_EVAL_GOLD ?? join(__dirname, '../../../eval/gold.json'),
        'utf8',
      ),
    ) as EvalCase[];
    const db = new Database(dbPath as string, { readonly: true });
    const hf = process.env.MONOGRAPH_EVAL_HF;
    const embedder = hf
      ? await createTransformersEmbedder(() => import(pathToFileURL(hf).href))
      : null;
    const summarize = async (e: typeof embedder, match: EvalMatch) => {
      const r = await evaluateRetrieval(db, cases, { k: 10, embedder: e, match });
      const misses = r.results.filter((x) => x.rank === null).map((x) => `${x.kind}: ${x.query}`);
      return { recallAtK: r.recallAtK, mrr: r.mrr, byKind: r.byKind, misses };
    };
    // `lexical`/`fused` keep the substring measure the #682 threshold below was
    // set with; the `exact` pair is the symbol-or-basename measure of #873.
    const out = {
      lexical: await summarize(null, 'substring'),
      fused: embedder ? await summarize(embedder, 'substring') : null,
      lexicalExact: await summarize(null, 'exact'),
      fusedExact: embedder ? await summarize(embedder, 'exact') : null,
    };
    db.close();
    // MONOGRAPH_EVAL_OUT: where to write the comparison (stdout is swallowed by vitest).
    if (process.env.MONOGRAPH_EVAL_OUT)
      writeFileSync(process.env.MONOGRAPH_EVAL_OUT, JSON.stringify(out, null, 1));
    expect(out.lexical.recallAtK).toBeGreaterThan(0);
    // Regression gate for the default gold set only (baseline fused recall@10 0.85, #682).
    if (out.fused && !process.env.MONOGRAPH_EVAL_GOLD) {
      expect(out.fused.recallAtK).toBeGreaterThanOrEqual(0.8);
      expect(out.fused.byKind.exact?.recallAtK ?? 1).toBe(1);
    }
  }, 600_000);
});
