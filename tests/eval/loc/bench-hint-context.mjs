#!/usr/bin/env node
// Free A/B planning and hook latency benchmark for the #888 [MONOGRAPH_CONTEXT]
// block paired with the #892 localisation harness. Makes zero model calls and
// spends $0. All hook executions run under a throwaway HOME with XDG_* inside.
//
// Modes:
//   --mode dry-run (default): plans grep vs hint-line vs hint-block on
//       tasks.json or tasks-hard.json, computes token & USD estimates from
//       committed ledgers, and prints the runnable run.mjs / report.mjs /
//       recall.mjs commands for a later paid run.
//   --mode latency: measures real `hook-handler.cjs pre-search` wall-clock
//       latency (interleaved rounds of off vs MONOMIND_HINT_CONTEXT=1) and
//       in-process `_hintContextBlock` timing (p50, p95, mean, max).
//
// Usage:
//   node tests/eval/loc/bench-hint-context.mjs
//   node tests/eval/loc/bench-hint-context.mjs --tasks-file tasks-hard.json --seeds 3
//   node tests/eval/loc/bench-hint-context.mjs --mode latency --rounds 5 --project .

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { estimateRuns, priorsFromLedgers, resolvePrice } from './estimate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const HANDLER = join(ROOT, '.claude/helpers/hook-handler.cjs');
const MONOGRAPH_HELPER = join(ROOT, '.claude/helpers/utils/monograph.cjs');
const MONOGRAPH_DB_MOD = join(ROOT, 'packages/@monomind/monograph/dist/src/storage/db.js');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const num = (n, d) => {
  const v = Number(opt(n, d));
  if (!Number.isFinite(v)) throw new Error(`${n} needs a number`);
  return v;
};

const mode = opt('--mode', 'dry-run');
const asJson = flag('--json');

function dataFile(name, dflt) {
  const given = opt(name);
  if (!given) return join(HERE, dflt);
  return existsSync(resolve(given)) ? resolve(given) : join(HERE, given);
}

function stats(samples) {
  if (!samples.length) return { samples: 0, p50Ms: null, p95Ms: null, meanMs: null, maxMs: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  const round = (x) => Math.round(x * 100) / 100;
  return {
    samples: sorted.length,
    p50Ms: round(pct(0.5)),
    p95Ms: round(pct(0.95)),
    meanMs: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

function slug(s) {
  return (
    String(s)
      .replace(/\.json$/i, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'default'
  );
}

function runDryRun() {
  const tasksPath = dataFile('--tasks-file', 'tasks.json');
  const tasksArg = dirname(tasksPath) === HERE ? basename(tasksPath) : tasksPath;
  const tasks = JSON.parse(readFileSync(tasksPath, 'utf8')).tasks;
  const armsFileOpt = opt('--arms-file');
  const armsPath = dataFile('--arms-file', 'arms.json');
  const armsArg = dirname(armsPath) === HERE ? basename(armsPath) : armsPath;
  const allArms = JSON.parse(readFileSync(armsPath, 'utf8')).arms;
  const armIds = opt('--arms', 'grep,hint-line,hint-block').split(',');
  for (const a of armIds) if (!allArms[a]) throw new Error(`unknown arm ${a}`);
  const seeds = num('--seeds', 1);
  if (!Number.isInteger(seeds) || seeds < 1) throw new Error('--seeds needs a positive integer');
  const variant = opt('--variant', 'full');
  const model = opt('--model', 'claude-sonnet-5-5');
  const scaleOpt = opt('--scale');
  const scale = num('--scale', 1);
  const priceOpt = opt('--price');
  const price = resolvePrice(model, priceOpt);
  const resultsDir = join(HERE, 'results');
  const files = existsSync(resultsDir)
    ? readdirSync(resultsDir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => join(resultsDir, f))
    : [];
  const rows = files.flatMap((f) =>
    readFileSync(f, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
  const estimate = estimateRuns({
    tasks: tasks.length,
    arms: armIds,
    seeds,
    variant,
    price,
    priors: priorsFromLedgers(rows),
    scale,
  });
  const defaultLedger = `tests/eval/loc/results/hint-ab-${slug(basename(tasksPath))}-${slug(variant)}-${slug(model)}.jsonl`;
  const outLedger = opt('--out', defaultLedger);
  const runParts = [
    'node tests/eval/loc/run.mjs',
    `--tasks-file ${tasksArg}`,
    ...(armsFileOpt ? [`--arms-file ${armsArg}`] : []),
    `--arms ${armIds.join(',')}`,
    `--seeds ${seeds}`,
    `--variant ${variant}`,
    `--model ${model}`,
    ...(priceOpt ? [`--price ${priceOpt}`] : []),
    ...(scaleOpt !== undefined || scale !== 1 ? [`--scale ${scale}`] : []),
    `--max-usd ${Math.ceil(estimate.p90Usd + 2)}`,
    `--out ${outLedger}`,
    '--execute',
  ];
  const prepareCmd =
    tasksPath === join(HERE, 'tasks-hard.json')
      ? 'node tests/eval/loc/prepare.mjs --spec task-spec-hard.json --out tasks-hard.json'
      : tasksPath === join(HERE, 'tasks.json')
        ? 'node tests/eval/loc/prepare.mjs'
        : `node tests/eval/loc/prepare.mjs --out ${tasksArg}`;
  const commands = {
    prepare: prepareCmd,
    run: runParts.join(' '),
    report: `node tests/eval/loc/report.mjs ${outLedger} --base hint-line`,
    recall: `node tests/eval/loc/recall.mjs ${outLedger} --tasks-file ${tasksArg} --base hint-line`,
  };
  const payload = {
    mode: 'dry-run',
    spentUsd: 0,
    tasksFile: tasksArg,
    tasks: tasks.length,
    arms: armIds,
    seeds,
    variant,
    model,
    scale,
    estimate,
    commands,
  };
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(
    `#888 A/B dry run (${tasks.length} tasks x ${armIds.length} arms [${armIds.join(', ')}] x ${seeds} seeds = ${estimate.trials} trials, variant=${variant}, model=${model})`,
  );
  for (const a of estimate.perArm) {
    console.log(
      `  ${a.arm.padEnd(12)} ${String(a.trials).padStart(4)} trials  $${a.usdPerTrial.toFixed(3)}/trial  $${a.usd.toFixed(2)} (${a.basis})`,
    );
  }
  console.log(
    `  expected $${estimate.totalUsd.toFixed(2)} (p90 bound $${estimate.p90Usd.toFixed(2)}, ceiling $${estimate.ceilingUsd.toFixed(2)}) — $0 spent now`,
  );
  console.log('\nCommands to run later:');
  console.log(`  1. ${commands.prepare}`);
  console.log(`  2. ${commands.run}`);
  console.log(`  3. ${commands.report}`);
  console.log(`  4. ${commands.recall}`);
}

async function runLatency() {
  const project = resolve(opt('--project', ROOT));
  const dbPath = join(project, '.monomind', 'monograph.db');
  if (!existsSync(dbPath)) throw new Error(`missing graph DB at ${dbPath}`);
  const rounds = num('--rounds', 3);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds needs a positive integer');
  const { openDb, closeDb } = await import(pathToFileURL(MONOGRAPH_DB_MOD).href);
  const require = createRequire(import.meta.url);
  const { _hintContextBlock } = require(MONOGRAPH_HELPER);
  const db = openDb(dbPath, { fileMustExist: true });

  let symbols = opt('--symbols')
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!symbols?.length) {
    symbols = db
      .prepare(
        "SELECT DISTINCT n.name FROM nodes n JOIN edges e ON e.target_id = n.id WHERE e.relation = 'CALLS' AND e.confidence_score >= 0.5 AND n.label IN ('Function','Method','Class') AND length(n.name) >= 5 LIMIT 6",
      )
      .all()
      .map((r) => r.name);
  }
  if (!symbols.length) {
    closeDb(db);
    throw new Error('no symbols found in graph; pass --symbols name1,name2');
  }

  const inProcMs = [];
  for (let r = 0; r < rounds; r++) {
    for (const sym of symbols) {
      const row = db
        .prepare(
          "SELECT id, name, file_path, start_line FROM nodes WHERE name = ? AND file_path IS NOT NULL AND label NOT IN ('Concept','Community','Folder') LIMIT 1",
        )
        .get(sym);
      if (!row) continue;
      const t0 = performance.now();
      _hintContextBlock(db, row);
      inProcMs.push(performance.now() - t0);
    }
  }
  closeDb(db);

  const tempHome = mkdtempSync(join(tmpdir(), 'hint-lat-home-'));
  const tempSetup = join(tempHome, 'setup');
  const tempMonomind = join(tempSetup, '.monomind');
  mkdirSync(tempMonomind, { recursive: true });
  symlinkSync(dbPath, join(tempMonomind, 'monograph.db'));
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) {
      symlinkSync(dbPath + suffix, join(tempMonomind, `monograph.db${suffix}`));
    }
  }
  const baseEnv = {
    ...process.env,
    HOME: tempHome,
    XDG_DATA_HOME: join(tempHome, 'data'),
    XDG_STATE_HOME: join(tempHome, 'state'),
    XDG_CONFIG_HOME: join(tempHome, 'config'),
    XDG_CACHE_HOME: join(tempHome, 'cache'),
    XDG_RUNTIME_DIR: join(tempHome, 'run'),
    CLAUDE_PROJECT_DIR: project,
    MONOMIND_SETUP_DIR: tempSetup,
    MONOMIND_SETUP_PROJECT: project,
    MONOMIND_GRAPH_GATE: 'off',
  };
  for (const k of [
    'MONOMIND_HOOK_QUIET',
    'MONOMIND_SDK_AGENT',
    'MONOMIND_HINT_CONTEXT',
    'MONOMIND_HOME',
    'CLAUDE_CONFIG_DIR',
  ]) {
    delete baseEnv[k];
  }

  const offMs = [];
  const onMs = [];
  let offBlocks = 0;
  let onBlocks = 0;
  try {
    for (let r = 0; r < rounds; r++) {
      for (const sym of symbols) {
        const input = JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: sym } });
        for (const enabled of r % 2 === 0 ? [false, true] : [true, false]) {
          const env = enabled ? { ...baseEnv, MONOMIND_HINT_CONTEXT: '1' } : baseEnv;
          const t0 = performance.now();
          const p = spawnSync(process.execPath, [HANDLER, 'pre-search'], {
            cwd: project,
            env,
            input,
            encoding: 'utf8',
            timeout: 15000,
          });
          const elapsed = performance.now() - t0;
          if (p.status !== 0) throw new Error(`pre-search exited ${p.status}: ${p.stderr}`);
          const hasBlock = (p.stdout || '').includes('[MONOGRAPH_CONTEXT]');
          if (enabled) {
            onMs.push(elapsed);
            if (hasBlock) onBlocks++;
          } else {
            offMs.push(elapsed);
            if (hasBlock) offBlocks++;
          }
        }
      }
    }
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }

  if (onBlocks === 0) {
    throw new Error(
      `pre-search with MONOMIND_HINT_CONTEXT=1 emitted 0 [MONOGRAPH_CONTEXT] blocks across ${onMs.length} runs ` +
        `(check that ${project} is a git repo with a fresh graph <=50 commits behind HEAD and that the symbols resolve)`,
    );
  }

  const payload = {
    mode: 'latency',
    spentUsd: 0,
    project,
    symbols,
    rounds,
    hookOff: { ...stats(offMs), blocksEmitted: offBlocks },
    hookOn: { ...stats(onMs), blocksEmitted: onBlocks },
    inProcess: stats(inProcMs),
  };
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(`#888 latency benchmark (${symbols.length} symbols x ${rounds} interleaved rounds):`);
  console.log(
    `  pre-search off:  p50=${payload.hookOff.p50Ms}ms p95=${payload.hookOff.p95Ms}ms mean=${payload.hookOff.meanMs}ms max=${payload.hookOff.maxMs}ms (blocks=${offBlocks})`,
  );
  console.log(
    `  pre-search on:   p50=${payload.hookOn.p50Ms}ms p95=${payload.hookOn.p95Ms}ms mean=${payload.hookOn.meanMs}ms max=${payload.hookOn.maxMs}ms (blocks=${onBlocks})`,
  );
  console.log(
    `  in-process block: p50=${payload.inProcess.p50Ms}ms p95=${payload.inProcess.p95Ms}ms mean=${payload.inProcess.meanMs}ms max=${payload.inProcess.maxMs}ms`,
  );
}

if (mode === 'dry-run') runDryRun();
else if (mode === 'latency') await runLatency();
else throw new Error(`unknown --mode ${mode} (expected dry-run or latency)`);
