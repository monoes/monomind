/**
 * Per-org runtime selection (#orgrt): an org def may carry a top-level
 * `runtime` field ('claude' | 'kimicode' | 'opencode' | 'vercel' | 'codex')
 * that picks which AgentRunner hosts its role sessions, overriding the
 * MONOMIND_RUNTIME env var. Without either, resolution returns undefined so
 * session.ts falls back to the default ClaudeAgentRunner (keeping Claude orgs
 * byte-for-byte unchanged), or auto-resolves from provider.kind.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AntigravityAgentRunner } from '../orgrt/antigravity-runner.js';
import { CodexAgentRunner } from '../orgrt/codex-runner.js';
import { resolveRoleRunner, resolveRunner } from '../orgrt/daemon.js';
import { KimiCodeAgentRunner } from '../orgrt/kimicode-runner.js';
import { OpencodeAgentRunner } from '../orgrt/opencode-runner.js';
import {
  lookupConfiguredProvider,
  resolveProviderEnv,
  resolveRoleProvider,
} from '../orgrt/provider.js';
import { resolveModel } from '../orgrt/session.js';
import { OrgDefSchema, ProviderSchema, RoleSchema } from '../orgrt/types.js';
import { DEFAULT_CLAUDE_MODEL, VERCEL_PROVIDERS } from '../orgrt/vercel-providers.js';
import { VercelAgentRunner } from '../orgrt/vercel-runner.js';

describe('resolveRunner', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.MONOMIND_RUNTIME;
    delete process.env.MONOMIND_RUNTIME;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.MONOMIND_RUNTIME;
    else process.env.MONOMIND_RUNTIME = saved;
  });

  it('org def runtime: kimicode resolves to a KimiCodeAgentRunner', () => {
    expect(resolveRunner('kimicode')).toBeInstanceOf(KimiCodeAgentRunner);
  });

  it('org def runtime: opencode resolves to an OpencodeAgentRunner', () => {
    expect(resolveRunner('opencode')).toBeInstanceOf(OpencodeAgentRunner);
  });

  it('org def runtime: claude resolves to undefined (default Claude path)', () => {
    expect(resolveRunner('claude')).toBeUndefined();
  });

  it('org def runtime overrides MONOMIND_RUNTIME', () => {
    process.env.MONOMIND_RUNTIME = 'opencode';
    expect(resolveRunner('kimicode')).toBeInstanceOf(KimiCodeAgentRunner);
    expect(resolveRunner('claude')).toBeUndefined();
  });

  it('no org runtime + MONOMIND_RUNTIME=opencode resolves to an OpencodeAgentRunner', () => {
    process.env.MONOMIND_RUNTIME = 'opencode';
    expect(resolveRunner(undefined)).toBeInstanceOf(OpencodeAgentRunner);
  });

  it('no org runtime + MONOMIND_RUNTIME=kimicode resolves to a KimiCodeAgentRunner', () => {
    process.env.MONOMIND_RUNTIME = 'kimicode';
    expect(resolveRunner(undefined)).toBeInstanceOf(KimiCodeAgentRunner);
  });

  it('neither org runtime nor env var resolves to undefined', () => {
    expect(resolveRunner(undefined)).toBeUndefined();
  });
});

describe('OrgDefSchema runtime field', () => {
  const baseOrg = {
    name: 'demo',
    roles: [{ id: 'boss', reports_to: null }],
  };

  it('accepts a top-level runtime field', () => {
    const def = OrgDefSchema.parse({ ...baseOrg, runtime: 'kimicode' });
    expect(def.runtime).toBe('kimicode');
  });

  it('leaves runtime undefined when absent', () => {
    const def = OrgDefSchema.parse(baseOrg);
    expect(def.runtime).toBeUndefined();
  });

  it('rejects an unknown runtime value', () => {
    expect(() => OrgDefSchema.parse({ ...baseOrg, runtime: 'gpt' })).toThrow();
  });
});

describe('resolveRoleRunner (per-role override)', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.MONOMIND_RUNTIME;
    delete process.env.MONOMIND_RUNTIME;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.MONOMIND_RUNTIME;
    else process.env.MONOMIND_RUNTIME = saved;
  });

  it('role runtime beats org def runtime', () => {
    expect(resolveRoleRunner('kimicode', 'opencode')).toBeInstanceOf(KimiCodeAgentRunner);
    expect(resolveRoleRunner('opencode', 'kimicode')).toBeInstanceOf(OpencodeAgentRunner);
  });

  it('role runtime beats MONOMIND_RUNTIME env', () => {
    process.env.MONOMIND_RUNTIME = 'opencode';
    expect(resolveRoleRunner('kimicode', undefined)).toBeInstanceOf(KimiCodeAgentRunner);
  });

  it("role runtime 'claude' forces the default Claude path even when org/env select another runtime", () => {
    process.env.MONOMIND_RUNTIME = 'kimicode';
    expect(resolveRoleRunner('claude', 'opencode')).toBeUndefined();
    expect(resolveRoleRunner('claude', undefined)).toBeUndefined();
  });

  it('role without runtime inherits the org runner', () => {
    expect(resolveRoleRunner(undefined, 'opencode')).toBeInstanceOf(OpencodeAgentRunner);
    process.env.MONOMIND_RUNTIME = 'kimicode';
    expect(resolveRoleRunner(undefined, undefined)).toBeInstanceOf(KimiCodeAgentRunner);
  });
});

describe('RoleSchema runtime field', () => {
  it('accepts a per-role runtime field', () => {
    const role = RoleSchema.parse({ id: 'dev', reports_to: 'boss', runtime: 'opencode' });
    expect(role.runtime).toBe('opencode');
  });

  it('leaves runtime undefined when absent', () => {
    const role = RoleSchema.parse({ id: 'dev', reports_to: 'boss' });
    expect(role.runtime).toBeUndefined();
  });

  it('rejects an unknown runtime value', () => {
    expect(() => RoleSchema.parse({ id: 'dev', reports_to: 'boss', runtime: 'gpt' })).toThrow();
  });

  it('org def round-trips roles with per-role runtime', () => {
    const def = OrgDefSchema.parse({
      name: 'demo',
      runtime: 'kimicode',
      roles: [
        { id: 'boss', reports_to: null, runtime: 'claude' },
        { id: 'dev', reports_to: 'boss' },
      ],
    });
    expect(def.roles[0].runtime).toBe('claude');
    expect(def.roles[1].runtime).toBeUndefined();
  });
});

// ── Vercel + Codex runner resolution ────────────────────────────────────

describe('resolveRunner (Vercel + Codex + Antigravity)', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.MONOMIND_RUNTIME;
    delete process.env.MONOMIND_RUNTIME;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.MONOMIND_RUNTIME;
    else process.env.MONOMIND_RUNTIME = saved;
  });

  it('org def runtime: vercel resolves to a VercelAgentRunner', () => {
    expect(resolveRunner('vercel')).toBeInstanceOf(VercelAgentRunner);
  });

  it('org def runtime: codex resolves to a CodexAgentRunner', () => {
    expect(resolveRunner('codex')).toBeInstanceOf(CodexAgentRunner);
  });

  it('org def runtime: antigravity resolves to an AntigravityAgentRunner', () => {
    expect(resolveRunner('antigravity')).toBeInstanceOf(AntigravityAgentRunner);
  });

  it('auto-resolves vercel runner when provider.kind=vercel-api-key', () => {
    expect(resolveRunner(undefined, 'vercel-api-key')).toBeInstanceOf(VercelAgentRunner);
  });

  it('auto-resolves codex runner when provider.kind=codex', () => {
    expect(resolveRunner(undefined, 'codex')).toBeInstanceOf(CodexAgentRunner);
  });

  it('auto-resolves antigravity runner when provider.kind=antigravity', () => {
    expect(resolveRunner(undefined, 'antigravity')).toBeInstanceOf(AntigravityAgentRunner);
  });

  it('explicit runtime beats auto-resolution', () => {
    expect(resolveRunner('claude', 'vercel-api-key')).toBeUndefined();
    expect(resolveRunner('claude', 'codex')).toBeUndefined();
    expect(resolveRunner('claude', 'antigravity')).toBeUndefined();
  });

  it('preserves existing kinds: api-key does NOT auto-resolve to vercel', () => {
    expect(resolveRunner(undefined, 'api-key')).toBeUndefined();
  });

  it('preserves existing kinds: subscription does NOT auto-resolve', () => {
    expect(resolveRunner(undefined, 'subscription')).toBeUndefined();
  });
});

describe('resolveRoleRunner (auto-resolution from provider kind)', () => {
  it('role provider kind beats org provider kind', () => {
    expect(resolveRoleRunner(undefined, undefined, 'codex', 'vercel-api-key')).toBeInstanceOf(
      CodexAgentRunner,
    );
    expect(resolveRoleRunner(undefined, undefined, 'vercel-api-key', 'codex')).toBeInstanceOf(
      VercelAgentRunner,
    );
  });

  it('explicit role runtime beats provider kind auto-resolution', () => {
    expect(resolveRoleRunner('claude', undefined, 'vercel-api-key', undefined)).toBeUndefined();
  });
});

describe('ProviderSchema (new vendor + kind fields)', () => {
  it('accepts vercel-api-key with a known vendor', () => {
    expect(() => ProviderSchema.parse({ kind: 'vercel-api-key', vendor: 'glm' })).not.toThrow();
  });

  it('accepts codex kind', () => {
    expect(() => ProviderSchema.parse({ kind: 'codex' })).not.toThrow();
  });

  it('accepts antigravity kind', () => {
    expect(() => ProviderSchema.parse({ kind: 'antigravity' })).not.toThrow();
  });

  it('rejects unknown vendor', () => {
    expect(() => ProviderSchema.parse({ kind: 'vercel-api-key', vendor: 'unknown' })).toThrow();
  });

  it('rejects unknown kind', () => {
    expect(() => ProviderSchema.parse({ kind: 'custom' })).toThrow();
  });

  it('defaults kind to subscription', () => {
    const p = ProviderSchema.parse({});
    expect(p.kind).toBe('subscription');
  });

  // o-18: every resolveProviderEnv() call in this file (here and below) is
  // direct, with a synthetic parentEnv — it covers the function in
  // isolation, not whether its output survives to a real spawned child's
  // environment. It did not (every runner's `{...process.env, ...args.env}`
  // spread undid the function's own strip); see env-boundary.test.ts for
  // the real-spawn coverage that caught it.
  it('vercel-api-key provider throws when the named env var is unset (fail-fast)', () => {
    expect(() =>
      resolveProviderEnv({ kind: 'vercel-api-key', apiKeyEnv: 'MISSING_KEY_X' }, { OTHER: '1' }),
    ).toThrow(/MISSING_KEY_X/);
  });

  it('vercel-api-key provider surfaces the key when env var is set', () => {
    const env = resolveProviderEnv(
      { kind: 'vercel-api-key', apiKeyEnv: 'ZHIPU_API_KEY' },
      { ZHIPU_API_KEY: 'test-key' },
    );
    expect(env.ZHIPU_API_KEY).toBe('test-key');
  });
});

describe('OrgDefSchema (new runtime values)', () => {
  const baseOrg = { name: 'demo', roles: [{ id: 'boss', reports_to: null }] };

  it('accepts runtime: vercel', () => {
    expect(OrgDefSchema.parse({ ...baseOrg, runtime: 'vercel' }).runtime).toBe('vercel');
  });

  it('accepts runtime: codex', () => {
    expect(OrgDefSchema.parse({ ...baseOrg, runtime: 'codex' }).runtime).toBe('codex');
  });

  it('accepts runtime: antigravity', () => {
    expect(OrgDefSchema.parse({ ...baseOrg, runtime: 'antigravity' }).runtime).toBe('antigravity');
  });

  it('RoleSchema accepts runtime: vercel', () => {
    expect(RoleSchema.parse({ id: 'dev', reports_to: 'boss', runtime: 'vercel' }).runtime).toBe(
      'vercel',
    );
  });

  it('RoleSchema accepts runtime: codex', () => {
    expect(RoleSchema.parse({ id: 'dev', reports_to: 'boss', runtime: 'codex' }).runtime).toBe(
      'codex',
    );
  });

  it('RoleSchema accepts runtime: antigravity', () => {
    expect(
      RoleSchema.parse({ id: 'dev', reports_to: 'boss', runtime: 'antigravity' }).runtime,
    ).toBe('antigravity');
  });
});

describe('resolveModel (vendor/runtime defaults)', () => {
  it('explicit model always wins', () => {
    expect(resolveModel({ adapter_config: { model: 'custom-x' } } as any, 'vercel', 'glm')).toBe(
      'custom-x',
    );
  });

  it('falls back to vendor default', () => {
    expect(resolveModel({ adapter_config: {} } as any, 'vercel', 'glm')).toBe('glm-5.2');
    expect(resolveModel({ adapter_config: {} } as any, 'vercel', 'openai')).toBe('gpt-5.5');
    expect(resolveModel({ adapter_config: {} } as any, 'vercel', 'deepseek')).toBe(
      'deepseek-flash',
    );
  });

  it('falls back to runtime default when no vendor', () => {
    expect(resolveModel({ adapter_config: {} } as any, 'claude')).toBe(DEFAULT_CLAUDE_MODEL);
    expect(resolveModel({ adapter_config: {} } as any, 'kimicode')).toBe('kimi-code/k3');
    expect(resolveModel({ adapter_config: {} } as any, 'opencode')).toBe('glm-5.2');
    expect(resolveModel({ adapter_config: {} } as any, 'codex')).toBe('gpt-5.6-terra');
    expect(resolveModel({ adapter_config: {} } as any, 'antigravity')).toBe(
      'gemini-3.8-flash-high',
    );
    expect(resolveModel({ adapter_config: {} } as any, 'vercel')).toBe('gpt-5.5');
  });

  it('falls back to claude default when nothing set', () => {
    expect(resolveModel({ adapter_config: {} } as any)).toBe(DEFAULT_CLAUDE_MODEL);
  });

  it('the anthropic vendor default is the same single Claude default (#252)', () => {
    expect(DEFAULT_CLAUDE_MODEL).toBe('claude-sonnet-5-6');
    expect(resolveModel({ adapter_config: {} } as any, 'vercel', 'anthropic')).toBe(
      DEFAULT_CLAUDE_MODEL,
    );
    expect(VERCEL_PROVIDERS.anthropic.defaultModel).toBe(DEFAULT_CLAUDE_MODEL);
  });

  it('serves every vendor the provider registry knows, with that registry’s default', () => {
    for (const [vendor, def] of Object.entries(VERCEL_PROVIDERS)) {
      if (!def.defaultModel) continue; // no default to fall back to — see the next test
      expect(resolveModel({ adapter_config: {} } as any, 'vercel', vendor)).toBe(def.defaultModel);
    }
  });

  it('falls through to the runtime default for a vendor the registry pins no model for', () => {
    // openai-compatible serves arbitrary endpoints, so there is no sane model
    // to guess; an empty registry default must not short-circuit the runtime
    // fallback below it.
    expect(VERCEL_PROVIDERS['openai-compatible'].defaultModel).toBe('');
    expect(resolveModel({ adapter_config: {} } as any, 'claude', 'openai-compatible')).toBe(
      DEFAULT_CLAUDE_MODEL,
    );
  });

  it('picks up a vendor added to the provider registry, with no second list to update', () => {
    // The drift guard. Two hand-kept lists of per-vendor defaults is what
    // produced #252; this fails the moment resolveModel reads its own copy
    // instead of the registry.
    VERCEL_PROVIDERS['drift-probe'] = {
      vendor: 'drift-probe',
      package: '@ai-sdk/openai',
      factory: 'createOpenAI',
      defaultModel: 'drift-probe-model-1',
      envVar: 'DRIFT_PROBE_API_KEY',
    };
    try {
      expect(resolveModel({ adapter_config: {} } as any, 'vercel', 'drift-probe')).toBe(
        'drift-probe-model-1',
      );
    } finally {
      delete VERCEL_PROVIDERS['drift-probe'];
    }
  });
});

describe('named providers (adapter_config.provider)', () => {
  let fixtureDir: string;

  beforeEach(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-prov-'));
    fs.mkdirSync(path.join(fixtureDir, '.monomind'), { recursive: true });
    fs.writeFileSync(
      path.join(fixtureDir, '.monomind', 'config.json'),
      JSON.stringify({
        agents: {
          providers: [
            {
              name: 'zhipu',
              apiKey: 'zk-123',
              model: 'glm-5.3',
              baseUrl: 'https://api.z.ai/api/anthropic',
            },
            { name: 'keyonly', apiKey: 'sk-456' },
            { name: 'empty', enabled: true },
          ],
        },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('RoleSchema preserves adapter_config.provider (no silent strip)', () => {
    const r = RoleSchema.parse({
      id: 'dev',
      reports_to: 'boss',
      adapter_config: { provider: 'zhipu', model: 'glm-5.3' },
    });
    expect(r.adapter_config?.provider).toBe('zhipu');
  });

  it('ProviderSchema accepts direct apiKey/authToken values', () => {
    expect(() =>
      ProviderSchema.parse({ kind: 'base-url', baseUrl: 'https://x', authToken: 'tok' }),
    ).not.toThrow();
    expect(() => ProviderSchema.parse({ kind: 'api-key', apiKey: 'k' })).not.toThrow();
  });

  it('lookupConfiguredProvider finds the entry case-insensitively', () => {
    expect(lookupConfiguredProvider('Zhipu', fixtureDir)?.baseUrl).toBe(
      'https://api.z.ai/api/anthropic',
    );
    expect(lookupConfiguredProvider('nope', fixtureDir)).toBeUndefined();
  });

  it('resolveRoleProvider: explicit role.provider wins over the named provider', () => {
    const role = RoleSchema.parse({
      id: 'dev',
      reports_to: 'boss',
      provider: { kind: 'subscription' },
      adapter_config: { provider: 'zhipu' },
    });
    expect(resolveRoleProvider(role, fixtureDir).cfg).toEqual({ kind: 'subscription' });
  });

  it('resolveRoleProvider: named provider with baseUrl+apiKey becomes base-url with direct token and default model', () => {
    const role = RoleSchema.parse({
      id: 'dev',
      reports_to: 'boss',
      adapter_config: { provider: 'zhipu' },
    });
    const { cfg, defaultModel } = resolveRoleProvider(role, fixtureDir);
    expect(cfg).toEqual({
      kind: 'base-url',
      baseUrl: 'https://api.z.ai/api/anthropic',
      authToken: 'zk-123',
    });
    expect(defaultModel).toBe('glm-5.3');
  });

  it('resolveRoleProvider: apiKey-only entry becomes api-key kind', () => {
    const role = RoleSchema.parse({
      id: 'dev',
      reports_to: 'boss',
      adapter_config: { provider: 'keyonly' },
    });
    expect(resolveRoleProvider(role, fixtureDir).cfg).toEqual({
      kind: 'api-key',
      apiKey: 'sk-456',
    });
  });

  it('resolveRoleProvider: unknown name throws an actionable error', () => {
    const role = RoleSchema.parse({
      id: 'dev',
      reports_to: 'boss',
      adapter_config: { provider: 'ghost' },
    });
    expect(() => resolveRoleProvider(role, fixtureDir)).toThrow(
      /monomind providers configure -p ghost/,
    );
  });

  it('resolveRoleProvider: entry without key or endpoint throws', () => {
    const role = RoleSchema.parse({
      id: 'dev',
      reports_to: 'boss',
      adapter_config: { provider: 'empty' },
    });
    expect(() => resolveRoleProvider(role, fixtureDir)).toThrow(
      /neither an API key nor an endpoint/,
    );
  });

  it('resolveProviderEnv: base-url with direct authToken sets BASE_URL/AUTH_TOKEN and strips the API key', () => {
    const env = resolveProviderEnv(
      { kind: 'base-url', baseUrl: 'https://api.z.ai/api/anthropic', authToken: 'zk-123' },
      { ANTHROPIC_API_KEY: 'stale', OTHER: '1' },
    );
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('zk-123');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OTHER).toBe('1');
  });

  it('resolveProviderEnv: api-key with direct apiKey value wins over the env var', () => {
    const env = resolveProviderEnv(
      { kind: 'api-key', apiKey: 'dk-1', apiKeyEnv: 'SOME_VAR' },
      { SOME_VAR: 'env-key' },
    );
    expect(env.ANTHROPIC_API_KEY).toBe('dk-1');
  });
});
