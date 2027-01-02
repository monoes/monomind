#!/usr/bin/env node
// PAID localisation eval (#892): each task's issue text, redacted, goes to
// `claude -p` in a fresh copy of the task's snapshot under every arm of
// arms.json; the reply's ANSWER line is scored against the files and
// functions the real fix changed. It spends real money, so the default is a
// DRY RUN that prints the plan, the token and cost estimate, and spawns nothing.
//
//   node tests/eval/loc/run.mjs                                  # dry run, all tasks x arms, 1 seed
//   node tests/eval/loc/run.mjs --seeds 3 --variant title --model claude-sonnet-5-5
//   node tests/eval/loc/run.mjs --tasks-file tasks-hard.json --scale 1.5 --seeds 3
//   node tests/eval/loc/run.mjs --only i40,i913 --arms grep,graph
//   node tests/eval/loc/run.mjs --execute --model claude-sonnet-5-5 --max-usd 20 --out r.jsonl
//
//   --tasks-file F   tasks (default tasks.json, written by prepare.mjs; tasks-hard.json is the harder set)
//   --arms-file F    arm specs (default arms.json); --arms a,b selects some
//   --only a,b       task ids; --seeds N (alias --reps N, default 1): repetitions of each
//                    task and arm; --seed N (run order, default 1)
//   --dry-run        the default; cannot be combined with --execute
//   --model ID       REQUIRED with --execute; the same model for every arm. The dry run's
//                    estimate defaults to claude-sonnet-5-5
//   --price I,W,R,O  USD per million tokens (input, cache write, cache read, output) for a model
//                    without a built-in price (estimate.mjs)
//   --scale N        multiply the estimate (default 1): tasks of an unmeasured harder set use
//                    more tokens than the ledgers show; 1.5 is a guess, not a measurement
//   --estimate-from  comma-separated ledgers the estimate learns from (default results/*.jsonl)
//   --max-usd N      REQUIRED with --execute: hard cap over the whole ledger, earlier runs included
//   --run-cap-usd N  per-trial --max-budget-usd (default 1.5); --max-turns N (default 40)
//   --assume-usd N   cost per trial for the estimate and the start check (default 0.30)
//   --auth MODE      how the agent turn logs in: `isolated` (default: throwaway HOME, needs
//                    ANTHROPIC_API_KEY), `config-dir:<DIR>` (throwaway HOME, CLAUDE_CONFIG_DIR=DIR)
//                    or `real-home` (the account's own HOME). The MCP server and hooks always
//                    get a throwaway HOME.
//   --out FILE       JSONL ledger, one record per finished trial; a rerun skips what it holds
//   --variant V      full (default: redacted issue title and body) or title (redacted title only)
//   --keep           keep trial directories
//
// Trials run one at a time. Score and statistics: report.mjs.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planRuns, SpendGuard } from '../ab/lib.mjs';
import { estimateRuns, priorsFromLedgers, resolvePrice } from './estimate.mjs';
import { CACHE, isolatedEnv } from './sandbox.mjs';
import { runOne, runPlan } from './trial.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const CLI = join(ROOT, 'packages/@monomind/cli/bin/cli.js');
const HOOK = join(ROOT, '.claude/helpers/hook-handler.cjs');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const num = (n, d) => {
  const v = Number(opt(n, d));
  if (!Number.isFinite(v)) throw new Error(`${n} needs a number`);
  return v;
};

const execute = flag('--execute');
if (execute && flag('--dry-run')) throw new Error('--dry-run and --execute exclude each other');
const model = opt('--model');
if (flag('--seeds') && flag('--reps'))
  throw new Error('--seeds and --reps are the same option; give one');
const reps = num('--seeds', num('--reps', 1));
if (!Number.isInteger(reps) || reps < 1) throw new Error('--seeds needs a positive integer');
const seed = num('--seed', 1);
const runCap = num('--run-cap-usd', 1.5);
const maxTurns = num('--max-turns', 40);
const assumeUsd = num('--assume-usd', 0.3);
const auth = opt('--auth', 'isolated');
const outFile = opt('--out');
const variant = opt('--variant', 'full');
if (!['full', 'title'].includes(variant)) throw new Error('--variant is full or title');

/** A --tasks-file or --arms-file: as given, else next to this script (`tasks-hard.json`). */
const dataFile = (name, dflt) => {
  const given = opt(name);
  if (!given) return join(HERE, dflt);
  return existsSync(resolve(given)) ? resolve(given) : join(HERE, given);
};
const allTasks = JSON.parse(readFileSync(dataFile('--tasks-file', 'tasks.json'), 'utf8')).tasks;
const only = opt('--only')?.split(',');
const tasks = only ? allTasks.filter((t) => only.includes(t.id)) : allTasks;
if (only && tasks.length !== only.length) throw new Error(`unknown task ids in --only ${only}`);
const allArms = JSON.parse(readFileSync(dataFile('--arms-file', 'arms.json'), 'utf8')).arms;
const armIds = opt('--arms', Object.keys(allArms).join(',')).split(',');
for (const a of armIds) if (!allArms[a]) throw new Error(`unknown arm ${a}`);

const plan = planRuns({ tasks, arms: armIds, reps, seed });
const key = (r) => `${r.task}/${r.arm}/${r.rep}`;
const ledger =
  outFile && existsSync(outFile)
    ? readFileSync(outFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const done = new Set(ledger.map(key));
const todo = plan.filter((r) => !done.has(key({ task: r.task.id, arm: r.arm, rep: r.rep })));
const spentBefore = ledger.reduce((a, r) => a + (r.chargedUsd ?? 0), 0);

function printEstimate() {
  const estModel = model ?? 'claude-sonnet-5-5';
  const price = resolvePrice(estModel, opt('--price'));
  const dir = join(HERE, 'results');
  const files = opt('--estimate-from')
    ? opt('--estimate-from').split(',')
    : existsSync(dir)
      ? readdirSync(dir)
          .filter((f) => f.endsWith('.jsonl'))
          .map((f) => join(dir, f))
      : [];
  const rows = files.flatMap((f) =>
    readFileSync(f, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
  const scale = num('--scale', 1);
  const e = estimateRuns({
    tasks: tasks.length,
    arms: armIds,
    seeds: reps,
    variant,
    price,
    priors: priorsFromLedgers(rows),
    scale,
    assumeUsd,
    runCapUsd: runCap,
  });
  console.log(
    `\ntoken and cost estimate (full plan) for ${estModel} (price ${price.source}: $${price.input}/$${price.cacheWrite}/$${price.cacheRead}/$${price.output} per M in/cache-write/cache-read/out), variant ${variant}, ${tasks.length} tasks x ${armIds.length} arms x ${reps} seeds = ${e.trials} trials, scale ${scale}:`,
  );
  console.log(`  learned from ${rows.length} trials in ${files.length} ledger file(s)`);
  for (const a of e.perArm)
    console.log(
      `  ${a.arm.padEnd(12)} ${String(a.trials).padStart(4)} trials  ${a.tokensPerTrial === null ? '       n/a' : `${(a.tokensPerTrial / 1000).toFixed(0).padStart(6)}k tok`}/trial  $${a.usdPerTrial.toFixed(3)}/trial  $${a.usd.toFixed(2)}  (${a.basis})`,
    );
  console.log(
    `  total: ${(e.totalTokens / 1e6).toFixed(1)}M tokens, expected $${e.totalUsd.toFixed(2)}; p90-trial bound $${e.p90Usd.toFixed(2)}; hard ceiling at the per-trial cap $${e.ceilingUsd.toFixed(2)}`,
  );
  if (e.perArm.some((a) => a.basis !== 'ledger'))
    console.log(
      '  arms marked other than (ledger) have no trials of this variant in the ledgers: a rougher guess',
    );
}

console.log(
  `${tasks.length} tasks x ${armIds.length} arms (${armIds.join(', ')}) x ${reps} reps = ${plan.length} trials`,
);
console.log(
  `ledger: ${ledger.length} done, $${spentBefore.toFixed(2)} spent; ${todo.length} to run`,
);
console.log(
  `flat estimate at $${assumeUsd.toFixed(2)}/trial: $${(todo.length * assumeUsd).toFixed(2)}`,
);
printEstimate();
const missing = tasks.filter(
  (t) => !existsSync(join(CACHE, 'snap', t.id, '.monomind/monograph.db')),
);
if (missing.length)
  console.log(`snapshots missing (run prepare.mjs): ${missing.map((t) => t.id).join(', ')}`);
if (!execute) {
  console.log(
    '\nDRY RUN: nothing spawned, $0 spent. Add --execute --model ID --max-usd N to spend money.',
  );
  process.exit(0);
}
if (!model) throw new Error('--execute needs --model ID');
const maxUsd = num('--max-usd', Number.NaN);
if (!(maxUsd > 0)) throw new Error('--execute needs --max-usd N (the hard spend cap)');
if (!outFile) throw new Error('--execute needs --out FILE (the ledger)');
if (missing.length) throw new Error('snapshots missing; run prepare.mjs first');
if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`pnpm run build\` first`);

const guard = new SpendGuard(maxUsd);
guard.spentUsd = spentBefore;

/**
 * The agent turn's environment for the chosen login mode. Every variable of a
 * surrounding Claude Code session or monomind install is dropped first.
 */
function agentEnv(iso) {
  const base = auth === 'isolated' || auth.startsWith('config-dir:') ? iso.env : process.env;
  const env = Object.fromEntries(
    Object.entries(base).filter(
      ([k]) =>
        k === 'CLAUDE_CODE_OAUTH_TOKEN' ||
        !/^(CLAUDE|MONOMIND|MONOGRAPH|CODEX_HOME|PNPM_HOME)/.test(k),
    ),
  );
  Object.assign(env, {
    ENABLE_TOOL_SEARCH: 'false',
    MCP_CONNECTION_NONBLOCKING: '0',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    DISABLE_AUTOUPDATER: '1',
  });
  if (auth.startsWith('config-dir:')) env.CLAUDE_CONFIG_DIR = auth.slice('config-dir:'.length);
  else if (auth !== 'isolated' && auth !== 'real-home') throw new Error(`unknown --auth ${auth}`);
  return env;
}

/** `env K=V ...` prefix that gives a hook the throwaway HOME whatever the agent's HOME is. */
function envPrefix(iso, extra) {
  const keep = [
    'HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR',
  ];
  const vars = {
    ...Object.fromEntries(keep.map((k) => [k, iso.env[k]])),
    MONOMIND_NO_UPDATE_CHECK: '1',
    ...extra,
  };
  return `env -u MONOMIND_HOME -u CLAUDE_CONFIG_DIR ${Object.entries(vars)
    .map(([k, v]) => `${k}='${v}'`)
    .join(' ')}`;
}

function runTrial(run) {
  const arm = allArms[run.arm];
  const id = `${run.task.id}-${run.arm}-${run.rep}`;
  const dir = join(CACHE, 'trials', id);
  const meta = join(CACHE, 'trials', `${id}.cfg`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(meta, { recursive: true });
  // copy-on-write clone where the file system has it (APFS, btrfs, XFS)
  const cp = process.platform === 'darwin' ? ['-cR'] : ['-R', '--reflink=auto'];
  execFileSync('cp', [...cp, join(CACHE, 'snap', run.task.id), dir]);
  if (!arm.graph && !arm.hint) rmSync(join(dir, '.monomind'), { recursive: true, force: true });
  // only the hooks need the link to this checkout's monograph; it points at post-fix source
  if (!arm.hint) rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
  const iso = isolatedEnv(CACHE);
  let mcpConfig;
  let settingsFile;
  if (arm.graph) {
    mcpConfig = join(meta, 'mcp.json');
    const keep = [
      'HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
      'PATH',
    ];
    writeFileSync(
      mcpConfig,
      JSON.stringify({
        mcpServers: {
          monomind: {
            command: process.execPath,
            args: [CLI, 'mcp', 'start'],
            env: {
              ...Object.fromEntries(keep.map((k) => [k, iso.env[k]])),
              MONOMIND_NO_UPDATE_CHECK: '1',
              ...arm.mcpEnv,
            },
          },
        },
      }),
    );
  }
  if (arm.hint) {
    settingsFile = join(meta, 'settings.json');
    const extra = {
      MONOMIND_GRAPH_GATE: 'off',
      ...(arm.hint === 'block' ? { MONOMIND_HINT_CONTEXT: '1' } : {}),
      ...(arm.hintEnv ?? {}),
    };
    writeFileSync(
      settingsFile,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Grep|Glob',
              hooks: [
                {
                  type: 'command',
                  command: `${envPrefix(iso, extra)} '${process.execPath}' '${HOOK}' pre-search`,
                  timeout: 4,
                },
              ],
            },
          ],
        },
      }),
    );
  }
  // the real agent: `claude -p` in the trial directory, its stream kept beside the ledger
  const agent = (argv) => {
    const p = spawnSync('claude', argv, {
      cwd: dir,
      env: agentEnv(iso),
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      timeout: 1_200_000,
    });
    mkdirSync(join(CACHE, 'streams'), { recursive: true });
    writeFileSync(join(CACHE, 'streams', `${id}.jsonl`), p.stdout ?? '');
    return p;
  };
  const rec = runOne({
    run,
    arm,
    variant,
    model,
    dir,
    guard,
    runCap,
    maxTurns,
    mcpConfig,
    settingsFile,
    agent,
  });
  if (!flag('--keep')) rmSync(dir, { recursive: true, force: true });
  rmSync(meta, { recursive: true, force: true });
  rmSync(iso.home, { recursive: true, force: true });
  return rec;
}

runPlan({
  todo,
  guard,
  assumeUsd,
  runTrial,
  log: console.log,
  append(rec, i) {
    appendFileSync(outFile, `${JSON.stringify(rec)}\n`);
    const f5 = rec.score.file[5];
    console.log(
      `[${i + 1}/${todo.length}] ${rec.task} ${rec.arm}#${rec.rep} acc@5=${f5?.all ? 1 : 0} hit@5=${f5?.any ? 1 : 0} graph=${rec.tools.graph}/${rec.tools.total} $${(rec.costUsd ?? Number.NaN).toFixed(3)} total $${guard.spentUsd.toFixed(2)}/${maxUsd}${rec.error ? ` error=${rec.error}` : ''}`,
    );
  },
});
console.log(`spent $${guard.spentUsd.toFixed(2)} of $${maxUsd} (ledger ${outFile})`);
