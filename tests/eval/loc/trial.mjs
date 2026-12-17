// One trial and the trial loop of the localisation eval (#892), apart from
// run.mjs so a test can drive them with a mocked agent. The agent is an
// injected function `(argv) => { status, stdout, stderr, error }`; run.mjs
// passes the real `claude` spawn, trial.test.ts a canned stream.
import {
  claudeArgs,
  outsidePaths,
  parseAnswer,
  parseStream,
  scoreAnswer,
  toolSummary,
  totalTokens,
} from './lib.mjs';

/**
 * Run one trial through `agent` and return its ledger record. `guard` is the
 * ledger-wide SpendGuard: the per-trial cap is the smaller of `runCap` and
 * what it has left, and a trial without a reported cost is charged that cap.
 */
export function runOne({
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
}) {
  const cap = Math.min(guard.remainingUsd, runCap);
  const t0 = Date.now();
  const p = agent(
    claudeArgs({
      model,
      prompt: variant === 'title' ? run.task.promptTitle : run.task.prompt,
      arm,
      mcpConfig,
      settingsFile,
      maxBudgetUsd: cap,
      maxTurns,
    }),
  );
  const wallMs = Date.now() - t0;
  const s = parseStream(p.stdout);
  const answer = parseAnswer(s.text, dir);
  const charged = guard.record(s.costUsd, cap);
  return {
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
}

/**
 * Run `todo` one trial at a time until it is done or the next trial could
 * pass the cap. `runTrial(run, i)` does the setup and returns the record;
 * `append(rec, i)` persists it (and may print progress); `log(text)` reports the stop.
 */
export function runPlan({ todo, guard, assumeUsd, runTrial, append, log }) {
  let ran = 0;
  for (let i = 0; i < todo.length; i++) {
    if (!guard.canStart(assumeUsd)) {
      log(
        `stopping: $${guard.spentUsd.toFixed(2)} spent, next trial could pass the $${guard.maxUsd} cap`,
      );
      return { ran, stoppedEarly: true };
    }
    const rec = runTrial(todo[i], i);
    append(rec, i);
    ran++;
  }
  return { ran, stoppedEarly: false };
}
