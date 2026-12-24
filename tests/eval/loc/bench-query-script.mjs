#!/usr/bin/env node
// Free benchmark harness for comparing `monomind_query_script` (Opportunity 7)
// against `grep` on `tests/eval/loc/tasks-hard.json` WITHOUT making paid API calls.
//
// Modes:
//   --mode dry-run (default): plans grep vs query-script on tasks-hard.json,
//       computes token & cost estimates from committed ledgers, spends $0,
//       and prints the exact run.mjs command if you later choose to run paid trials.
//   --mode offline: executes a zero-cost deterministic comparison between a
//       literal grep-style baseline and the real `monomind_query_script` isolated
//       worker against a local Monograph index (no LLM calls, $0 spent).
//
// Usage:
//   node tests/eval/loc/bench-query-script.mjs
//   node tests/eval/loc/bench-query-script.mjs --arms grep,graph-lean,query-script --seeds 3
//   node tests/eval/loc/bench-query-script.mjs --json
//   node tests/eval/loc/bench-query-script.mjs --mode offline --only i140 --db .monomind/monograph.db

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planRuns } from '../ab/lib.mjs';
import { estimateRuns, priorsFromLedgers, resolvePrice } from './estimate.mjs';
import { isGoldPath, scoreAnswer } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');

const STOPWORDS = new Set([
  'about',
  'after',
  'again',
  'against',
  'almost',
  'already',
  'also',
  'always',
  'answer',
  'because',
  'before',
  'being',
  'between',
  'change',
  'changes',
  'could',
  'current',
  'default',
  'directory',
  'does',
  'during',
  'empty',
  'environment',
  'every',
  'exactly',
  'expected',
  'file',
  'files',
  'first',
  'fixes',
  'found',
  'from',
  'function',
  'functions',
  'have',
  'here',
  'instead',
  'into',
  'investigate',
  'issue',
  'just',
  'likely',
  'line',
  'lines',
  'localising',
  'methods',
  'modify',
  'more',
  'most',
  'must',
  'never',
  'only',
  'other',
  'path',
  'paths',
  'problem',
  'problems',
  'relative',
  'reply',
  'repro',
  'repository',
  'resolves',
  'root',
  'same',
  'should',
  'since',
  'some',
  'source',
  'still',
  'suggested',
  'summary',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'tools',
  'under',
  'when',
  'where',
  'which',
  'while',
  'with',
  'without',
  'working',
  'would',
]);

export function loadHardTasks(onlyIds) {
  const raw = JSON.parse(readFileSync(join(HERE, 'tasks-hard.json'), 'utf8'));
  const tasks = raw.tasks ?? [];
  if (!onlyIds?.length) return tasks;
  const wanted = new Set(onlyIds);
  const filtered = tasks.filter((t) => wanted.has(t.id));
  if (filtered.length !== wanted.size) {
    throw new Error(`unknown task ids in --only: ${onlyIds.join(',')}`);
  }
  return filtered;
}

export function loadQueryScriptArms() {
  return JSON.parse(readFileSync(join(HERE, 'arms-query-script.json'), 'utf8')).arms;
}

/** Extract salient identifier-like and domain terms from a task prompt. */
export function extractTaskTerms(prompt, maxTerms = 6) {
  const body = String(prompt ?? '').split('\n---\n')[0] ?? '';
  const cleaned = body.replace(/\[(?:file|path|symbol|link|line)\]/g, ' ');
  const tokens = cleaned.match(/[A-Za-z_][A-Za-z0-9_-]{3,}/g) ?? [];
  const scores = new Map();
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (STOPWORDS.has(low)) continue;
    // Prefer camelCase, PascalCase, snake_case, and kebab-case identifiers.
    const identBonus = /[a-z][A-Z]|[_-]/.test(tok) ? 3 : 1;
    scores.set(tok, (scores.get(tok) ?? 0) + identBonus);
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .map(([tok]) => tok)
    .filter((tok, idx, arr) => arr.findIndex((x) => x.toLowerCase() === tok.toLowerCase()) === idx)
    .slice(0, maxTerms);
}

/**
 * Build a deterministic multi-hop `monomind_query_script` snippet for a task:
 * searches top terms, expands 1-hop callers/callees/impact on top seeds, and
 * returns a compact ranked list of up to 10 source file paths (<< 4 KB).
 */
export function buildQueryScriptForTask(task) {
  const terms = extractTaskTerms(task.prompt ?? task.promptTitle ?? '', 6);
  return [
    `const terms = ${JSON.stringify(terms)};`,
    'const fileScore = new Map();',
    'const bump = (f, w) => { if (!f || /\\.(test|spec)\\.[cm]?[jt]sx?$/.test(f)) return; fileScore.set(f, (fileScore.get(f) || 0) + w); };',
    'const seeds = [];',
    'for (const term of terms) {',
    "  const hits = monograph.search(term, { scope: 'code', limit: 8 });",
    '  for (const h of hits) {',
    '    bump(h.filePath, 2 + (h.score || 0));',
    '    if (seeds.length < 6 && h.label !== "File") seeds.push(h);',
    '  }',
    '}',
    'for (const s of seeds.slice(0, 4)) {',
    '  for (const c of monograph.callers(s.id, { limit: 10 })) bump(c.filePath, 1.5);',
    '  for (const c of monograph.callees(s.id, { limit: 10 })) bump(c.filePath, 1.0);',
    '  const imp = monograph.impact(s.id, { depth: 2, limit: 15 });',
    '  if (imp && Array.isArray(imp.affectedFiles)) {',
    '    for (const f of imp.affectedFiles) bump(f, 1.2);',
    '  }',
    '}',
    'const files = [...fileScore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([f]) => f);',
    'return { files };',
  ].join('\n');
}

function collectSourceFiles(rootDir) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', 'dist', '.monomind', 'coverage']);
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full).replace(/\\/g, '/');
        if (isGoldPath(rel)) out.push({ rel, full });
      }
    }
  };
  walk(rootDir);
  return out;
}

/** Deterministic grep-style baseline: ranks source files by term match count. */
export function grepBaselineFiles(repoRoot, terms, limit = 10) {
  if (!terms.length || !existsSync(repoRoot)) return [];
  const needles = terms.map((t) => t.toLowerCase());
  const scored = [];
  for (const { rel, full } of collectSourceFiles(repoRoot)) {
    let text;
    try {
      text = readFileSync(full, 'utf8').toLowerCase();
    } catch {
      continue;
    }
    let score = 0;
    for (const n of needles) {
      if (text.includes(n)) score += 1;
      if (rel.toLowerCase().includes(n)) score += 0.5;
    }
    if (score > 0) scored.push([rel, score]);
  }
  scored.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return scored.slice(0, limit).map(([rel]) => rel);
}

function recallAt(files, goldFiles, k = 10) {
  if (!goldFiles?.length) return 0;
  const top = new Set((files ?? []).slice(0, k));
  return goldFiles.filter((g) => top.has(g)).length / goldFiles.length;
}

/**
 * Dry-run planner & cost estimator for grep vs query-script on tasks-hard.json.
 * Never spawns any agent or makes any paid call.
 */
export function buildDryRunPlan({
  only,
  arms = ['grep', 'query-script'],
  seeds = 1,
  seed = 1,
  variant = 'full',
  model = 'claude-sonnet-5-5',
  scale = 1.5,
  assumeUsd = 0.3,
  runCapUsd = 1.5,
} = {}) {
  const tasks = loadHardTasks(only);
  const allArms = loadQueryScriptArms();
  for (const arm of arms) {
    if (!allArms[arm]) throw new Error(`unknown arm ${arm} in arms-query-script.json`);
  }
  const planned = planRuns({ tasks, arms, reps: seeds, seed });
  const resultsDir = join(HERE, 'results');
  const ledgerFiles = existsSync(resultsDir)
    ? readdirSync(resultsDir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => join(resultsDir, f))
    : [];
  const rows = ledgerFiles.flatMap((f) =>
    readFileSync(f, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
  const price = resolvePrice(model);
  const estimate = estimateRuns({
    tasks: tasks.length,
    arms,
    seeds,
    variant,
    price,
    priors: priorsFromLedgers(rows),
    scale,
    assumeUsd,
    runCapUsd,
  });
  const paidCommand = [
    'node tests/eval/loc/run.mjs',
    '--tasks-file tasks-hard.json',
    '--arms-file arms-query-script.json',
    `--arms ${arms.join(',')}`,
    ...(only?.length ? [`--only ${only.join(',')}`] : []),
    `--seeds ${seeds}`,
    `--variant ${variant}`,
    `--scale ${scale}`,
    `--model ${model}`,
    '--execute --max-usd <CAP> --out tests/eval/loc/results/query-script.jsonl',
  ].join(' ');

  return {
    mode: 'dry-run',
    paid: false,
    spentUsd: 0,
    tasksFile: 'tests/eval/loc/tasks-hard.json',
    armsFile: 'tests/eval/loc/arms-query-script.json',
    taskCount: tasks.length,
    arms,
    seeds,
    variant,
    model,
    scale,
    trialCount: planned.length,
    estimate,
    paidCommand,
  };
}

/**
 * Zero-cost offline deterministic comparison between grep baseline and the real
 * `monomind_query_script` isolated worker.
 */
export async function compareOfflineTasks({ tasks, repoRoot, dbPath, runScript }) {
  const results = [];
  for (const task of tasks) {
    const terms = extractTaskTerms(task.prompt ?? task.promptTitle ?? '');
    const t0 = Date.now();
    const grepFiles = grepBaselineFiles(repoRoot, terms, 10);
    const grepMs = Date.now() - t0;
    const grepScore = scoreAnswer(
      { files: grepFiles, functions: [] },
      { files: task.goldFiles, functions: task.goldFunctions ?? [] },
    );

    const code = buildQueryScriptForTask(task);
    const scriptRes = await runScript(code, { monographDbPath: dbPath });
    const scriptFiles =
      scriptRes.ok && Array.isArray(scriptRes.data?.files) ? scriptRes.data.files.slice(0, 10) : [];
    const scriptScore = scoreAnswer(
      { files: scriptFiles, functions: [] },
      { files: task.goldFiles, functions: task.goldFunctions ?? [] },
    );

    results.push({
      task: task.id,
      terms,
      grep: {
        files: grepFiles,
        recall10: recallAt(grepFiles, task.goldFiles, 10),
        hit5: Boolean(grepScore.file?.[5]?.any),
        acc5: Boolean(grepScore.file?.[5]?.all),
        durationMs: grepMs,
      },
      queryScript: {
        ok: scriptRes.ok,
        error: scriptRes.error ?? null,
        files: scriptFiles,
        recall10: recallAt(scriptFiles, task.goldFiles, 10),
        hit5: Boolean(scriptScore.file?.[5]?.any),
        acc5: Boolean(scriptScore.file?.[5]?.all),
        bytes: scriptRes.bytes ?? 0,
        helperCalls: scriptRes.helperCalls ?? 0,
        durationMs: scriptRes.durationMs ?? 0,
      },
    });
  }

  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return {
    mode: 'offline',
    paid: false,
    spentUsd: 0,
    taskCount: results.length,
    summary: {
      grepMeanRecall10: mean(results.map((r) => r.grep.recall10)),
      queryScriptMeanRecall10: mean(results.map((r) => r.queryScript.recall10)),
      queryScriptMeanBytes: mean(results.map((r) => r.queryScript.bytes)),
      queryScriptSuccessRate: mean(results.map((r) => (r.queryScript.ok ? 1 : 0))),
    },
    results,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => argv.includes(n);
  const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
  const mode = opt('--mode', 'dry-run');
  const only = opt('--only')?.split(',').filter(Boolean);
  const arms = opt('--arms', 'grep,query-script').split(',').filter(Boolean);
  const seeds = Number(opt('--seeds', 1));
  const variant = opt('--variant', 'full');
  const model = opt('--model', 'claude-sonnet-5-5');
  const scale = Number(opt('--scale', 1.5));

  if (mode === 'offline') {
    const repoRoot = resolve(opt('--repo', ROOT));
    const dbPath = resolve(opt('--db', join(repoRoot, '.monomind', 'monograph.db')));
    if (!existsSync(dbPath)) {
      throw new Error(
        `Monograph DB not found at ${dbPath}. Pass --db <path> or run monograph_build.`,
      );
    }
    const modPath = join(ROOT, 'packages/@monomind/cli/dist/src/mcp-tools/query-script-tools.js');
    if (!existsSync(modPath)) {
      throw new Error(
        `Build CLI first (missing ${modPath}): pnpm --filter @monoes/monomindcli build`,
      );
    }
    const { runQueryScript } = await import(modPath);
    const tasks = loadHardTasks(only);
    const out = await compareOfflineTasks({
      tasks,
      repoRoot,
      dbPath,
      runScript: (code) => runQueryScript(code, { monographDbPath: dbPath, memoryDbPath: null }),
    });
    if (flag('--json')) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(
      `OFFLINE query-script vs grep (${out.taskCount} tasks, $0 spent): ` +
        `grep recall@10=${out.summary.grepMeanRecall10.toFixed(3)}, ` +
        `query-script recall@10=${out.summary.queryScriptMeanRecall10.toFixed(3)}, ` +
        `mean output=${out.summary.queryScriptMeanBytes.toFixed(0)} bytes`,
    );
    return;
  }

  const plan = buildDryRunPlan({ only, arms, seeds, variant, model, scale });
  if (flag('--json')) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  console.log(
    `DRY RUN (paid=false, $0 spent): ${plan.taskCount} hard tasks x ${plan.arms.length} arms (${plan.arms.join(', ')}) x ${plan.seeds} seed(s) = ${plan.trialCount} trials`,
  );
  console.log(
    `Estimated cost for ${plan.model} (scale ${plan.scale}): $${plan.estimate.totalUsd.toFixed(2)} expected, $${plan.estimate.p90Usd.toFixed(2)} p90 bound, $${plan.estimate.ceilingUsd.toFixed(2)} hard ceiling`,
  );
  console.log(`To run paid trials later:\n  ${plan.paidCommand}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
