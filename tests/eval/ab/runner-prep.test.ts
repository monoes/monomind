// Failing-first unit tests for #723/#900 runner fixes, auth under temp HOME,
// cache tokens, second-brain telemetry, paired analysis, and injection use rate.
// Completely offline; spends $0 and touches no real $HOME.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without type declarations
import {
  createCheckerEnv,
  createIsolatedHome,
  effectiveMaxTurns,
  effectiveRunCapUsd,
  resolveAuth,
} from './env.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { execArgs, parseExecOutput, summarizeRuns } from './lib.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { readInjectionUse, readSecondBrainTelemetry } from './memory.mjs';
// @ts-expect-error plain .mjs helper without type declarations
import { exactBinomialTwoSided, pairedAnalysis } from './stats.mjs';

const API_KEY_VAR = ['ANTHROPIC', 'API', 'KEY'].join('_');
const AUTH_TOKEN_VAR = ['ANTHROPIC', 'AUTH', 'TOKEN'].join('_');
const OAUTH_TOKEN_VAR = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_');

const AB = dirname(fileURLToPath(import.meta.url));
const arms = JSON.parse(readFileSync(join(AB, 'arms.json'), 'utf8')).arms as Record<
  string,
  { settings: string; setup: string[][]; env?: Record<string, string> }
>;

const tempDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('runner flaws (#723/#900)', () => {
  it('off arm uses project settings so Claude Code keeps its system prompt', () => {
    expect(arms.off.settings).toBe('project');
    expect(arms.off.setup).toEqual([]);
    expect(arms.off.env).toMatchObject({
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
  });

  it('isolated home sets temp HOME/XDG, disables mesh autojoin, strips ambient leaks, and marks onboarding', () => {
    const base = mkTmp('mm-ab-iso-');
    const iso = createIsolatedHome(base, {
      PATH: '/usr/bin:/bin',
      HOME: '/real/home',
      MONOMIND_HOME: '/real/.monomind',
      CLAUDE_CONFIG_DIR: '/real/.claude',
      CODEX_HOME: '/real/.codex',
      PNPM_HOME: '/real/.pnpm',
      MISE_DATA_DIR: '/real/.mise',
      ANTHROPIC_BASE_URL: 'https://proxy.invalid',
      [AUTH_TOKEN_VAR]: 'leaked-placeholder',
      CLAUDECODE: '1',
    });
    expect(iso.env.HOME).toBe(join(base, 'home'));
    expect(iso.env.XDG_CONFIG_HOME).toBe(join(base, 'cfg'));
    expect(iso.env.XDG_CACHE_HOME).toBe(join(base, 'cache'));
    expect(iso.env.XDG_DATA_HOME).toBe(join(base, 'data'));
    expect(iso.env.XDG_STATE_HOME).toBe(join(base, 'state'));
    expect(iso.env.XDG_RUNTIME_DIR).toBe(join(base, 'run'));
    expect(iso.env.MONOMIND_MESH_AUTOJOIN).toBe('0');
    expect(iso.env.MONOMIND_EXEC_HARD_BUDGET).toBe('1');
    expect(iso.env.MONOMIND_NO_UPDATE_CHECK).toBe('1');
    expect(iso.env.MONOMIND_NO_AUTO_INSTALL).toBe('1');
    for (const leaked of [
      'MONOMIND_HOME',
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'PNPM_HOME',
      'MISE_DATA_DIR',
      'ANTHROPIC_BASE_URL',
      AUTH_TOKEN_VAR,
      'CLAUDECODE',
    ]) {
      expect(iso.env[leaked], leaked).toBeUndefined();
    }
    const onboarding = JSON.parse(readFileSync(join(base, 'home', '.claude.json'), 'utf8'));
    expect(onboarding.hasCompletedOnboarding).toBe(true);
  });

  it('createCheckerEnv builds a minimal allowlisted env with throwaway HOME and zero credentials', () => {
    const base = mkTmp('mm-ab-chk-');
    const chk = createCheckerEnv(base, {
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      HOME: '/real/home',
      [API_KEY_VAR]: 'secret-api',
      [OAUTH_TOKEN_VAR]: 'secret-oauth',
      GH_TOKEN: 'secret-gh',
      AWS_SECRET_ACCESS_KEY: 'secret-aws',
      CLAUDE_CONFIG_DIR: '/real/.claude',
    });
    expect(chk.env.PATH).toBe('/usr/bin:/bin');
    expect(chk.env.LANG).toBe('en_US.UTF-8');
    expect(chk.env.HOME).toBe(join(base, 'home'));
    expect(chk.env.XDG_CONFIG_HOME).toBe(join(base, 'cfg'));
    expect(chk.env.TMPDIR).toBe(join(base, 'tmp'));
    for (const secret of [
      API_KEY_VAR,
      OAUTH_TOKEN_VAR,
      'GH_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'CLAUDE_CONFIG_DIR',
    ]) {
      expect(chk.env[secret], secret).toBeUndefined();
    }
  });

  it('gives Haiku a higher turn cap and safe default USD cap while respecting explicit overrides', () => {
    expect(effectiveMaxTurns(30, { model: 'claude-haiku-5-5' })).toBeGreaterThanOrEqual(60);
    expect(effectiveMaxTurns(40, { model: 'claude-haiku-5-5' })).toBeGreaterThanOrEqual(60);
    expect(effectiveMaxTurns(30, { model: 'claude-sonnet-5-6' })).toBe(30);
    expect(effectiveMaxTurns(30, { model: 'claude-haiku-5-5', maxTurnsOverride: 80 })).toBe(80);

    // Haiku estimate at $0.10/$0.50 is ~$0.006; 3x would be $0.018 which cuts Haiku off.
    expect(effectiveRunCapUsd(0.006, { model: 'claude-haiku-5-5' })).toBeGreaterThanOrEqual(0.15);
    expect(effectiveRunCapUsd(0.2, { model: 'claude-sonnet-5-6' })).toBeCloseTo(0.6);
    expect(effectiveRunCapUsd(0.006, { model: 'claude-haiku-5-5', runCapOverride: 0.25 })).toBe(
      0.25,
    );
  });
});

describe('auth from env var under temp HOME', () => {
  it('supports ANTHROPIC_API_KEY and CLAUDE_CODE_OAUTH_TOKEN without leaking secrets to argv', () => {
    const api = resolveAuth({ [API_KEY_VAR]: 'dummy-api-val' }, { runtime: 'claude' });
    expect(api.mode).toBe('api-key');
    expect(api.env).toEqual({ [API_KEY_VAR]: 'dummy-api-val' });

    const oauth = resolveAuth({ [OAUTH_TOKEN_VAR]: 'dummy-oauth-val' }, { runtime: 'claude' });
    expect(oauth.mode).toBe('oauth-token');
    expect(oauth.env).toEqual({ [OAUTH_TOKEN_VAR]: 'dummy-oauth-val' });

    const both = resolveAuth(
      { [API_KEY_VAR]: 'dummy-api-val', [OAUTH_TOKEN_VAR]: 'dummy-oauth-val' },
      { runtime: 'claude' },
    );
    expect(both.mode).toBe('api-key');
    expect(both.env).toEqual({ [API_KEY_VAR]: 'dummy-api-val' });

    const cfgDir = resolveAuth(
      {},
      { runtime: 'claude', claudeConfigDir: '/nonexistent/claude-cfg' },
    );
    expect(cfgDir.mode).toBe('config-dir');

    // Neither API key nor OAuth token ever goes on CLI argv.
    const argv = execArgs({
      cli: '/cli.js',
      runtime: 'claude',
      model: 'claude-sonnet-5-6',
      prompt: 'hi',
      ws: '/ws',
      arm: arms.off,
      budgetUsd: 1,
    });
    expect(argv.join(' ')).not.toContain(API_KEY_VAR);
    expect(argv.join(' ')).not.toContain(OAUTH_TOKEN_VAR);
  });

  it('rejects missing auth for claude when required (--execute)', () => {
    expect(() => resolveAuth({}, { runtime: 'claude', requireAuth: true })).toThrow(
      /ANTHROPIC_API_KEY.*CLAUDE_CODE_OAUTH_TOKEN/,
    );
    expect(resolveAuth({}, { runtime: 'claude', requireAuth: false }).mode).toBe('none');
  });
});

describe('cache tokens (#900 item 4)', () => {
  it('extracts cache_read_tokens and cache_creation_tokens from result and usage events', () => {
    const out = parseExecOutput(
      [
        '{"v":1,"type":"usage","input_tokens":4,"output_tokens":100,"cache_read_tokens":20000,"cache_creation_tokens":5000,"cost_usd":0.03}',
        '{"v":1,"type":"result","subtype":"success","input_tokens":6,"output_tokens":200,"cache_read_tokens":29000,"cache_creation_tokens":6000,"cost_usd":0.05}',
      ].join('\n'),
    );
    expect(out.tokens).toEqual({
      input: 6,
      output: 200,
      cacheRead: 29000,
      cacheCreation: 6000,
      totalInput: 35006,
      total: 35206,
    });

    // Cut off by budget before result: falls back to summed usage events.
    const cutoff = parseExecOutput(
      [
        '{"v":1,"type":"usage","input_tokens":3,"output_tokens":50,"cache_read_tokens":10000,"cache_creation_tokens":2000,"cost_usd":0.01}',
        '{"v":1,"type":"usage","input_tokens":3,"output_tokens":60,"cache_read_tokens":19000,"cache_creation_tokens":1000,"cost_usd":0.02}',
        '{"v":1,"type":"error","code":"budget","message":"over"}',
      ].join('\n'),
    );
    expect(cutoff.tokens).toEqual({
      input: 6,
      output: 110,
      cacheRead: 29000,
      cacheCreation: 3000,
      totalInput: 32006,
      total: 32116,
    });
  });

  it('includes cache tokens in summarizeRuns totals and breakdown', () => {
    const s = summarizeRuns([
      {
        arm: 'full',
        status: 'done',
        success: true,
        tokens: { input: 6, output: 200, cacheRead: 29000, cacheCreation: 6000 },
        costUsd: 0.05,
        wallMs: 1000,
      },
    ]);
    expect(s.full.tokensMean).toBe(35206);
    expect(s.full.tokensBreakdown).toEqual({
      uncachedInputMean: 6,
      cacheReadMean: 29000,
      cacheCreationMean: 6000,
      outputMean: 200,
      totalMean: 35206,
      totalMedian: 35206,
    });
  });
});

describe('second-brain telemetry (#900 item 1)', () => {
  it('reads second-brain.jsonl before .monomind cleanup and summarizes arm, tokens, injected', () => {
    const ws = mkTmp('mm-ab-sb-');
    mkdirSync(join(ws, '.monomind', 'metrics'), { recursive: true });
    writeFileSync(
      join(ws, '.monomind', 'metrics', 'second-brain.jsonl'),
      [
        JSON.stringify({
          ts: 1,
          arm: 'on',
          injected: true,
          tokens: 180,
          hits: 1,
          method: 'semantic',
          corpus: 'second-brain',
          gate: 'fused',
        }),
        JSON.stringify({
          ts: 2,
          arm: 'off',
          injected: false,
          tokens: 0,
          heldTokens: 180,
          hits: 1,
          method: 'semantic',
          corpus: 'second-brain',
        }),
        'not json',
      ].join('\n') + '\n',
    );
    const sb = readSecondBrainTelemetry(ws);
    expect(sb).toMatchObject({
      prompts: 2,
      injectedCount: 1,
      heldCount: 1,
      tokens: 180,
      heldTokens: 180,
      arms: { on: 1, off: 1 },
    });
    expect(sb.events).toHaveLength(2);
    expect(readSecondBrainTelemetry(mkTmp('mm-ab-sb-empty-'))).toBeNull();
  });
});

describe('paired analysis and injection use rate (#900 item 5)', () => {
  it('computes exact two-sided McNemar p-value and paired cost/token deltas', () => {
    expect(exactBinomialTwoSided(6, 0)).toBeCloseTo(2 / 64, 6);
    expect(exactBinomialTwoSided(0, 0)).toBe(1);
    expect(exactBinomialTwoSided(3, 3)).toBe(1);

    const mk = (
      task: string,
      arm: string,
      success: boolean,
      costUsd: number,
      totalTok: number,
    ) => ({
      task,
      arm,
      rep: 1,
      status: 'done',
      success,
      costUsd,
      tokens: { input: 10, output: 100, cacheRead: totalTok - 110, cacheCreation: 0 },
      wallMs: 1000,
    });
    const runs = [
      mk('t1', 'plain', false, 0.1, 10000),
      mk('t1', 'full', true, 0.15, 15000),
      mk('t2', 'plain', false, 0.1, 10000),
      mk('t2', 'full', true, 0.15, 15000),
      mk('t3', 'plain', false, 0.1, 10000),
      mk('t3', 'full', true, 0.15, 15000),
      mk('t4', 'plain', false, 0.1, 10000),
      mk('t4', 'full', true, 0.15, 15000),
      mk('t5', 'plain', false, 0.1, 10000),
      mk('t5', 'full', true, 0.15, 15000),
      mk('t6', 'plain', false, 0.1, 10000),
      mk('t6', 'full', true, 0.15, 15000),
      mk('t7', 'plain', true, 0.2, 20000),
      mk('t7', 'full', true, 0.2, 20000),
    ];
    const p = pairedAnalysis(runs);
    const pair = p.pairs['plain->full'];
    expect(pair.n).toBe(7);
    expect(pair.mcnemar).toMatchObject({
      bothPass: 1,
      treatOnly: 6,
      baseOnly: 0,
      bothFail: 0,
    });
    expect(pair.mcnemar.pValue).toBeCloseTo(2 / 64, 6);
    expect(pair.costUsd.meanDelta).toBeCloseTo((6 * 0.05) / 7, 5);
    expect(pair.tokens.medianRatio).toBeCloseTo(1.5, 5);
  });

  it('reads context/use.ts injection use rate from a run isolated CLAUDE_CONFIG_DIR before cleanup', async () => {
    const ws = mkTmp('mm-ab-use-ws-');
    const cfgDir = mkTmp('mm-ab-use-cfg-');
    const encoded = ws.replace(/[^A-Za-z0-9]/g, '-');
    const projDir = join(cfgDir, 'projects', encoded);
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, 'sess1.jsonl'),
      [
        JSON.stringify({ type: 'user', message: { content: 'fix the bug' } }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'hook_success',
            hookEvent: 'UserPromptSubmit',
            content:
              '[SECOND BRAIN] 1 relevant excerpt(s):\n  • [ops/policy.md · project file] — Always return error code E_QUOTA_EXCEEDED_429 when limit exceeded',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Per ops/policy.md I will return E_QUOTA_EXCEEDED_429.' },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    const prev = process.env.CLAUDE_CONFIG_DIR;
    const use = await readInjectionUse(ws, cfgDir);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(prev);
    expect(use).toMatchObject({
      sessions: 1,
      injected: 1,
      used: 1,
      useRate: 1,
    });
    expect(existsSync(projDir)).toBe(true);
  });
});
