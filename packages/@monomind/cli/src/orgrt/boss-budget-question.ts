// packages/@monomind/cli/src/orgrt/boss-budget-question.ts
// When the coordinator closes for token or USD budget, raise a blocking
// operator question immediately (once per closure) naming the limit and how to
// raise it, and resolve it + wake the coordinator once the budget is raised.

import type { OrgDaemon } from './daemon.js';
import type { RunningOrg } from './daemon-types.js';
import { OPERATOR_NOTICE_ROLE } from './question-state.js';
import { askHumanRecord } from './questions.js';

export interface BudgetContext {
  daemon: OrgDaemon;
  org: string;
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

export function fallbackBudgetDetail(eMsg?: string): string {
  if (eMsg?.includes('USD')) return 'budget_usd exhausted';
  if (eMsg?.includes('token')) return 'budget_tokens exhausted';
  return 'budget exhausted';
}

/** Raise one blocking operator question for the current coordinator budget
 *  closure. Idempotent while this closure is open; cleared when the coordinator
 *  reopens so a later closure on the raised cap raises a fresh question. */
export function raiseBossBudgetQuestion(
  daemon: OrgDaemon,
  org: string,
  running: RunningOrg,
  detail: string,
  orgWide = false,
): void {
  if (running.bossBudgetQuestionPending || running.bossBudgetQuestionId) return;
  const guard = {};
  running.bossBudgetQuestionPending = true;
  running.bossBudgetQuestionGuard = guard;
  const roleId = running.bossRoleId;
  const workersNote = orgWide
    ? 'In-flight turns will finish, and the run is paused until the ceiling is raised.'
    : 'Running workers will finish their current work, and coordination is paused until the limit is raised.';
  const text =
    `Coordinator "${roleId}" in org "${org}" was closed: ${detail}. ` +
    `${workersNote} ${bossRemedy(org, roleId, detail, orgWide)} ` +
    `Or stop the run with \`monomind org stop ${org}\`.`;

  void askHumanRecord(daemon, org, OPERATOR_NOTICE_ROLE, text, true).then(
    ({ questionId }) => {
      if (running.bossBudgetQuestionGuard !== guard) {
        // Coordinator already reopened while this write was in flight.
        void daemon.dismissQuestion(
          org,
          questionId,
          'budget raised and coordinator reopened',
          'system',
        );
        return;
      }
      running.bossBudgetQuestionPending = false;
      running.bossBudgetQuestionId = questionId;
    },
    () => {
      if (running.bossBudgetQuestionGuard === guard) {
        running.bossBudgetQuestionPending = false;
        running.bossBudgetQuestionGuard = undefined;
      }
    },
  );
}

/** Resolve the open coordinator budget question and wake the reopened
 *  coordinator so it continues immediately (checking org_tasks for anything
 *  workers finished while it was paused). */
export function onBossBudgetReopened(daemon: OrgDaemon, org: string, running: RunningOrg): void {
  const qid = running.bossBudgetQuestionId;
  running.bossBudgetQuestionId = undefined;
  running.bossBudgetQuestionPending = false;
  running.bossBudgetQuestionGuard = undefined;
  if (qid) {
    void daemon.dismissQuestion(org, qid, 'budget raised and coordinator reopened', 'system');
  }
  const boss = running.agents.get(running.bossRoleId);
  if (boss && !boss.mailbox.isClosed) {
    boss.mailbox.push(
      '[budget] Your budget was raised and your session has reopened. Check org_tasks for any work that finished while you were paused, and continue coordinating the run.',
    );
  }
}
