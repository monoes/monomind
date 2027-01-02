#!/usr/bin/env node
// Summary of localisation eval ledgers (#892): per-arm Acc@k, tokens, cost and
// graph tool adoption, then each arm paired with a base arm over the same
// tasks (exact McNemar on Acc@5; bootstrap 95% CIs of the mean difference).
// Reads JSONL ledgers written by run.mjs; spends nothing.
//
//   node tests/eval/loc/report.mjs r1.jsonl [r2.jsonl ...] [--base grep] [--json]
import { readFileSync } from 'node:fs';
import { bootstrapMeanCI, mcnemar, wilson } from './lib.mjs';

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const base = opt('--base', 'grep');
const files = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--base');
const rows = files.flatMap((f) =>
  readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l)),
);

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const rate = (rs, f) => {
  const k = rs.filter(f).length;
  return { k, n: rs.length, ...wilson(k, rs.length) };
};
const acc = (r, kind, k, m) => !!r.score?.[kind]?.[k]?.[m];

export function summarize(rs) {
  const arms = {};
  for (const arm of [...new Set(rs.map((r) => r.arm))]) {
    const a = rs.filter((r) => r.arm === arm);
    arms[arm] = {
      n: a.length,
      parsed: rate(a, (r) => r.score?.parsed),
      fileAcc1: rate(a, (r) => acc(r, 'file', 1, 'all')),
      fileAcc5: rate(a, (r) => acc(r, 'file', 5, 'all')),
      fileAcc10: rate(a, (r) => acc(r, 'file', 10, 'all')),
      fileHit1: rate(a, (r) => acc(r, 'file', 1, 'any')),
      fileHit5: rate(a, (r) => acc(r, 'file', 5, 'any')),
      funcAcc5: rate(
        a.filter((r) => r.score?.func?.[5]),
        (r) => acc(r, 'func', 5, 'all'),
      ),
      funcHit5: rate(
        a.filter((r) => r.score?.func?.[5]),
        (r) => acc(r, 'func', 5, 'any'),
      ),
      tokensMean: mean(a.map((r) => r.tokens).filter(Number.isFinite)),
      tokensMedian: median(a.map((r) => r.tokens).filter(Number.isFinite)),
      outputTokensMean: mean(a.map((r) => r.usage?.output_tokens).filter(Number.isFinite)),
      costMean: mean(a.map((r) => r.costUsd).filter(Number.isFinite)),
      costTotal: a.reduce((s, r) => s + (r.chargedUsd ?? 0), 0),
      turnsMean: mean(a.map((r) => r.numTurns).filter(Number.isFinite)),
      wallMsMedian: median(a.map((r) => r.wallMs)),
      toolCallsMean: mean(a.map((r) => r.tools?.total ?? 0)),
      graphAdoption: rate(a, (r) => (r.tools?.graph ?? 0) > 0),
      graphCallsMean: mean(a.map((r) => r.tools?.graph ?? 0)),
      hintLinesMean: mean(a.map((r) => r.hintLines ?? 0)),
      hintBlocksMean: mean(a.map((r) => r.hintBlocks ?? 0)),
      errors: a.filter((r) => r.error).length,
      graphToolsUsed: countTools(a),
    };
  }
  return arms;
}

function countTools(a) {
  const c = {};
  for (const r of a)
    for (const [name, n] of Object.entries(r.tools?.byName ?? {}))
      if (name.startsWith('mcp__monomind__')) c[name.slice(15)] = (c[name.slice(15)] ?? 0) + n;
  return c;
}

/** Per task, the mean over reps of a per-trial value, for every arm. */
function perTask(rs, arm, f) {
  const m = new Map();
  for (const r of rs.filter((x) => x.arm === arm)) {
    const v = f(r);
    if (!Number.isFinite(v)) continue;
    if (!m.has(r.task)) m.set(r.task, []);
    m.get(r.task).push(v);
  }
  return new Map([...m].map(([t, vs]) => [t, mean(vs)]));
}

export function paired(rs, armA, armB) {
  const metrics = {
    fileAcc5: (r) => (acc(r, 'file', 5, 'all') ? 1 : 0),
    fileHit5: (r) => (acc(r, 'file', 5, 'any') ? 1 : 0),
    funcHit5: (r) => (r.score?.func?.[5] ? (acc(r, 'func', 5, 'any') ? 1 : 0) : Number.NaN),
    tokens: (r) => r.tokens,
    costUsd: (r) => r.costUsd,
  };
  const out = {};
  for (const [name, f] of Object.entries(metrics)) {
    const a = perTask(rs, armA, f);
    const b = perTask(rs, armB, f);
    const common = [...a.keys()].filter((t) => b.has(t));
    out[name] = bootstrapMeanCI(common.map((t) => b.get(t) - a.get(t)));
    if (name === 'fileAcc5' || name === 'fileHit5') {
      // McNemar on single-rep (or majority) outcomes
      let onlyA = 0;
      let onlyB = 0;
      for (const t of common) {
        const x = a.get(t) >= 0.5;
        const y = b.get(t) >= 0.5;
        if (x && !y) onlyA++;
        if (y && !x) onlyB++;
      }
      out[name].mcnemar = mcnemar(onlyA, onlyB);
    }
  }
  return out;
}

const pct = (r) =>
  r.rate == null
    ? 'n/a'
    : `${(100 * r.rate).toFixed(0)}% [${(100 * r.lo).toFixed(0)}-${(100 * r.hi).toFixed(0)}] (${r.k}/${r.n})`;
const f2 = (x, d = 2) => (x == null ? 'n/a' : x.toFixed(d));
const ci = (c, s = 1, d = 2) =>
  c.mean == null ? 'n/a' : `${f2(c.mean * s, d)} [${f2(c.lo * s, d)}, ${f2(c.hi * s, d)}]`;

const S = summarize(rows);
if (argv.includes('--json')) {
  const P = Object.fromEntries(
    Object.keys(S)
      .filter((a) => a !== base)
      .map((a) => [a, paired(rows, base, a)]),
  );
  console.log(JSON.stringify({ arms: S, pairedVs: { base, arms: P } }, null, 2));
} else {
  console.log(
    `${rows.length} trials, ${new Set(rows.map((r) => r.task)).size} tasks, spent $${rows.reduce((s, r) => s + (r.chargedUsd ?? 0), 0).toFixed(2)}\n`,
  );
  console.log(
    '| arm | n | file Acc@1 | file Acc@5 | file hit@5 | func hit@5 | tokens (mean / median) | cost/trial | graph adoption | graph calls | hint lines | hint blocks |',
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [arm, s] of Object.entries(S))
    console.log(
      `| ${arm} | ${s.n} | ${pct(s.fileAcc1)} | ${pct(s.fileAcc5)} | ${pct(s.fileHit5)} | ${pct(s.funcHit5)} | ${f2(s.tokensMean / 1000, 0)}k / ${f2(s.tokensMedian / 1000, 0)}k | $${f2(s.costMean, 3)} | ${pct(s.graphAdoption)} | ${f2(s.graphCallsMean, 1)} | ${f2(s.hintLinesMean, 1)} | ${f2(s.hintBlocksMean, 1)} |`,
    );
  console.log(
    `\nPaired with ${base} over common tasks (difference = arm - ${base}; bootstrap 95% CI; exact McNemar):\n`,
  );
  console.log(
    '| arm | file Acc@5 diff | McNemar p (b/c) | file hit@5 diff | McNemar p | tokens diff (k) | cost diff ($) |',
  );
  console.log('|---|---|---|---|---|---|---|');
  for (const arm of Object.keys(S).filter((a) => a !== base)) {
    const p = paired(rows, base, arm);
    console.log(
      `| ${arm} | ${ci(p.fileAcc5)} | ${f2(p.fileAcc5.mcnemar.p)} (${p.fileAcc5.mcnemar.b}/${p.fileAcc5.mcnemar.c}) | ${ci(p.fileHit5)} | ${f2(p.fileHit5.mcnemar.p)} | ${ci(p.tokens, 1 / 1000, 0)} | ${ci(p.costUsd, 1, 3)} |`,
    );
  }
  console.log('\nGraph tools called:');
  for (const [arm, s] of Object.entries(S))
    if (Object.keys(s.graphToolsUsed).length)
      console.log(`- ${arm}: ${JSON.stringify(s.graphToolsUsed)}`);
}
