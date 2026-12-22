// packages/@monomind/cli/src/orgrt/completion-evidence-verify.ts
/**
 * Opt-in daemon-side verification of `org_task_done` completion evidence
 * (`run_config.completion_evidence_verify: true`).
 *
 * `checkTaskEvidence` validates the shape, assignee, and HEAD sha of evidence,
 * but trusts the `exitCode` reported by the role. When an org opts in to
 * `completion_evidence_verify`, the daemon independently re-runs each declared
 * evidence command in the role's worktree with a timeout and compares the
 * actual exit code against both the role's claimed `exitCode` and
 * `expectedExit(check)`.
 *
 * The command is text a role wrote, so it runs behind the role's authority
 * mask (never without one), with the git guard env and an allowlisted
 * environment. That is NOT parity with the Claude SDK sandbox: the network
 * stays open, the filesystem outside the mask's protected paths stays
 * writable, and the redirection check stops mistakes, not a nested shell.
 */

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { maskedCommand } from './authority-mask.js';
import { isSeatbeltMask } from './authority-mask-seatbelt.js';
import { isWinMask } from './authority-mask-win32.js';
import type { EvidenceCheck, TaskEvidence } from './completion-gate.js';
import { expectedExit } from './completion-gate.js';
import { redactSecrets } from './policy-secrets.js';

export const DEFAULT_EVIDENCE_VERIFY_TIMEOUT_MS = 30_000;
/** All checks of one close together: the re-run blocks the daemon. */
const TOTAL_TIMEOUT_MS = 120_000;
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
  /** The role's authority mask (authority-mask.ts). Without it nothing is run. */
  mask?: string[];
  /** Why this role's commands must not be run at all. */
  blocked?: (command: string) => string | undefined;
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

/** Keeps the end, where test runners print what failed. */
function capOutput(text: string, maxChars: number): string {
  const trimmed = redactSecrets(text).trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(-maxChars)}`;
}

const ENV_ALLOW =
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z_]+|TERM|TZ|TMPDIR|TMP|TEMP|CI|SystemRoot|ComSpec|PATHEXT|USERPROFILE)$/i;

/** Only what a test command needs: no daemon secrets, operator keys or tokens. */
export function scrubbedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => ENV_ALLOW.test(k))),
    // The token files gh and npm would otherwise read from HOME.
    GH_CONFIG_DIR: '/dev/null',
    NPM_CONFIG_USERCONFIG: '/dev/null',
  };
}

/** The first unquoted `<`/`>` redirection target not inside `cwd`, or unknowable. */
export function outsideRedirect(command: string, cwd: string): string | undefined {
  // Quoted strings and escapes matched whole, so an operator inside one is skipped.
  const shellPart =
    /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|<<<?|[<>]{1,2}[|&]?\s*((?:'[^']*'|"[^"]*"|[^\s;&|<>()'"])*)/g;
  for (const m of command.matchAll(shellPart)) {
    if (m[1] === undefined) continue;
    const target = m[1].replace(/['"]/g, '');
    if (target === '/dev/null' || /^(\d+|-)?$/.test(target)) continue;
    const abs = resolve(cwd, target);
    if (/^~|[$`\\]/.test(target) || !abs.startsWith(resolve(cwd) + sep)) return m[1];
  }
  return undefined;
}

function defaultRunner(mask: string[]): EvidenceCommandRunner {
  // bwrap: take the command's whole process tree down with it.
  const args = isSeatbeltMask(mask) || isWinMask(mask) ? mask : ['--die-with-parent', ...mask];
  return (command, { cwd, timeoutMs, env }) => {
    const win = process.platform === 'win32';
    const [bin, argv] = maskedCommand(
      args,
      win ? 'cmd.exe' : '/bin/sh',
      win ? ['/d', '/s', '/c', command] : ['-c', command],
    );
    // Output goes to a file: a pipe held open by a grandchild would outlast
    // the timeout, and a noisy suite would overflow spawnSync's buffer.
    const dir = mkdtempSync(join(tmpdir(), 'orgrt-evidence-'));
    const file = join(dir, 'output');
    const fd = openSync(file, 'w+');
    try {
      const options = {
        cwd,
        timeout: timeoutMs,
        killSignal: 'SIGKILL' as const,
        stdio: ['ignore', fd, fd] as ['ignore', number, number],
        env,
        // Its own process group, so what it leaves running can be killed.
        detached: !win,
      };
      const res = spawnSync(bin, argv, options);
      if (!win && res.pid) {
        try {
          process.kill(-res.pid, 'SIGKILL');
        } catch {
          /* nothing left in the group */
        }
      }
      const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
      const size = fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, 64 * 1024));
      readSync(fd, tail, 0, tail.length, size - tail.length);
      return {
        exitCode: timedOut ? 124 : (res.status ?? 1),
        output: tail.toString('utf8'),
        timedOut,
      };
    } finally {
      closeSync(fd);
      unlinkSync(file);
      rmdirSync(dir);
    }
  };
}

function formatFailure(r: VerifiedCheckResult, cwd: string, timeoutMs: number): string {
  const outLine = r.output ? `\n  ${r.output}` : '';
  if (r.timedOut) {
    return `  $ ${r.command}\n  timed out after ${timeoutMs}ms in ${cwd}${outLine}`;
  }
  return `  $ ${r.command}\n  claimed exit ${r.claimedExit} (expected ${r.expectedExit}), daemon re-run in ${cwd} got exit ${r.actualExit}${outLine}`;
}

const refuse = (why: string): EvidenceVerifyResult => ({
  ok: false,
  refusal: `org_task_done refused (run_config.completion_evidence_verify): ${why}`,
  results: [],
});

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
  if (!opts.runner && !opts.mask?.length)
    return refuse(
      'there is no authority mask to re-run the evidence behind (host_isolation "off", or no bubblewrap/Seatbelt on this host), so nothing was run. The operator must make the mask available or turn completion_evidence_verify off.',
    );
  for (const { command } of evidence.checks) {
    const redirect = outsideRedirect(command, cwd);
    if (redirect !== undefined)
      return refuse(`\`${command}\` redirects to ${redirect}, outside the role worktree ${cwd}.`);
    const why = opts.blocked?.(command);
    if (why) return refuse(why);
  }
  const run = opts.runner ?? defaultRunner(opts.mask as string[]);
  const env = opts.env ?? scrubbedEnv(process.env);
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;

  const results: VerifiedCheckResult[] = [];
  const failures: VerifiedCheckResult[] = [];

  for (const check of evidence.checks as EvidenceCheck[]) {
    const exp = expectedExit(check);
    const left = deadline - Date.now();
    const out =
      left > 0
        ? run(check.command, { cwd, timeoutMs: Math.min(timeoutMs, left), env })
        : { exitCode: 124, output: '', timedOut: true };
    const timedOut = out.timedOut === true;
    const passed = !timedOut && out.exitCode === check.exitCode && out.exitCode === exp;
    const entry: VerifiedCheckResult = {
      command: redactSecrets(check.command),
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
