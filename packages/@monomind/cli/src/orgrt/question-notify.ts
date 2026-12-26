// packages/@monomind/cli/src/orgrt/question-notify.ts
// Daemon-side operator notifications when a BLOCKING question opens and once
// more before the pending-question hold expires. Never includes question text
// (which is written by a model), never builds shell or script strings from the
// org name, and reads overrides ONLY from the daemon's own environment or
// ~/.monomind/operator-settings.json (never org/project files a role can edit).

import { execFile as nodeExecFile } from 'node:child_process';
import type { OrgDaemon } from './daemon.js';
import { operatorQuestionNotifySettings, trustedHome } from './operator-settings.js';
import { OPERATOR_NOTICE_ROLE } from './question-state.js';
import { pendingBlockingQuestions } from './questions.js';

/** Send the single pre-expiry reminder this long before HOLD_TTL_MS ends. */
export const QUESTION_REMINDER_LEAD_MS = 10 * 60_000;

export const MAC_OSASCRIPT_PATH = '/usr/bin/osascript';

const MAC_OSASCRIPT_ARGS = [
  '-e',
  'on run argv',
  '-e',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  '-e',
  'end run',
  '--',
] as const;

export type QuestionNotifyExec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; windowsHide: boolean },
) => void;

export interface QuestionNotifyDeps {
  execFile?: QuestionNotifyExec;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  reminderLeadMs?: number;
}

export interface QuestionNotificationPayload {
  event: 'opened' | 'reminder';
  org: string;
  questionId: string;
  holdUntilMs?: number;
  now?: number;
}

const defaultExecFile: QuestionNotifyExec = (file, args, options) => {
  try {
    const child = nodeExecFile(file, [...args], { ...options }, () => {
      /* best-effort: missing notify-send or desktop session must not affect the daemon */
    });
    child.unref?.();
  } catch {
    /* best-effort */
  }
};

const isTruthyFlag = (v: string | undefined): boolean =>
  !!v && !/^(0|false|no|off)$/i.test(v.trim());

const isDisabledFlag = (v: string | undefined): boolean =>
  !!v && /^(0|false|off|none)$/i.test(v.trim());

/** Never notify during test runs or CI jobs. */
export function isTestOrCiEnv(env: NodeJS.ProcessEnv): boolean {
  if (isTruthyFlag(env.VITEST)) return true;
  if (env.NODE_ENV === 'test') return true;
  if (env.JEST_WORKER_ID) return true;
  return (
    isTruthyFlag(env.CI) ||
    isTruthyFlag(env.GITHUB_ACTIONS) ||
    isTruthyFlag(env.BUILDKITE) ||
    isTruthyFlag(env.CIRCLECI) ||
    isTruthyFlag(env.TRAVIS) ||
    isTruthyFlag(env.GITLAB_CI) ||
    isTruthyFlag(env.TF_BUILD)
  );
}

/** True for planted-path guard notices, which are reported once to the operator
 *  inbox and must never trigger blocking-question alerts. */
export function isPlantedPathNotice(role: string, question: string): boolean {
  return (
    role === OPERATOR_NOTICE_ROLE &&
    question.includes("path(s) that the operator's own sessions trust appeared")
  );
}

type NotifyTarget =
  | { kind: 'macos' }
  | { kind: 'linux' }
  | { kind: 'custom'; file: string; fixedArgs: string[] };

function resolveTarget(deps: QuestionNotifyDeps): NotifyTarget | null {
  const env = deps.env ?? process.env;
  if (isTestOrCiEnv(env)) return null;
  if (isDisabledFlag(env.MONOMIND_ORG_NOTIFY)) return null;
  const home = deps.home ?? trustedHome();
  const fileSettings = operatorQuestionNotifySettings(home);
  const envCmd = env.MONOMIND_ORG_NOTIFY_CMD?.trim();
  if (envCmd) return { kind: 'custom', file: envCmd, fixedArgs: [] };
  if (!isTruthyFlag(env.MONOMIND_ORG_NOTIFY) && fileSettings.enabled === false) return null;
  if (fileSettings.command) {
    return {
      kind: 'custom',
      file: fileSettings.command[0],
      fixedArgs: fileSettings.command.slice(1),
    };
  }
  const platform = deps.platform ?? process.platform;
  if (platform === 'darwin') return { kind: 'macos' };
  if (platform === 'linux') return { kind: 'linux' };
  return null;
}

function sanitizeDisplay(value: string): string {
  return value.replace(/[\r\n\u0000-\u001F\u007F]/g, ' ').trim() || 'org';
}

function displayCommand(safeOrg: string): string {
  const arg = /^[A-Za-z0-9._-]+$/.test(safeOrg) ? safeOrg : `'${safeOrg.replace(/'/g, "'\\''")}'`;
  return `monomind org questions ${arg}`;
}

/** Dispatch one operator notification through the resolved channel. Returns true
 *  when a notification was dispatched, false when suppressed or unsupported. */
export function sendQuestionNotification(
  payload: QuestionNotificationPayload,
  deps: QuestionNotifyDeps = {},
): boolean {
  const target = resolveTarget(deps);
  if (!target) return false;
  const env = deps.env ?? process.env;
  const execFile = deps.execFile ?? defaultExecFile;
  const safeOrg = sanitizeDisplay(payload.org);
  const commandToRun = displayCommand(safeOrg);
  const now = payload.now ?? Date.now();
  const minsLeft =
    payload.holdUntilMs !== undefined
      ? Math.max(1, Math.round((payload.holdUntilMs - now) / 60_000))
      : undefined;
  const title =
    payload.event === 'opened'
      ? `monomind org "${safeOrg}" needs input`
      : `monomind org "${safeOrg}" hold expiring soon`;
  const body =
    payload.event === 'opened'
      ? `Blocking question open. Run: ${commandToRun}`
      : `Blocking question still open (${minsLeft ?? 10}m before hold expires). Run: ${commandToRun}`;

  if (target.kind === 'macos') {
    execFile(MAC_OSASCRIPT_PATH, [...MAC_OSASCRIPT_ARGS, title, body], {
      env,
      timeout: 5_000,
      windowsHide: true,
    });
    return true;
  }
  if (target.kind === 'linux') {
    execFile('notify-send', ['--', title, body], {
      env,
      timeout: 5_000,
      windowsHide: true,
    });
    return true;
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    MONOMIND_NOTIFY_EVENT:
      payload.event === 'opened' ? 'question-opened' : 'question-reminder',
    MONOMIND_NOTIFY_ORG: payload.org,
    MONOMIND_NOTIFY_QUESTION_ID: payload.questionId,
    MONOMIND_NOTIFY_COMMAND: commandToRun,
    ...(payload.holdUntilMs !== undefined
      ? { MONOMIND_NOTIFY_HOLD_UNTIL: new Date(payload.holdUntilMs).toISOString() }
      : {}),
  };
  execFile(
    target.file,
    [...target.fixedArgs, payload.org, payload.event, payload.questionId, commandToRun],
    { env: childEnv, timeout: 10_000, windowsHide: true },
  );
  return true;
}

interface DaemonNotifyState {
  notified: Set<string>;
  reminded: Set<string>;
}

const daemonState = new WeakMap<OrgDaemon, DaemonNotifyState>();

function stateFor(daemon: OrgDaemon): DaemonNotifyState {
  let state = daemonState.get(daemon);
  if (!state) {
    state = { notified: new Set(), reminded: new Set() };
    daemonState.set(daemon, state);
  }
  return state;
}

/** Notify the operator once when a blocking question opens (never for
 *  non-blocking questions or planted-path notices). */
export function notifyBlockingQuestionOpened(
  daemon: OrgDaemon,
  org: string,
  q: { questionId: string; role: string; question: string; blocking: boolean },
): boolean {
  if (!q.blocking || isPlantedPathNotice(q.role, q.question)) return false;
  const state = stateFor(daemon);
  if (state.notified.has(q.questionId)) return false;
  state.notified.add(q.questionId);
  return sendQuestionNotification(
    { event: 'opened', org, questionId: q.questionId },
    daemon.opts.questionNotify,
  );
}

/** Send at most one reminder per open blocking question once the pending-question
 *  hold is within QUESTION_REMINDER_LEAD_MS of expiring. */
export function remindBlockingQuestionIfDue(
  daemon: OrgDaemon,
  org: string,
  holdUntilMs: number,
  now: number,
): boolean {
  const leadMs = daemon.opts.questionNotify?.reminderLeadMs ?? QUESTION_REMINDER_LEAD_MS;
  if (!Number.isFinite(holdUntilMs) || now >= holdUntilMs || holdUntilMs - now > leadMs) {
    return false;
  }
  const state = stateFor(daemon);
  const open = pendingBlockingQuestions(daemon.root, org).filter(
    (q) => !isPlantedPathNotice(q.role, q.question) && !state.reminded.has(q.questionId),
  );
  if (open.length === 0) return false;
  for (const q of open) state.reminded.add(q.questionId);
  return sendQuestionNotification(
    { event: 'reminder', org, questionId: open[0].questionId, holdUntilMs, now },
    daemon.opts.questionNotify,
  );
}
