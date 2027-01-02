// CLI arg parsing, task loading, report persistence, and safe resume for
// tests/eval/ab/run.mjs (finding 6). Never overwrites an existing report on
// dry-run or mismatched plan; writes atomically via temp file + rename.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isCompletedResult } from './lib.mjs';
import { sliceId } from './real/slices.mjs';

export function parseCliArgs(argv, abDir) {
  const flag = (n) => argv.includes(n);
  const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
  const num = (n, d) => {
    const v = Number(opt(n, d));
    if (!Number.isFinite(v)) throw new Error(`${n} needs a number`);
    return v;
  };
  return {
    execute: flag('--execute'),
    keep: flag('--keep'),
    reps: num('--reps', 3),
    seed: num('--seed', 1),
    runtime: opt('--runtime', 'claude'),
    model: opt('--model'),
    maxTurnsOverride: argv.includes('--max-turns') ? num('--max-turns', 25) : undefined,
    runCapOverride: argv.includes('--run-cap-usd') ? num('--run-cap-usd', 1) : undefined,
    maxUsd: argv.includes('--max-usd') ? num('--max-usd') : null,
    price: { inPerMtok: num('--price-in', 3), outPerMtok: num('--price-out', 15) },
    outFile: opt('--out'),
    tasksDir: resolve(opt('--tasks', join(abDir, 'tasks'))),
    armsFile: resolve(opt('--arms-file', join(abDir, 'arms.json'))),
    armIds: argv.includes('--arms') ? opt('--arms').split(',') : null,
    only: opt('--only'),
    claudeConfigDir: opt('--claude-config-dir'),
  };
}

export function loadTasks(tasksDir, sliceManifest, abDir) {
  const tasks = readdirSync(tasksDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(tasksDir, f), 'utf8')));
  for (const t of tasks) {
    for (const k of ['id', 'fixture', 'prompt', 'check'])
      if (!t[k]) throw new Error(`task ${t.id ?? '?'}: missing "${k}"`);
    const sid = sliceId(t.fixture);
    if (sid && !sliceManifest.slices[sid])
      throw new Error(`task ${t.id}: slice ${sid} is not in real/slices.json`);
    for (const p of sid ? [t.check.overlay] : [t.fixture, t.check.overlay])
      if (!existsSync(resolve(abDir, p))) throw new Error(`task ${t.id}: ${p} does not exist`);
    if (!Array.isArray(t.check.command))
      throw new Error(`task ${t.id}: check.command must be an argv array`);
  }
  return tasks;
}

export const runKey = (taskId, arm, rep) => `${taskId}\0${arm}\0${rep}`;

/** Atomically write a report JSON file so crashes never leave a truncated file. */
export function saveReportAtomic(outFile, report) {
  if (!outFile) return;
  mkdirSync(dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`);
  renameSync(tmp, outFile);
}

/**
 * Inspect an existing `--out` file before starting.
 * - Dry runs ALWAYS refuse to overwrite an existing file.
 * - Execute runs validate that the existing report matches this plan
 *   (schema, runtime, model, reps, seed, arms, planned run keys) and return
 *   `{ prev, priorSpentUsd, doneByKey }` to resume cleanly without re-running
 *   finished runs or resetting `spentUsd`. Mismatches throw without modifying the file.
 */
export function loadResumeReport(outFile, { execute, runtime, model, reps, seed, armIds, plan }) {
  if (!outFile || !existsSync(outFile)) return null;
  if (!execute) {
    throw new Error(
      `refusing to overwrite existing report ${outFile}; omit --out for dry runs or choose a new path`,
    );
  }
  let prev;
  try {
    prev = JSON.parse(readFileSync(outFile, 'utf8'));
  } catch (e) {
    throw new Error(
      `existing report ${outFile} is not valid JSON (${e.message}); refusing to overwrite`,
    );
  }
  if (prev?.schema !== 'monomind.ab-eval/v1' || !Array.isArray(prev.runs)) {
    throw new Error(
      `existing report ${outFile} is not a monomind.ab-eval/v1 report; refusing to overwrite`,
    );
  }
  const mismatches = [];
  if (prev.runtime !== runtime) mismatches.push(`runtime ${prev.runtime} !== ${runtime}`);
  if (prev.model !== (model ?? null)) mismatches.push(`model ${prev.model} !== ${model ?? null}`);
  if (prev.reps !== reps) mismatches.push(`reps ${prev.reps} !== ${reps}`);
  if (prev.seed !== seed) mismatches.push(`seed ${prev.seed} !== ${seed}`);
  const prevArms = Object.keys(prev.arms ?? {})
    .sort()
    .join(',');
  const wantArms = [...armIds].sort().join(',');
  if (prevArms !== wantArms) mismatches.push(`arms [${prevArms}] !== [${wantArms}]`);
  const prevKeys = new Set(prev.runs.map((r) => runKey(r.task, r.arm, r.rep)));
  const wantKeys = new Set(plan.map((r) => runKey(r.task.id, r.arm, r.rep)));
  if (prevKeys.size !== wantKeys.size || [...wantKeys].some((k) => !prevKeys.has(k))) {
    mismatches.push('planned task/arm/rep set differs');
  }
  if (mismatches.length) {
    throw new Error(
      `existing report ${outFile} does not match this plan (${mismatches.join('; ')}); refusing to overwrite`,
    );
  }

  const doneByKey = new Map();
  const priorByKey = new Map();
  let runSpendSum = 0;
  for (const r of prev.runs) {
    const key = runKey(r.task, r.arm, r.rep);
    const charged =
      typeof r.chargedUsd === 'number' && Number.isFinite(r.chargedUsd)
        ? r.chargedUsd
        : typeof r.costUsd === 'number' && Number.isFinite(r.costUsd)
          ? r.costUsd
          : 0;
    const priorCharged =
      typeof r.priorChargedUsd === 'number' && Number.isFinite(r.priorChargedUsd)
        ? r.priorChargedUsd
        : 0;
    runSpendSum += charged + priorCharged;
    if (isCompletedResult(r)) {
      doneByKey.set(key, r);
    } else if (charged + priorCharged > 0 || (r.attempts ?? 0) > 0) {
      const prevAttempts =
        typeof r.attempts === 'number' && r.attempts > 0
          ? r.attempts
          : typeof r.priorAttempts === 'number' && r.priorAttempts > 0
            ? r.priorAttempts
            : charged > 0
              ? 1
              : 0;
      priorByKey.set(key, {
        priorChargedUsd: priorCharged + charged,
        priorAttempts: prevAttempts,
      });
    }
  }
  const recordedSpent =
    typeof prev.spentUsd === 'number' && Number.isFinite(prev.spentUsd) ? prev.spentUsd : 0;
  return {
    prev,
    priorSpentUsd: Math.max(recordedSpent, runSpendSum),
    doneByKey,
    priorByKey,
  };
}
