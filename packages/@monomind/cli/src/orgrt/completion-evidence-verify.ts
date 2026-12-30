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

import { spawn } from 'node:child_process';
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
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
/** All checks of one close together. */
const TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_CHARS = 1_000;

export interface EvidenceCommandRunResult {
  exitCode: number;
  output: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export type EvidenceCommandRunner = (
  command: string,
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => EvidenceCommandRunResult | Promise<EvidenceCommandRunResult>;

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
  /** Aborts any in-flight verification command (e.g. on org stop). */
  signal?: AbortSignal;
}

export interface VerifiedCheckResult {
  command: string;
  claimedExit: number;
  expectedExit: number;
  actualExit: number;
  passed: boolean;
  timedOut: boolean;
  aborted?: boolean;
  output: string;
}

export interface EvidenceVerifyResult {
  ok: boolean;
  refusal: string | null;
  results: VerifiedCheckResult[];
  aborted?: boolean;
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

function killProcessGroup(pid: number | undefined, win: boolean): void {
  if (!pid) return;
  try {
    process.kill(win ? pid : -pid, 'SIGKILL');
  } catch {
    /* nothing left in the group */
  }
}

const activeChecks = new Map<number, { win: boolean; cleanupTemp: () => void }>();

function killActiveEvidenceChecks(): void {
  for (const [pid, { win, cleanupTemp }] of activeChecks) {
    killProcessGroup(pid, win);
    cleanupTemp();
  }
  activeChecks.clear();
}

function registerActiveCheck(pid: number | undefined, win: boolean, cleanupTemp: () => void): void {
  if (!pid) return;
  activeChecks.set(pid, { win, cleanupTemp });
  if (activeChecks.size === 1) process.on('exit', killActiveEvidenceChecks);
}

function unregisterActiveCheck(pid: number | undefined): void {
  if (!pid || !activeChecks.delete(pid)) return;
  if (activeChecks.size === 0) process.off('exit', killActiveEvidenceChecks);
}

const cwdQueues = new Map<string, Promise<void>>();

function normalizeCwdKey(cwd: string): string {
  const abs = resolve(cwd);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Serialize evidence verification per working directory so concurrent closes
 *  in the same workspace do not collide on shared build/lock files. */
async function acquireCwdLock(cwd: string, signal?: AbortSignal): Promise<(() => void) | null> {
  if (signal?.aborted) return null;
  const key = normalizeCwdKey(cwd);
  const prev = cwdQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => mine);
  cwdQueues.set(key, tail);
  void tail.finally(() => {
    if (cwdQueues.get(key) === tail) cwdQueues.delete(key);
  });
  if (!signal) {
    await prev;
    return release;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((r) => {
    if (signal.aborted) {
      r('aborted');
      return;
    }
    onAbort = () => r('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const winner = await Promise.race([prev.then(() => 'acquired' as const), aborted]);
  if (onAbort) signal.removeEventListener('abort', onAbort);
  if (winner === 'aborted' || signal.aborted) {
    release();
    return null;
  }
  return release;
}

function defaultRunner(mask: string[]): EvidenceCommandRunner {
  // bwrap: take the command's whole process tree down with it.
  const args = isSeatbeltMask(mask) || isWinMask(mask) ? mask : ['--die-with-parent', ...mask];
  return (command, { cwd, timeoutMs, env, signal }) => {
    if (signal?.aborted) return Promise.resolve({ exitCode: 130, output: '', aborted: true });
    const win = process.platform === 'win32';
    const [bin, argv] = maskedCommand(
      args,
      win ? 'cmd.exe' : '/bin/sh',
      win ? ['/d', '/s', '/c', command] : ['-c', command],
    );
    // Output goes to a file: a pipe held open by a grandchild would outlast
    // the timeout, and a noisy suite would overflow an in-memory buffer.
    const dir = mkdtempSync(join(tmpdir(), 'orgrt-evidence-'));
    const file = join(dir, 'output');
    const fd = openSync(file, 'w+');
    let tempCleaned = false;
    const cleanupTemp = (): void => {
      if (tempCleaned) return;
      tempCleaned = true;
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(file);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dir);
      } catch {
        /* ignore */
      }
    };
    return new Promise<EvidenceCommandRunResult>((resolveResult) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      let child: ReturnType<typeof spawn> | undefined;

      const finish = (status: number | null, err?: Error): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (grace) clearTimeout(grace);
        signal?.removeEventListener('abort', onAbort);
        unregisterActiveCheck(child?.pid);
        killProcessGroup(child?.pid, win);
        let output = '';
        try {
          const size = fstatSync(fd).size;
          const tail = Buffer.alloc(Math.min(size, 64 * 1024));
          readSync(fd, tail, 0, tail.length, size - tail.length);
          output = tail.toString('utf8');
        } catch {
          /* best-effort tail read */
        } finally {
          cleanupTemp();
        }
        if (!output && err && !timedOut && !aborted) output = err.message;
        resolveResult({
          exitCode: aborted ? 130 : timedOut ? 124 : (status ?? 1),
          output,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
        });
      };

      const forceFinishAfterKill = (): void => {
        killProcessGroup(child?.pid, win);
        if (!grace) {
          grace = setTimeout(() => finish(null), 200);
          grace.unref?.();
        }
      };

      const onAbort = (): void => {
        aborted = true;
        forceFinishAfterKill();
      };

      try {
        child = spawn(bin, argv, {
          cwd,
          stdio: ['ignore', fd, fd],
          env,
          // Its own process group, so what it leaves running can be killed.
          detached: !win,
        });
        registerActiveCheck(child.pid, win, cleanupTemp);
      } catch (err) {
        finish(null, err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(
        () => {
          timedOut = true;
          forceFinishAfterKill();
        },
        Math.max(0, timeoutMs),
      );
      timer.unref?.();

      child.once('error', (err) => finish(null, err));
      child.once('close', (code) => finish(code));
    });
  };
}

function formatFailure(r: VerifiedCheckResult, cwd: string, timeoutMs: number): string {
  const outLine = r.output ? `\n  ${r.output}` : '';
  if (r.timedOut) {
    return `  $ ${r.command}\n  timed out after ${timeoutMs}ms in ${cwd}${outLine}`;
  }
  return `  $ ${r.command}\n  claimed exit ${r.claimedExit} (expected ${r.expectedExit}), daemon re-run in ${cwd} got exit ${r.actualExit}${outLine}`;
}

const refuse = (why: string, aborted = false): EvidenceVerifyResult => ({
  ok: false,
  refusal: `org_task_done refused (run_config.completion_evidence_verify): ${why}`,
  results: [],
  ...(aborted ? { aborted: true } : {}),
});

/**
 * Re-run every declared evidence command in `cwd` (the role's sandboxed
 * worktree) and verify its exit code matches both the role's claimed
 * `exitCode` and `expectedExit(check)`.
 */
export async function verifyTaskEvidenceCommands(
  evidence: TaskEvidence,
  cwd: string,
  opts: VerifyEvidenceOptions = {},
): Promise<EvidenceVerifyResult> {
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
  if (opts.signal?.aborted) {
    return refuse('evidence verification aborted because the org is stopping.', true);
  }
  const release = evidence.checks.length > 0 ? await acquireCwdLock(cwd, opts.signal) : () => {};
  if (!release) {
    return refuse('evidence verification aborted because the org is stopping.', true);
  }

  const results: VerifiedCheckResult[] = [];
  const failures: VerifiedCheckResult[] = [];
  try {
    const deadline = Date.now() + TOTAL_TIMEOUT_MS;
    for (const check of evidence.checks as EvidenceCheck[]) {
      if (opts.signal?.aborted) {
        return refuse('evidence verification aborted because the org is stopping.', true);
      }
      const exp = expectedExit(check);
      const left = deadline - Date.now();
      const out =
        left > 0
          ? await run(check.command, {
              cwd,
              timeoutMs: Math.min(timeoutMs, left),
              env,
              signal: opts.signal,
            })
          : { exitCode: 124, output: '', timedOut: true };
      if (out.aborted || opts.signal?.aborted) {
        return refuse('evidence verification aborted because the org is stopping.', true);
      }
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
  } finally {
    release();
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
