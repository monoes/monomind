#!/usr/bin/env node
// PAID localisation eval (#892): each task's issue text, redacted, goes to
// `claude -p` in a fresh copy of the task's snapshot under every arm of
// arms.json; the reply's ANSWER line is scored against the files and
// functions the real fix changed. It spends real money, so the default is a
// DRY RUN that prints the plan and an estimate and spawns nothing.
//
//   node tests/eval/loc/run.mjs                                  # dry run, all tasks x arms, 1 rep
//   node tests/eval/loc/run.mjs --only i40,i913 --arms grep,graph
//   node tests/eval/loc/run.mjs --execute --model claude-sonnet-5-5 --max-usd 20 --out r.jsonl
//
//   --tasks-file F   tasks (default tasks.json, written by prepare.mjs)
//   --arms-file F    arm specs (default arms.json); --arms a,b selects some
//   --only a,b       task ids; --reps N (default 1); --seed N (run order, default 1)
//   --model ID       REQUIRED with --execute; the same model for every arm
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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planRuns, SpendGuard } from '../ab/lib.mjs';
import {
  claudeArgs,
  outsidePaths,
  parseAnswer,
  parseStream,
  scoreAnswer,
  toolSummary,
  totalTokens,
} from './lib.mjs';
import { CACHE, isolatedEnv } from './sandbox.mjs';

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
const model = opt('--model');
const reps = num('--reps', 1);
const seed = num('--seed', 1);
const runCap = num('--run-cap-usd', 1.5);
const maxTurns = num('--max-turns', 40);
const assumeUsd = num('--assume-usd', 0.3);
const auth = opt('--auth', 'isolated');
const outFile = opt('--out');
const variant = opt('--variant', 'full');
if (!['full', 'title'].includes(variant)) throw new Error('--variant is full or title');

const allTasks = JSON.parse(
  readFileSync(resolve(opt('--tasks-file', join(HERE, 'tasks.json'))), 'utf8'),
).tasks;
const only = opt('--only')?.split(',');
const tasks = only ? allTasks.filter((t) => only.includes(t.id)) : allTasks;
if (only && tasks.length !== only.length) throw new Error(`unknown task ids in --only ${only}`);
const allArms = JSON.parse(
  readFileSync(resolve(opt('--arms-file', join(HERE, 'arms.json'))), 'utf8'),
).arms;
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

console.log(
  `${tasks.length} tasks x ${armIds.length} arms (${armIds.join(', ')}) x ${reps} reps = ${plan.length} trials`,
);
console.log(
  `ledger: ${ledger.length} done, $${spentBefore.toFixed(2)} spent; ${todo.length} to run`,
);
console.log(`estimate at $${assumeUsd.toFixed(2)}/trial: $${(todo.length * assumeUsd).toFixed(2)}`);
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
      ([k]) => !/^(CLAUDE|MONOMIND|MONOGRAPH|CODEX_HOME|PNPM_HOME)/.test(k),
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
  const cap = Math.min(guard.remainingUsd, runCap);
  const t0 = Date.now();
  const p = spawnSync(
    'claude',
    claudeArgs({
      model,
      prompt: variant === 'title' ? run.task.promptTitle : run.task.prompt,
      arm,
      mcpConfig,
      settingsFile,
      maxBudgetUsd: cap,
      maxTurns,
    }),
    {
      cwd: dir,
      env: agentEnv(iso),
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      timeout: 1_200_000,
    },
  );
  const wallMs = Date.now() - t0;
  const s = parseStream(p.stdout);
  mkdirSync(join(CACHE, 'streams'), { recursive: true });
  writeFileSync(join(CACHE, 'streams', `${id}.jsonl`), p.stdout ?? '');
  const answer = parseAnswer(s.text, dir);
  const charged = guard.record(s.costUsd, cap);
  const rec = {
    task: run.task.id,
    variant,
    arm: run.arm,
    rep: run.rep,
    model,
    dir,
    at: new Date().toISOString(),
    exit: p.status,
    error: p.error ? String(p.error.message) : s.isError ? (s.result?.subtype ?? 'error') : null,
    stderrTail: (p.stderr ?? '').slice(-400) || null,
    costUsd: s.costUsd,
    chargedUsd: charged.chargedUsd,
    costKnown: charged.costKnown,
    usage: s.usage,
    tokens: totalTokens(s.usage),
    numTurns: s.numTurns,
    wallMs,
    tools: toolSummary(s.toolCalls),
    hintLines: s.hookContexts,
    hintBlocks: s.hintBlocks,
    init: s.init,
    outside: outsidePaths(s.toolInputs, dir),
    denials: s.denials,
    answer,
    score: scoreAnswer(answer, { files: run.task.goldFiles, functions: run.task.goldFunctions }),
    finalText: s.text.slice(-1500),
  };
  if (!flag('--keep')) rmSync(dir, { recursive: true, force: true });
  rmSync(meta, { recursive: true, force: true });
  rmSync(iso.home, { recursive: true, force: true });
  return rec;
}

for (let i = 0; i < todo.length; i++) {
  const run = todo[i];
  if (!guard.canStart(assumeUsd)) {
    console.log(
      `stopping: $${guard.spentUsd.toFixed(2)} spent, next trial could pass the $${maxUsd} cap`,
    );
    break;
  }
  const rec = runTrial(run);
  appendFileSync(outFile, `${JSON.stringify(rec)}\n`);
  const f5 = rec.score.file[5];
  console.log(
    `[${i + 1}/${todo.length}] ${rec.task} ${rec.arm}#${rec.rep} acc@5=${f5?.all ? 1 : 0} hit@5=${f5?.any ? 1 : 0} graph=${rec.tools.graph}/${rec.tools.total} $${(rec.costUsd ?? Number.NaN).toFixed(3)} total $${guard.spentUsd.toFixed(2)}/${maxUsd}${rec.error ? ` error=${rec.error}` : ''}`,
  );
}
console.log(`spent $${guard.spentUsd.toFixed(2)} of $${maxUsd} (ledger ${outFile})`);
