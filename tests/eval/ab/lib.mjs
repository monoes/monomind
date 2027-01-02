// Pure helpers of the paid A/B runner (tests/eval/ab/run.mjs): run planning,
// cost estimate, the hard spend guard, `agent exec` arguments and NDJSON parsing,
// diff counting and result summaries. No I/O, no spawning; unit-tested in
// lib.test.ts, graph.test.ts, monolean.test.ts and runner-prep.test.ts.
import { FAILED_RUN_STATUSES, isCompletedResult } from './outcome.mjs';
import { summarizeInjectionUse, summarizeSecondBrain, totalRunTokens } from './stats.mjs';

export {
  classifyTurnOutcome,
  FAILED_RUN_STATUSES,
  isCompletedResult,
  settleTurnCost,
} from './outcome.mjs';

/** Deterministic PRNG (mulberry32) so a seed fixes the run order. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Every (task, arm, rep) once, grouped into contiguous paired `(task, rep)` blocks.
 * Both the block order and the arm order inside each block are shuffled with `seed`
 * so slow windows do not fall on one arm, while an early budget stop loses at most
 * one incomplete `(task, rep)` pair instead of scattering broken pairs across tasks.
 */
export function planRuns({ tasks, arms, reps, seed = 1 }) {
  const blocks = [];
  for (const task of tasks) for (let rep = 1; rep <= reps; rep++) blocks.push({ task, rep });
  const rand = rng(seed);
  for (let i = blocks.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
  }
  const runs = [];
  for (const { task, rep } of blocks) {
    const order = [...arms];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (const arm of order) runs.push({ task, arm, rep });
  }
  return runs;
}

/** The tasks named in `only` (comma-separated ids), or all of them without a filter. */
export function filterTasks(tasks, only) {
  if (!only) return tasks;
  const ids = only.split(',');
  const unknown = ids.filter((id) => !tasks.some((t) => t.id === id));
  if (unknown.length) throw new Error(`unknown task ids: ${unknown.join(', ')}`);
  return tasks.filter((t) => ids.includes(t.id));
}

/**
 * argv (after `node`) of one `agent exec` turn. The arm's `env` reaches the agent
 * process only (not the arm setup or the check), as does `claudeConfigDir`, which
 * lets the turn use an existing login while HOME is a throwaway directory.
 */
export function execArgs({
  cli,
  runtime,
  model,
  prompt,
  ws,
  arm,
  maxTurns = 25,
  timeoutS = 600,
  budgetUsd,
  systemFile,
  claudeConfigDir,
}) {
  const env = Object.entries(arm.env ?? {});
  if (claudeConfigDir) env.push(['CLAUDE_CONFIG_DIR', claudeConfigDir]);
  return [
    cli,
    'agent',
    'exec',
    '--runtime',
    runtime,
    '--model',
    model,
    '--prompt',
    prompt,
    '--cwd',
    ws,
    '--access',
    'full',
    '--settings',
    arm.settings,
    '--max-turns',
    String(maxTurns),
    '--timeout',
    `${timeoutS}s`,
    '--budget-usd',
    budgetUsd.toFixed(4),
    ...(systemFile ? ['--system-file', systemFile] : []),
    ...env.flatMap(([k, v]) => ['--env', `${k}=${v}`]),
  ];
}

/** First release whose generated MCP server entry builds its sqlite binary on npm 12 (#853). */
export const MIN_MCP_VERSION = '2.29.6';

/** The monomind version a generated `.mcp.json` pins, `latest` when floating, null without one. */
export function mcpPin(mcpJsonText) {
  const args = JSON.parse(mcpJsonText).mcpServers?.monomind?.args;
  if (!args) return null;
  for (const a of args) {
    const m = /^--package=@monoes\/monomindcli@(.+)$/.exec(a);
    if (m) return m[1];
  }
  return args.includes('monomind@latest') ? 'latest' : null;
}

/** Why a pinned MCP server version is not usable for a measurement, or null when it is. */
export function checkMcpPin(pin, min = MIN_MCP_VERSION) {
  const parts = (v) =>
    /^(\d+)\.(\d+)\.(\d+)$/
      .exec(v ?? '')
      ?.slice(1)
      .map(Number);
  const have = parts(pin);
  const need = parts(min);
  const diff = have?.map((n, i) => n - need[i]).find((d) => d !== 0) ?? 0;
  return have && diff >= 0
    ? null
    : `.mcp.json pins monomind ${pin ?? '(none)'}; the graph arms need an exact version >= ${min}`;
}

/** True for paths that hold tests, by the usual directory and file-name conventions. */
const isTestPath = (p) =>
  /(^|\/)(tests?|__tests__|spec)\//i.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);

/** Counts from `git diff --numstat` and the `--diff-filter=A --name-only` list (no renames). */
export function diffStats(numstat, addedNames) {
  const lines = (s) => String(s).split('\n').filter(Boolean);
  const out = {
    files: 0,
    newFiles: lines(addedNames).length,
    added: 0,
    removed: 0,
    testAdded: 0,
    nonTestAdded: 0,
  };
  for (const line of lines(numstat)) {
    const [a, d, ...path] = line.split('\t');
    const added = Number(a) || 0; // "-" for binary files
    out.files += 1;
    out.added += added;
    out.removed += Number(d) || 0;
    out[isTestPath(path.join('\t')) ? 'testAdded' : 'nonTestAdded'] += added;
  }
  return out;
}

/** USD for one run from assumed token counts; prices are USD per million tokens. */
export function runCostUsd({ inputTokens, outputTokens }, price) {
  return (inputTokens * price.inPerMtok + outputTokens * price.outPerMtok) / 1e6;
}

/** Estimated total and per-arm cost of a plan, from each arm's assumed tokens per run. */
export function estimatePlan(runs, armSpecs, price) {
  const perArm = {};
  let total = 0;
  for (const r of runs) {
    const usd = runCostUsd(armSpecs[r.arm].assume, price);
    perArm[r.arm] ??= { runs: 0, perRunUsd: usd, usd: 0 };
    perArm[r.arm].runs += 1;
    perArm[r.arm].usd += usd;
    total += usd;
  }
  return { totalUsd: total, perArm };
}

/**
 * Hard spend cap. A run may start only if what was spent plus its estimate
 * fits; a run whose cost the runtime did not report is charged its fallback
 * (the run's budget cap, so timeouts/crashes are never under-counted).
 */
export class SpendGuard {
  constructor(maxUsd, initialSpentUsd = 0) {
    if (!(maxUsd > 0) || !Number.isFinite(maxUsd))
      throw new Error('--max-usd must be a positive number');
    if (!(initialSpentUsd >= 0) || !Number.isFinite(initialSpentUsd))
      throw new Error('initialSpentUsd must be a non-negative number');
    this.maxUsd = maxUsd;
    this.spentUsd = initialSpentUsd;
  }
  get remainingUsd() {
    return Math.max(0, this.maxUsd - this.spentUsd);
  }
  canStart(estimateUsd) {
    return this.spentUsd + estimateUsd <= this.maxUsd;
  }
  record(costUsd, fallbackUsd) {
    const known = typeof costUsd === 'number' && Number.isFinite(costUsd);
    const chargedUsd = known ? costUsd : fallbackUsd;
    this.spentUsd += chargedUsd;
    return { chargedUsd, costKnown: known };
  }
  /** Reserve `capUsd` before spawning a turn so an interrupt cannot lose spend; settle after. */
  reserve(capUsd) {
    if (!(capUsd >= 0) || !Number.isFinite(capUsd))
      throw new Error('capUsd must be a non-negative number');
    const before = this.spentUsd;
    this.spentUsd = before + capUsd;
    let settled = false;
    return {
      reservedUsd: capUsd,
      settle: (costUsd, floorUsd = 0) => {
        if (settled) throw new Error('reservation already settled');
        settled = true;
        const known = typeof costUsd === 'number' && Number.isFinite(costUsd);
        const chargedUsd = known ? costUsd : Math.max(capUsd, floorUsd);
        this.spentUsd = before + chargedUsd;
        return { chargedUsd, costKnown: known };
      },
    };
  }
}

/** A graph tool that answered "ok" but did nothing (no index, no sqlite binary). */
const GRAPH_FAILURE = /index not built|build failed|native binary|was never built/i;

/** Normalize token fields (including cache read/creation) from a result or usage sum. */
function buildTokens(src) {
  if (!src) return null;
  const input = Number(src.input_tokens ?? src.input) || 0;
  const output = Number(src.output_tokens ?? src.output) || 0;
  const cacheRead =
    Number(src.cache_read_tokens ?? src.cache_read_input_tokens ?? src.cacheRead) || 0;
  const cacheCreation =
    Number(src.cache_creation_tokens ?? src.cache_creation_input_tokens ?? src.cacheCreation) || 0;
  const totalInput = input + cacheRead + cacheCreation;
  return { input, output, cacheRead, cacheCreation, totalInput, total: totalInput + output };
}

/**
 * What one `agent exec` turn reported, from its NDJSON stdout (protocol 3.2). Unparsable lines
 * are ignored. `monomindCalls[].ok` is null for a call without an end event.
 */
export function parseExecOutput(stdout) {
  const out = {
    result: null,
    error: null,
    exitCode: null,
    mcpServers: null,
    toolCalls: { total: 0, byKind: {}, monomind: 0 },
    monomindCalls: [],
    toolSearchCalls: 0,
    usageCostUsd: null,
    tokens: null,
  };
  let usageSum = null;
  const open = new Map();
  for (const line of String(stdout).split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'result') out.result = e;
    else if (e.type === 'error') out.error ??= { code: e.code, message: e.message };
    else if (e.type === 'status' && e.phase === 'ready' && Array.isArray(e.mcp_servers))
      out.mcpServers = e.mcp_servers.map((m) => ({ name: m.name, status: m.status }));
    else if (e.type === 'done') out.exitCode = e.exit_code;
    else if (e.type === 'usage') {
      if (typeof e.cost_usd === 'number') out.usageCostUsd = (out.usageCostUsd ?? 0) + e.cost_usd;
      if (
        typeof e.input_tokens === 'number' ||
        typeof e.output_tokens === 'number' ||
        typeof e.cache_read_tokens === 'number' ||
        typeof e.cache_creation_tokens === 'number'
      ) {
        usageSum ??= { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
        usageSum.input += Number(e.input_tokens) || 0;
        usageSum.output += Number(e.output_tokens) || 0;
        usageSum.cacheRead += Number(e.cache_read_tokens ?? e.cache_read_input_tokens) || 0;
        usageSum.cacheCreation +=
          Number(e.cache_creation_tokens ?? e.cache_creation_input_tokens) || 0;
      }
    } else if (e.type === 'tool_activity' && e.phase === 'start') {
      const t = out.toolCalls;
      t.total += 1;
      t.byKind[e.kind ?? 'other'] = (t.byKind[e.kind ?? 'other'] ?? 0) + 1;
      if (e.name === 'ToolSearch') out.toolSearchCalls += 1;
      const graph = /^mcp__monomind__(.+)$/.exec(e.name ?? '');
      if (graph) {
        t.monomind += 1;
        const call = { name: graph[1], ok: null, output: null };
        out.monomindCalls.push(call);
        open.set(e.id, call);
      }
    } else if (e.type === 'tool_activity' && e.phase === 'end' && open.has(e.id)) {
      const call = open.get(e.id);
      const output = String(e.output ?? '');
      call.ok = e.ok !== false && !GRAPH_FAILURE.test(output.slice(0, 600));
      call.output = output.slice(0, 300);
    }
  }
  out.tokens = buildTokens(out.result ?? usageSum);
  return out;
}

/** Wilson score interval for a success rate. */
export function wilson(successes, n, z = 1.96) {
  if (n === 0) return { rate: 0, lo: 0, hi: 0 };
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { rate: p, lo: Math.max(0, (c - m) / d), hi: Math.min(1, (c + m) / d) };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Connection and graph tool use of an arm's finished runs. */
function graphSummary(done) {
  const calls = done.flatMap((r) => r.monomindCalls ?? []);
  return {
    mcpConnected: done.filter((r) =>
      r.mcpServers?.some((m) => m.name === 'monomind' && m.status === 'connected'),
    ).length,
    runsWithMonomindCall: done.filter((r) => r.monomindCalls?.length).length,
    monomindCalls: calls.length,
    monomindOk: calls.filter((c) => c.ok).length,
    toolSearchCalls: done.reduce((a, r) => a + (r.toolSearchCalls ?? 0), 0),
  };
}

/** Mean and median diff size over the runs that measured one. */
function diffSummary(runs) {
  const diffs = runs.filter((r) => r.diff).map((r) => r.diff);
  const out = { n: diffs.length };
  for (const k of ['added', 'nonTestAdded', 'testAdded', 'removed', 'files', 'newFiles']) {
    out[`${k}Mean`] = mean(diffs.map((d) => d[k]));
    out[`${k}Median`] = median(diffs.map((d) => d[k]));
  }
  return out;
}

/**
 * Per-arm summary of finished runs ({arm, status:'done'|'skipped', success,
 * tokens:{input,output}, costUsd, wallMs}). Skipped runs (budget stop) are
 * counted but excluded from every rate. Cost/token means use only runs that
 * reported them.
 */
export function summarizeRuns(runs) {
  const arms = {};
  for (const arm of new Set(runs.map((r) => r.arm))) {
    const all = runs.filter((r) => r.arm === arm);
    const done = all.filter((r) => isCompletedResult(r));
    const failed = all.filter(
      (r) => FAILED_RUN_STATUSES.has(r.status) || (r.status === 'done' && !isCompletedResult(r)),
    );
    const ok = done.filter((r) => r.success);
    const withTok = done.filter((r) => r.tokens);
    const tokens = withTok.map((r) => totalRunTokens(r.tokens));
    const costs = done.filter((r) => typeof r.costUsd === 'number').map((r) => r.costUsd);
    const wall = done.map((r) => r.wallMs);
    arms[arm] = {
      runs: all.length,
      completed: done.length,
      failed: failed.length,
      skipped: all.length - done.length - failed.length,
      success: { count: ok.length, ...wilson(ok.length, done.length) },
      tokensMean: mean(tokens),
      tokensMedian: median(tokens),
      tokensBreakdown: withTok.length
        ? {
            uncachedInputMean: mean(withTok.map((r) => r.tokens.input ?? 0)),
            cacheReadMean: mean(withTok.map((r) => r.tokens.cacheRead ?? 0)),
            cacheCreationMean: mean(withTok.map((r) => r.tokens.cacheCreation ?? 0)),
            outputMean: mean(withTok.map((r) => r.tokens.output ?? 0)),
            totalMean: mean(tokens),
            totalMedian: median(tokens),
          }
        : null,
      costUsdMean: mean(costs),
      costUsdTotal: costs.reduce((a, b) => a + b, 0),
      wallMsMean: mean(wall),
      wallMsMedian: median(wall),
      // cost and tokens per SUCCESSFUL run: what an accepted result actually cost
      costUsdPerSuccess: ok.length ? costs.reduce((a, b) => a + b, 0) / ok.length : null,
      graph: graphSummary(done),
      secondBrain: summarizeSecondBrain(done),
      injectionUse: summarizeInjectionUse(done),
      diff: diffSummary(done),
      successDiff: diffSummary(ok),
    };
  }
  return arms;
}
