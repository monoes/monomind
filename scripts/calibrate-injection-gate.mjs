#!/usr/bin/env node
/**
 * Calibrates the Second Brain injection floors (#900) on the retrieval gate's
 * prompts, with the local embedding model, and reports what each floor gives:
 * precision, recall and abstention. Free to run: no paid model, no network
 * once the weights are on disk (`monomind doc eval --provision-model`).
 *
 *   node scripts/calibrate-injection-gate.mjs [--from <injection.json>] [--json]
 *
 *   --from FILE   a report written by the injection gate with the real model
 *                 (MONOMIND_RETRIEVAL_GATE_OUT=<dir>, file `injection.json`).
 *                 Without it the script runs the gate itself, with the real
 *                 model, in a temporary directory.
 *   --json        print the result as JSON
 *
 * The rule, the same for both scores: the floor is the lowest value, rounded up
 * to 0.01, that no dev-split prompt without an answer (off-topic or near miss)
 * reached with any of its document hits. Nothing from the test split is used.
 * `fused` is 0.6 x cosine + 0.4 x query coverage, the rank formula without usage
 * feedback (FUSED_INJECTION_FLOOR); `cosine` is the vector floor
 * (INJECTION_FLOORS.semantic).
 *
 * Per split: `injected` prompts are those whose first document hit reaches the
 * floor; `right` is an answerable prompt whose first hit is a relevant document;
 * precision is right / injected; recall is right / answerable; abstention is the
 * share of prompts without an answer that get nothing.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'packages', '@monomind', 'cli');
const GATE_TEST = 'src/__tests__/knowledge-injection-gate.test.ts';

const DENSE_WEIGHT = 0.6;
/** What the rank formula assumes for a hit the vector path did not return. */
const UNSCORED_DENSE = 0.5;

/** The rank formula on the unblended cosine and the query coverage. */
export function fusedScore(hit) {
  return DENSE_WEIGHT * (hit.cosine ?? UNSCORED_DENSE) + (1 - DENSE_WEIGHT) * (hit.coverage ?? 0);
}

const SCORES = {
  fused: fusedScore,
  cosine: (hit) => hit.cosine ?? 0,
};

/** The document hits of a prompt's semantic search, first hit first, with their score. */
export function scoreHits(prompt, kind) {
  return (prompt.evidence?.semantic ?? [])
    .filter((hit) => hit.surface === 'document')
    .map((hit) => ({ doc: hit.doc, score: SCORES[kind](hit) }));
}

const isAnswerable = (prompt) => prompt.kind === 'answerable';
const ceilToHundredth = (x) => Math.round((Math.floor(x * 100 + 1e-9) + 1) * 1e4) / 1e6;

/**
 * The floor for `kind` on the dev split, and the best score it was set above;
 * 0 when no dev prompt without an answer found a hit.
 */
export function calibrate(prompts, kind) {
  const scores = prompts
    .filter((p) => p.split === 'dev' && !isAnswerable(p))
    .flatMap((p) => scoreHits(p, kind).map((h) => h.score));
  if (!scores.length) return { floor: 0, bestWithoutAnswer: null };
  const best = Math.max(...scores);
  return { floor: ceilToHundredth(best), bestWithoutAnswer: best };
}

const ratio = (n, of) => (of ? n / of : null);

/** What a floor gives on `split` ('dev', 'test' or 'all'). */
export function metricsAt(prompts, kind, floor, split) {
  const chosen = prompts.filter((p) => split === 'all' || p.split === split);
  let right = 0;
  let wrong = 0;
  let falseInjections = 0;
  let injected = 0;
  for (const p of chosen) {
    const first = scoreHits(p, kind)[0];
    if (!first || first.score < floor) continue;
    injected++;
    if (!isAnswerable(p)) falseInjections++;
    else if (p.relevant.includes(first.doc)) right++;
    else wrong++;
  }
  const answerable = chosen.filter(isAnswerable).length;
  const negatives = chosen.length - answerable;
  return {
    split,
    prompts: chosen.length,
    answerable,
    negatives,
    injected,
    right,
    wrong,
    falseInjections,
    precision: ratio(right, injected),
    recall: ratio(right, answerable),
    abstention: ratio(negatives - falseInjections, negatives),
  };
}

/** Floor, metrics per split and a sweep of floors, for one kind of score. */
export function report(prompts, kind) {
  const { floor, bestWithoutAnswer } = calibrate(prompts, kind);
  const at = (f, split) => metricsAt(prompts, kind, f, split);
  const grid = [];
  for (let f = 0.6; f <= 0.9001; f += 0.02) grid.push(Math.round(f * 100) / 100);
  return {
    kind,
    floor,
    bestWithoutAnswer,
    dev: at(floor, 'dev'),
    test: at(floor, 'test'),
    all: at(floor, 'all'),
    sweep: grid.map((f) => ({ floor: f, ...at(f, 'all') })),
  };
}

const pct = (x) => (x === null ? '-' : `${(100 * x).toFixed(0)}%`);

const row = (m) =>
  `| ${m.split} | ${m.right}/${m.answerable} (${pct(m.recall)}) | ${m.wrong} | ` +
  `${m.falseInjections}/${m.negatives} | ${pct(m.precision)} | ${pct(m.abstention)} |`;

function text(result) {
  const lines = [`Injection gate calibration (${result.prompts} prompts, ${result.model})`, ''];
  for (const kind of ['fused', 'cosine']) {
    const r = result[kind];
    lines.push(
      `${kind}: floor ${r.floor.toFixed(2)} (best dev prompt without an answer: ` +
        `${r.bestWithoutAnswer === null ? 'none' : r.bestWithoutAnswer.toFixed(4)})`,
      '',
      '| split | right / answerable (recall) | wrong | injected without an answer | precision | abstention |',
      '|---|---|---|---|---|---|',
      row(r.dev),
      row(r.test),
      row(r.all),
      '',
    );
  }
  lines.push(
    'fused sweep, all prompts:',
    '',
    '| floor | right | wrong | injected without an answer | precision | abstention |',
    '|---|---|---|---|---|---|',
  );
  for (const s of result.fused.sweep)
    lines.push(
      `| ${s.floor.toFixed(2)} | ${s.right}/${s.answerable} | ${s.wrong} | ${s.falseInjections}/${s.negatives} | ${pct(s.precision)} | ${pct(s.abstention)} |`,
    );
  return lines.join('\n');
}

/** Runs the injection gate with the real model; returns the report it wrote. */
function runGate() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'injection-calibration-'));
  try {
    const vitest = path.join(CLI, 'node_modules', 'vitest', 'vitest.mjs');
    const ran = spawnSync(process.execPath, [vitest, 'run', GATE_TEST], {
      cwd: CLI,
      env: {
        ...process.env,
        MONOMIND_RETRIEVAL_GATE_MODEL: 'real',
        MONOMIND_RETRIEVAL_GATE_OUT: out,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const file = path.join(out, 'injection.json');
    if (ran.status !== 0 || !fs.existsSync(file))
      throw new Error(
        'the injection gate did not run with the real model; provision the weights with ' +
          '`node bin/cli.js doc eval --provision-model` in packages/@monomind/cli',
      );
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

function main(argv) {
  const from = argv.indexOf('--from');
  if (from !== -1 && !argv[from + 1]) throw new Error('--from needs a file');
  const data = from === -1 ? runGate() : JSON.parse(fs.readFileSync(argv[from + 1], 'utf8'));
  if (data.realModel !== true)
    throw new Error(
      'this report was made with the stand-in embedder, whose scores say nothing about the ' +
        'real model; run the gate with MONOMIND_RETRIEVAL_GATE_MODEL=real',
    );
  const result = {
    model: 'Alibaba-NLP/gte-modernbert-base q8',
    prompts: data.prompts.length,
    fused: report(data.prompts, 'fused'),
    cosine: report(data.prompts, 'cosine'),
  };
  console.log(argv.includes('--json') ? JSON.stringify(result, null, 2) : text(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`calibrate-injection-gate: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
