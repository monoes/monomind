// packages/@monomind/cli/__tests__/orgrt/boss-fatal-classify.test.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { turnError as agyTurnError } from '../../src/orgrt/antigravity-runner-helpers.js';
import { turnError as codexTurnError } from '../../src/orgrt/codex-runner-stream.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { classifyStderr, isOrgFatalError } from '../../src/orgrt/kimicode-runner-parse.js';
import { turnError as kimiTurnError } from '../../src/orgrt/kimicode-runner-stream.js';

const FAKE_KEY = ['sk', 'bad', '0000'].join('-');

interface ProviderCase {
  runtime: 'claude' | 'codex' | 'antigravity' | 'kimi' | 'vercel';
  label: string;
  text: string;
  orgFatal: boolean;
  stderrFatal?: boolean;
}

const PROVIDER_CASES: ProviderCase[] = [
  // claude
  { runtime: 'claude', label: 'not logged in', text: 'Not logged in · Please run /login', orgFatal: true },
  { runtime: 'claude', label: 'invalid API key', text: 'Invalid API key · Please run /login', orgFatal: true },
  {
    runtime: 'claude',
    label: 'missing CLI binary',
    text: 'Error: Claude Code executable not found at /usr/local/bin/claude',
    orgFatal: true,
  },
  {
    runtime: 'claude',
    label: '429 rate_limit_error',
    text: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}',
    orgFatal: false,
  },
  { runtime: 'claude', label: 'usage window', text: "You've hit your limit · resets 5pm (America/Los_Angeles)", orgFatal: false },
  {
    runtime: 'claude',
    label: 'expired OAuth token',
    text: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
    orgFatal: false,
    stderrFatal: false,
  },
  {
    runtime: 'claude',
    label: '529 overloaded',
    text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    orgFatal: false,
    stderrFatal: false,
  },
  {
    runtime: 'claude',
    label: 'context limit with 401 substring in token count',
    text: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 214013 tokens > 200000 maximum"}}',
    orgFatal: false,
    stderrFatal: false,
  },
  // codex
  { runtime: 'codex', label: 'not logged in', text: "Not logged in. Please run 'codex login' to authenticate.", orgFatal: true },
  {
    runtime: 'codex',
    label: 'invalid API key',
    text: `Incorrect API key provided: ${FAKE_KEY}. You can find your API key at https://platform.openai.com/account/api-keys. (code: invalid_api_key, status: 401)`,
    orgFatal: true,
  },
  { runtime: 'codex', label: 'revoked API key', text: 'HTTP 401: This API key has been revoked.', orgFatal: true },
  {
    runtime: 'codex',
    label: 'CLI not installed',
    text: 'CodexAgentRunner requires the Codex CLI (codex) on PATH. Install it: npm install -g @openai/codex',
    orgFatal: true,
  },
  {
    runtime: 'codex',
    label: '429 retry limit exceeded',
    text: 'stream error: exceeded retry limit, last status: 429 Too Many Requests',
    orgFatal: false,
  },
  { runtime: 'codex', label: '3-hour usage window', text: "You've hit your usage limit. Try again in 3 hours.", orgFatal: false },
  { runtime: 'codex', label: 'expired token', text: '401 Unauthorized: token expired', orgFatal: false, stderrFatal: false },
  {
    runtime: 'codex',
    label: 'network timeout on port 4031',
    text: 'stream disconnected: connect ETIMEDOUT 10.0.0.1:4031',
    orgFatal: false,
    stderrFatal: false,
  },
  // antigravity
  { runtime: 'antigravity', label: 'not signed in', text: 'Error: not signed in — run `agy auth login` first', orgFatal: true },
  {
    runtime: 'antigravity',
    label: 'invalid API key',
    text: 'API key not valid. Please pass a valid API key. (API_KEY_INVALID)',
    orgFatal: true,
  },
  {
    runtime: 'antigravity',
    label: 'CLI not installed',
    text: 'AntigravityAgentRunner requires the Antigravity CLI (agy) on PATH.',
    orgFatal: true,
  },
  {
    runtime: 'antigravity',
    label: '429 per-minute quota',
    text: 'RESOURCE_EXHAUSTED: You exceeded your current quota. quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier (HTTP 429)',
    orgFatal: false,
  },
  {
    runtime: 'antigravity',
    label: '503 model overloaded',
    text: 'UNAVAILABLE: The model is overloaded. Please try again later. (503)',
    orgFatal: false,
    stderrFatal: false,
  },
  {
    runtime: 'antigravity',
    label: 'turn timeout',
    text: 'AntigravityAgentRunner: agy turn (tool round 1) exceeded the 30min turn timeout and was killed.',
    orgFatal: false,
    stderrFatal: false,
  },
  {
    runtime: 'antigravity',
    label: 'expired access token',
    text: 'UNAUTHENTICATED: Request had invalid authentication credentials. Access token expired. (HTTP 401)',
    orgFatal: false,
    stderrFatal: false,
  },
  // kimi
  { runtime: 'kimi', label: 'not logged in', text: "Not logged in. Run 'kimi login' or '/login' to authenticate.", orgFatal: true },
  {
    runtime: 'kimi',
    label: 'invalid authentication key',
    text: "Error code: 401 - {'error': {'message': 'Invalid Authentication', 'type': 'invalid_authentication_error'}}",
    orgFatal: true,
  },
  { runtime: 'kimi', label: 'CLI not installed', text: 'KimiCodeAgentRunner requires the Kimi Code CLI (kimi) on PATH.', orgFatal: true },
  {
    runtime: 'kimi',
    label: '429 engine overloaded',
    text: "Error code: 429 - {'error': {'message': 'Engine is currently overloaded, please try again later', 'type': 'engine_overloaded_error'}}",
    orgFatal: false,
  },
  {
    runtime: 'kimi',
    label: 'token limit with 214013 count',
    text: "Error code: 400 - {'error': {'message': 'Invalid request: Your request exceeded model token limit: 131072 (requested: 214013)', 'type': 'invalid_request_error'}}",
    orgFatal: false,
    stderrFatal: false,
  },
  {
    runtime: 'kimi',
    label: 'connect timeout on port 403',
    text: 'httpx.ConnectTimeout: timed out connecting to 10.0.0.1:403',
    orgFatal: false,
    stderrFatal: false,
  },
  // vercel
  {
    runtime: 'vercel',
    label: 'missing API key env',
    text: 'VercelAgentRunner: missing API key for vendor "openai": set OPENAI_API_KEY or run `monomind providers configure -p openai`.',
    orgFatal: true,
  },
  {
    runtime: 'vercel',
    label: 'missing SDK package',
    text: 'VercelAgentRunner requires the "@ai-sdk/openai" package and "ai". Install them: npm install ai @ai-sdk/openai',
    orgFatal: true,
  },
  { runtime: 'vercel', label: 'HTTP 401 invalid API key', text: `Incorrect API key provided: ${FAKE_KEY}. (HTTP 401)`, orgFatal: true },
  {
    runtime: 'vercel',
    label: 'HTTP 429 rate limit with 4010 token count',
    text: 'Rate limit reached for gpt-4o on tokens per min (TPM): Limit 30000, Requested 4010. Please try again in 4s. (HTTP 429)',
    orgFatal: false,
  },
  {
    runtime: 'vercel',
    label: 'HTTP 400 context limit with 140300 token count',
    text: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140300 tokens. (HTTP 400)",
    orgFatal: false,
    stderrFatal: false,
  },
  { runtime: 'vercel', label: 'ambiguous bare HTTP 403 Forbidden', text: 'Upstream gateway returned HTTP 403 Forbidden', orgFatal: false },
  {
    runtime: 'claude',
    label: 'ambiguous outage mentioning 401 invalid api key',
    text: 'simulated provider outage: 401 invalid api key',
    orgFatal: false,
    stderrFatal: false,
  },
];

describe('provider fatal vs passing error classification', () => {
  it.each(PROVIDER_CASES)(
    '$runtime — $label -> orgFatal=$orgFatal',
    ({ text, orgFatal, stderrFatal }) => {
      expect(isOrgFatalError(new Error(text), text)).toBe(orgFatal);
      if (stderrFatal !== undefined) {
        expect(classifyStderr(text).fatal).toBe(stderrFatal);
      }
    },
  );

  it.each([
    ['digits inside token count', 'prompt is too long: 214013 tokens > 200000'],
    ['digits inside port 4031', 'ETIMEDOUT 10.0.0.1:4031'],
    ['exact port 403 on IPv4', 'ECONNREFUSED 10.0.0.1:403'],
    ['exact port 401 on localhost', 'ECONNREFUSED localhost:401'],
    ['exact port 401 on IPv6', 'ECONNREFUSED [::1]:401'],
    ['401 octet inside IPv4-like address', 'EHOSTUNREACH 10.401.0.1:8080'],
    ['port keyword', 'listen EACCES: permission denied on port 403'],
    ['429 in URL host', 'connect ECONNREFUSED http://429.0.0.1:8080'],
  ])('never matches status codes inside %s', (_where, text) => {
    const cls = classifyStderr(text);
    expect(cls.fatal).toBe(false);
    expect(cls.label).toBeUndefined();
    expect(isOrgFatalError(new Error(text), text)).toBe(false);
  });
});

describe('OrgDaemon boss vs worker handling of classified errors', () => {
  let root: string;
  let daemon: OrgDaemon | undefined;

  beforeEach(() => {
    vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
    vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
    vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
    vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
    root = mkdtempSync(join(tmpdir(), 'orgrt-boss-fatal-'));
    const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/alpha.json'),
      JSON.stringify({
        name: 'alpha',
        goal: 'test fatal classification',
        run_config: { idle_minutes: 0 },
        roles: [
          {
            id: 'boss',
            title: 'Boss',
            type: 'boss',
            reports_to: null,
            responsibilities: ['Write self-contained task briefs.'],
            ...base,
          },
          { id: 'worker', title: 'Worker', type: 'specialist', reports_to: 'boss', ...base },
        ],
      }),
    );
  });

  afterEach(async () => {
    await daemon?.stopAll().catch(() => {});
    daemon = undefined;
    vi.unstubAllEnvs();
  });

  it('restarts and recovers when a codex boss fails once with 429 Too Many Requests', async () => {
    let bossCalls = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const call = ++bossCalls;
        for await (const _raw of args.prompt) {
          if (call === 1) {
            throw codexTurnError(
              {
                exitCode: 1,
                stderrTail: '',
                error: 'stream error: exceeded retry limit, last status: 429 Too Many Requests',
                timedOut: false,
              } as any,
              1,
              'codex',
            );
          }
          yield { type: 'assistant', session_id: 's-ok', text: 'recovered after 429' };
          yield { type: 'result', session_id: 's-ok', subtype: 'success', input_tokens: 4, output_tokens: 4 };
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
      bossRestartBackoffMs: [20, 20],
    });
    const startSpy = vi.spyOn(daemon, 'startOrg');
    const first = await daemon.startOrg('alpha');
    await vi.waitFor(
      () => {
        const cur = daemon!.getOrg('alpha');
        expect(cur && cur.run !== first.run).toBe(true);
        expect(bossCalls).toBe(2);
      },
      { timeout: 5_000 },
    );
    expect(startSpy).toHaveBeenCalledTimes(2);
  });

  it('gives an expired token normal session restarts first so the runtime can refresh it', async () => {
    let attempts = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const attempt = ++attempts;
        for await (const _raw of args.prompt) {
          if (attempt === 1) {
            throw agyTurnError(
              {
                exitCode: 1,
                stderrTail: '401 Unauthorized: token expired',
                timedOut: false,
                idleTimedOut: false,
              } as any,
              1,
              'agy',
            );
          }
          yield { type: 'assistant', session_id: 's-refreshed', text: 'token refreshed' };
          yield { type: 'result', session_id: 's-refreshed', subtype: 'success', input_tokens: 3, output_tokens: 3 };
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [15, 15, 15],
      bossRestartBackoffMs: [20, 20],
    });
    const startSpy = vi.spyOn(daemon, 'startOrg');
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 5_000 });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(daemon.getOrg('alpha')).toBe(running);
    expect(running.busEvents().some((e) => e.reason === 'agent-restart')).toBe(true);
  });

  it('stops once as boss-fatal when a vercel or claude boss returns an invalid-key error result', async () => {
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          yield {
            type: 'result',
            session_id: 'vercel-1',
            subtype: 'error_during_execution',
            is_error: true,
            text: `Incorrect API key provided: ${FAKE_KEY}. (HTTP 401)`,
            input_tokens: 0,
            output_tokens: 0,
          };
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
      bossRestartBackoffMs: [20, 20],
    });
    const startSpy = vi.spyOn(daemon, 'startOrg');
    await daemon.startOrg('alpha');
    await vi.waitFor(
      () =>
        expect(
          daemon!.getOrg('alpha') === undefined &&
            !daemon!.stopping.has('alpha') &&
            !daemon!.restarting.has('alpha'),
        ).toBe(true),
      { timeout: 5_000 },
    );
    expect(startSpy).toHaveBeenCalledTimes(1);
    const rt = JSON.parse(readFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), 'utf8'));
    expect(rt.closedBy).toBe('boss-fatal');
    expect(rt.error).toContain('Incorrect API key provided');
  });

  it('keeps worker fast-fail on usage-window quota while letting worker retry network errors on port 4031', async () => {
    let workerCalls = 0;
    let mode: 'network' | 'quota' = 'network';
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        for await (const _raw of args.prompt) {
          if (roleId === 'boss') {
            yield { type: 'assistant', session_id: 'sb', text: 'ok' };
            yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
            continue;
          }
          const c = ++workerCalls;
          if (mode === 'network' && c === 1) {
            throw kimiTurnError(
              { exitCode: 1, stderrTail: 'ETIMEDOUT 10.0.0.1:4031', timedOut: false } as any,
              1,
              'kimi',
            );
          }
          if (mode === 'quota') {
            throw codexTurnError(
              {
                exitCode: 1,
                stderrTail: '',
                error: "You've hit your usage limit. Try again in 3 hours.",
                timedOut: false,
              } as any,
              1,
              'codex',
            );
          }
          yield { type: 'assistant', session_id: 'sw', text: 'recovered from port 4031 timeout' };
          yield { type: 'result', session_id: 'sw', subtype: 'success', input_tokens: 1, output_tokens: 1 };
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [15, 15, 15],
    });
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'worker', 'step1', 'try network');
    await vi.waitFor(() => expect(workerCalls).toBe(2), { timeout: 5_000 });
    expect(running.agents.get('worker')?.status).toBe('running');

    mode = 'quota';
    const beforeQuota = workerCalls;
    await daemon.deliver('alpha', 'boss', 'worker', 'step2', 'hit usage window');
    await vi.waitFor(() => expect(running.agents.get('worker')?.status).toBe('crashed'), {
      timeout: 5_000,
    });
    expect(workerCalls - beforeQuota).toBe(1);
  });
});
