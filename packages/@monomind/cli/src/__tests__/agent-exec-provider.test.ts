/**
 * Unit tests for agent-exec-provider.ts (#929): vendor validation, named
 * provider resolution, model precedence, baseUrl-only inference, and
 * read-only configured-vendor listing.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgentExecOnce } from '../orgrt/agent-exec.js';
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

  it('rejects CLAUDE_CODE_OAUTH_TOKEN and sk-ant-oat* subscription tokens in resolveExecProvider', () => {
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

    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({ agents: { providers: [{ name: 'anthropic', [keyField]: oauthTok }] } }),
    );
    const byConfigured = resolveExecProvider(baseOpts({ provider: 'anthropic', cwd: tmpDir }));
    expect(byConfigured).toMatchObject({ error: { code: 'auth' } });
  });

  it('configuredVercelVendors ignores sk-ant-oat* subscription OAuth tokens', () => {
    const oauthTok = ['sk-ant-oat01', 'scan-sub-tok'].join('-');
    const antEnv = 'ANTHROPIC_API_KEY';
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({ agents: { providers: [{ name: 'my-ant', [keyField]: oauthTok }] } }),
    );

    const vendors = configuredVercelVendors({ [antEnv]: oauthTok }, tmpDir);
    expect(vendors).toEqual([]);
  });

  it('preserves pinned Claude model IDs when a custom --base-url is set on vercel', async () => {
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
      baseOpts({
        vendor: 'anthropic',
        baseUrl: 'http://127.0.0.1:9999/v1',
        model: 'claude-sonnet-4-5',
        cwd: tmpDir,
        runnerOverride: runner,
        emit: (ev) => events.push(ev),
      }),
    );
    expect(code).toBe(0);
    expect(seenModel).toBe('claude-sonnet-4-5');
    expect(events.find((e) => e.type === 'start')).toMatchObject({ model: 'claude-sonnet-4-5' });
  });

  it('advertises agent-exec-direct-api in AGENT_PROTOCOL_CAPABILITIES', () => {
    expect(AGENT_PROTOCOL_CAPABILITIES).toContain('agent-exec-direct-api');
    expect(versionJsonPayload('0.0.0').capabilities).toContain('agent-exec-direct-api');
  });
});
