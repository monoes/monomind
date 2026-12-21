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
});
