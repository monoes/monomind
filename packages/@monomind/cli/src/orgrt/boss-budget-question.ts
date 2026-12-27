// packages/@monomind/cli/src/orgrt/boss-budget-question.ts
// When the coordinator closes for token or USD budget, raise a blocking
// operator question immediately (once per closure) marked with a persisted
// `kind` field so stop/resume/reload/daemon-restart close it reliably without
// relying on in-memory ids, and never raise one while the org is stopping.

import { budgetClosureDetail, exhaustedDetail, orgBudgetedUsage } from './budget-closure.js';
import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { isOpenQuestion, OPERATOR_NOTICE_ROLE } from './question-state.js';
import { askHumanRecord, readQuestions, rewordOpenQuestions } from './questions.js';

export const BOSS_BUDGET_QUESTION_KIND = 'coordinator-budget-closure';

export interface BudgetContext {
  daemon: OrgDaemon;
  org: string;
}

function isOrgActive(daemon: OrgDaemon, org: string, running: RunningOrg): boolean {
  return (
    daemon.orgs.get(org) === running && !daemon.stopping.has(org) && running.closedBy === undefined
  );
}

export function hasOpenBossBudgetQuestion(root: string, org: string): boolean {
  return readQuestions(root, org).questions.some(
    (q) => isOpenQuestion(q) && q.kind === BOSS_BUDGET_QUESTION_KIND,
  );
}

function bossRemedy(org: string, roleId: string, detail: string, orgWide: boolean): string {
  if (orgWide) {
    return (
      `Raise run_config.budget_tokens in the org definition and run \`monomind org reload ${org}\` — ` +
      `the closed roles will reopen with the run's spend so far kept.`
    );
  }
  const field = detail.includes('budget_usd')
    ? 'budget_usd'
    : 'budget_tokens (or run_config.budget_tokens)';
  return (
    `Raise ${field} for "${roleId}" in the org definition and run \`monomind org reload ${org}\` — ` +
    `the coordinator will reopen with its spend so far kept and continue.`
  );
}

function bossQuestionText(org: string, roleId: string, detail: string, orgWide: boolean): string {
  const workersNote = orgWide
    ? 'In-flight turns will finish, and the run is paused until the ceiling is raised.'
    : 'Running workers will finish their current work, and coordination is paused until the limit is raised.';
  return (
    `Coordinator "${roleId}" in org "${org}" was closed: ${detail}. ` +
    `${workersNote} ${bossRemedy(org, roleId, detail, orgWide)} ` +
    `Or stop the run with \`monomind org stop ${org}\`.`
  );
}

export function fallbackBudgetDetail(eMsg?: string): string {
  if (eMsg?.includes('USD')) return 'budget_usd exhausted';
  if (eMsg?.includes('token')) return 'budget_tokens exhausted';
  return 'budget exhausted';
}

/** Dismiss every still-open persisted coordinator budget-closure question once. */
export async function closeOpenBossBudgetQuestions(daemon: OrgDaemon, org: string): Promise<void> {
  const open = readQuestions(daemon.root, org).questions.filter(
    (q) => isOpenQuestion(q) && q.kind === BOSS_BUDGET_QUESTION_KIND,
  );
  for (const q of open) {
    await daemon.dismissQuestion(
      org,
      q.questionId,
      'budget raised and coordinator reopened',
      'system',
    );
  }
}

/** Raise one blocking operator question for the current coordinator budget
 *  closure, never while the org is stopping or already has one open. */
export function raiseBossBudgetQuestion(
  daemon: OrgDaemon,
  org: string,
  running: RunningOrg,
  detail: string,
  orgWide = false,
): void {
  if (!isOrgActive(daemon, org, running)) return;
  if (running.bossBudgetQuestionPending || hasOpenBossBudgetQuestion(daemon.root, org)) return;
  const guard = {};
  running.bossBudgetQuestionPending = true;
  running.bossBudgetQuestionGuard = guard;
  const roleId = running.bossRoleId;
  const text = bossQuestionText(org, roleId, detail, orgWide);

  void askHumanRecord(daemon, org, OPERATOR_NOTICE_ROLE, text, true, {
    kind: BOSS_BUDGET_QUESTION_KIND,
    shouldRecord: () =>
      running.bossBudgetQuestionGuard === guard &&
      isOrgActive(daemon, org, running) &&
      !hasOpenBossBudgetQuestion(daemon.root, org),
  }).then(
    ({ questionId }) => {
      if (running.bossBudgetQuestionGuard === guard) {
        running.bossBudgetQuestionPending = false;
      }
      if (questionId && running.bossBudgetQuestionGuard !== guard) {
        void closeOpenBossBudgetQuestions(daemon, org);
      }
    },
    () => {
      if (running.bossBudgetQuestionGuard === guard) {
        running.bossBudgetQuestionPending = false;
        running.bossBudgetQuestionGuard = undefined;
      }
    },
  );
}

/** Close any persisted coordinator budget question and optionally wake the
 *  reopened coordinator so it continues immediately. */
export function onBossBudgetReopened(
  daemon: OrgDaemon,
  org: string,
  running: RunningOrg,
  wake = true,
): void {
  running.bossBudgetQuestionPending = false;
  running.bossBudgetQuestionGuard = undefined;
  void closeOpenBossBudgetQuestions(daemon, org);
  if (!wake) return;
  const boss = running.agents.get(running.bossRoleId);
  if (boss && !boss.mailbox.isClosed) {
    boss.mailbox.push(
      '[budget] Your budget was raised and your session has reopened. Check org_tasks for any work that finished while you were paused, and continue coordinating the run.',
    );
  }
}

/** The limit was raised but is still below what was spent: the open question
 *  takes the new numbers. */
function refreshBossBudgetQuestion(daemon: OrgDaemon, org: string, running: RunningOrg): void {
  const roleId = running.bossRoleId;
  const detail = budgetClosureDetail(running, roleId);
  if (!detail || !hasOpenBossBudgetQuestion(daemon.root, org)) return;
  const boss = running.agents.get(roleId);
  const orgWide = !!running.orgBudgetClosed?.has(roleId) && !(boss && exhaustedDetail(boss.policy));
  const text = bossQuestionText(org, roleId, detail, orgWide);
  void rewordOpenQuestions(daemon, org, BOSS_BUDGET_QUESTION_KIND, text);
}

/** If the coordinator is open and under budget (e.g. after resume or reload in
 *  a fresh daemon), close any leftover persisted budget-closure question. */
export function reconcileBossBudgetQuestion(
  daemon: OrgDaemon,
  org: string,
  running: RunningOrg,
): void {
  const boss = running.agents.get(running.bossRoleId);
  if (!boss) return;
  if (boss.mailbox.isClosed) {
    refreshBossBudgetQuestion(daemon, org, running);
    return;
  }
  const cap = running.def.run_config.budget_tokens;
  const underBudget =
    !(cap != null && orgBudgetedUsage(running) >= cap) &&
    !exhaustedDetail(boss.policy) &&
    !budgetClosureDetail(running, running.bossRoleId);
  if (!underBudget || !hasOpenBossBudgetQuestion(daemon.root, org)) return;
  onBossBudgetReopened(daemon, org, running, false);
}
