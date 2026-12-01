/**
 * Markdown tables from the saved results. `MG_AB_SPLIT=dev` lists every variant
 * by the dev objective (the mean of the fused MRR@10 on the `natural` and
 * `docstring` dev questions); `MG_AB_SPLIT=test` compares the configurations
 * fixed in choices.ts, and each model's drop-in one, with the shipped ranking.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'vitest';
import { subDir } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { pairedDeltas } from '../../../cli/src/__tests__/retrieval-gate/stats.js';
import { SEMANTIC_RELEVANT_SIMILARITY } from '../../src/search/relevance.js';
import { CHOICES, choose, dropIn, SHIPPED } from './choices.js';
import { costTables } from './report-cost.js';
import { f, MODELS_RUN, retrieval, table } from './report-lib.js';
import type { Ranked } from './retrieve.ab.js';

const split = process.env.MG_AB_SPLIT ?? 'dev';

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const rr = (r: Ranked, lane: 'fused' | 'dense') => (r[lane] ? 1 / (r[lane] as number) : 0);
const mrr = (rows: Ranked[], lane: 'fused' | 'dense' = 'fused') =>
  mean(rows.map((r) => rr(r, lane)));
const recall = (rows: Ranked[], lane: 'fused' | 'dense' = 'fused') =>
  mean(rows.map((r) => (r[lane] ? 1 : 0)));
const of = (rows: Ranked[], ...groups: string[]) => rows.filter((r) => groups.includes(r.group));
const score = (rows: Ranked[], lane: 'fused' | 'dense' = 'fused') =>
  `${f(mrr(rows, lane))} / ${f(recall(rows, lane))}`;
const objective = (rows: Ranked[]) =>
  (mrr(of(rows, 'natural')) + mrr(of(rows, 'docstring'))) / 2;

function devTables(): string[] {
  const out: string[] = [];
  const keyword = retrieval('keyword', split)?.variants.keyword;
  if (keyword)
    out.push(
      `Keyword only: natural ${score(of(keyword, 'natural'))}, docstring ${score(of(keyword, 'docstring'))}, objective ${f(objective(keyword))}`,
      '',
    );
  for (const model of MODELS_RUN) {
    const r = retrieval(model, split);
    if (!r) continue;
    const all = Object.entries(r.variants).sort((a, b) => objective(b[1]) - objective(a[1]));
    const shown = all.slice(0, Number(process.env.MG_AB_TOP) || 10);
    // Every combination at the shipped weight, whatever its place.
    for (const entry of all)
      if (entry[0].endsWith('/w2') && !shown.includes(entry)) shown.push(entry);
    const chosen = choose(
      model,
      all.map(([name, rows]) => [name, objective(rows)]),
    );
    const summariesOnly = all.find(([name]) => name.includes('/S/'))!;
    out.push(`### ${model} (bodies: ${r.bodies}), dev`, '');
    out.push(
      `Chosen by the rule: \`${chosen}\` (${f(objective(r.variants[chosen]))}); ` +
        `best on summaries alone: \`${summariesOnly[0]}\` (${f(objective(summariesOnly[1]))}).`,
      '',
    );
    out.push(
      ...table(
        [
          'variant',
          'objective',
          'natural fused MRR/R@10',
          'docstring fused',
          'natural dense',
          'docstring dense',
        ],
        shown.map(([name, rows]) => [
          name,
          f(objective(rows)),
          score(of(rows, 'natural')),
          score(of(rows, 'docstring')),
          score(of(rows, 'natural'), 'dense'),
          score(of(rows, 'docstring'), 'dense'),
        ]),
      ),
    );
  }
  return out;
}

interface Config {
  label: string;
  rows: Ranked[];
}

function configs(): Config[] {
  const found: Config[] = [];
  const keyword = retrieval('keyword', split)?.variants.keyword;
  if (keyword) found.push({ label: 'keyword only', rows: keyword });
  for (const model of MODELS_RUN) {
    const r = retrieval(model, split);
    if (!r) continue;
    const plain = dropIn(model);
    found.push({
      label: model === 'arctic' ? 'arctic (shipped)' : `${model} drop-in`,
      rows: r.variants[plain],
    });
    for (const [i, choice] of (CHOICES[model] ?? []).entries()) {
      const rows = r.variants[choice.variant];
      if (!rows) throw new Error(`${model}: no variant ${choice.variant}`);
      if (choice.variant !== plain)
        found.push({ label: `${model} ${choice.label}${i ? '' : ' (chosen)'}`, rows });
    }
  }
  return found;
}

const GROUPS = [
  'natural',
  'agent',
  'agent-tools',
  'docstring',
  'cross-plain',
  'exact',
  'cross-exact',
  'ambiguous',
  'doc',
];
/** What the acceptance criterion is judged on, and the other plain-language splits. */
const COMPARED: [string, string[]][] = [
  ['natural', ['natural']],
  ['agent', ['agent']],
  ['natural + agent', ['natural', 'agent']],
  ['docstring', ['docstring']],
  ['cross-plain', ['cross-plain']],
  ['agent-tools', ['agent-tools']],
];

/** The comparisons this split has questions for. */
const compared = (base: Ranked[]) =>
  COMPARED.filter(([, groups]) => groups.every((g) => of(base, g).length));

/** `delta (wins/losses, p)` of `rows` over `base` in each compared group, paired by question. */
function against(rows: Ranked[], base: Ranked[]): string[] {
  return compared(base).map(([, groups]) => {
    const byId = new Map(of(base, ...groups).map((r) => [r.id, r]));
    const mine = of(rows, ...groups);
    const d = pairedDeltas(
      mine.map((r) => rr(r, 'fused')),
      mine.map((r) => rr(byId.get(r.id)!, 'fused')),
    );
    return `${d.meanDelta >= 0 ? '+' : ''}${f(d.meanDelta)} (${d.wins}/${d.losses}, p=${f(d.p)})`;
  });
}

/** What body vectors add to each model: nothing else differs between the two rankings. */
function bodyTable(): string[] {
  const rows: string[][] = [];
  const names = compared(retrieval('arctic', split)!.variants[SHIPPED]).map(([name]) => name);
  for (const model of MODELS_RUN) {
    const r = retrieval(model, split);
    if (!r) continue;
    const plain = dropIn(model);
    for (const combine of ['S+B1', 'S+B']) {
      const withBodies = r.variants[plain.replace('/S/', `/${combine}/`)];
      if (withBodies)
        rows.push([`${model} ${combine}`, ...against(withBodies, r.variants[plain])]);
    }
  }
  return [
    '### Body vectors against the same model on summaries alone (shipped weight)',
    '',
    ...table(['configuration', ...names], rows),
  ];
}

function testTables(): string[] {
  const all = configs();
  const base = retrieval('arctic', split)!.variants[SHIPPED];
  const groups = GROUPS.filter((g) => of(base, g).length);
  const sizes = groups.map((g) => `${g} (${of(base, g).length})`);
  const out: string[] = [];
  for (const [lane, title] of [
    ['fused', 'Fused search, MRR@10 / R@10'],
    ['dense', 'Semantic ranking alone, MRR@10 / R@10'],
  ] as const)
    out.push(
      `### ${title}`,
      '',
      ...table(
        ['configuration', ...sizes],
        all
          .filter((c) => lane === 'fused' || c.label !== 'keyword only')
          .map((c) => [c.label, ...groups.map((g) => score(of(c.rows, g), lane))]),
      ),
    );
  out.push('### Fused MRR@10 against the shipped ranking: delta (wins/losses, p)', '');
  out.push(
    ...table(
      ['configuration', ...compared(base).map(([name]) => name)],
      all.filter((c) => c.rows !== base).map((c) => [c.label, ...against(c.rows, base)]),
    ),
  );
  out.push(...bodyTable());
  out.push(...similarityTable(all.filter((c) => c.rows.every((r) => r.top !== undefined))));
  return out;
}

/** Cosine scales differ by model, and `assessRelevance` has one threshold. */
function similarityTable(all: Config[]): string[] {
  const at = (xs: number[], q: number) => xs[Math.floor((xs.length - 1) * q)];
  return [
    `### Similarity of the nearest node on test questions (relevance threshold ${SEMANTIC_RELEVANT_SIMILARITY})`,
    '',
    ...table(
      ['configuration', '10th percentile', 'median', '90th percentile', 'share at or above'],
      all.map((c) => {
        const top = c.rows.map((r) => r.top as number).sort((a, b) => a - b);
        const above = top.filter((x) => x >= SEMANTIC_RELEVANT_SIMILARITY).length / top.length;
        return [c.label, f(at(top, 0.1)), f(at(top, 0.5)), f(at(top, 0.9)), f(above, 2)];
      }),
    ),
  ];
}

it(`reports the ${split} split`, () => {
  const lines = split === 'cost' ? costTables() : split === 'dev' ? devTables() : testTables();
  const file = join(subDir('reports'), `${split}.md`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
});
