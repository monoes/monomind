// #857 §2: first-party Claude turns point every model alias at the newest of its
// family; third-party endpoints and operator values are left alone.
import { NO_AI_ATTRIBUTION } from '../../src/init/settings-generator.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { latestModel } from '../../src/latest-models.js';
import { ClaudeAgentRunner } from '../../src/orgrt/agent-runner-claude.js';
import { claudeAliasEnv } from '../../src/orgrt/claude-alias-env.js';
import { claudeSettingsEnv, isFirstPartyClaude } from '../../src/orgrt/claude-endpoint.js';

const KEY = (f: string) => `ANTHROPIC_DEFAULT_${f.toUpperCase()}_MODEL`;
const NEWEST = {
  [KEY('opus')]: latestModel('claude', 'opus'),
  [KEY('sonnet')]: latestModel('claude', 'sonnet'),
  [KEY('haiku')]: latestModel('claude', 'haiku'),
};
const AMBIENT = [
  KEY('opus'),
  KEY('sonnet'),
  KEY('haiku'),
  KEY('fable'),
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CONFIG_DIR',
];
beforeEach(() => {
  for (const k of AMBIENT) vi.stubEnv(k, undefined as unknown as string);
});
afterEach(() => vi.unstubAllEnvs());

describe('isFirstPartyClaude', () => {
  it("is true for the subscription and for Anthropic's own URL", () => {
    expect(isFirstPartyClaude({})).toBe(true);
    expect(isFirstPartyClaude({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).toBe(true);
    expect(isFirstPartyClaude({ CLAUDE_CODE_USE_BEDROCK: '0' })).toBe(true);
  });

  it('is false for a custom endpoint, Bedrock, Vertex and Foundry', () => {
    for (const env of [
      { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' },
      { ANTHROPIC_BASE_URL: 'https://api.anthropic.com.evil.test' },
      { ANTHROPIC_BASE_URL: 'not a url' },
      { ANTHROPIC_UNIX_SOCKET: '/run/proxy.sock' },
      { CLAUDE_CODE_USE_BEDROCK: '1' },
      { CLAUDE_CODE_USE_VERTEX: 'true' },
      { CLAUDE_CODE_USE_FOUNDRY: '1' },
      { CLAUDE_CODE_USE_ANTHROPIC_AWS: '1' },
      { CLAUDE_CODE_USE_MANTLE: '1' },
    ])
      expect(isFirstPartyClaude(env), JSON.stringify(env)).toBe(false);
  });
});

function dirs() {
  const root = mkdtempSync(join(tmpdir(), 'alias-env-'));
  const config = join(root, 'config');
  const cwd = join(root, 'proj');
  const managed = join(root, 'managed');
  for (const d of [config, join(cwd, '.claude'), join(managed, 'managed-settings.d')])
    mkdirSync(d, { recursive: true });
  const put = (file: string, env: Record<string, string>) =>
    writeFileSync(file, JSON.stringify({ env }));
  return { config, cwd, managed, put };
}

describe('claudeSettingsEnv', () => {
  it('reads only the loaded sources, later ones winning, managed settings always', () => {
    const { config, cwd, managed, put } = dirs();
    put(join(config, 'settings.json'), { A: 'user', B: 'user', C: 'user' });
    put(join(cwd, '.claude', 'settings.json'), { B: 'project', C: 'project' });
    put(join(cwd, '.claude', 'settings.local.json'), { C: 'local' });
    put(join(managed, 'managed-settings.json'), { M: 'managed' });
    put(join(managed, 'managed-settings.d', '10-x.json'), { N: 'dropin' });
    const read = (sources: string[]) =>
      claudeSettingsEnv(sources, cwd, { CLAUDE_CONFIG_DIR: config }, managed);
    expect(read([])).toEqual({ M: 'managed', N: 'dropin' });
    expect(read(['user'])).toMatchObject({ A: 'user', B: 'user', C: 'user' });
    expect(read(['user', 'project', 'local'])).toMatchObject({
      A: 'user',
      B: 'project',
      C: 'local',
      M: 'managed',
    });
  });

  it('survives missing and broken files', () => {
    const { config, cwd, managed } = dirs();
    writeFileSync(join(config, 'settings.json'), '{broken');
    expect(claudeSettingsEnv(['user'], cwd, { CLAUDE_CONFIG_DIR: config }, managed)).toEqual({});
  });
});

describe('claudeAliasEnv', () => {
  it('sets opus, sonnet and haiku to the newest, and never assigns Fable', () => {
    const r = claudeAliasEnv({}, {});
    expect(r.env).toEqual(NEWEST);
    expect(r.settings).toEqual({});
    expect(r.helperModel).toBe(latestModel('claude', 'haiku'));
  });

  it("keeps the operator's current values, aliases and unknown names", () => {
    const own = {
      [KEY('opus')]: 'claude-opus-6',
      [KEY('sonnet')]: 'my-gateway-sonnet',
      [KEY('haiku')]: 'claude-sonnet-5-6',
    };
    const r = claudeAliasEnv(own, {});
    expect(r.env).toEqual({});
    expect(r.helperModel).toBe('claude-sonnet-5-6');
  });

  it('replaces a superseded operator value, outranking the settings file that set it', () => {
    const r = claudeAliasEnv(
      { [KEY('sonnet')]: 'claude-sonnet-4-6' },
      { [KEY('haiku')]: 'claude-haiku-4-5-20251001' },
    );
    expect(r.env[KEY('sonnet')]).toBe(NEWEST[KEY('sonnet')]);
    expect(r.env[KEY('haiku')]).toBe(NEWEST[KEY('haiku')]);
    expect(r.settings).toEqual({ [KEY('haiku')]: NEWEST[KEY('haiku')] });
  });

  it('judges a Fable value only because the operator pinned it', () => {
    expect(claudeAliasEnv({ [KEY('fable')]: 'claude-fable-5' }, {}).env[KEY('fable')]).toBe(
      'claude-fable-5-1',
    );
    expect(claudeAliasEnv({ [KEY('fable')]: 'claude-fable-5-1' }, {}).env).not.toHaveProperty(
      KEY('fable'),
    );
  });

  it('does nothing off first-party Claude, whether env or settings select it', () => {
    for (const [env, settings] of [
      [{ CLAUDE_CODE_USE_BEDROCK: '1' }, {}],
      [{}, { CLAUDE_CODE_USE_VERTEX: '1' }],
      [{ [KEY('haiku')]: 'claude-haiku-4-5' }, { ANTHROPIC_BASE_URL: 'https://gw.test' }],
    ] as Array<[Record<string, string>, Record<string, string>]>)
      expect(claudeAliasEnv(env, settings)).toEqual({ env: {}, settings: {} });
  });
});

async function run(args: Record<string, unknown>) {
  let options: any;
  const messages: any[] = [];
  const queryFn = ((q: { options: any }) => {
    options = q.options;
    return (async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0,
      };
    })();
  }) as never;
  for await (const m of new ClaudeAgentRunner(queryFn).run({
    tools: [],
    prompt: (async function* () {})(),
    systemPrompt: '',
    cwd: '/',
    env: {},
    maxTurns: 1,
    ...args,
  } as any))
    messages.push(m);
  return { options, result: messages.find((m) => m.type === 'result') };
}

describe('the claude runner', () => {
  it('sends the alias variables on every first-party turn', async () => {
    const { options, result } = await run({});
    expect(options.env).toMatchObject(NEWEST);
    expect(options.env).not.toHaveProperty(KEY('fable'));
    expect(options.settings).toEqual({ attribution: NO_AI_ATTRIBUTION });
    expect(result.helper_model).toBe(NEWEST[KEY('haiku')]);
  });

  it('sends none to a custom endpoint or Bedrock', async () => {
    for (const env of [
      { ANTHROPIC_BASE_URL: 'https://gw.test' },
      { CLAUDE_CODE_USE_BEDROCK: '1' },
    ]) {
      const { options, result } = await run({ env });
      for (const k of Object.keys(NEWEST)) expect(options.env).not.toHaveProperty(k);
      expect(result).not.toHaveProperty('helper_model');
    }
  });

  it('reads the loaded settings files, and keeps the coder pin beside its override', async () => {
    const { config, cwd, put } = dirs();
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    put(join(config, 'settings.json'), { CLAUDE_CODE_USE_BEDROCK: '1' });
    const bedrock = await run({ cwd, settingSources: ['user'] });
    expect(bedrock.options.env).not.toHaveProperty(KEY('haiku'));
    put(join(config, 'settings.json'), { [KEY('haiku')]: 'claude-haiku-4-5' });
    const pinned = await run({ cwd, settingSources: ['user'], effort: 'medium' });
    expect(pinned.options.settings.env).toMatchObject({
      CLAUDE_CODE_EFFORT_LEVEL: 'medium',
      [KEY('haiku')]: NEWEST[KEY('haiku')],
    });
  });
});
