/**
 * Unit tests for agent-exec-provider.ts (#929): vendor validation, named
 * provider resolution, model precedence, baseUrl-only inference, and
 * read-only configured-vendor listing.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { latestModel } from '../latest-models.js';
import { runAgentExecOnce } from '../orgrt/agent-exec.js';
import { execErrorCode } from '../orgrt/agent-exec-errors.js';
import type { AgentExecOptions } from '../orgrt/agent-exec-options.js';
import { configuredVercelVendors, resolveExecProvider } from '../orgrt/agent-exec-provider.js';
import type { AgentRunner } from '../orgrt/agent-runner.js';
import { AGENT_PROTOCOL_CAPABILITIES, versionJsonPayload } from '../protocol-capabilities.js';

const baseOpts = (over: Partial<AgentExecOptions> = {}): AgentExecOptions => ({
  runtime: 'vercel',
  prompt: 'hi',
  maxTurns: 5,
  toolTimeoutMs: 10_000,
  emit: () => {},
  ...over,
});

describe('resolveExecProvider (#929)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'mm-929-prov-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects an unknown vendor with unsupported error', () => {
    const res = resolveExecProvider(baseOpts({ vendor: 'not-a-vendor', cwd: tmpDir }));
    expect('error' in res).toBe(true);
    if ('error' in res) {
      expect(res.error.code).toBe('unsupported');
      expect(res.error.message).toContain('not-a-vendor');
    }
  });

  it('rejects a missing named provider with auth error', () => {
    const res = resolveExecProvider(baseOpts({ provider: 'ghost', cwd: tmpDir }));
    expect('error' in res).toBe(true);
    if ('error' in res) {
      expect(res.error.code).toBe('auth');
      expect(res.error.message).toContain('ghost');
    }
  });

  it('infers openai-compatible when only baseUrl is passed', () => {
    const res = resolveExecProvider(
      baseOpts({ baseUrl: 'http://127.0.0.1:8080/v1', model: 'm1', cwd: tmpDir }),
    );
    expect('error' in res).toBe(false);
    if (!('error' in res)) {
      expect(res.vendor).toBe('openai-compatible');
      expect(res.providerConfig?.baseUrl).toBe('http://127.0.0.1:8080/v1');
      expect(res.model).toBe('m1');
    }
  });

  it('lets explicit --model override a named provider default model', () => {
    const keyVal = 'tok-override-test';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [{ name: 'anthropic', apiKey: keyVal, model: 'default-claude' }],
        },
      }),
    );

    const res = resolveExecProvider(
      baseOpts({ provider: 'anthropic', model: 'explicit-claude', cwd: tmpDir }),
    );
    expect('error' in res).toBe(false);
    if (!('error' in res)) {
      expect(res.vendor).toBe('anthropic');
      expect(res.model).toBe('explicit-claude');
      expect(res.providerConfig?.apiKey).toBe(keyVal);
    }
  });

  it('falls back to configured provider key when --vendor is passed without env key', () => {
    const keyVal = 'tok-fallback-test';
    const keyVar = 'ANTHROPIC_API_KEY';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [{ name: 'anthropic', apiKey: keyVal }],
        },
      }),
    );

    const res = resolveExecProvider(
      baseOpts({ vendor: 'anthropic', env: { [keyVar]: '' }, cwd: tmpDir }),
    );
    expect('error' in res).toBe(false);
    if (!('error' in res)) {
      expect(res.vendor).toBe('anthropic');
      expect(res.providerConfig?.apiKey).toBe(keyVal);
    }
  });

  it('still validates explicit --sandbox on a plain tool-less vercel turn', async () => {
    const events: Record<string, unknown>[] = [];
    const code = await runAgentExecOnce(
      baseOpts({
        sandbox: 'read-only',
        cwd: tmpDir,
        emit: (ev) => events.push(ev),
      }),
    );
    expect(code).toBe(2);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      code: 'unsupported',
      fatal: true,
    });
  });

  it('configuredVercelVendors returns sorted unique names and never leaks keys', () => {
    const keyA = 'secret-a-val';
    const keyB = 'secret-b-val';
    const envVarA = 'OPENAI_API_KEY';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [
            { name: 'OpenAI', apiKey: keyA },
            { name: 'custom-gw', apiKey: keyB },
            { name: 'empty-gw', apiKey: '   ' },
          ],
        },
      }),
    );

    const vendors = configuredVercelVendors({ [envVarA]: keyA }, tmpDir);
    expect(vendors).toEqual(['custom-gw', 'openai']);
    expect(JSON.stringify(vendors)).not.toContain(keyA);
    expect(JSON.stringify(vendors)).not.toContain(keyB);
  });

  it('rejects CLAUDE_CODE_OAUTH_TOKEN and sk-ant-oat* only on Anthropic first-party endpoints when actually sent', () => {
    const oauthEnv = 'CLAUDE_CODE_OAUTH_TOKEN';
    const oauthTok = ['sk-ant-oat01', 'unit-sub-tok'].join('-');
    const antEnv = 'ANTHROPIC_API_KEY';

    const byEnvName = resolveExecProvider(
      baseOpts({ vendor: 'anthropic', apiKeyEnv: oauthEnv, env: { [oauthEnv]: 'x' }, cwd: tmpDir }),
    );
    expect(byEnvName).toMatchObject({ error: { code: 'auth' } });

    const byEnvVal = resolveExecProvider(
      baseOpts({ vendor: 'anthropic', env: { [antEnv]: oauthTok }, cwd: tmpDir }),
    );
    expect(byEnvVal).toMatchObject({ error: { code: 'auth' } });

    const byExplicitFirstParty = resolveExecProvider(
      baseOpts({
        vendor: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        env: { [antEnv]: oauthTok },
        cwd: tmpDir,
      }),
    );
    expect(byExplicitFirstParty).toMatchObject({ error: { code: 'auth' } });

    // Custom base URL / gateway keeps working with sk-ant-oat* and CLAUDE_CODE_OAUTH_TOKEN.
    const byGatewayVal = resolveExecProvider(
      baseOpts({
        vendor: 'anthropic',
        baseUrl: 'http://127.0.0.1:9999/v1',
        env: { [antEnv]: oauthTok },
        cwd: tmpDir,
      }),
    );
    expect('error' in byGatewayVal).toBe(false);

    const byGatewayEnvName = resolveExecProvider(
      baseOpts({
        vendor: 'anthropic',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKeyEnv: oauthEnv,
        env: { [oauthEnv]: oauthTok },
        cwd: tmpDir,
      }),
    );
    expect('error' in byGatewayEnvName).toBe(false);

    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({ agents: { providers: [{ name: 'anthropic', [keyField]: oauthTok }] } }),
    );
    const byConfigured = resolveExecProvider(baseOpts({ provider: 'anthropic', cwd: tmpDir }));
    expect(byConfigured).toMatchObject({ error: { code: 'auth' } });
  });

  it('allows a configured API key even when ANTHROPIC_API_KEY holds an OAuth token (finding 1 & 2)', () => {
    const oauthTok = ['sk-ant-oat01', 'ambient-sub-tok'].join('-');
    const realKey = ['sk-ant-api03', 'real-configured-key'].join('-');
    const antEnv = 'ANTHROPIC_API_KEY';
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({ agents: { providers: [{ name: 'anthropic', [keyField]: realKey }] } }),
    );

    // Finding 1: --provider anthropic uses the configured key; ambient OAuth env is never sent.
    const viaProvider = resolveExecProvider(
      baseOpts({ provider: 'anthropic', env: { [antEnv]: oauthTok }, cwd: tmpDir }),
    );
    expect('error' in viaProvider).toBe(false);
    if (!('error' in viaProvider)) {
      expect(viaProvider.providerConfig?.apiKey).toBe(realKey);
    }

    // Even explicit --api-key-env CLAUDE_CODE_OAUTH_TOKEN does not block when configured key wins.
    const viaProviderAndEnvFlag = resolveExecProvider(
      baseOpts({
        provider: 'anthropic',
        apiKeyEnv: 'CLAUDE_CODE_OAUTH_TOKEN',
        env: { CLAUDE_CODE_OAUTH_TOKEN: oauthTok },
        cwd: tmpDir,
      }),
    );
    expect('error' in viaProviderAndEnvFlag).toBe(false);
    if (!('error' in viaProviderAndEnvFlag)) {
      expect(viaProviderAndEnvFlag.providerConfig?.apiKey).toBe(realKey);
    }

    // Finding 2: scan lists anthropic and --vendor anthropic falls back to the configured key.
    expect(configuredVercelVendors({ [antEnv]: oauthTok }, tmpDir)).toEqual(['anthropic']);
    const viaVendor = resolveExecProvider(
      baseOpts({ vendor: 'anthropic', env: { [antEnv]: oauthTok }, cwd: tmpDir }),
    );
    expect('error' in viaVendor).toBe(false);
    if (!('error' in viaVendor)) {
      expect(viaVendor.providerConfig?.apiKey).toBe(realKey);
    }
  });

  it('configuredVercelVendors ignores Anthropic first-party OAuth tokens but keeps custom gateways', () => {
    const oauthTok = ['sk-ant-oat01', 'scan-sub-tok'].join('-');
    const antEnv = 'ANTHROPIC_API_KEY';
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [
            { name: 'anthropic', [keyField]: oauthTok },
            { name: 'ant-first', baseUrl: 'https://api.anthropic.com/v1', [keyField]: oauthTok },
            { name: 'my-gw', baseUrl: 'https://gw.example.com/v1', [keyField]: oauthTok },
          ],
        },
      }),
    );

    const vendors = configuredVercelVendors({ [antEnv]: oauthTok }, tmpDir);
    expect(vendors).toEqual(['my-gw']);
    expect('error' in resolveExecProvider(baseOpts({ provider: 'my-gw', cwd: tmpDir }))).toBe(
      false,
    );
    expect(resolveExecProvider(baseOpts({ provider: 'anthropic', cwd: tmpDir }))).toMatchObject({
      error: { code: 'auth' },
    });
    expect(resolveExecProvider(baseOpts({ provider: 'ant-first', cwd: tmpDir }))).toMatchObject({
      error: { code: 'auth' },
    });
  });

  it('judges Anthropic endpoint using ANTHROPIC_BASE_URL in exec and scan when no --base-url is set', () => {
    const oauthTok = ['sk-ant-oat01', 'gateway-env-tok'].join('-');
    const antEnv = 'ANTHROPIC_API_KEY';
    const gwUrl = 'http://127.0.0.1:9999/v1';

    // Gateway via ANTHROPIC_BASE_URL in opts.env -> allowed in exec and listed in scan.
    const viaEnvGw = resolveExecProvider(
      baseOpts({
        vendor: 'anthropic',
        env: { [antEnv]: oauthTok, ANTHROPIC_BASE_URL: gwUrl },
        cwd: tmpDir,
      }),
    );
    expect('error' in viaEnvGw).toBe(false);
    expect(
      configuredVercelVendors({ [antEnv]: oauthTok, ANTHROPIC_BASE_URL: gwUrl }, tmpDir),
    ).toEqual(['anthropic']);

    // Gateway via process.env.ANTHROPIC_BASE_URL -> also allowed when opts.env does not override it.
    const prevBase = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = gwUrl;
    try {
      const viaProcGw = resolveExecProvider(
        baseOpts({ vendor: 'anthropic', env: { [antEnv]: oauthTok }, cwd: tmpDir }),
      );
      expect('error' in viaProcGw).toBe(false);

      // Explicit first-party --base-url overrides ANTHROPIC_BASE_URL -> still refused.
      const overrideFirstParty = resolveExecProvider(
        baseOpts({
          vendor: 'anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
          env: { [antEnv]: oauthTok },
          cwd: tmpDir,
        }),
      );
      expect(overrideFirstParty).toMatchObject({ error: { code: 'auth' } });
    } finally {
      if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = prevBase;
    }

    // ANTHROPIC_BASE_URL pointing at api.anthropic.com -> still first-party -> refused and dropped from scan.
    const envFirstParty = resolveExecProvider(
      baseOpts({
        vendor: 'anthropic',
        env: { [antEnv]: oauthTok, ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1' },
        cwd: tmpDir,
      }),
    );
    expect(envFirstParty).toMatchObject({ error: { code: 'auth' } });
    expect(
      configuredVercelVendors(
        { [antEnv]: oauthTok, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
        tmpDir,
      ),
    ).toEqual([]);

    // Configured provider with no baseUrl uses ANTHROPIC_BASE_URL; explicit first-party baseUrl overrides it.
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [
            { name: 'anthropic', [keyField]: oauthTok },
            { name: 'ant-first', baseUrl: 'https://api.anthropic.com/v1', [keyField]: oauthTok },
          ],
        },
      }),
    );
    expect(configuredVercelVendors({ ANTHROPIC_BASE_URL: gwUrl }, tmpDir)).toEqual(['anthropic']);
  });

  it('preserves pinned models on custom/third-party endpoints and upgrades retired pins on first-party URLs (finding 3)', async () => {
    const runWith = async (over: Partial<AgentExecOptions>) => {
      let seenModel: string | undefined;
      const runner: AgentRunner = {
        async *run(args) {
          seenModel = args.model;
          yield { type: 'assistant', text: 'ok' };
          yield { type: 'result', subtype: 'success', input_tokens: 1, output_tokens: 1 };
        },
      };
      const events: Record<string, unknown>[] = [];
      const code = await runAgentExecOnce(
        baseOpts({ cwd: tmpDir, runnerOverride: runner, emit: (ev) => events.push(ev), ...over }),
      );
      return { code, seenModel, start: events.find((e) => e.type === 'start') };
    };

    const latestHaiku = latestModel('claude', 'haiku');
    const retiredHaiku = 'claude-3-5-haiku-20241022';

    // Custom --base-url preserves pinned model IDs.
    const custom = await runWith({
      vendor: 'anthropic',
      baseUrl: 'http://127.0.0.1:9999/v1',
      model: 'claude-sonnet-4-5',
    });
    expect(custom.code).toBe(0);
    expect(custom.seenModel).toBe('claude-sonnet-4-5');
    expect(custom.start).toMatchObject({ model: 'claude-sonnet-4-5' });

    // Third-party vendor preserves pinned model IDs.
    const thirdParty = await runWith({ vendor: 'openrouter', model: retiredHaiku });
    expect(thirdParty.code).toBe(0);
    expect(thirdParty.seenModel).toBe(retiredHaiku);

    // Explicit first-party Anthropic URL upgrades retired pins as on origin/main.
    const antEnv = 'ANTHROPIC_API_KEY';
    const explicitFirstParty = await runWith({
      vendor: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: retiredHaiku,
      env: { [antEnv]: 'tok-first-party-ok', ANTHROPIC_BASE_URL: '' },
    });
    expect(explicitFirstParty.code).toBe(0);
    expect(explicitFirstParty.seenModel).toBe(latestHaiku);
    expect(explicitFirstParty.start).toMatchObject({
      model: latestHaiku,
      requested_model: retiredHaiku,
    });

    // Configured provider pointing at Anthropic's own URL also upgrades retired pins.
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [
            { name: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', [keyField]: 'ok' },
          ],
        },
      }),
    );
    const configuredFirstParty = await runWith({
      provider: 'anthropic',
      model: retiredHaiku,
      env: { ANTHROPIC_BASE_URL: '' },
    });
    expect(configuredFirstParty.code).toBe(0);
    expect(configuredFirstParty.seenModel).toBe(latestHaiku);
  });

  it('classifies VercelAgentRunner subscription OAuth refusal errors as auth (finding 4)', async () => {
    const msg =
      'VercelAgentRunner: Claude subscription OAuth tokens cannot be used for direct Anthropic API calls; use an API key (e.g. ANTHROPIC_API_KEY) or --runtime claude.';
    expect(execErrorCode(new Error(msg), msg)).toEqual({ code: 'auth' });

    const events: Record<string, unknown>[] = [];
    const code = await runAgentExecOnce(
      baseOpts({
        vendor: 'openai',
        cwd: tmpDir,
        emit: (ev) => events.push(ev),
        runnerOverride: {
          run() {
            return {
              async *[Symbol.asyncIterator]() {
                if (events.length < 0) yield { type: 'assistant', text: '' };
                throw new Error(msg);
              },
            };
          },
        },
      }),
    );
    expect(code).toBe(1);
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'auth', fatal: true });
  });

  it('advertises agent-exec-direct-api in AGENT_PROTOCOL_CAPABILITIES', () => {
    expect(AGENT_PROTOCOL_CAPABILITIES).toContain('agent-exec-direct-api');
    expect(versionJsonPayload('0.0.0').capabilities).toContain('agent-exec-direct-api');
  });
});
