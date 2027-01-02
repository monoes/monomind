// Turn outcome classification and cost-settlement helpers for tests/eval/ab/run.mjs.
// Pure functions, zero I/O. Keeps failed, quota-limited, and budget-squeezed turns
// out of results (and retriable on resume) while charging at least the cap on partial usage.

export const FAILED_RUN_STATUSES = new Set(['failed', 'quota-limited', 'budget-squeezed']);

const QUOTA_TEXT_RE =
  /usage limit|hit your limit|quota|rate[- ]?limit|too many requests|\b429\b|insufficient.*(?:balance|credit|funds)|out of credits/i;

/** True when a run record is a valid completed measurement (not failed/quota/squeezed). */
export function isCompletedResult(r) {
  if (r?.status !== 'done') return false;
  if (r.error?.code === 'quota' || r.error?.code === 'rate-limited') return false;
  if (r.budgetSqueezed && r.error?.code === 'budget') return false;
  return true;
}

/**
 * Classify an `agent exec` turn outcome so failed, quota-limited, and
 * budget-squeezed turns are marked as such, excluded from results, and retried
 * on resume. Normal `max_turns` / `tool_round_cap` and unsqueezed per-turn cap
 * hits stay `done` so legitimate agent failures count in the pass rate.
 */
export function classifyTurnOutcome({
  exec,
  exitStatus,
  signal = null,
  spawnError = null,
  cap,
  fullCap,
}) {
  const r = exec.result;
  const errCode = exec.error?.code ?? null;
  const exitCode = exec.exitCode ?? exitStatus;
  const squeezed =
    typeof cap === 'number' &&
    typeof fullCap === 'number' &&
    Number.isFinite(cap) &&
    Number.isFinite(fullCap) &&
    cap + 1e-9 < fullCap;
  const hasDoneFrame = exec.exitCode !== null && !signal && !spawnError;
  const stopReason = r?.stop_reason ?? null;
  const isTurnCapStop = stopReason === 'max_turns' || stopReason === 'tool_round_cap';
  const hitBudget =
    errCode === 'budget' || r?.subtype === 'error_max_budget_usd' || stopReason === 'budget';
  const reportedCost =
    typeof r?.cost_usd === 'number' && Number.isFinite(r.cost_usd) ? r.cost_usd : null;
  const errText = `${exec.error?.message ?? ''}\n${r?.is_error ? (r.text ?? '') : ''}`;

  if (
    errCode === 'quota' ||
    errCode === 'rate-limited' ||
    ((exitCode !== 0 || r?.is_error === true || Boolean(exec.error)) && QUOTA_TEXT_RE.test(errText))
  ) {
    return {
      status: 'quota-limited',
      reason: errCode === 'rate-limited' ? 'rate-limited' : 'quota',
      budgetSqueezed: squeezed,
      turnFailed: true,
    };
  }
  if (
    squeezed &&
    (hitBudget ||
      (reportedCost !== null && reportedCost >= cap - 1e-6) ||
      (typeof exec.usageCostUsd === 'number' && exec.usageCostUsd >= cap - 1e-6))
  ) {
    return {
      status: 'budget-squeezed',
      reason: 'budget-squeezed',
      budgetSqueezed: true,
      turnFailed: true,
    };
  }
  if (hasDoneFrame && !hitBudget && isTurnCapStop && (!errCode || errCode === 'runner-error'))
    return { status: 'done', reason: null, budgetSqueezed: squeezed, turnFailed: false };
  if (hasDoneFrame && hitBudget && !squeezed)
    return { status: 'done', reason: null, budgetSqueezed: false, turnFailed: false };
  if (spawnError)
    return {
      status: 'failed',
      reason: `spawn:${spawnError.code ?? 'error'}`,
      budgetSqueezed: squeezed,
      turnFailed: true,
    };
  if (signal)
    return {
      status: 'failed',
      reason: `signal:${signal}`,
      budgetSqueezed: squeezed,
      turnFailed: true,
    };
  if (errCode)
    return { status: 'failed', reason: errCode, budgetSqueezed: squeezed, turnFailed: true };
  if (exitCode !== 0)
    return {
      status: 'failed',
      reason: `exit-${exitCode ?? 'unknown'}`,
      budgetSqueezed: squeezed,
      turnFailed: true,
    };
  if (!r || r.is_error === true || (r.subtype && r.subtype !== 'success'))
    return {
      status: 'failed',
      reason: r?.subtype ?? 'no-result',
      budgetSqueezed: squeezed,
      turnFailed: true,
    };
  return { status: 'done', reason: null, budgetSqueezed: squeezed, turnFailed: false };
}

/**
 * Determine settleable cost for a turn. Partial `usage` events without a final
 * `result` + `done` frame never settle below the reserved cap (`knownCostUsd`
 * is null, so `SpendGuard.reserve().settle` charges `max(cap, floorUsd)`).
 */
export function settleTurnCost({ exec, signal = null, spawnError = null }) {
  const r = exec.result;
  const hasDoneFrame = exec.exitCode !== null && !signal && !spawnError;
  const resultCost =
    hasDoneFrame && typeof r?.cost_usd === 'number' && Number.isFinite(r.cost_usd)
      ? r.cost_usd
      : null;
  const observedCost = Math.max(
    typeof r?.cost_usd === 'number' && Number.isFinite(r.cost_usd) ? r.cost_usd : 0,
    typeof exec.usageCostUsd === 'number' && Number.isFinite(exec.usageCostUsd)
      ? exec.usageCostUsd
      : 0,
  );
  return {
    knownCostUsd: resultCost !== null ? Math.max(resultCost, observedCost) : null,
    floorUsd: observedCost,
  };
}
