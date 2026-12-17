// Token and cost estimate for a planned run of the localisation eval (#892).
// Pure: it reads usage from earlier ledgers and a price, and calls no model.
// run.mjs prints it in its dry run; estimate.test.ts covers it.

/**
 * USD per million tokens. claude-sonnet-5-5 is the model of the committed
 * ledgers: these four numbers reproduce the `costUsd` of all 360 trials there
 * to the cent fraction (estimate.test.ts checks it); cacheWrite is the 1-hour
 * cache tier that Claude Code uses. Another model needs `--price`.
 */
export const PRICES = {
  'claude-sonnet-5-5': {
    input: 2,
    cacheWrite: 4,
    cacheRead: 0.1,
    output: 10,
    source: 'fitted to tests/eval/loc/results',
  },
};

/** `--price in,cacheWrite,cacheRead,out` (USD per million tokens). */
export function parsePrice(text) {
  const parts = String(text ?? '')
    .split(',')
    .map((s) => (s.trim() === '' ? Number.NaN : Number(s)));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0))
    throw new Error(
      '--price needs four non-negative numbers: input,cacheWrite,cacheRead,output (USD per million tokens)',
    );
  const [input, cacheWrite, cacheRead, output] = parts;
  return { input, cacheWrite, cacheRead, output, source: '--price' };
}

export function resolvePrice(model, override) {
  if (override !== undefined) return parsePrice(override);
  const p = PRICES[model];
  if (!p)
    throw new Error(
      `no built-in price for ${model}; pass --price in,cacheWrite,cacheRead,out (USD per million tokens)`,
    );
  return p;
}

/** USD of one usage object (`claude -p` result usage) at a price. */
export function usageCost(usage, price) {
  if (!usage) return 0;
  return (
    ((usage.input_tokens ?? 0) * price.input +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      (usage.output_tokens ?? 0) * price.output) /
    1e6
  );
}

const FIELDS = [
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'output_tokens',
];
const slim = (u) => Object.fromEntries(FIELDS.map((f) => [f, u?.[f] ?? 0]));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function summarize(rows) {
  const usages = rows.map((r) => r.u);
  const costs = rows.map((r) => r.cost).filter(Number.isFinite);
  const m = Object.fromEntries(FIELDS.map((f) => [f, mean(usages.map((u) => u[f]))]));
  return {
    n: usages.length,
    usage: m,
    tokens: FIELDS.reduce((a, f) => a + m[f], 0),
    /** mean cost the ledger itself reported (at the price of its run), when it has any */
    usd: costs.length ? mean(costs) : null,
    usages,
  };
}

/**
 * Mean usage per `variant/arm` over ledger rows, plus `variant/*` pooled over
 * every arm of a variant. A row without a variant counts as `full`; a row
 * without usage is skipped.
 */
export function priorsFromLedgers(rows) {
  const groups = {};
  for (const r of rows) {
    if (!r.usage) continue;
    const variant = r.variant ?? 'full';
    for (const key of [`${variant}/${r.arm}`, `${variant}/*`])
      (groups[key] ??= []).push({ u: slim(r.usage), cost: r.costUsd });
  }
  return Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, summarize(v)]));
}

const otherVariant = (v) => (v === 'full' ? 'title' : 'full');

/** The prior to use for an arm and where it came from, in order of how close it is. */
function pickPrior(priors, variant, arm) {
  const tries = [
    ['ledger', `${variant}/${arm}`],
    ['variant-mean', `${variant}/*`],
    ['other-variant', `${otherVariant(variant)}/${arm}`],
    ['other-variant', `${otherVariant(variant)}/*`],
  ];
  for (const [basis, key] of tries) if (priors[key]) return { basis, prior: priors[key] };
  return { basis: 'assumed', prior: null };
}

const p90 = (xs) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(0.9 * xs.length))];

/**
 * Plan estimate for `tasks` x `arms` x `seeds` trials.
 *  - totalUsd: sum of each arm's mean per-trial cost (at `price`) times `scale`.
 *  - p90Usd: the same with each arm's 90th-percentile trial (a bad-luck bound).
 *  - ceilingUsd: every trial at `runCapUsd`, the most the per-trial cap lets it spend.
 * The token counts are the model-agnostic usage of the earlier ledgers, so a
 * different model's estimate holds only if it reads and writes about as much.
 */
export function estimateRuns({
  tasks,
  arms,
  seeds,
  variant = 'full',
  price,
  priors,
  scale = 1,
  assumeUsd = 0.3,
  runCapUsd = 1.5,
}) {
  if (!(tasks > 0) || !(seeds > 0)) throw new Error('tasks and seeds must be positive');
  const per = tasks * seeds;
  const perArm = arms.map((arm) => {
    const { basis, prior } = pickPrior(priors, variant, arm);
    const usdPerTrial = prior ? usageCost(prior.usage, price) * scale : assumeUsd;
    const p90PerTrial = prior
      ? p90(prior.usages.map((u) => usageCost(u, price))) * scale
      : assumeUsd;
    return {
      arm,
      basis,
      trials: per,
      tokensPerTrial: prior ? prior.tokens * scale : null,
      usdPerTrial,
      p90PerTrial,
      usd: usdPerTrial * per,
    };
  });
  const sum = (f) => perArm.reduce((a, r) => a + f(r), 0);
  return {
    trials: per * arms.length,
    perArm,
    totalTokens: sum((r) => (r.tokensPerTrial ?? 0) * r.trials),
    totalUsd: sum((r) => r.usd),
    p90Usd: sum((r) => r.p90PerTrial * r.trials),
    ceilingUsd: per * arms.length * runCapUsd,
    scale,
  };
}
