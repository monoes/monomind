import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { dagCreateTask } from '../../src/orgrt/decisions.js';
import type { QuestionNotifyExec } from '../../src/orgrt/question-notify.js';
import { OPERATOR_NOTICE_ROLE } from '../../src/orgrt/question-state.js';
import { pendingBlockingQuestions, readQuestions } from '../../src/orgrt/questions.js';

function writeOrg(root: string, runConfig: object, roleBudgets: Record<string, object>): void {
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  const role = (id: string, extra: object) => ({
    id,
    title: id,
    type: id === 'boss' ? 'boss' : 'specialist',
    reports_to: id === 'boss' ? null : 'boss',
    ...extra,
  });
  writeFileSync(
    join(root, '.monomind/orgs/o.json'),
    JSON.stringify({
      name: 'o',
      goal: 'g',
      run_config: { idle_minutes: 60, ...runConfig },
      roles: Object.entries(roleBudgets).map(([id, extra]) => role(id, extra)),
    }),
  );
}

let seq = 0;
function makeCostQuery(opts: { devDelayMs?: number } = {}) {
  const seenByRole = new Map<string, string[]>();
  const queryFn = ({ prompt, options }: any) => {
    const roleId = /You are agent "([^"]+)"/.exec(String(options?.systemPrompt ?? ''))?.[1] ?? 'unknown';
    return (async function* () {
      const sid = `sess-${++seq}`;
      let totalUsd = 0;
      for await (const m of prompt) {
        const text = String(m.message.content);
        (seenByRole.get(roleId) ?? seenByRole.set(roleId, []).get(roleId)!).push(text);
        if (roleId === 'dev' && opts.devDelayMs) {
          await new Promise((r) => setTimeout(r, opts.devDelayMs));
        }
        const usd = Number(/cost=([\d.]+)/.exec(text)?.[1] ?? 0);
        const tok = Number(/tok=(\d+)/.exec(text)?.[1] ?? 0);
        totalUsd += usd;
        yield {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: tok || 1, output_tokens: 1 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: sid,
          usage: { input_tokens: tok || 1, output_tokens: 1 },
          total_cost_usd: totalUsd,
        };
      }
    })();
  };
  return { queryFn, seenByRole };
}

async function waitUntil(pred: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return pred();
}

const CLEAN_ENV: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };

let daemon: OrgDaemon | undefined;
afterEach(async () => {
  await daemon?.stopAll();
  daemon = undefined;
});

describe('coordinator budget closure raises a blocking operator question immediately', () => {
  it('USD budget: raises one blocking question at once, notifies operator, lets running workers finish, and continues after reload', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-usd-'));
    const home = mkdtempSync(join(tmpdir(), 'boss-budget-home-'));
    writeOrg(root, {}, { boss: { budget_usd: 1 }, dev: { budget_usd: 10 } });

    const notifyCalls: { file: string; args: string[] }[] = [];
    const execFile: QuestionNotifyExec = (file, args) => {
      notifyCalls.push({ file, args: [...args] });
    };
    const { queryFn, seenByRole } = makeCostQuery({ devDelayMs: 250 });

    daemon = new OrgDaemon(root, {
      queryFn: queryFn as any,
      forward: false,
      stopWaitMs: 200,
      questionNotify: { execFile, env: CLEAN_ENV, platform: 'darwin', home },
    });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);

    // Start a worker task that takes 250ms while boss hits its USD budget immediately.
    dagCreateTask(daemon, 'o', 'boss', 'worker job cost=0.1', 'dev', []);
    expect(await waitUntil(() => running.agents.has('dev'))).toBe(true);

    running.agents.get('boss')!.mailbox.push('spend cost=1.25');
    expect(
      await waitUntil(() => running.agents.get('boss')?.mailbox.closeReason === 'usd-budget'),
    ).toBe(true);

    // Blocking operator question raised immediately (idle_minutes is 60!).
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);
    const pending = pendingBlockingQuestions(root, 'o');
    expect(pending).toHaveLength(1);
    expect(pending[0].role).toBe(OPERATOR_NOTICE_ROLE);
    expect(pending[0].blocking).toBe(true);
    expect(pending[0].question).toMatch(/budget_usd/);
    expect(pending[0].question).toMatch(/monomind org reload/);
    expect(notifyCalls).toHaveLength(1);

    // Running worker is NOT closed and finishes its work.
    expect(running.agents.get('dev')!.mailbox.isClosed).toBe(false);
    expect(await waitUntil(() => (running.agents.get('dev')?.policy.usageUsd ?? 0) > 0)).toBe(true);

    // Raised, but still under what was spent: the same question now names the new limit.
    writeOrg(root, {}, { boss: { budget_usd: 1.1 }, dev: { budget_usd: 10 } });
    daemon.reloadOrgDef('o');
    expect(
      await waitUntil(() => pendingBlockingQuestions(root, 'o')[0]?.question.includes('/ $1.1)') ?? false),
    ).toBe(true);
    expect(pendingBlockingQuestions(root, 'o').map((q) => q.questionId)).toEqual([
      pending[0].questionId,
    ]);

    // Raise coordinator budget and reload: question closes and coordinator resumes and continues.
    const bossTurnsBefore = seenByRole.get('boss')?.length ?? 0;
    writeOrg(root, {}, { boss: { budget_usd: 5 }, dev: { budget_usd: 10 } });
    daemon.reloadOrgDef('o');

    expect(running.agents.get('boss')!.mailbox.isClosed).toBe(false);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 0)).toBe(true);
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) > bossTurnsBefore)).toBe(
      true,
    );
    expect(seenByRole.get('boss')!.at(-1)).toMatch(/budget was raised/i);

    // Hitting the new raised budget raises a fresh blocking question once for the second closure.
    running.agents.get('boss')!.mailbox.push('spend again cost=4.5');
    expect(
      await waitUntil(() => running.agents.get('boss')?.mailbox.closeReason === 'usd-budget'),
    ).toBe(true);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);
    expect(notifyCalls).toHaveLength(2);
  }, 30_000);

  it('token budget: raises one blocking question once per closure naming budget_tokens and how to raise it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-tok-'));
    writeOrg(root, { budget_tokens: 100_000 }, { boss: { budget_tokens: 500 }, dev: {} });
    const { queryFn, seenByRole } = makeCostQuery();

    daemon = new OrgDaemon(root, { queryFn: queryFn as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);

    running.agents.get('boss')!.mailbox.push('big turn tok=600');
    expect(
      await waitUntil(() => running.agents.get('boss')?.mailbox.closeReason === 'token-budget'),
    ).toBe(true);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);

    // A duplicate budget-exhausted status event does not raise a second question.
    running.bus.emit({
      type: 'status',
      from: 'boss',
      reason: 'budget-exhausted',
      msg: 'token budget exhausted - closing session',
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(pendingBlockingQuestions(root, 'o')).toHaveLength(1);
    expect(pendingBlockingQuestions(root, 'o')[0].question).toMatch(/budget_tokens/);
    expect(pendingBlockingQuestions(root, 'o')[0].question).toMatch(/monomind org reload/);

    // Raise token budget and reload: coordinator reopens and continues.
    const bossTurnsBefore = seenByRole.get('boss')?.length ?? 0;
    writeOrg(root, { budget_tokens: 100_000 }, { boss: { budget_tokens: 5_000 }, dev: {} });
    daemon.reloadOrgDef('o');
    expect(running.agents.get('boss')!.mailbox.isClosed).toBe(false);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 0)).toBe(true);
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) > bossTurnsBefore)).toBe(
      true,
    );
  }, 30_000);

  it('org-wide run_config.budget_tokens ceiling: raises one blocking question naming run_config.budget_tokens and continues after raise', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-org-'));
    writeOrg(
      root,
      { budget_tokens: 1000 },
      { boss: { budget_tokens: 50_000 }, dev: { budget_tokens: 50_000 } },
    );
    const { queryFn, seenByRole } = makeCostQuery();

    daemon = new OrgDaemon(root, { queryFn: queryFn as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);

    dagCreateTask(daemon, 'o', 'boss', 'heavy tok=1200', 'dev', []);
    expect(
      await waitUntil(() => running.agents.get('boss')?.mailbox.closeReason === 'token-budget'),
    ).toBe(true);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);

    const pending = pendingBlockingQuestions(root, 'o');
    expect(pending[0].question).toMatch(/run_config\.budget_tokens/);
    expect(pending[0].question).toMatch(/monomind org reload/);

    // Raised, but still under what was spent: the same question now names the new limit.
    writeOrg(
      root,
      { budget_tokens: 1100 },
      { boss: { budget_tokens: 50_000 }, dev: { budget_tokens: 50_000 } },
    );
    daemon.reloadOrgDef('o');
    expect(
      await waitUntil(() => / \/ 1100\)/.test(pendingBlockingQuestions(root, 'o')[0]?.question ?? '')),
    ).toBe(true);
    expect(pendingBlockingQuestions(root, 'o').map((q) => q.questionId)).toEqual([
      pending[0].questionId,
    ]);

    const bossTurnsBefore = seenByRole.get('boss')?.length ?? 0;
    writeOrg(
      root,
      { budget_tokens: 10_000 },
      { boss: { budget_tokens: 50_000 }, dev: { budget_tokens: 50_000 } },
    );
    daemon.reloadOrgDef('o');
    expect(running.agents.get('boss')!.mailbox.isClosed).toBe(false);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 0)).toBe(true);
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) > bossTurnsBefore)).toBe(
      true,
    );
  }, 30_000);

  it('clears a stale blocking operator question on a fresh start while keeping non-blocking operator notices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-fresh-'));
    writeOrg(root, {}, { boss: { budget_usd: 1 } });
    const { queryFn, seenByRole } = makeCostQuery();

    daemon = new OrgDaemon(root, { queryFn: queryFn as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => (seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);
    await daemon.askHuman('o', OPERATOR_NOTICE_ROLE, '[for the operator] non-blocking notice', false);
    running.agents.get('boss')!.mailbox.push('spend cost=1.5');
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);

    await daemon.stopOrg('o');
    // Fresh start clears the stale blocking operator question, keeps the non-blocking notice.
    await daemon.startOrg('o');
    expect(pendingBlockingQuestions(root, 'o')).toHaveLength(0);
    expect(readQuestions(root, 'o').questions.some((q) => q.question.includes('non-blocking notice'))).toBe(
      true,
    );
  }, 30_000);

  it('persists question kind and closes it after stop + raise + resume in a new daemon so org_complete succeeds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-resume-'));
    writeOrg(root, {}, { boss: { budget_usd: 1 } });
    const q1 = makeCostQuery();

    const d1 = new OrgDaemon(root, { queryFn: q1.queryFn as any, forward: false, stopWaitMs: 200 });
    daemon = d1;
    const running1 = await d1.startOrg('o');
    expect(await waitUntil(() => (q1.seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);
    running1.agents.get('boss')!.mailbox.push('spend cost=1.5');
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);
    expect(pendingBlockingQuestions(root, 'o')[0].kind).toBe('coordinator-budget-closure');

    await d1.stopOrg('o');
    // Question remains persisted across stop.
    expect(pendingBlockingQuestions(root, 'o')).toHaveLength(1);

    // Raise budget on disk and resume in a brand-new daemon (no in-memory question id).
    writeOrg(root, {}, { boss: { budget_usd: 5 } });
    const q2 = makeCostQuery();
    const d2 = new OrgDaemon(root, { queryFn: q2.queryFn as any, forward: false, stopWaitMs: 200 });
    daemon = d2;
    const running2 = await d2.startOrg('o', undefined, { resume: true });
    expect(running2.agents.get('boss')!.mailbox.isClosed).toBe(false);
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 0)).toBe(true);
    // Dismissed exactly once.
    const dismissed = readQuestions(root, 'o').questions.filter(
      (q) => q.kind === 'coordinator-budget-closure' && q.state === 'dismissed',
    );
    expect(dismissed).toHaveLength(1);
    // org_complete is no longer refused for a pending blocking question.
    expect(
      running2.busEvents().filter((e) => e.reason === 'decision-resolved' && e.data?.verdict === 'dismissed'),
    ).toHaveLength(1);
  }, 30_000);

  it('after stop + resume without raise, a later reload in the new daemon still closes the persisted budget question', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-reload-newd-'));
    writeOrg(root, {}, { boss: { budget_usd: 1 } });
    const q1 = makeCostQuery();

    const d1 = new OrgDaemon(root, { queryFn: q1.queryFn as any, forward: false, stopWaitMs: 200 });
    daemon = d1;
    const running1 = await d1.startOrg('o');
    expect(await waitUntil(() => (q1.seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);
    running1.agents.get('boss')!.mailbox.push('spend cost=1.5');
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 1)).toBe(true);
    await d1.stopOrg('o');

    // Resume in a new daemon while still over budget (budget_usd still 1).
    const q2 = makeCostQuery();
    const d2 = new OrgDaemon(root, { queryFn: q2.queryFn as any, forward: false, stopWaitMs: 200 });
    daemon = d2;
    await d2.startOrg('o', undefined, { resume: true });
    await new Promise((r) => setTimeout(r, 100));
    // Still over budget, so the question stays open and is not duplicated.
    expect(pendingBlockingQuestions(root, 'o')).toHaveLength(1);

    // Raise budget and reload in the new daemon: closes the persisted question.
    writeOrg(root, {}, { boss: { budget_usd: 5 } });
    d2.reloadOrgDef('o');
    expect(await waitUntil(() => pendingBlockingQuestions(root, 'o').length === 0)).toBe(true);
  }, 30_000);

  it('never raises a coordinator budget question while the org is stopping or has ended', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-budget-stopping-'));
    writeOrg(root, {}, { boss: { budget_usd: 1 } });
    const q1 = makeCostQuery();
    daemon = new OrgDaemon(root, { queryFn: q1.queryFn as any, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => (q1.seenByRole.get('boss')?.length ?? 0) >= 1)).toBe(true);

    await daemon.stopOrg('o');
    running.bus.emit({
      type: 'status',
      from: 'boss',
      reason: 'budget-exhausted',
      msg: 'USD budget exhausted - closing session',
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(pendingBlockingQuestions(root, 'o')).toHaveLength(0);
  }, 30_000);
});
