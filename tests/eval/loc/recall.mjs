#!/usr/bin/env node
// Free: gold-file recall of the answer's files (top k) per arm, for sets where Acc@k
// is at its floor because a task has more gold files than k (#892). Paired with a base arm,
// bootstrap 95% CI over tasks (10,000 resamples, fixed seed).
//   node tests/eval/loc/recall.mjs <ledger.jsonl> [--tasks-file tasks-hard.json] [--base grep] [--k 10]
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const ledger = argv.find((a) => a.endsWith('.jsonl'));
const base = opt('--base', 'grep');
const k = Number(opt('--k', 10));
const tasksOpt = opt('--tasks-file', 'tasks-hard.json');
const tasksPath = existsSync(resolve(tasksOpt)) ? resolve(tasksOpt) : resolve(HERE, tasksOpt);
const raw = JSON.parse(readFileSync(tasksPath, 'utf8'));
const gold = new Map((raw.tasks ?? raw).map((t) => [t.id, t.goldFiles]));
const rows = readFileSync(ledger, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));

/** task -> arm -> mean recall over reps. */
const rec = new Map();
for (const r of rows) {
  const g = gold.get(r.task);
  if (!g?.length) continue;
  const got = new Set((r.answer?.files ?? []).slice(0, k));
  const v = g.filter((f) => got.has(f)).length / g.length;
  const arms = rec.get(r.task) ?? new Map();
  arms.set(r.arm, [...(arms.get(r.arm) ?? []), v]);
  rec.set(r.task, arms);
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
let s = 12345;
const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const arms = [...new Set(rows.map((r) => r.arm))];
console.log(
  `gold-file recall@${k}, mean over tasks; diff vs ${base} with bootstrap 95% CI over tasks`,
);
console.log('| arm | n | recall | diff | CI |\n|---|---|---|---|---|');
for (const arm of arms) {
  const ids = [...rec].filter(([, m]) => m.has(arm) && m.has(base)).map(([id]) => id);
  const a = ids.map((id) => mean(rec.get(id).get(arm)));
  const b = ids.map((id) => mean(rec.get(id).get(base)));
  const d = a.map((x, i) => x - b[i]);
  const bs = [];
  for (let i = 0; i < 10000; i++) bs.push(mean(d.map(() => d[Math.floor(rnd() * d.length)])));
  bs.sort((x, y) => x - y);
  const f = (x) => x.toFixed(3);
  console.log(
    `| ${arm} | ${ids.length} | ${f(mean(a))} | ${arm === base ? '-' : f(mean(d))} | ${arm === base ? '-' : `[${f(bs[250])}, ${f(bs[9749])}]`} |`,
  );
}
