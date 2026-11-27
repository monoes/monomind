// packages/@monomind/cli/src/orgrt/claude-model-usage.ts
/**
 * The Claude SDK's `modelUsage` and `total_cost_usd` for one turn (#655, #857,
 * #860).
 *
 * The SDK reports running totals, and a resumed session's new process starts from
 * the ones its transcript recorded (`cost-state`), so a model only an earlier turn
 * used is listed again and the cost includes earlier turns'. Those totals are
 * subtracted here, and reported so org budgets can leave them out too (#863).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from './agent-runner-types.js';
import { claudeConfigDir } from './claude-endpoint.js';
import { CumulativeMeter } from './cumulative-meter.js';

type ModelUsage = NonNullable<AgentMessage['model_usage']>;
type Tokens = { input: number; output: number; cache_read: number; cache_creation: number };

const entries = (modelUsage: unknown): Array<[string, Record<string, unknown>]> =>
  modelUsage && typeof modelUsage === 'object'
    ? Object.entries(modelUsage as Record<string, Record<string, unknown>>).filter(
        ([, u]) => !!u && typeof u === 'object',
      )
    : [];

const tokens = (u: Record<string, unknown>): Tokens => ({
  input: Number(u.inputTokens) || 0,
  output: Number(u.outputTokens) || 0,
  cache_read: Number(u.cacheReadInputTokens) || 0,
  cache_creation: Number(u.cacheCreationInputTokens) || 0,
});

/** ADR-O001 D1: collapse SDKResultMessage.modelUsage (a per-model record whose
 *  fields are camelCase: inputTokens / outputTokens / cacheReadInputTokens /
 *  cacheCreationInputTokens) into one running total. Unlike `usage` it covers
 *  Task subagents and other auxiliary calls — on the measured run, 46 subagent
 *  calls the main-loop counter never saw. Returns undefined when the SDK
 *  reported no modelUsage at all, so session.ts can fall back to `usage`. */
export function sumModelUsage(modelUsage: unknown): Tokens | undefined {
  if (!modelUsage || typeof modelUsage !== 'object' || !Object.keys(modelUsage).length)
    return undefined;
  const total: Tokens = { input: 0, output: 0, cache_read: 0, cache_creation: 0 };
  for (const [, u] of entries(modelUsage)) {
    const t = tokens(u);
    for (const k of Object.keys(total) as (keyof Tokens)[]) total[k] += t[k];
  }
  return total;
}

type CostState = { modelUsage?: unknown; totalCostUSD?: unknown };

/** The totals a resume of `sessionId` restores: the last `cost-state` record of
 *  its transcript. Empty when it records none (nothing is restored), undefined
 *  when there is no transcript to read. */
function resumedCostState(
  sessionId: string,
  env: Record<string, string | undefined>,
): CostState | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined; // it becomes a file name
  try {
    const projects = join(claudeConfigDir(env), 'projects');
    const [newest] = readdirSync(projects)
      .map((p) => join(projects, p, `${sessionId}.jsonl`))
      .filter((f) => existsSync(f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (!newest) return undefined;
    const text = readFileSync(newest, 'utf8');
    const at = text.lastIndexOf('{"type":"cost-state"');
    if (at < 0) return {};
    const end = text.indexOf('\n', at);
    return JSON.parse(text.slice(at, end < 0 ? undefined : end));
  } catch {
    return undefined;
  }
}

/** Priced by the process reporting it, which a restored entry it never used is not. */
const priced = (u: Record<string, unknown>): boolean =>
  u.costBasis !== undefined || u.canonicalModel !== undefined;

/** Per model actually served, this turn only. `resumed` is set on a resumed turn;
 *  its `restored` totals may be unknown, and then only the entries this process
 *  never priced (no `costBasis`/`canonicalModel`, when others have one) are known
 *  to be earlier turns'. */
function perModelUsage(
  modelUsage: unknown,
  resumed?: { restored: unknown },
): ModelUsage | undefined {
  const meter = new CumulativeMeter<Tokens>();
  const restored = entries(resumed?.restored);
  for (const [model, u] of restored) meter.delta(model, tokens(u));
  meter.newProcess();
  const now = entries(modelUsage);
  const marked = !!resumed && !restored.length && now.some(([, u]) => priced(u));
  const out: ModelUsage = {};
  for (const [model, u] of now) {
    if (marked && !priced(u)) continue;
    const turn = meter.delta(model, tokens(u));
    if (restored.length && !Object.values(turn).some((n) => n > 0)) continue;
    const window = Number(u.contextWindow);
    out[model] = { ...turn, ...(window > 0 ? { context_window: window } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}

/** Without a record, listed models only partly priced by this process mean an
 *  earlier turn's totals were restored from somewhere unreadable. */
function unaccounted(modelUsage: unknown): boolean {
  const now = entries(modelUsage).map(([, u]) => priced(u));
  return now.includes(true) && now.includes(false);
}

/** What the resumed process's running totals start from (#863): zero when the
 *  transcript records none, undefined when that cannot be told. */
function startedFrom(
  state: CostState | undefined,
  modelUsage: unknown,
): AgentMessage['restored_totals'] {
  if (!state) return undefined;
  const usd = state.totalCostUSD;
  if (typeof usd !== 'number' && unaccounted(modelUsage)) return undefined;
  const none = { input: 0, output: 0, cache_read: 0, cache_creation: 0 };
  return {
    cost_usd: typeof usd === 'number' ? usd : 0,
    ...(sumModelUsage(state.modelUsage) ?? none),
  };
}

/** Each result's `total_cost_usd` less what the resume restored, as a running
 *  total over the query's results. Null when the total may include earlier turns'
 *  and what they cost cannot be read. */
function resumedRunCost(state: CostState | undefined) {
  const before = state?.totalCostUSD;
  const meter = new CumulativeMeter<{ usd: number }>();
  if (typeof before === 'number') meter.delta('', { usd: before });
  meter.newProcess();
  let run = 0;
  return (total: number, modelUsage: unknown): number | null => {
    if (typeof before !== 'number' && total > 0 && (!state || unaccounted(modelUsage))) return null;
    run += meter.delta('', { usd: total }).usd;
    return run;
  };
}

/** What a query's results add to the session it resumes, if any (#857, #860).
 *  Call before the query starts: its process appends a `cost-state` of its own. */
export function resumeAccounting(
  sessionId: string | undefined,
  env: Record<string, string | undefined>,
) {
  const state = sessionId ? resumedCostState(sessionId, env) : undefined;
  const resumed = sessionId ? { restored: state?.modelUsage } : undefined;
  const runCost = sessionId ? resumedRunCost(state) : undefined;
  return {
    modelUsage: (now: unknown): ModelUsage | undefined => perModelUsage(now, resumed),
    /** A resumed result's `run_cost_usd` and `restored_totals`; nothing on a
     *  fresh session. */
    cost: (
      total: unknown,
      modelUsage: unknown,
    ): Pick<AgentMessage, 'run_cost_usd' | 'restored_totals'> => {
      if (!runCost || typeof total !== 'number' || !Number.isFinite(total)) return {};
      const from = startedFrom(state, modelUsage);
      return {
        run_cost_usd: runCost(total, modelUsage),
        ...(from ? { restored_totals: from } : {}),
      };
    },
  };
}

/** The context window of the model that served a call. `modelUsage` may key it
 *  with a suffix (`[1m]`, a date): the largest match is the one that cannot warn
 *  too early. */
export function contextWindowOf(
  modelUsage: unknown,
  model: string | undefined,
): number | undefined {
  const all = entries(modelUsage);
  const matching = model ? all.filter(([k]) => k.startsWith(model) || model.startsWith(k)) : [];
  const from = matching.length ? matching : all.length === 1 ? all : [];
  const windows = from.map(([, u]) => Number(u.contextWindow)).filter((n) => n > 0);
  return windows.length ? Math.max(...windows) : undefined;
}
