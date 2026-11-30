/**
 * What each model costs: download, embedding time and memory, database size and
 * query latency, with the load average the timings were taken under.
 */

import { percentile, readResult } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import type { Segment } from './embed.ab.js';
import { MODELS } from './models.js';
import { f, MODELS_RUN, retrieval, table } from './report-lib.js';

const MB = 1e6;
const mb = (bytes: number | undefined) => (bytes === undefined ? '-' : f(bytes / MB, 0));
const sum = (segments: Segment[], key: 'units' | 'wallMs' | 'cpuMs' | 'vectors') =>
  segments.reduce((n, s) => n + s[key], 0);

function embedRows(): string[][] {
  const rows: string[][] = [];
  for (const model of MODELS_RUN)
    for (const [kind, files] of [
      ['summaries', ['summaries']],
      // A run of first chunks and a later run of the rest are one bill.
      ['bodies', ['bodies-first', 'bodies-all']],
    ] as const) {
      const segments = files.flatMap((x) => readResult<Segment[]>(`cost-${model}-${x}`) ?? []);
      if (!segments.length) continue;
      const units = sum(segments, 'units');
      const long = segments.filter((s) => s.wallMs > 30_000);
      const loads = long.map((s) => s.load.mean1m);
      rows.push([
        model,
        kind,
        String(units),
        String(sum(segments, 'vectors')),
        f(sum(segments, 'wallMs') / units, 2),
        f(sum(segments, 'cpuMs') / units, 2),
        f(sum(segments, 'wallMs') / 60_000, 2),
        String(Math.max(...segments.map((s) => s.peakRssMb))),
        String(segments.at(-1)!.rssAfterLoadMb - segments.at(-1)!.rssBeforeLoadMb),
        loads.length ? `${f(Math.min(...loads), 1)} to ${f(Math.max(...loads), 1)}` : '-',
      ]);
    }
  return rows;
}

export function costTables(): string[] {
  const out = ['### Download and licence', ''];
  out.push(
    ...table(
      ['model', 'repository', 'revision', 'licence', 'download MB'],
      MODELS_RUN.map((m) => [
        m,
        MODELS[m].id,
        MODELS[m].revision.slice(0, 12),
        MODELS[m].license,
        mb(readResult<{ bytes: number }>(`provision-${m}`)?.bytes),
      ]),
    ),
  );
  out.push('### Embedding (4 threads)', '');
  out.push(
    ...table(
      [
        'model',
        'units',
        'texts',
        'vectors',
        'wall ms/text',
        'CPU ms/text',
        'wall min',
        'peak RSS MB',
        'model RSS MB',
        '1-min load',
      ],
      embedRows(),
    ),
  );
  out.push('### Database (audit graph, MB)', '');
  out.push(
    ...table(
      ['model', 'graph', '+ summaries', '+ first body chunks', '+ all body chunks', 'vectors'],
      MODELS_RUN.flatMap((m) => {
        const s = readResult<Record<string, number>>(`sizes-${m}`);
        if (!s) return [];
        return [
          [
            m,
            mb(s.graphBytes),
            mb(s.withSummariesBytes),
            mb(s.withFirstBodiesBytes),
            mb(s.withBodiesBytes),
            `${s.summariesVectors} + ${s.bodiesVectors}`,
          ],
        ];
      }),
    ),
  );
  out.push('### Query latency, ms (p50 / p95)', '');
  const rows: string[][] = [];
  for (const model of ['keyword', ...MODELS_RUN])
    for (const split of ['dev', 'test']) {
      const r = retrieval(model, split);
      if (!r) continue;
      const cell = (name: string) =>
        r.timing[name]
          ? `${f(percentile(r.timing[name], 50), 1)} / ${f(percentile(r.timing[name], 95), 1)}`
          : '-';
      const dim = MODELS[model]?.dim;
      rows.push([
        model,
        split,
        cell('embed'),
        cell(`scanSummary/${dim}`),
        cell(`scanBody/${dim}`),
        model === 'keyword' ? cell('search') : cell('search/S'),
        model === 'keyword' ? '-' : cell('search/S+B'),
        `${r.load.start[0]} to ${r.load.end[0]}`,
        String(r.memory.peak),
      ]);
    }
  out.push(
    ...table(
      [
        'model',
        'split',
        'query embed',
        'summary scan',
        'body scan',
        'fused search, S',
        'fused search, S+B',
        '1-min load',
        'peak RSS MB',
      ],
      rows,
    ),
  );
  return out;
}
