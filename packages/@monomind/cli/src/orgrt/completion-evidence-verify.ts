// packages/@monomind/cli/src/orgrt/completion-evidence-verify.ts
/**
 * Opt-in daemon-side verification of `org_task_done` completion evidence
 * (`run_config.completion_evidence_verify: true`).
 *
 * `checkTaskEvidence` validates the shape, assignee, and HEAD sha of evidence,
 * but trusts the `exitCode` reported by the role. When an org opts in to
 * `completion_evidence_verify`, the daemon independently re-runs each declared
 * evidence command inside the role's sandboxed worktree with an explicit
 * timeout and compares the actual exit code against both the role's claimed
 * `exitCode` and `expectedExit(check)`.
 */

import { spawnSync } from 'node:child_process';
import type { EvidenceCheck, TaskEvidence } from './completion-gate.js';
import { expectedExit } from './completion-gate.js';

export const DEFAULT_EVIDENCE_VERIFY_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_CHARS = 1_000;

export interface EvidenceCommandRunResult {
  exitCode: number;
  output: string;
  timedOut?: boolean;
}

export type EvidenceCommandRunner = (
  command: string,
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => EvidenceCommandRunResult;

export interface VerifyEvidenceOptions {
  timeoutMs?: number;
  maxOutputChars?: number;
  env?: NodeJS.ProcessEnv;
  /** Optional OS-sandbox command prefix (e.g. bwrap / seatbelt) to wrap `/bin/sh -c`. */
  sandboxPrefix?: string[];
  /** Injectable command runner for unit testing. */
  runner?: EvidenceCommandRunner;
}

export interface VerifiedCheckResult {
  command: string;
  claimedExit: number;
  expectedExit: number;
  actualExit: number;
  passed: boolean;
  timedOut: boolean;
  output: string;
}

export interface EvidenceVerifyResult {
  ok: boolean;
  refusal: string | null;
  results: VerifiedCheckResult[];
}

function capOutput(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function defaultRunner(sandboxPrefix?: string[]): EvidenceCommandRunner {
  return (command, { cwd, timeoutMs, env }) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
    const [bin, args] =
      sandboxPrefix && sandboxPrefix.length > 0
        ? [sandboxPrefix[0], [...sandboxPrefix.slice(1), shell, ...shellArgs]]
        : [shell, shellArgs];

    const res = spawnSync(bin, args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ?? process.env,
    });

    const timedOut =
      res.error !== undefined && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    const combined = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    const exitCode = timedOut ? 124 : (res.status ?? 1);
    return { exitCode, output: combined, timedOut };
  };
}

function formatFailure(r: VerifiedCheckResult, cwd: string, timeoutMs: number): string {
  const outLine = r.output ? `\n  ${r.output}` : '';
  if (r.timedOut) {
    return `  $ ${r.command}\n  timed out after ${timeoutMs}ms in ${cwd}${outLine}`;
  }
  return `  $ ${r.command}\n  claimed exit ${r.claimedExit} (expected ${r.expectedExit}), daemon re-run in ${cwd} got exit ${r.actualExit}${outLine}`;
}

/**
 * Re-run every declared evidence command in `cwd` (the role's sandboxed
 * worktree) and verify its exit code matches both the role's claimed
 * `exitCode` and `expectedExit(check)`.
 */
export function verifyTaskEvidenceCommands(
  evidence: TaskEvidence,
  cwd: string,
  opts: VerifyEvidenceOptions = {},
): EvidenceVerifyResult {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EVIDENCE_VERIFY_TIMEOUT_MS;
  const maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const run = opts.runner ?? defaultRunner(opts.sandboxPrefix);

  const results: VerifiedCheckResult[] = [];
  const failures: VerifiedCheckResult[] = [];

  for (const check of evidence.checks as EvidenceCheck[]) {
    const exp = expectedExit(check);
    const out = run(check.command, { cwd, timeoutMs, env: opts.env });
    const timedOut = out.timedOut === true;
    const passed = !timedOut && out.exitCode === check.exitCode && out.exitCode === exp;
    const entry: VerifiedCheckResult = {
      command: check.command,
      claimedExit: check.exitCode,
      expectedExit: exp,
      actualExit: out.exitCode,
      passed,
      timedOut,
      output: capOutput(out.output, maxOutputChars),
    };
    results.push(entry);
    if (!passed) failures.push(entry);
  }

  if (failures.length === 0) {
    return { ok: true, refusal: null, results };
  }

  const detail = failures.map((f) => formatFailure(f, cwd, timeoutMs)).join('\n');
  return {
    ok: false,
    refusal: `org_task_done refused (run_config.completion_evidence_verify): ${failures.length} acceptance command(s) failed daemon re-verification:\n${detail}\nFix the failure or re-run the checks in your worktree and close the task again with accurate exit codes.`,
    results,
  };
}
