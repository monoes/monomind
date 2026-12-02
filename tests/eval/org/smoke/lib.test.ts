import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../../../packages/@monomind/cli/src/__tests__/tmp-track.js';
import { OrgDefSchema } from '../../../../packages/@monomind/cli/src/orgrt/types.js';
import { checklistFindings } from '../../../../packages/@monomind/cli/src/orgrt/validate-checklist.js';
// @ts-expect-error plain .mjs modules
import { checkTrial } from './check.mjs';
// @ts-expect-error plain .mjs modules
import {
  AGY,
  applyCaps,
  applyContender,
  applyModel,
  CODEX,
  CONTENDERS,
  effectiveDiff,
  isolate,
  MODEL,
  ORG_TOKENS,
  PRICE_SCALE,
  RUNNER_PLANS,
  resolvePlan,
  runnersOf,
  SOLO,
  SONNET,
  UNPRICED_ROLE_TOKENS,
} from './lib.mjs';
// @ts-expect-error plain .mjs modules
import { buildInputs, orgStopUsdOf, prepareTrial } from './prepare.mjs';

const def = () => ({
  name: 'x',
  schedule: '* * * * *',
  run_config: { workspace: '/w', session_scope: 'role' },
  roles: [
    { id: 'a', type: 'boss', runtime: 'codex', adapter_config: { model: 'm', keep: 1 } },
    { id: 'b', type: 's', reports_to: 'a', provider: 'p' },
  ],
});

describe('contenders', () => {
  it('has the two the spec names', () => expect(CONTENDERS).toEqual(['current-best', 'phase2']));

  it('current-best is task-scoped with no context surface; phase2 adds exactly the Phase 2 surface', () => {
    const base = applyContender(def(), 'current-best');
    expect(base.run_config).toEqual({ workspace: '/w', session_scope: 'task' });
    const p2 = applyContender(def(), 'phase2', { sessionCap: { tokens: 1000 } });
    expect(effectiveDiff(base, p2)).toEqual(['run_config.context']);
    expect(p2.run_config.context).toEqual({
      require_brief: true,
      notes: true,
      session_cap: { tokens: 1000 },
    });
  });

  it("refuses phase2 without the scenario's cap, and an unknown contender; never mutates its input", () => {
    expect(() => applyContender(def(), 'phase2')).toThrow(/session cap/);
    expect(() => applyContender(def(), 'best')).toThrow(/contender must be/);
    const d = def();
    applyContender(d, 'phase2', { sessionCap: { tasks: 3 } });
    expect(d).toEqual(def());
  });
});

describe('model, caps and isolation', () => {
  it('puts the root on Claude Haiku and the workers on the scenario plan, dropping other runtimes and providers', () => {
    expect(MODEL).toBe('claude-haiku-4-5-20251001');
    const same = applyModel(def());
    expect(same.roles.map((r: any) => [r.adapter_config.model, r.runtime, r.provider])).toEqual([
      [MODEL, undefined, undefined],
      [MODEL, undefined, undefined],
    ]);
    expect(same.roles[0].adapter_config.keep).toBe(1);
    const mixed = applyModel(def(), { workers: CODEX });
    expect(runnersOf(mixed)).toEqual({
      a: { runtime: 'claude', model: MODEL },
      b: { runtime: 'codex', model: 'gpt-5.6-terra' },
    });
  });

  it('plans each scenario on one runner for both contenders, with the owner-approved higher models', () => {
    expect(RUNNER_PLANS['research-report'].workers).toEqual({
      runtime: 'codex',
      model: 'gpt-5.6-terra',
    });
    // not antigravity: its tool-call fences broke on a long org_send in the dry run (see lib.mjs)
    expect(RUNNER_PLANS['deliberative-design'].workers).toEqual({
      runtime: 'codex',
      model: 'gpt-5.6-terra',
    });
    expect(RUNNER_PLANS['sparse-dispatch'].workers.runtime).toBe('claude');
    expect(RUNNER_PLANS['dev-feature-qa'].workers.runtime).toBe('claude');
    expect(RUNNER_PLANS['dev-feature-qa-revise'].workers.runtime).toBe('claude');
  });

  it("keeps a role's own provider under a native plan and pins only the Claude roles", () => {
    const d = def();
    d.roles[1].provider = { kind: 'codex' };
    d.roles[1].adapter_config = { model: 'gpt-5.6-terra' };
    const out = applyModel(d, { native: true });
    expect(runnersOf(out)).toEqual({
      a: { runtime: 'claude', model: MODEL },
      b: { runtime: 'codex', model: 'gpt-5.6-terra' },
    });
    expect(applyCaps(out, { a: 1, b: 0 }, 8).roles[1].budget_tokens).toBe(UNPRICED_ROLE_TOKENS);
  });

  it('sizes the caps from the codex dry run: a role cap about 2.5x its busiest codex role, counting cache reads', () => {
    expect(UNPRICED_ROLE_TOKENS).toBe(4_000_000);
    expect(ORG_TOKENS).toBe(60_000_000);
  });

  const priced = () => applyModel(def()); // every role on Claude

  it('applies per-role USD caps within the allocation, and refuses an overrun, a missing role or an unknown role', () => {
    expect(applyCaps(priced(), { a: 3, b: 5 }, 8).roles.map((r: any) => r.budget_usd)).toEqual([
      3, 5,
    ]);
    expect(() => applyCaps(priced(), { a: 5, b: 5 }, 8)).toThrow(/over the \$8/);
    expect(() => applyCaps(priced(), { a: 1 }, 8)).toThrow(/role b has no cap/);
    expect(() => applyCaps(priced(), { a: 1, b: 1, c: 1 }, 8)).toThrow(/unknown role c/);
  });

  it('caps a role on an unpriced runner by tokens, not USD, and fixes the org token cap in every trial', () => {
    const out = applyCaps(applyModel(def(), { workers: AGY }), { a: 3, b: 5 }, 8);
    expect(out.roles[0]).toMatchObject({ budget_usd: 3 });
    expect(out.roles[1].budget_usd).toBeUndefined();
    expect(out.roles[1].budget_tokens).toBe(UNPRICED_ROLE_TOKENS);
    expect(out.run_config.budget_tokens).toBe(ORG_TOKENS);
    expect(out.run_config.budget_tokens_basis).toBe('billable'); // cache reads count: the cap binds on total tokens
    expect(applyCaps(priced(), { a: 3, b: 5 }, 8).run_config.budget_tokens).toBe(ORG_TOKENS);
  });

  it('counts only priced roles against the USD allocation', () => {
    expect(() =>
      applyCaps(applyModel(def(), { workers: CODEX }), { a: 3, b: 99 }, 8),
    ).not.toThrow();
  });

  it('isolates: renamed, unscheduled, own workspace, immutable inputs write-denied', () => {
    const out = isolate(def(), { name: 't1', workspace: '/trial/ws', denyWrite: ['/inputs'] });
    expect(out.name).toBe('t1');
    expect(out.schedule).toBeUndefined();
    expect(out.run_config.workspace).toBe('/trial/ws');
    for (const r of out.roles) expect(r.policy.sandbox.denyWrite).toEqual(['/inputs']);
  });
});

describe('prepare and check, end to end on the self-test kit', () => {
  it('builds read-only inputs once, a fresh isolated trial per call, and checks a finished trial', async () => {
    const base = mkdtempSync(join(tmpdir(), 'smoke-'));
    const inputs = await buildInputs({ scenario: '_selftest', base });
    await expect(buildInputs({ scenario: '_selftest', base })).rejects.toThrow(/immutable/);
    expect(() => writeFileSync(join(inputs, 'workspace/seed.txt'), 'x')).toThrow(); // read-only

    const root = await prepareTrial({
      scenario: '_selftest',
      base,
      contender: 'phase2',
      trial: '1',
    });
    await expect(
      prepareTrial({ scenario: '_selftest', base, contender: 'phase2', trial: '1' }),
    ).rejects.toThrow(/fresh root/);
    const trial = JSON.parse(readFileSync(join(root, 'trial.json'), 'utf8'));
    expect(trial).toMatchObject({
      name: 'smoke-_selftest-phase2-1',
      contender: 'phase2',
      runners: {
        boss: { runtime: 'claude', model: MODEL },
        worker: { runtime: 'claude', model: MODEL },
      },
      task: 'Write answer.txt',
      guard: [inputs],
      deadlineSeconds: 600,
      allocationUsd: 8,
    });
    expect(trial.effectiveDiffFromCurrentBest).toEqual(['run_config.context']);
    const org = JSON.parse(
      readFileSync(join(root, '.monomind/orgs/smoke-_selftest-phase2-1.json'), 'utf8'),
    );
    const parsed = OrgDefSchema.parse(org); // the runtime accepts what the kit prepared
    expect(checklistFindings(parsed).errors).toEqual([]);
    expect(org.schedule).toBeUndefined();
    expect(org.run_config).toMatchObject({
      session_scope: 'task',
      workspace: join(root, 'workspace'),
      context: { session_cap: { tokens: 50_000 } },
    });
    expect(org.roles.map((r: any) => r.budget_usd)).toEqual([2, 4]);
    expect(existsSync(join(root, 'workspace/seed.txt'))).toBe(true);

    expect((await checkTrial(root))[0]).toMatchObject({ unit: 'answer', accepted: false });
    writeFileSync(join(root, 'workspace/answer.txt'), '42\n');
    expect((await checkTrial(root))[0]).toMatchObject({ accepted: true });
    expect(JSON.parse(readFileSync(join(root, 'units.json'), 'utf8')).contender).toBe('phase2');
  });
});

describe('round 2: the single-agent arm, the production profile, and an org-wide stop', () => {
  const org = () => ({
    name: 'x',
    run_config: { workspace: '/w' },
    roles: [
      { id: 'lead', type: 'boss', reports_to: null, tool_providers: [{ name: 'own' }] },
      { id: 'w1', type: 's', reports_to: 'lead', tool_providers: [{ name: 'other' }] },
      {
        id: 'w2',
        type: 's',
        reports_to: 'lead',
        provider: { kind: 'codex' },
        adapter_config: { model: 'gpt-5.6-terra' },
      },
    ],
  });

  it('the single arm is the Phase 2 configuration with the root role alone', () => {
    const phase2 = applyContender(org(), 'phase2', { sessionCap: { tokens: 1000 } });
    const single = applyContender(org(), SOLO, { sessionCap: { tokens: 1000 } });
    expect(SOLO).toBe('single');
    expect(single.roles.map((r: any) => r.id)).toEqual(['lead']);
    expect(single.run_config).toEqual(phase2.run_config); // same surface, same cap, same scope
    expect(single.roles[0].tool_providers).toEqual([{ name: 'own' }]); // its own tools, not the other roles'
    expect(CONTENDERS).not.toContain(SOLO); // a smoke run loops over the two contenders only
    expect(() => applyContender(org(), SOLO)).toThrow(/session cap/);
  });

  it('resolves a scenario plan by profile: Haiku by default (harness checks), the production model on request', () => {
    expect(resolvePlan('growth-like')).toEqual(RUNNER_PLANS['growth-like']);
    expect(resolvePlan('growth-like', 'haiku')).toEqual(RUNNER_PLANS['growth-like']);
    expect(resolvePlan('growth-like', 'production')).toEqual({ native: true, claudeModel: SONNET });
    expect(resolvePlan('sparse-dispatch', 'production')).toEqual(RUNNER_PLANS['sparse-dispatch']); // none defined: unchanged
    expect(resolvePlan('dev-feature-qa-revise').workers.model).toBe(MODEL); // Haiku stays the default
    expect(resolvePlan('dev-feature-qa-revise', 'production')).toEqual({
      native: true,
      claudeModel: SONNET,
    });
    expect(() => resolvePlan('growth-like', 'fast')).toThrow(/profile/);
    expect(SONNET).toBe('claude-sonnet-5-5');
  });

  it('the production profile puts every Claude role, the root included, on Sonnet, and leaves other runners alone', () => {
    const out = applyModel(org(), resolvePlan('growth-like', 'production'));
    expect(runnersOf(out)).toEqual({
      lead: { runtime: 'claude', model: SONNET },
      w1: { runtime: 'claude', model: SONNET },
      w2: { runtime: 'codex', model: 'gpt-5.6-terra' },
    });
    expect(runnersOf(applyModel(org(), resolvePlan('growth-like'))).lead.model).toBe(MODEL); // the default is unchanged
  });

  it('scales per-role USD caps by the model price ratio only on the production profile', () => {
    expect(PRICE_SCALE).toEqual({ haiku: 1, production: 2 }); // measured: Sonnet 5.5 lists at twice Haiku 4.5
  });

  it('an org-wide stop bounds the run, so role caps may sum above the allocation, but the stop may not exceed it', () => {
    const d = applyModel(org(), { workers: { runtime: 'claude', model: MODEL } });
    expect(() => applyCaps(d, { lead: 8, w1: 8, w2: 8 }, 12)).toThrow(/over the \$12/); // no stop: the sum rule stands
    const ok = applyCaps(d, { lead: 8, w1: 8, w2: 8 }, 12, { orgStopUsd: 12 });
    expect(ok.roles.map((r: any) => r.budget_usd)).toEqual([8, 8, 8]);
    expect(() => applyCaps(d, { lead: 1, w1: 1, w2: 1 }, 12, { orgStopUsd: 13 })).toThrow(
      /org-wide stop.*allocation/,
    );
  });
});

describe('orgStopUsdOf', () => {
  it('passes a positive number through and is undefined when the kit sets none', () => {
    expect(orgStopUsdOf({ orgStopUsd: 12 })).toBe(12);
    expect(orgStopUsdOf({})).toBeUndefined();
  });

  it('refuses a stop that could never be crossed or is not a number', () => {
    for (const v of [0, -1, '12', null, Number.NaN])
      expect(() => orgStopUsdOf({ orgStopUsd: v })).toThrow(/orgStopUsd/);
  });
});

describe('the trial deadline reaches the org definition (declared change deadline-seconds-in-trials)', () => {
  // The runtime caps a role's Bash call to a fraction of the time left once run_config.deadline_seconds is set
  // (a hung shell cost the hardened parallel-sweep-3 trial most of its 720 s). The harness's own deadline kills
  // the run from outside, so the trial definition now tells the runtime the same number, for every contender.
  const org = (root: string, name: string) =>
    JSON.parse(readFileSync(join(root, '.monomind/orgs', `${name}.json`), 'utf8'));

  it("sets run_config.deadline_seconds to the trial's deadline, the same for both contenders, without a difference between them", async () => {
    const base = mkdtempSync(join(tmpdir(), 'smoke-dl-'));
    await buildInputs({ scenario: '_selftest', base });
    const cb = await prepareTrial({
      scenario: '_selftest',
      base,
      contender: 'current-best',
      trial: '1',
    });
    const p2 = await prepareTrial({ scenario: '_selftest', base, contender: 'phase2', trial: '1' });
    expect(org(cb, 'smoke-_selftest-current-best-1').run_config.deadline_seconds).toBe(600);
    expect(org(p2, 'smoke-_selftest-phase2-1').run_config.deadline_seconds).toBe(600);
    expect(
      JSON.parse(readFileSync(join(p2, 'trial.json'), 'utf8')).effectiveDiffFromCurrentBest,
    ).toEqual(['run_config.context']);
  });

  it('follows a retimed deadline (a variant such as d480), and the definition still validates', async () => {
    const base = mkdtempSync(join(tmpdir(), 'smoke-dl-'));
    await buildInputs({ scenario: '_selftest', base });
    const root = await prepareTrial({
      scenario: '_selftest',
      base,
      contender: 'phase2',
      trial: '2',
      deadlineSeconds: 480,
    });
    const def = org(root, 'smoke-_selftest-phase2-2');
    expect(def.run_config.deadline_seconds).toBe(480);
    expect(JSON.parse(readFileSync(join(root, 'trial.json'), 'utf8')).deadlineSeconds).toBe(480);
    expect(checklistFindings(OrgDefSchema.parse(def)).errors).toEqual([]);
  });
});
