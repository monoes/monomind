// #857 §3 and §4: a superseded pin runs on the newest of its family, listings do
// not offer one, and lead roles default to a strong model.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  currentModel,
  latestModel,
  newestModel,
  outdatedModelHint,
  parseModelId,
} from '../../src/latest-models.js';
import { runAgentExec } from '../../src/orgrt/agent-exec.js';
import { listRuntimeModels } from '../../src/orgrt/agent-models.js';
import { outdatedModelWarnings, validateOrgModels } from '../../src/orgrt/org-model-guard.js';
import { sessionModel } from '../../src/orgrt/role-model.js';
import { roleRunSpec } from '../../src/orgrt/role-run-spec.js';
import { currentRunModel } from '../../src/orgrt/run-model.js';
import { resolveModel } from '../../src/orgrt/session-prompt.js';
import { buildFromTemplate, ORG_TEMPLATES } from '../../src/orgrt/templates.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { isBlockedModel } from '../../src/shared/model-guard.js';

const opus = latestModel('claude', 'opus');
const sonnet = latestModel('claude', 'sonnet');
const haiku = latestModel('claude', 'haiku');

beforeEach(() => {
  for (const k of [
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_UNIX_SOCKET',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CONFIG_DIR',
  ])
    vi.stubEnv(k, undefined as unknown as string);
});
afterEach(() => vi.unstubAllEnvs());

describe('model ids', () => {
  it('judges Fable, [1m] ids and the claude-3 names', () => {
    expect(parseModelId('claude-fable-5-1')).toMatchObject({ family: 'fable', version: [5, 1] });
    expect(parseModelId('claude-sonnet-4-5[1m]')).toMatchObject({
      family: 'sonnet',
      version: [4, 5],
    });
    expect(parseModelId('claude-3-5-haiku-20241022')).toMatchObject({
      family: 'haiku',
      version: [3, 5],
    });
    expect(parseModelId('claude-3-7-sonnet-latest')).toMatchObject({ version: [3, 7] });
    expect(parseModelId('claude-3-opus-20240229')).toMatchObject({
      family: 'opus',
      version: [3, 0],
    });
    expect(newestModel(['claude-opus-5-6[1m]'], 'claude', 'opus')).toBe('claude-opus-5-6');
  });

  it('never routes to Fable, and judges it only when it was pinned', () => {
    expect(() => latestModel('claude', 'fable')).toThrow(/fable/);
    expect(outdatedModelHint('claude-fable-5')).toBe('claude-fable-5-1');
    expect(outdatedModelHint('claude-fable-5-1')).toBeUndefined();
    // A blocked pin is refused as the user named it, never swapped.
    expect(currentModel('claude-fable-5')).toBe('claude-fable-5');
  });

  it('currentModel swaps a superseded pin and keeps everything else', () => {
    expect(currentModel('claude-sonnet-4-6')).toBe(sonnet);
    expect(currentModel('claude-haiku-4-5-20251001')).toBe(haiku);
    expect(currentModel('claude-3-opus-20240229')).toBe(opus);
    for (const id of [sonnet, 'claude-opus-9', 'opus', 'sonnet[1m]', 'glm-5.2', 'gpt-5.5'])
      expect(currentModel(id)).toBe(id);
  });
});

describe('currentRunModel', () => {
  const old = 'claude-opus-4-8';
  it('leaves third-party endpoints alone', () => {
    expect(currentRunModel(old, {})).toBe(opus);
    expect(currentRunModel(old, { env: { CLAUDE_CODE_USE_BEDROCK: '1' } })).toBe(old);
    expect(currentRunModel(old, { env: { ANTHROPIC_BASE_URL: 'https://gw.test' } })).toBe(old);
    for (const provider of [
      { kind: 'base-url', baseUrl: 'https://gw.test' },
      { kind: 'bedrock' },
      { kind: 'vertex' },
      { kind: 'vercel-api-key', vendor: 'openai', baseUrl: 'https://gw.test' },
    ] as const)
      expect(currentRunModel(old, { provider }), provider.kind).toBe(old);
  });

  it('reads a settings file the turn loads', () => {
    const config = mkdtempSync(join(tmpdir(), 'run-model-'));
    writeFileSync(
      join(config, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1' } }),
    );
    const env = { CLAUDE_CONFIG_DIR: config };
    expect(currentRunModel(old, { env, settingSources: ['user'] })).toBe(old);
    expect(currentRunModel(old, { env, settingSources: [] })).toBe(opus);
  });

  it("a Claude endpoint setting does not hold back another vendor's pin", () => {
    expect(
      currentRunModel('gemini-3.6-flash-high', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }),
    ).toBe(latestModel('antigravity', 'flash-high'));
  });
});

async function exec(model: string, env?: Record<string, string>) {
  const events: any[] = [];
  let ran: string | undefined;
  const code = await runAgentExec({
    runtime: 'claude',
    model,
    prompt: 'hi',
    maxTurns: 1,
    toolTimeoutMs: 1000,
    ...(env ? { env } : {}),
    emit: (e) => events.push(e),
    runnerOverride: {
      async *run(args) {
        ran = args.model;
        yield {
          type: 'result',
          subtype: 'success',
          input_tokens: 1,
          output_tokens: 1,
          model_usage: {
            [String(args.model)]: { input: 1, output: 1, cache_read: 0, cache_creation: 0 },
          },
        };
      },
    },
  });
  const of = (t: string) => events.find((e) => e.type === t);
  return { code, ran, start: of('start'), result: of('result') };
}

describe('agent exec --model', () => {
  it('runs a superseded pin on the newest and says what was asked for', async () => {
    const r = await exec('claude-sonnet-4-6');
    expect(r.ran).toBe(sonnet);
    expect(r.start).toMatchObject({ model: sonnet, requested_model: 'claude-sonnet-4-6' });
    expect(r.result).not.toHaveProperty('unexpected_models');
  });

  it('keeps a current pin, an alias and a third-party pin', async () => {
    for (const [model, env] of [
      [sonnet, undefined],
      ['opus', undefined],
      ['claude-sonnet-4-6', { CLAUDE_CODE_USE_BEDROCK: '1' }],
    ] as const) {
      const r = await exec(model, env);
      expect(r.ran).toBe(model);
      expect(r.start).not.toHaveProperty('requested_model');
    }
  });

  it('still refuses a superseded blocked pin', async () => {
    const r = await exec('claude-fable-5');
    expect(r.code).toBe(2);
    expect(r.ran).toBeUndefined();
  });
});

const org = (roles: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  OrgDefSchema.parse({
    name: 't',
    goal: 'g',
    roles: roles.map((r) => ({ responsibilities: ['x'], ...r })),
    ...extra,
  });
const worker = { id: 'w', type: 'specialist', reports_to: 'boss' };
const boss = { id: 'boss', type: 'boss', reports_to: null };

describe('org roles', () => {
  it('resolve a superseded pin, tier entry included', () => {
    const def = org([
      { ...boss, adapter_config: { model: 'claude-opus-4-8' } },
      { ...worker },
    ]);
    expect(roleRunSpec(def, def.roles[0]).model).toBe(opus);
    const tiered = org([boss, worker], {
      cost_tiers: {
        roles: { w: 'old' },
        tiers: { old: { claude: { model: 'claude-haiku-4-5' } } },
      },
    });
    expect(roleRunSpec(tiered, tiered.roles[1]).model).toBe(haiku);
  });

  it('keep a pin on a custom endpoint', () => {
    const def = org([
      {
        ...boss,
        adapter_config: { model: 'claude-opus-4-8' },
        provider: { kind: 'base-url', baseUrl: 'https://gw.test' },
      },
    ]);
    expect(roleRunSpec(def, def.roles[0]).model).toBe('claude-opus-4-8');
  });

  it('a starting session says on the bus that it replaced a superseded pin', () => {
    const events: Array<Record<string, unknown>> = [];
    const bus = { emit: (e: Record<string, unknown>) => events.push(e) } as never;
    const def = org([{ ...boss, adapter_config: { model: 'claude-opus-4-8' } }, worker]);
    expect(sessionModel(bus, def.roles[0], undefined, {}, '/')).toBe(opus);
    expect(events).toMatchObject([{ type: 'audit', from: 'boss', reason: 'model-superseded' }]);
    expect(sessionModel(bus, def.roles[1], undefined, {}, '/')).toBe(sonnet);
    // A named provider's endpoint serves its own ids, default model included.
    const named = {
      cfg: { kind: 'base-url' as const, baseUrl: 'https://gw.test' },
      defaultModel: 'claude-haiku-4-5',
    };
    expect(sessionModel(bus, def.roles[1], undefined, named, '/')).toBe('claude-haiku-4-5');
    expect(events).toHaveLength(1);
  });

  it('the warning names the model that runs; a blocked pin gets the error only', () => {
    const [w] = outdatedModelWarnings(
      org([{ ...boss, adapter_config: { model: 'claude-opus-4-8' } }]),
    );
    expect(w).toContain('claude-opus-4-8');
    expect(w).toContain(opus);
    const fable = org([{ ...boss, adapter_config: { model: 'claude-fable-5' } }]);
    expect(outdatedModelWarnings(fable)).toEqual([]);
    expect(validateOrgModels(fable)).toHaveLength(1);
  });
});

describe('lead roles default to a strong model (§4)', () => {
  it('boss, planner and root roles get the newest Opus; workers the newest Sonnet', () => {
    const def = org([
      boss,
      { id: 'p', type: 'planner', reports_to: 'boss' },
      worker,
      { id: 'root', type: 'coordinator', reports_to: null },
    ]);
    expect(def.roles.map((r) => resolveModel(r, 'claude'))).toEqual([opus, opus, sonnet, opus]);
    expect(resolveModel(def.roles[0], 'vercel', 'anthropic')).toBe(opus);
    expect(isBlockedModel(resolveModel(def.roles[0]))).toBe(false);
  });

  it('leaves other vendors, runtimes, third-party endpoints and pins alone', () => {
    const [b] = org([boss]).roles;
    expect(resolveModel(b, 'codex')).toBe(latestModel('codex', 'terra'));
    expect(resolveModel(b, 'vercel', 'glm')).toBe('glm-5.2');
    const gw = org([{ ...boss, provider: { kind: 'bedrock' } }]).roles[0];
    expect(resolveModel(gw, 'claude')).toBe(sonnet);
    const pinned = org([{ ...boss, adapter_config: { model: sonnet } }]).roles[0];
    expect(resolveModel(pinned, 'claude')).toBe(sonnet);
  });

  it("every template's boss runs on Opus", () => {
    for (const name of Object.keys(ORG_TEMPLATES)) {
      const def = buildFromTemplate(name, 'x');
      if (!def) throw new Error(name);
      const lead = def.roles.find((r) => r.type === 'boss');
      if (!lead) throw new Error(`${name} has no boss`);
      expect(roleRunSpec(def, lead).model, name).toBe(opus);
    }
  });
});

describe('agent models leaves superseded models out (§3)', () => {
  const claude = async (env: NodeJS.ProcessEnv = {}) =>
    (
      await listRuntimeModels('claude', {
        env,
        listClaude: async () => [
          { value: 'default', resolvedModel: 'claude-sonnet-5', displayName: 'Default' },
          { value: 'sonnet', resolvedModel: sonnet, displayName: 'Sonnet' },
          { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku' },
          { value: 'claude-opus-4-8', displayName: 'Opus 4.8' },
          { value: opus, displayName: 'Opus' },
        ],
      })
    ).models;

  it('drops old ids and points aliases at what monomind runs', async () => {
    const models = await claude();
    expect(models.map((m) => m.id)).toEqual(['default', 'sonnet', 'haiku', opus]);
    expect(models[0]).toMatchObject({ resolved_id: sonnet, aliases: ['default', 'sonnet'] });
    expect(models[1]).toMatchObject({ alias_of: 'default' });
    expect(models[2].resolved_id).toBe(haiku);
  });

  it("lists a third-party endpoint's models as they are", async () => {
    const models = await claude({ ANTHROPIC_BASE_URL: 'https://gw.test' });
    expect(models.map((m) => m.id)).toContain('claude-opus-4-8');
  });

  it('judges a list against itself', async () => {
    const r = await listRuntimeModels('codex', {
      env: { PATH: '', CODEX_CLI_BIN: process.execPath },
      runCli: async () =>
        JSON.stringify({
          models: ['gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.5'].map((slug) => ({
            slug,
            visibility: 'list',
          })),
        }),
    });
    expect(r.models.map((m) => m.id)).toEqual(['gpt-6-sol', 'gpt-5.6-terra', 'gpt-5.5']);
  });
});
