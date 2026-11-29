/** Reranker tables: pool sizes and passage texts, from the saved scores. */

import type { Split } from '../../knowledge/eval/golden-set.js';
import { percentile, readResult, resultNames } from './env.js';
import { downloadBytes, pick, RERANKERS } from './models.js';
import { against, f, mb, quality, table } from './report.ab.js';
import type { Scored } from './rerank.ab.js';
import { type Pool, type Row, toRow } from './rows.js';

interface Rerank {
  reranker: string;
  loadMs: number;
  rssBeforeLoadMb: number;
  memory: { peak: number };
  load: { start: number[]; end: number[] };
  total: { pairs: number; wallMs: number; cpuMs: number };
  depth: Record<string, number>;
  results: Record<string, Record<string, Scored[]>>;
}

const POOLS = [10, 20, 30, 50];
/** The page a search returns, in chunks. */
const PAGE = 10;
const SHIPPED = { reranker: 'ettin-fp32', mode: 'capped', n: 20 };

/** The first `n` candidates in the order of their scores. */
function reranked(pool: Pool, scored: Scored, n: number): Row {
  const order = pool.candidates
    .slice(0, Math.min(n, scored.scores.length))
    .map((c, i) => ({ ...c, score: scored.scores[i] }))
    .sort((a, b) => b.score - a.score);
  return toRow(
    pool,
    order.slice(0, PAGE),
    scored.ms.slice(0, n).reduce((a, b) => a + b, 0),
  );
}

function pearson(a: number[], b: number[]): number {
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
  const [ma, mb_] = [mean(a), mean(b)];
  let [num, da, db] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb_);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb_) ** 2;
  }
  return num / Math.sqrt(da * db);
}

function parity(a: Rerank, b: Rerank): string[] {
  const rows: string[][] = [];
  for (const [mode, corpora] of Object.entries(b.results))
    for (const [corpus, scored] of Object.entries(corpora)) {
      const other = a.results[mode]?.[corpus];
      if (!other) continue;
      const x = other.flatMap((s) => s.scores);
      const y = scored.flatMap((s) => s.scores);
      const top = (s: Scored) => s.scores.slice(0, 20).indexOf(Math.max(...s.scores.slice(0, 20)));
      const same = scored.filter((s, i) => top(s) === top(other[i])).length;
      rows.push([
        `${b.reranker} vs ${a.reranker}`,
        mode,
        corpus,
        String(x.length),
        f(pearson(x, y), 5),
        f(Math.max(...x.map((v, i) => Math.abs(v - y[i]))), 4),
        `${same}/${scored.length}`,
      ]);
    }
  return table(
    ['pair', 'text', 'corpus', 'pairs', 'Pearson r', 'max score diff', 'same top-1 of 20'],
    rows,
  );
}

export function rerankTables(split: Split): string[] {
  const runs = resultNames('rerank-').map((n) => readResult<Rerank>(n) as Rerank);
  if (!runs.length) return [];
  const out = [`## Rerankers (${split})`, ''];
  for (const corpus of ['golden', 'gate']) {
    const pools = (readResult<Pool[]>(`pools-${corpus}`) ?? []).filter((p) => p.split === split);
    const ids = new Set(pools.map((p) => p.id));
    const rowsOf = (run: Rerank, mode: string, n: number): Row[] | null => {
      const scored = run.results[mode]?.[corpus];
      if (!scored || n > run.depth[mode]) return null;
      const byId = new Map(scored.filter((s) => ids.has(s.id)).map((s) => [s.id, s]));
      return pools.map((p) => reranked(p, byId.get(p.id) as Scored, n));
    };
    const none = pools.map((p) => toRow(p, p.candidates.slice(0, PAGE), 0));
    const shippedRun = runs.find((r) => r.reranker === SHIPPED.reranker);
    const shipped = shippedRun ? rowsOf(shippedRun, SHIPPED.mode, SHIPPED.n) : null;
    const rows = [['none', '', '', ...quality(none), '', '', '']];
    for (const run of runs)
      for (const mode of Object.keys(run.results))
        for (const n of POOLS) {
          const mine = rowsOf(run, mode, n);
          if (!mine) continue;
          const ms = mine.map((r) => r.ms);
          rows.push([
            run.reranker,
            mode,
            String(n),
            ...quality(mine),
            against(mine, none, 'rr'),
            shipped ? against(mine, shipped, 'rr') : '',
            `${f(percentile(ms, 50), 0)} / ${f(percentile(ms, 95), 0)}`,
          ]);
        }
    out.push(
      `### ${corpus}: ${pools.length} questions`,
      '',
      ...table(
        [
          'reranker',
          'text',
          'pool',
          'MRR@10',
          'R@1',
          'hit@3',
          'R@5',
          'RR vs none',
          'RR vs shipped',
          'ms per query p50/p95',
        ],
        rows,
      ),
    );
  }
  out.push(
    ...table(
      [
        'reranker',
        'pairs',
        'CPU ms per pair',
        'wall ms per pair',
        'load ms',
        'RSS MB before/peak',
        'download MB',
        'load avg',
      ],
      runs.map((r) => [
        r.reranker,
        String(r.total.pairs),
        f(r.total.cpuMs / r.total.pairs, 1),
        f(r.total.wallMs / r.total.pairs, 1),
        f(r.loadMs, 0),
        `${r.rssBeforeLoadMb} / ${r.memory.peak}`,
        mb(downloadBytes(pick(RERANKERS, r.reranker))),
        `${r.load.start[0]} - ${r.load.end[0]}`,
      ]),
    ),
  );
  const fp32 = runs.find((r) => r.reranker === 'ettin-fp32');
  const int8 = runs.find((r) => r.reranker === 'ettin-int8');
  if (fp32 && int8) out.push('### Score parity', '', ...parity(fp32, int8));
  return out;
}
