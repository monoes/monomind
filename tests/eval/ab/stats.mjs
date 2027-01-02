// Paired statistical analysis and telemetry summaries for the A/B runner (#900).
// Pure functions, zero dependencies, zero I/O.

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Log factorial via direct sum (exact and fast up to thousands of pairs). */
function logFact(n) {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/**
 * Exact two-sided binomial p-value for symmetric p = 0.5 (used by McNemar's
 * exact test on discordant pairs `b`, `c` and the exact paired sign test).
 */
export function exactBinomialTwoSided(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  const logHalfN = n * Math.log(0.5);
  const lfN = logFact(n);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(lfN - logFact(i) - logFact(n - i) + logHalfN);
  }
  return Math.min(1, 2 * tail);
}

/** Total tokens of a run record, including cache read and cache creation tokens. */
export function totalRunTokens(tokens) {
  if (!tokens) return null;
  return (
    (tokens.input ?? 0) +
    (tokens.cacheRead ?? 0) +
    (tokens.cacheCreation ?? 0) +
    (tokens.output ?? 0)
  );
}

function pairedContinuous(pairs, pick) {
  const deltas = [];
  const ratios = [];
  let pos = 0;
  let neg = 0;
  for (const [b, t] of pairs) {
    const bv = pick(b);
    const tv = pick(t);
    if (typeof bv !== 'number' || typeof tv !== 'number') continue;
    const d = tv - bv;
    deltas.push(d);
    if (d > 0) pos += 1;
    else if (d < 0) neg += 1;
    if (bv > 0) ratios.push(tv / bv);
  }
  const n = deltas.length;
  const m = mean(deltas);
  let ci95 = null;
  if (n >= 2) {
    const variance = deltas.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1);
    const se = Math.sqrt(variance / n);
    ci95 = { lo: m - 1.96 * se, hi: m + 1.96 * se };
  }
  return {
    n,
    meanDelta: m,
    medianDelta: median(deltas),
    ci95,
    meanRatio: mean(ratios),
    medianRatio: median(ratios),
    pos,
    neg,
    signPValue: exactBinomialTwoSided(pos, neg),
  };
}

function comparePair(baseRuns, treatRuns) {
  const byKey = (rs) =>
    new Map(rs.filter((r) => r.status === 'done').map((r) => [`${r.task}\0${r.rep}`, r]));
  const bm = byKey(baseRuns);
  const tm = byKey(treatRuns);
  const pairs = [];
  for (const [k, b] of bm) if (tm.has(k)) pairs.push([b, tm.get(k)]);

  let bothPass = 0;
  let treatOnly = 0;
  let baseOnly = 0;
  let bothFail = 0;
  for (const [b, t] of pairs) {
    if (b.success && t.success) bothPass += 1;
    else if (!b.success && t.success) treatOnly += 1;
    else if (b.success && !t.success) baseOnly += 1;
    else bothFail += 1;
  }
  const n = pairs.length;
  const baseRate = n ? (bothPass + baseOnly) / n : null;
  const treatRate = n ? (bothPass + treatOnly) / n : null;

  // Task-level paired mean (avoids treating multiple reps of one task as independent).
  const taskKeys = [...new Set(pairs.map(([b]) => b.task))];
  const taskDeltas = taskKeys.map((task) => {
    const ps = pairs.filter(([b]) => b.task === task);
    const br = mean(ps.map(([b]) => (b.success ? 1 : 0)));
    const tr = mean(ps.map(([, t]) => (t.success ? 1 : 0)));
    return tr - br;
  });
  const taskPos = taskDeltas.filter((d) => d > 0).length;
  const taskNeg = taskDeltas.filter((d) => d < 0).length;

  return {
    n,
    mcnemar: {
      bothPass,
      treatOnly,
      baseOnly,
      bothFail,
      baseRate,
      treatRate,
      deltaRate: n ? (treatOnly - baseOnly) / n : null,
      pValue: exactBinomialTwoSided(treatOnly, baseOnly),
    },
    byTask: {
      tasks: taskKeys.length,
      meanDeltaRate: mean(taskDeltas),
      improved: taskPos,
      regressed: taskNeg,
      signPValue: exactBinomialTwoSided(taskPos, taskNeg),
    },
    costUsd: pairedContinuous(pairs, (r) => r.costUsd),
    tokens: pairedContinuous(pairs, (r) => totalRunTokens(r.tokens)),
    wallMs: pairedContinuous(pairs, (r) => r.wallMs),
  };
}

/**
 * Paired comparison across arms on matching `(task, rep)` finished runs.
 * Picks `baseline` (`plain`, `off`, `mem-off`, or first arm) and compares every
 * other arm against it (plus all ordered pairs when <= 5 arms).
 */
export function pairedAnalysis(runs, { baseline } = {}) {
  const arms = [...new Set(runs.map((r) => r.arm))];
  const base =
    baseline ?? (['plain', 'mem-off', 'off'].find((a) => arms.includes(a)) || arms[0] || null);
  const pairs = {};
  if (arms.length >= 2) {
    const wanted = [];
    for (const a of arms) {
      if (base && a !== base) wanted.push([base, a]);
    }
    if (arms.length <= 5) {
      for (let i = 0; i < arms.length; i++) {
        for (let j = i + 1; j < arms.length; j++) {
          const k1 = `${arms[i]}->${arms[j]}`;
          const k2 = `${arms[j]}->${arms[i]}`;
          if (!wanted.some(([x, y]) => `${x}->${y}` === k1 || `${x}->${y}` === k2)) {
            wanted.push([arms[i], arms[j]]);
          }
        }
      }
    }
    for (const [b, t] of wanted) {
      pairs[`${b}->${t}`] = comparePair(
        runs.filter((r) => r.arm === b),
        runs.filter((r) => r.arm === t),
      );
    }
  }
  return { baseline: base, pairs };
}

/** Aggregate second-brain.jsonl telemetry across an arm's finished runs. */
export function summarizeSecondBrain(done) {
  const withSb = done.filter((r) => r.secondBrain);
  if (!withSb.length) return null;
  let prompts = 0;
  let injectedCount = 0;
  let heldCount = 0;
  let tokens = 0;
  let heldTokens = 0;
  const skipReasons = {};
  for (const r of withSb) {
    const sb = r.secondBrain;
    prompts += sb.prompts ?? 0;
    injectedCount += sb.injectedCount ?? 0;
    heldCount += sb.heldCount ?? 0;
    tokens += sb.tokens ?? 0;
    heldTokens += sb.heldTokens ?? 0;
    for (const [k, v] of Object.entries(sb.skipReasons ?? {}))
      skipReasons[k] = (skipReasons[k] ?? 0) + v;
  }
  return {
    runsLogged: withSb.length,
    runsWithInjection: withSb.filter((r) => (r.secondBrain.injectedCount ?? 0) > 0).length,
    prompts,
    injectedCount,
    heldCount,
    deliveryRate: prompts ? injectedCount / prompts : 0,
    tokensTotal: tokens,
    tokensMeanPerRun: tokens / withSb.length,
    heldTokensTotal: heldTokens,
    skipReasons,
  };
}

/** Aggregate context/use.ts injection use counts across an arm's finished runs. */
export function summarizeInjectionUse(done) {
  const withUse = done.filter((r) => r.injectionUse);
  if (!withUse.length) return null;
  let sessions = 0;
  let injected = 0;
  let used = 0;
  const bySource = {};
  for (const r of withUse) {
    const u = r.injectionUse;
    sessions += u.sessions ?? 0;
    for (const item of u.items ?? []) {
      injected += item.injected ?? 0;
      used += item.used ?? 0;
      bySource[item.source] ??= { injected: 0, used: 0 };
      bySource[item.source].injected += item.injected ?? 0;
      bySource[item.source].used += item.used ?? 0;
    }
  }
  for (const entry of Object.values(bySource)) {
    entry.useRate = entry.injected ? entry.used / entry.injected : null;
  }
  return {
    sessions,
    injected,
    used,
    useRate: injected ? used / injected : null,
    bySource,
  };
}
