#!/usr/bin/env node
// PAID A/B runner: the same fixed tasks under monomind arms, measuring success,
// tokens (including cache read/creation), cost, wall time, second-brain delivery,
// injection use rate and paired statistics through `monomind agent exec`
// (doc/agent-exec-protocol.md section 3). Spends real money only with --execute.
//
//   node tests/eval/ab/run.mjs                              # dry run, 3 reps x all arms x all tasks
//   node tests/eval/ab/run.mjs --reps 1 --arms off,full     # dry run of a smaller plan
//   node tests/eval/ab/run.mjs --execute --max-usd 40 --model <id> --out ab.json   # SPENDS MONEY
//
//   --tasks DIR        task files (default tests/eval/ab/tasks)
//   --only a,b         subset of the tasks by id (default all)
//   --arms-file FILE   arm specs (default arms.json; arms-monolean.json; arms-memory.json)
//   --arms a,b         subset of the arms (default all)
//   --claude-config-dir DIR  CLAUDE_CONFIG_DIR of the agent turn only (alternative to
//                      ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN under a temp HOME)
//   --reps N           repetitions per task and arm (default 3)
//   --seed N           run-order seed (default 1)
//   --runtime ID       agent exec runtime (default claude)
//   --model ID         REQUIRED with --execute (pick the newest model of your family)
//   --max-turns N      override every task's maxTurns (Haiku defaults to max(60, 1.5x))
//   --price-in/-out    USD per million input/output tokens for the ESTIMATE (defaults 3 / 15)
//   --max-usd N        REQUIRED with --execute. Hard cap over the whole invocation
//   --run-cap-usd N    per-turn --budget-usd cap (default 3 x estimate; $0.15 floor for Haiku)
//   --out FILE         write/resume the JSON report (refuses to overwrite existing dry-run/mismatched reports)
//   --keep             keep each throwaway workspace and temp HOME
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCheckerEnv,
  createIsolatedHome,
  createRunClaudeConfigDir,
  effectiveMaxTurns,
  effectiveRunCapUsd,
  resolveAuth,
} from './env.mjs';
import {
  checkMcpPin,
  estimatePlan,
  execArgs,
  filterTasks,
  mcpPin,
  parseExecOutput,
  planRuns,
  runCostUsd,
  SpendGuard,
  summarizeRuns,
} from './lib.mjs';
import {
  needsDashboard,
  readInjectionUse,
  readSecondBrainTelemetry,
  seedTaskMemory,
  startWorkspaceDashboard,
} from './memory.mjs';
import { fixtureDir, loadManifest, sliceDir, sliceId } from './real/slices.mjs';
import { loadResumeReport, loadTasks, parseCliArgs, runKey, saveReportAtomic } from './report.mjs';
import { pairedAnalysis } from './stats.mjs';
import { probeMcpServer } from './warmup.mjs';
import { diffSince, monoleanPrompt, removeHarnessFiles, snapshotTree } from './workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const DEFAULT_CLI = join(ROOT, 'packages/@monomind/cli/bin/cli.js');

/**
 * Run a dry-run or execute A/B plan. Exported so tests can exercise the full
 * runner wiring with a fake CLI without touching real APIs or `$HOME`.
 */
export async function runAb(opts = {}) {
  const execute = Boolean(opts.execute);
  const keep = Boolean(opts.keep);
  const reps = opts.reps ?? 3;
  const seed = opts.seed ?? 1;
  const runtime = opts.runtime ?? 'claude';
  const model = opts.model;
  const maxTurnsOverride = opts.maxTurnsOverride;
  const runCapOverride = opts.runCapOverride;
  const price = opts.price ?? { inPerMtok: 3, outPerMtok: 15 };
  const outFile = opts.outFile;
  const tasksDir = resolve(opts.tasksDir ?? join(HERE, 'tasks'));
  const armsFile = resolve(opts.armsFile ?? join(HERE, 'arms.json'));
  const cli = opts.cli ?? DEFAULT_CLI;
  const parentEnv = opts.parentEnv ?? process.env;
  const log = opts.log ?? console.log;

  const sliceManifest = loadManifest();
  const allArms = JSON.parse(readFileSync(armsFile, 'utf8')).arms;
  const armIds = opts.armIds ?? Object.keys(allArms);
  for (const a of armIds)
    if (!allArms[a])
      throw new Error(`unknown arm ${a}; ${armsFile} has ${Object.keys(allArms).join(', ')}`);

  const tasks = filterTasks(loadTasks(tasksDir, sliceManifest, HERE), opts.only);
  const claudeConfigDir = opts.claudeConfigDir;
  const auth = resolveAuth(parentEnv, { runtime, claudeConfigDir, requireAuth: execute });
  const neededSlices = [...new Set(tasks.map((t) => sliceId(t.fixture)).filter(Boolean))];
  const missingSlices = neededSlices.filter((id) => !existsSync(sliceDir(id)));
  const plan = planRuns({ tasks, arms: armIds, reps, seed });
  const estimate = estimatePlan(plan, allArms, price);

  const resume = loadResumeReport(outFile, {
    execute,
    runtime,
    model,
    reps,
    seed,
    armIds,
    plan,
  });

  const report = {
    schema: 'monomind.ab-eval/v1',
    generatedAt: new Date().toISOString(),
    mode: execute ? 'execute' : 'dry-run',
    runtime,
    model: model ?? null,
    authMode: auth.mode,
    reps,
    seed,
    maxUsd: opts.maxUsd ?? null,
    price,
    estimate,
    spentUsd: resume?.priorSpentUsd ?? 0,
    stoppedForBudget: false,
    arms: Object.fromEntries(armIds.map((a) => [a, allArms[a]])),
    systemPrompts: resume?.prev?.systemPrompts ?? {},
    warmup: resume?.prev?.warmup ?? null,
    runs: plan.map((r) => {
      const prevDone = resume?.doneByKey.get(runKey(r.task.id, r.arm, r.rep));
      return prevDone ?? { task: r.task.id, arm: r.arm, rep: r.rep, status: 'planned' };
    }),
    summary: {},
    paired: null,
  };
  const save = () => saveReportAtomic(outFile, report);

  log(
    `${tasks.length} tasks x ${armIds.length} arms (${armIds.join(', ')}) x ${reps} reps = ${plan.length} runs (auth: ${auth.mode})`,
  );
  log(
    `estimate at $${price.inPerMtok}/$${price.outPerMtok} per Mtok in/out (assumed tokens from ${armsFile}):`,
  );
  for (const [arm, e] of Object.entries(estimate.perArm))
    log(
      `  ${arm.padEnd(10)} ${String(e.runs).padStart(3)} runs x $${e.perRunUsd.toFixed(2)} = $${e.usd.toFixed(2)}`,
    );
  log(`  total      $${estimate.totalUsd.toFixed(2)}`);
  if (neededSlices.length)
    log(
      `slices: ${neededSlices.length} pinned, ${neededSlices.length - missingSlices.length} fetched` +
        (missingSlices.length ? ' (run `node tests/eval/ab/real/fetch.mjs` before --execute)' : ''),
    );

  if (!execute) {
    log(
      '\nDRY RUN: nothing spawned, $0 spent. Add --execute --max-usd N --model ID to spend money.',
    );
    save();
    return report;
  }

  if (!report.maxUsd) throw new Error('--execute needs --max-usd N (the hard spend cap)');
  if (missingSlices.length)
    throw new Error(
      `slices not fetched: ${missingSlices.join(', ')}; run node tests/eval/ab/real/fetch.mjs`,
    );
  if (!model) throw new Error('--execute needs --model ID');
  if (!existsSync(cli)) throw new Error(`${cli} is missing; run \`pnpm run build\` first`);
  execFileSync(process.execPath, [cli, '--version'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const guard = new SpendGuard(report.maxUsd, resume?.priorSpentUsd ?? 0);
  if (resume) {
    log(
      `resuming ${outFile}: ${resume.doneByKey.size}/${plan.length} runs done, $${guard.spentUsd.toFixed(2)} already spent`,
    );
  }
  if (estimate.totalUsd > report.maxUsd)
    log(
      `\nWARNING: estimate $${estimate.totalUsd.toFixed(2)} exceeds --max-usd $${report.maxUsd}; the run will stop at the cap.`,
    );

  /** An arm with a monolean level sends that instruction as the turn's --system-file. */
  const systemFiles = {};
  const systemDirs = [];
  for (const id of armIds) {
    const level = allArms[id].monolean;
    if (!level) continue;
    const text = monoleanPrompt(level, ROOT);
    const sysDir = mkdtempSync(join(tmpdir(), 'mm-ab-system-'));
    systemDirs.push(sysDir);
    systemFiles[id] = join(sysDir, `${id}.md`);
    writeFileSync(systemFiles[id], text);
    const sha256 = createHash('sha256').update(text).digest('hex');
    report.systemPrompts[id] = { monolean: level, sha256, chars: text.length };
  }

  /** git-init a filled workspace, run the arm's setup under `setupEnv` and check the MCP pin. */
  function setUp(ws, arm, setupEnv) {
    const git = (...a) =>
      execFileSync('git', ['-c', 'user.name=ab', '-c', 'user.email=ab@example.invalid', ...a], {
        cwd: ws,
        env: setupEnv,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'baseline');
    for (const step of arm.setup)
      execFileSync(process.execPath, [cli, ...step], {
        cwd: ws,
        env: setupEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 300_000,
      });
    if (!arm.setup.some((s) => s[0] === 'init')) return null;
    const pin = mcpPin(readFileSync(join(ws, '.mcp.json'), 'utf8'));
    const problem = checkMcpPin(pin);
    if (problem) throw new Error(problem);
    return pin;
  }

  /** Start the configured MCP server twice in its own temp HOME, and keep its read-only npm cache. */
  async function warmUp(warmHomeRoot) {
    if (opts.skipWarmup) return null;
    const inits = armIds.filter((a) => allArms[a].setup.some((s) => s[0] === 'init'));
    const builds = inits.find((a) =>
      allArms[a].setup.some((s) => s.join(' ') === 'monograph build'),
    );
    const id = builds ?? inits[0];
    if (!id) return null;
    const warmIso = createIsolatedHome(warmHomeRoot, parentEnv);
    const ws = mkdtempSync(join(tmpdir(), 'mm-ab-warmup-'));
    try {
      const symbol = 'abWarmupProbeSymbol';
      mkdirSync(join(ws, 'src'));
      writeFileSync(join(ws, 'src/probe.mjs'), `export function ${symbol}() {\n  return 1;\n}\n`);
      const pin = setUp(ws, allArms[id], warmIso.env);
      const server = JSON.parse(readFileSync(join(ws, '.mcp.json'), 'utf8')).mcpServers.monomind;
      const call = builds && {
        name: 'monograph_query',
        arguments: { query: symbol },
        expect: 'probe.mjs',
      };
      const probe = async () => {
        const r = await probeMcpServer({
          command: server.command,
          args: server.args,
          env: { ...warmIso.env, ...server.env },
          cwd: ws,
          call,
        });
        if (!r.ok) throw new Error(`MCP warm-up failed (monomind ${pin}): ${r.error}`);
        return r;
      };
      const cold = await probe();
      const warm = await probe();
      return {
        arm: id,
        pin,
        tools: warm.tools,
        coldInitMs: cold.initMs,
        warmInitMs: warm.initMs,
        callText: warm.callText?.slice(0, 300) ?? null,
      };
    } finally {
      if (!keep) rmSync(ws, { recursive: true, force: true });
    }
  }

  /** Execute one run inside its own isolated temp HOME, workspace, and clean checker HOME. */
  async function runOnce(run, warmNpmCache) {
    const arm = allArms[run.arm];
    const estUsd = runCostUsd(arm.assume, price);
    const cap = Math.min(guard.remainingUsd, effectiveRunCapUsd(estUsd, { model, runCapOverride }));
    const maxTurns = effectiveMaxTurns(run.task.maxTurns, { model, maxTurnsOverride });
    const runRoot = mkdtempSync(join(tmpdir(), `mm-ab-${run.task.id}-`));
    const ws = join(runRoot, 'ws');
    mkdirSync(ws);

    // One fresh isolated temp HOME per run (never shared across runs or arms).
    const iso = createIsolatedHome(join(runRoot, 'home'), parentEnv);
    if (warmNpmCache && existsSync(warmNpmCache)) {
      cpSync(warmNpmCache, join(iso.home, '.npm'), { recursive: true });
    }
    const setupEnv = iso.env;
    const turnEnv = { ...iso.env, ...auth.env };
    const runClaudeCfg = claudeConfigDir || createRunClaudeConfigDir(runRoot);
    const rec = { task: run.task.id, arm: run.arm, rep: run.rep, maxTurns, capUsd: cap };
    let seeded = { cleanup: () => {} };
    let dash = null;
    let agentSpawned = false;
    let spendRecorded = false;
    try {
      cpSync(fixtureDir(run.task.fixture, HERE), ws, { recursive: true });
      const fixture = readdirSync(ws);
      const s0 = Date.now();
      rec.mcpPin = setUp(ws, arm, setupEnv);
      seeded = seedTaskMemory(ws, run.task, arm, { cli, env: setupEnv, abDir: HERE });
      if (needsDashboard(arm, run.task)) {
        dash = await startWorkspaceDashboard(ws, {
          root: ROOT,
          env: setupEnv,
          warmQuery: run.task.prompt.slice(0, 200),
        });
        rec.dashboard = { port: dash.port, warmMethod: dash.warmMethod };
      }
      rec.setupMs = Date.now() - s0;
      const setupAdded = readdirSync(ws).filter((e) => !fixture.includes(e));
      const base = snapshotTree(ws);

      const t0 = Date.now();
      agentSpawned = true;
      const p = spawnSync(
        process.execPath,
        execArgs({
          cli,
          runtime,
          model,
          prompt: run.task.prompt,
          ws,
          arm,
          maxTurns,
          timeoutS: run.task.timeoutS,
          budgetUsd: cap,
          systemFile: systemFiles[run.arm],
          claudeConfigDir: runClaudeCfg,
        }),
        {
          cwd: ws,
          env: turnEnv,
          encoding: 'utf8',
          maxBuffer: 1 << 28,
          timeout: ((run.task.timeoutS ?? 600) + 60) * 1000,
        },
      );
      rec.wallMs = Date.now() - t0;
      const exec = parseExecOutput(p.stdout ?? '');
      const r = exec.result;
      rec.exitCode = exec.exitCode ?? p.status;
      rec.stopReason = r?.stop_reason ?? null;
      rec.error = exec.error;
      rec.tokens = exec.tokens;
      rec.toolCalls = exec.toolCalls;
      rec.toolSearchCalls = exec.toolSearchCalls;
      rec.monomindCalls = exec.monomindCalls;
      rec.mcpServers = exec.mcpServers;
      // Unknown cost (timeout/crash/no usage) is charged the full run cap, never the smaller estimate.
      const charged = guard.record(r?.cost_usd ?? exec.usageCostUsd, cap);
      spendRecorded = true;
      rec.costUsd = charged.costKnown ? charged.chargedUsd : null;
      rec.chargedUsd = charged.chargedUsd;
      rec.costKnown = charged.costKnown;
      rec.diff = diffSince(ws, base);

      // Capture second-brain telemetry and context/use.ts use rate BEFORE cleanup.
      rec.secondBrain = readSecondBrainTelemetry(ws);
      rec.injectionUse = await readInjectionUse(ws, runClaudeCfg, ROOT).catch(() => null);

      if (dash) {
        await dash.stop();
        dash = null;
      }

      removeHarnessFiles(ws, { fixture, setupAdded });
      cpSync(resolve(HERE, run.task.check.overlay), ws, { recursive: true });
      // Model-written code runs in a clean allowlisted env with its own throwaway HOME.
      const checker = createCheckerEnv(join(runRoot, 'check-home'), parentEnv);
      const c = spawnSync(run.task.check.command[0], run.task.check.command.slice(1), {
        cwd: ws,
        env: checker.env,
        encoding: 'utf8',
        timeout: (run.task.check.timeoutS ?? 60) * 1000,
      });
      rec.checkExit = c.status;
      rec.success = c.status === 0;
      rec.status = 'done';
    } finally {
      if (agentSpawned && !spendRecorded) guard.record(null, cap);
      if (dash) await dash.stop();
      seeded.cleanup();
      if (!keep) rmSync(runRoot, { recursive: true, force: true });
    }
    return rec;
  }

  const warmHomeRoot = mkdtempSync(join(tmpdir(), 'mm-ab-warmhome-'));
  try {
    if (!report.warmup) {
      report.warmup = await warmUp(warmHomeRoot);
      if (report.warmup) log(`MCP warm-up: ${JSON.stringify(report.warmup)}`);
    }
    const warmNpmCache = join(warmHomeRoot, 'home', '.npm');
    save();

    for (let i = 0; i < plan.length; i++) {
      if (report.runs[i]?.status === 'done') {
        const r = report.runs[i];
        log(`[${i + 1}/${plan.length}] ${r.task} ${r.arm}#${r.rep} resumed (already done)`);
        continue;
      }
      const run = plan[i];
      const estUsd = runCostUsd(allArms[run.arm].assume, price);
      if (report.stoppedForBudget || !guard.canStart(estUsd)) {
        report.stoppedForBudget = true;
        report.runs[i] = { ...report.runs[i], status: 'skipped', reason: 'budget' };
        continue;
      }
      try {
        report.runs[i] = await runOnce(run, warmNpmCache);
      } catch (e) {
        report.runs[i] = {
          ...report.runs[i],
          status: 'skipped',
          reason: 'harness-error',
          error: String(e.message ?? e),
        };
      }
      report.spentUsd = guard.spentUsd;
      report.summary = summarizeRuns(report.runs);
      report.paired = pairedAnalysis(report.runs);
      save();
      const r = report.runs[i];
      log(
        `[${i + 1}/${plan.length}] ${r.task} ${r.arm}#${r.rep} ${r.status}${r.success === undefined ? '' : r.success ? ' PASS' : ' FAIL'} spent $${guard.spentUsd.toFixed(2)}/${guard.maxUsd}`,
      );
    }
    report.spentUsd = guard.spentUsd;
    report.summary = summarizeRuns(report.runs);
    report.paired = pairedAnalysis(report.runs);
    save();
    log(
      `\nspent $${guard.spentUsd.toFixed(2)} of $${guard.maxUsd}${report.stoppedForBudget ? ' (stopped at the cap)' : ''}`,
    );
    log(JSON.stringify({ summary: report.summary, paired: report.paired }, null, 2));
    return report;
  } finally {
    if (!keep) {
      rmSync(warmHomeRoot, { recursive: true, force: true });
      for (const d of systemDirs) rmSync(d, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runAb(parseCliArgs(process.argv.slice(2), HERE));
}
