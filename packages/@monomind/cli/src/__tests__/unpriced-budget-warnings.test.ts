import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakeStream = vi.hoisted(() => ({
  parts: [] as unknown[],
  usage: { inputTokens: 1000, outputTokens: 500 } as Record<string, unknown>,
  usageError: undefined as Error | undefined,
  onStream: undefined as
    | (() => { parts: unknown[]; usage?: Record<string, unknown>; usageError?: Error })
    | undefined,
  generateTextUsage: { inputTokens: 0, outputTokens: 0 } as Record<string, unknown>,
}));

vi.mock('ai', () => ({
  tool: (def: unknown) => def,
  isStepCount: (n: number) => n,
  generateText: async () => ({
    text: 'compacted summary',
    usage: fakeStream.generateTextUsage,
  }),
  streamText: () => {
    const turn = fakeStream.onStream?.();
    const parts = turn?.parts ?? fakeStream.parts;
    const usage = turn?.usage ?? fakeStream.usage;
    const usageError = turn ? turn.usageError : fakeStream.usageError;
    return {
      fullStream: (async function* () {
        for (const part of parts) yield part;
      })(),
      get usage() {
        return usageError ? Promise.reject(usageError) : Promise.resolve(usage);
      },
    };
  },
}));
vi.mock('@ai-sdk/anthropic', () => ({ createAnthropic: () => () => ({}) }));
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: () => () => ({}) }));

import type { AgentMessage } from '../orgrt/agent-runner.js';
import { checkBudgetWindow } from '../orgrt/budget-window.js';
import { RUNNER_FEATURES } from '../orgrt/runner-features.js';
import { UNPRICED_RUNTIMES } from '../orgrt/runner-specs.js';
import { runScheduledIteration, SCHEDULE_AUDIT_FILE } from '../orgrt/scheduled-run.js';
import { OrgDefSchema, projectOrgsDir } from '../orgrt/types.js';
import { checklistFindings } from '../orgrt/validate-checklist.js';
import { collectOrgValidation } from '../orgrt/validate-org.js';
import { VERCEL_PROVIDERS } from '../orgrt/vercel-providers.js';
import * as vercelRunnerMod from '../orgrt/vercel-runner.js';
import { getExactModelPrice } from '../pricing/model-pricing.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  fakeStream.parts = [
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', text: 'hello' },
    { type: 'text-end', id: 't1' },
    { type: 'finish-step' },
    { type: 'finish' },
  ];
  fakeStream.usage = { inputTokens: 1000, outputTokens: 500 };
  fakeStream.usageError = undefined;
  fakeStream.onStream = undefined;
  fakeStream.generateTextUsage = { inputTokens: 0, outputTokens: 0 };
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('MOD-6: unpriced budget warnings, vercel pricing, and budget-window accounting', () => {
  it('finds an exact price for the default model of openai, anthropic, and google', () => {
    for (const vendor of ['openai', 'anthropic', 'google'] as const) {
      const model = VERCEL_PROVIDERS[vendor].defaultModel;
      expect(getExactModelPrice(model), `${vendor} default ${model}`).not.toBeNull();
    }

    const helper = (
      vercelRunnerMod as unknown as {
        isVercelModelPriced?: (args: {
          vendor?: string;
          model?: string;
          baseUrl?: string;
        }) => boolean;
      }
    ).isVercelModelPriced;
    expect(typeof helper).toBe('function');
    expect(helper!({ vendor: 'openai' })).toBe(true);
    expect(helper!({ vendor: 'anthropic' })).toBe(true);
    expect(helper!({ vendor: 'google' })).toBe(true);
    expect(helper!({ vendor: 'deepseek' })).toBe(false);
    expect(helper!({ vendor: 'openai', baseUrl: 'https://proxy.example.com/v1' })).toBe(false);
    expect(helper!({ vendor: 'openai', model: 'gpt-5.5-mini' })).toBe(false);
  });

  it('validation reports budget_usd without budget_tokens on a deepseek vercel role, and warns on budget_window with unpriced roles', () => {
    const deepseekOrg = OrgDefSchema.parse({
      name: 'ds-org',
      goal: 'test deepseek budget',
      roles: [
        {
          id: 'worker',
          type: 'boss',
          runtime: 'vercel',
          provider: { kind: 'vercel-api-key', vendor: 'deepseek', apiKeyEnv: 'DEEPSEEK_API_KEY' },
          budget_usd: 5,
        },
      ],
    });
    const dsFindings = checklistFindings(deepseekOrg);
    const dsAll = [...dsFindings.errors, ...dsFindings.warnings];
    expect(
      dsAll.some((m) => m.includes('#4') && m.includes('worker') && m.includes('deepseek')),
    ).toBe(true);

    const openaiOrg = OrgDefSchema.parse({
      name: 'oa-org',
      goal: 'test openai budget',
      roles: [
        {
          id: 'worker',
          type: 'boss',
          runtime: 'vercel',
          provider: { kind: 'vercel-api-key', vendor: 'openai', apiKeyEnv: 'OPENAI_API_KEY' },
          budget_usd: 5,
        },
      ],
    });
    const oaFindings = checklistFindings(openaiOrg);
    expect([...oaFindings.errors, ...oaFindings.warnings].filter((m) => m.includes('#4'))).toEqual(
      [],
    );

    const bwOrg = OrgDefSchema.parse({
      name: 'bw-org',
      goal: 'test budget window',
      run_config: { budget_window: { usd: 10, per: 'day' } },
      roles: [{ id: 'lead', type: 'boss', runtime: 'codex', budget_tokens: 500_000 }],
    });
    const bwFindings = checklistFindings(bwOrg);
    expect(bwFindings.warnings.some((w) => w.includes('budget_window') && w.includes('lead'))).toBe(
      true,
    );
  });

  it('checkBudgetWindow counts null and incomplete cost runs in unpricedRuns and names the count in refusal', () => {
    const cwd = makeTempDir('monomind-bw-');
    const orgDir = path.join(projectOrgsDir(cwd), 'team');
    fs.mkdirSync(orgDir, { recursive: true });
    const now = Date.now();
    const entries = [
      { run: 'r1', endedAt: now - 1000, totalCostUsd: 6, costComplete: true },
      { run: 'r2', endedAt: now - 2000, totalCostUsd: null, costComplete: false },
      { run: 'r3', endedAt: now - 3000, totalCostUsd: 5, costComplete: false },
    ];
    fs.writeFileSync(
      path.join(orgDir, 'history.jsonl'),
      `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
    );

    const refused = checkBudgetWindow(cwd, 'team', { usd: 10, per: 'day' }, now) as unknown as {
      allowed: boolean;
      spentUsd: number;
      unpricedRuns?: number;
      reason?: string;
    };
    expect(refused.allowed).toBe(false);
    expect(refused.spentUsd).toBe(11);
    expect(refused.unpricedRuns).toBe(2);
    expect(refused.reason).toContain('2');
    expect(refused.reason).toMatch(/lower bound/i);

    const allowed = checkBudgetWindow(cwd, 'team', { usd: 50, per: 'day' }, now) as unknown as {
      allowed: boolean;
      unpricedRuns?: number;
    };
    expect(allowed.allowed).toBe(true);
    expect(allowed.unpricedRuns).toBe(2);
  });

  it('scheduled-run records that budget_window spend is a lower bound when unpriced runs exist', async () => {
    const cwd = makeTempDir('monomind-sched-');
    const orgsDir = projectOrgsDir(cwd);
    const orgDir = path.join(orgsDir, 'team');
    fs.mkdirSync(orgDir, { recursive: true });
    fs.writeFileSync(
      path.join(orgsDir, 'team.json'),
      JSON.stringify({
        name: 'team',
        goal: 'scheduled test',
        run_config: { budget_window: { usd: 50, per: 'day' } },
        roles: [{ id: 'lead', type: 'boss' }],
      }),
    );
    const now = Date.now();
    fs.writeFileSync(
      path.join(orgDir, 'history.jsonl'),
      `${JSON.stringify({ run: 'r1', endedAt: now - 1000, totalCostUsd: null, costComplete: false })}\n`,
    );

    const fakeDaemon = {
      root: cwd,
      orgs: new Map(),
      startingOrgs: new Set(),
      restarting: new Set(),
      hasOrgDef: () => true,
      startOrg: vi.fn(async () => {
        throw new Error('stop after budget check');
      }),
      getOrg: () => undefined,
      stopOrg: vi.fn(),
    } as any;

    await runScheduledIteration(fakeDaemon, 'team', 60_000);
    const auditText = fs.readFileSync(path.join(orgDir, SCHEDULE_AUDIT_FILE), 'utf8');
    expect(auditText).toMatch(/lower bound/i);
    expect(auditText).toContain('1');
  });

  // The section budget core may not be imported here, so its list is read as text.
  const UNPRICED_RUNNERS = [
    ...(/UNPRICED_RUNNERS[^=]*=\s*\[([^\]]*)\]/
      .exec(
        fs.readFileSync(
          new URL('../orgrt/documents/section-budget-findings.ts', import.meta.url),
          'utf-8',
        ),
      )?.[1]
      ?.matchAll(/'([^']+)'/g) ?? []),
  ].map((m) => m[1]!);

  it('fixes vercel.reportsCost and keeps UNPRICED_RUNTIMES, UNPRICED_RUNNERS, and RUNNER_FEATURES in parity', () => {
    expect(RUNNER_FEATURES.vercel.reportsCost).toBe(true);
    expect([...UNPRICED_RUNTIMES].sort()).toEqual([...UNPRICED_RUNNERS].sort());
    const unpricedFromFeatures = Object.entries(RUNNER_FEATURES)
      .filter(([, f]) => !f.reportsCost)
      .map(([id]) => id)
      .sort();
    expect([...UNPRICED_RUNTIMES].sort()).toEqual(unpricedFromFeatures);
  });

  it('fake-stream run on claude-sonnet-5-6 yields cost_usd > 0 and omits cost_usd when result.usage rejects', async () => {
    const dir = makeTempDir('monomind-vercel-cost-');
    const runner = new vercelRunnerMod.VercelAgentRunner();

    const runOnce = async () => {
      const msgs: AgentMessage[] = [];
      for await (const m of runner.run({
        tools: [],
        prompt: (async function* () {
          yield 'hi';
        })(),
        systemPrompt: '',
        cwd: dir,
        env: { MONOMIND_ORG_DIR: dir, ANTHROPIC_API_KEY: 'x' },
        maxTurns: 1,
        vendor: 'anthropic',
        model: 'claude-sonnet-5-6',
      } as any)) {
        msgs.push(m);
      }
      return msgs.find((m) => m.type === 'result');
    };

    const okResult = await runOnce();
    expect(okResult).toBeDefined();
    expect(typeof okResult?.cost_usd).toBe('number');
    expect(okResult!.cost_usd!).toBeGreaterThan(0);

    // When stream fails and result.usage rejects, cost_usd must be omitted (not 0).
    fakeStream.parts = [{ type: 'error', error: 'upstream 500' }];
    fakeStream.usageError = new Error('No output generated');
    const errResult = await runOnce();
    expect(errResult).toBeDefined();
    expect(errResult?.is_error).toBe(true);
    expect(errResult?.cost_usd).toBeUndefined();
  });

  it('keeps known compaction spend in runCost and cost_usd when stream fails and result.usage rejects', async () => {
    const dir = makeTempDir('monomind-vercel-compact-');
    const runner = new vercelRunnerMod.VercelAgentRunner();
    const price = getExactModelPrice('claude-sonnet-5-6')!;
    expect(price).not.toBeNull();

    // Compaction fires between turn 1 and turn 2 when history/lastInput reaches 75% of contextWindow.
    fakeStream.generateTextUsage = { inputTokens: 100_000, outputTokens: 2000 };
    let call = 0;
    fakeStream.onStream = () => {
      call += 1;
      if (call === 1) {
        return {
          parts: [
            { type: 'text-delta', text: 'a'.repeat(2000) },
            { type: 'finish-step', usage: { inputTokens: 900 } },
            { type: 'finish' },
          ],
          usage: { inputTokens: 1000, outputTokens: 500 },
        };
      }
      if (call === 2) {
        // After compaction, the stream fails and result.usage rejects.
        return {
          parts: [{ type: 'error', error: 'upstream 500' }],
          usageError: new Error('No output generated'),
        };
      }
      return {
        parts: [
          { type: 'text-delta', text: 'recovered' },
          { type: 'finish-step', usage: { inputTokens: 100 } },
          { type: 'finish' },
        ],
        usage: { inputTokens: 1000, outputTokens: 500 },
      };
    };

    const results: AgentMessage[] = [];
    for await (const m of runner.run({
      tools: [],
      prompt: (async function* () {
        yield 'x'.repeat(2000);
        yield 'turn 2 triggers compaction then fails';
        yield 'turn 3 succeeds';
      })(),
      systemPrompt: '',
      cwd: dir,
      env: { MONOMIND_ORG_DIR: dir, ANTHROPIC_API_KEY: 'x' },
      maxTurns: 1,
      vendor: 'anthropic',
      model: 'claude-sonnet-5-6',
      contextWindow: 1000,
    } as any)) {
      if (m.type === 'result') results.push(m);
    }

    expect(results).toHaveLength(3);
    const turn1Cost = 1000 * price.in + 500 * price.out;
    const compactCost = 100_000 * price.in + 2000 * price.out;
    const turn3Cost = 1000 * price.in + 500 * price.out;

    expect(results[0].cost_usd).toBeCloseTo(turn1Cost, 10);
    expect(results[1].is_error).toBe(true);
    expect(results[1].input_tokens).toBe(100_000);
    expect(results[1].output_tokens).toBe(2000);
    expect(results[1].cost_usd).toBeCloseTo(turn1Cost + compactCost, 10);
    expect(results[2].cost_usd).toBeCloseTo(turn1Cost + compactCost + turn3Cost, 10);
  });

  it('follows the model and provider a cost tier or named provider resolves to for unpriced-budget warnings', () => {
    // Cost tier resolves to an unpriced model on an openai vercel role without adapter_config.model.
    const tieredUnpriced = OrgDefSchema.parse({
      name: 'tiered-unpriced',
      goal: 'test unpriced tier model',
      cost_tiers: {
        default: 'cheap',
        tiers: {
          cheap: {
            openai: { model: 'my-unpriced-model' },
          },
        },
      },
      roles: [
        {
          id: 'worker',
          type: 'boss',
          runtime: 'vercel',
          provider: { kind: 'vercel-api-key', vendor: 'openai', apiKeyEnv: 'OPENAI_API_KEY' },
          budget_usd: 5,
        },
      ],
    });
    const tierFindings = checklistFindings(tieredUnpriced);
    const tierAll = [...tierFindings.errors, ...tierFindings.warnings];
    expect(
      tierAll.some(
        (m) => m.includes('#4') && m.includes('worker') && m.includes('my-unpriced-model'),
      ),
    ).toBe(true);

    // Cost tier resolving to a priced model should not warn.
    const tieredPriced = OrgDefSchema.parse({
      name: 'tiered-priced',
      goal: 'test priced tier model',
      cost_tiers: {
        default: 'std',
        tiers: {
          std: {
            openai: { model: 'gpt-5.5' },
          },
        },
      },
      roles: [
        {
          id: 'worker',
          type: 'boss',
          runtime: 'vercel',
          provider: { kind: 'vercel-api-key', vendor: 'openai', apiKeyEnv: 'OPENAI_API_KEY' },
          budget_usd: 5,
        },
      ],
    });
    const pricedFindings = checklistFindings(tieredPriced);
    expect(
      [...pricedFindings.errors, ...pricedFindings.warnings].filter((m) => m.includes('#4')),
    ).toEqual([]);

    // Named adapter_config.provider with a baseUrl resolves to an unpriced custom endpoint.
    const cwd = makeTempDir('monomind-named-prov-');
    fs.mkdirSync(path.join(cwd, '.monomind'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, '.monomind', 'config.json'),
      JSON.stringify({
        agents: {
          providers: [
            {
              name: 'my-proxy',
              apiKey: 'sk-test',
              baseUrl: 'https://proxy.example.com/v1',
              model: 'gpt-5.5',
            },
            {
              name: 'oa-custom-model',
              apiKey: 'sk-test',
              model: 'my-unpriced-model',
            },
          ],
        },
      }),
    );

    const namedBaseUrlRaw = {
      name: 'named-proxy',
      goal: 'test named provider baseUrl',
      roles: [
        {
          id: 'worker',
          type: 'boss',
          runtime: 'vercel',
          adapter_config: { provider: 'my-proxy' },
          budget_usd: 5,
        },
      ],
    };
    const proxyValidation = collectOrgValidation(cwd, 'named-proxy', namedBaseUrlRaw);
    expect(
      proxyValidation.warnings.some(
        (m) => m.includes('#4') && m.includes('worker') && m.includes('baseUrl'),
      ),
    ).toBe(true);

    // Named adapter_config.provider without baseUrl but with an unpriced default model also warns.
    const namedModelRaw = {
      name: 'named-unpriced-model',
      goal: 'test named provider default model',
      roles: [
        {
          id: 'worker',
          type: 'boss',
          runtime: 'vercel',
          adapter_config: { provider: 'oa-custom-model' },
          budget_usd: 5,
        },
      ],
    };
    const modelValidation = collectOrgValidation(cwd, 'named-unpriced-model', namedModelRaw);
    expect(
      modelValidation.warnings.some(
        (m) => m.includes('#4') && m.includes('worker') && m.includes('my-unpriced-model'),
      ),
    ).toBe(true);
  });
});
