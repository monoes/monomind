/**
 * Tables from the saved results, for one split at a time. Compare candidates on
 * `MONOMIND_AB_SPLIT=dev` and settle the choice before asking for `test`; only
 * aggregates are printed for either.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'vitest';
import type { Split } from '../../knowledge/eval/golden-set.js';
import { pairedDeltas } from '../retrieval-gate/stats.js';
import { percentile, readResult, resultNames, subDir } from './env.js';
import { downloadBytes, EMBEDDERS, pick } from './models.js';
import { rerankTables } from './report-rerank.js';
import type { Row } from './rows.js';
import { SHIPPED_DENSE_WEIGHT } from './swap-fusion.js';

const split = (process.env.MONOMIND_AB_SPLIT ?? 'dev') as Split;
export const f = (x: number, digits = 3): string => x.toFixed(digits);
export const mb = (bytes: number): string => (bytes / 1e6).toFixed(0);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
export const inSplit = (rows: Row[]): Row[] => rows.filter((r) => r.split === split);

export function table(head: string[], rows: string[][]): string[] {
  return [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).concat('');
}

export const quality = (rows: Row[]): string[] => [
  f(mean(rows.map((r) => r.rr))),
  f(mean(rows.map((r) => r.r1))),
  f(mean(rows.map((r) => r.hit3))),
  f(mean(rows.map((r) => r.r5))),
];

/** `delta (wins/losses, p)` of `rows` over `base` on one metric, paired by id. */
export function against(rows: Row[], base: Row[], metric: 'rr' | 'r5' | 'hit3'): string {
  const byId = new Map(base.map((r) => [r.id, r]));
  const d = pairedDeltas(
    rows.map((r) => r[metric]),
    rows.map((r) => (byId.get(r.id) as Row)[metric]),
  );
  const sign = d.meanDelta > 0 ? '+' : '';
  return `${sign}${f(d.meanDelta)} (${d.wins}/${d.losses}, p=${f(d.p, 4)})`;
}

interface Setting {
  floor?: string;
  denseWeight?: number;
}

const isShipped = (r: Setting) => setting(r) === '';
const setting = (r: Setting) =>
  (r.floor === 'off' ? ' / floor off' : '') +
  ((r.denseWeight ?? SHIPPED_DENSE_WEIGHT) === SHIPPED_DENSE_WEIGHT
    ? ''
    : ` / dense weight ${r.denseWeight}`);

const QUALITY_HEAD = ['MRR@10', 'R@1', 'hit@3', 'R@5'];

interface Golden {
  embedder: string;
  chunks: string;
  floor?: string;
  denseWeight?: number;
  corpus: Record<string, unknown>;
  anchors: { background: number; relevant: number };
  scale: { a: number; b: number };
  ingest: { documents: number; chunks: number; chunkChars: number; wallMs: number; cpuMs: number };
  embed: {
    loadMs: number;
    rssBeforeLoadMb: number;
    rssAfterLoadMb: number;
    documents: { texts: number; chars: number; wallMs: number; cpuMs: number };
    queries: { p50: number; p95: number };
  };
  queryMs: { p50: number; p95: number };
  sizes: { databaseBytes: number; dimensions: number };
  memory: { rss: number; peak: number };
  load: { start: number[]; end: number[] };
  retrievers: Record<string, Row[]>;
}

function goldenTables(): string[] {
  const runs = resultNames('golden-').map((n) => readResult<Golden>(n) as Golden);
  const base = runs.find((r) => r.embedder === 'gte' && r.chunks === 'current' && isShipped(r));
  if (!base) return [];
  const name = (r: Golden) => `${r.embedder} / ${r.chunks}${setting(r)}`;
  const scored = runs.flatMap((r) =>
    Object.entries(r.retrievers).map(([retriever, rows]) => {
      const shipped = base.retrievers[retriever === 'dense' ? 'dense' : 'pipeline'];
      const isBase = r === base;
      // The shipped model under the same fusion setting, to isolate the model.
      const peer = runs.find(
        (p) => p.embedder === 'gte' && p.chunks === 'current' && setting(p) === setting(r),
      );
      return [
        name(r),
        retriever,
        ...quality(inSplit(rows)),
        isBase ? '' : against(inSplit(rows), inSplit(shipped), 'rr'),
        isBase ? '' : against(inSplit(rows), inSplit(shipped), 'r5'),
        peer && peer !== r && retriever === 'pipeline' && !isShipped(r)
          ? against(inSplit(rows), inSplit(peer.retrievers.pipeline), 'rr')
          : '',
      ];
    }),
  );
  const shippedRuns = runs.filter(isShipped);
  const cost = shippedRuns.map((r) => {
    const d = r.embed.documents;
    const per = (ms: number) => (d.texts ? f(ms / d.texts, 0) : 'cached');
    return [
      name(r),
      `${r.ingest.chunks} / ${d.texts}`,
      f(r.ingest.chunkChars / r.ingest.chunks, 0),
      per(d.cpuMs),
      per(d.wallMs),
      `${f(r.embed.queries.p50, 0)} / ${f(r.embed.queries.p95, 0)}`,
      `${f(r.queryMs.p50, 0)} / ${f(r.queryMs.p95, 0)}`,
      `${r.embed.rssBeforeLoadMb} / ${r.embed.rssAfterLoadMb} / ${r.memory.peak}`,
      mb(downloadBytes(pick(EMBEDDERS, r.embedder))),
      `${f(r.sizes.databaseBytes / 1e6, 1)} (${r.sizes.dimensions}d)`,
      `${r.load.start[0]} - ${r.load.end[0]}`,
    ];
  });
  return [
    `## Golden-set subset (${split})`,
    '',
    `corpus: ${JSON.stringify(base.corpus)}`,
    `scales: ${shippedRuns.map((r) => `${name(r)} a=${f(r.scale.a)} b=${f(r.scale.b)} (anchors ${f(r.anchors.background)}/${f(r.anchors.relevant)})`).join('; ')}`,
    '',
    ...table(
      [
        'run',
        'retriever',
        ...QUALITY_HEAD,
        'RR vs shipped',
        'R@5 vs shipped',
        'RR vs gte at this setting',
      ],
      scored,
    ),
    ...table(
      [
        'run',
        'chunks / embedded now',
        'chars per chunk',
        'CPU ms per text',
        'wall ms per text',
        'query embed p50/p95 ms',
        'search p50/p95 ms',
        'RSS MB before/after load/peak',
        'download MB',
        'database MB',
        'load avg',
      ],
      cost,
    ),
  ];
}

interface Gate {
  embedder: string;
  floor?: string;
  denseWeight?: number;
  indexMs: number;
  unanswered: Array<{ split: string; abstained: boolean }>;
  behaviour: Array<{ id: string; holds: boolean; knownFailure?: number; observed: string }>;
  memory: { peak: number };
  load: { start: number[]; end: number[] };
  retrievers: Record<string, Row[]>;
}

function gateTables(): string[] {
  const runs = resultNames('gate-').map((n) => readResult<Gate>(n) as Gate);
  const base = runs.find((r) => r.embedder === 'gte' && isShipped(r));
  const label = (r: Gate) => `${r.embedder}${setting(r)}`;
  if (!base) return [];
  const scored = runs.flatMap((r) =>
    Object.entries(r.retrievers).map(([retriever, rows]) => [
      label(r),
      retriever,
      ...quality(inSplit(rows)),
      r === base || !(retriever === 'pipeline' || retriever === 'dense')
        ? ''
        : against(inSplit(rows), inSplit(base.retrievers[retriever]), 'rr'),
    ]),
  );
  const behaviour = runs.map((r) => {
    const mine = r.unanswered.filter((u) => u.split === split);
    const differs = r.behaviour.filter(
      (c) => c.holds !== base.behaviour.find((b) => b.id === c.id)?.holds,
    );
    return [
      label(r),
      `${mine.filter((u) => u.abstained).length}/${mine.length}`,
      `${r.behaviour.filter((c) => c.holds).length}/${r.behaviour.length}`,
      differs.map((c) => `${c.id}: ${c.holds ? 'holds' : 'fails'}`).join('; ') || 'none',
      f(r.indexMs, 0),
      `${r.load.start[0]} - ${r.load.end[0]}`,
    ];
  });
  return [
    `## #893 gate (${split})`,
    '',
    `${inSplit(base.retrievers.pipeline).length} questions in this split.`,
    '',
    ...table(['embedder', 'retriever', ...QUALITY_HEAD, 'RR vs shipped'], scored),
    ...table(
      [
        'embedder',
        `abstained (${split})`,
        'behaviour cases holding',
        'differs from gte',
        'index ms',
        'load avg',
      ],
      behaviour,
    ),
    `gte query p50: ${f(
      percentile(
        base.retrievers.pipeline.map((r) => r.ms),
        50,
      ),
      0,
    )} ms.`,
    '',
  ];
}

it(`report: ${split}`, () => {
  const text = [...goldenTables(), ...gateTables(), ...rerankTables(split)].join('\n');
  writeFileSync(join(subDir('results'), `tables-${split}.txt`), text);
  process.stdout.write(`\n${text}\n`);
});
