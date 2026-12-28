// packages/@monomind/cli/__tests__/orgrt/fatal-narrowing.test.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { turnError as codexTurnError } from '../../src/orgrt/codex-runner-stream.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { classifyStderr, isOrgFatalError } from '../../src/orgrt/kimicode-runner-parse.js';

describe('narrow fatal classification (runtime executable, own auth, refused sandbox)', () => {
  it('marks spawn ENOENT, known runner missing-executable errors, own login/key errors, and refused sandbox fatal', () => {
    const spawnErr = Object.assign(new Error('spawn codex ENOENT'), {
      code: 'ENOENT',
      syscall: 'spawn codex',
    });
    expect(isOrgFatalError(spawnErr)).toBe(true);

    const spawnBare = Object.assign(new Error('spawn ENOENT'), {
      code: 'ENOENT',
      syscall: 'spawn',
    });
    expect(isOrgFatalError(spawnBare)).toBe(true);

    const refusedSandbox = Object.assign(
      new Error("policy.sandbox.mode 'required' but the OS sandbox is unavailable — refusing to start role boss"),
      { fatal: true, noOrgRestart: true },
    );
    expect(isOrgFatalError(refusedSandbox)).toBe(true);

    for (const msg of [
      'CodexAgentRunner requires the Codex CLI (codex) on PATH. Install it: npm install -g @openai/codex',
      'DshAgentRunner requires DeepSeek Harness (dsh) on PATH. Install it: cargo install dsh',
      'AiderAgentRunner requires Aider (aider) on PATH. Install it: `uv tool install --python 3.12 aider-chat`',
      'VercelAgentRunner: vendor "openai" requires the "@ai-sdk/openai" package. Install it: npm install @ai-sdk/openai',
      'Error: Claude Code executable not found at /usr/local/bin/claude',
      'Not logged in · Please run /login',
      'You are not logged into Antigravity.',
      'HTTP 401: This API key has been revoked.',
    ]) {
      expect(isOrgFatalError(new Error(msg), msg), msg).toBe(true);
    }
    expect(classifyStderr('You are not logged into Antigravity.')).toEqual({
      fatal: true,
      label: 'authentication/permission error',
    });
  });

  it('never marks file ENOENT fatal', () => {
    const openEnoent = Object.assign(
      new Error("ENOENT: no such file or directory, open '/srv/x/schema.json'"),
      { code: 'ENOENT', syscall: 'open' },
    );
    const statEnoent = Object.assign(
      new Error("ENOENT: no such file or directory, stat '/srv/x/config.json'"),
      { code: 'ENOENT', syscall: 'stat' },
    );
    const bareFileEnoent = Object.assign(
      new Error("ENOENT: no such file or directory, open '/srv/x/schema.json'"),
      { code: 'ENOENT' },
    );
    expect(isOrgFatalError(openEnoent)).toBe(false);
    expect(isOrgFatalError(statEnoent)).toBe(false);
    expect(isOrgFatalError(bareFileEnoent)).toBe(false);
    expect(classifyStderr(openEnoent.message).fatal).toBe(false);
  });

  it.each([
    [
      'codex MCP server login text with stream disconnect',
      'codex exec failed: stream disconnected before completion\nstderr: The linear MCP server is not logged in. Run `codex mcp login linear`',
    ],
    [
      'standalone MCP server login text',
      'The linear MCP server is not logged in. Run `codex mcp login linear`',
    ],
    ['MCP server invalid key', 'MCP server "github" failed: Invalid API key'],
    ['plugin not logged in', 'Plugin "jira" is not logged in. Run `/plugin login jira`.'],
    ['plugin missing API key', 'The slack plugin failed: missing API key'],
    ['tool not logged in', 'Tool "gh" is not logged in.'],
    ['tool revoked key', 'Error in web_search tool: API key has been revoked'],
    [
      'stream disconnected + runtime login text',
      'stream disconnected before completion\nNot logged in · Please run /login',
    ],
    ['timeout + invalid API key', 'request timed out after 30s: Invalid API key'],
    ['429 + not logged in', 'HTTP 429 Too Many Requests: Not logged in'],
    ['overloaded + invalid API key', '529 Overloaded: Invalid API key'],
  ])('never marks %s fatal', (_case, text) => {
    expect(isOrgFatalError(new Error(text), text)).toBe(false);
    if (!/429/.test(text)) {
      expect(classifyStderr(text).fatal).toBe(false);
    }
  });
});

describe('OrgDaemon coordinator recovery on file ENOENT and MCP disconnect errors', () => {
  let root: string;
  let daemon: OrgDaemon | undefined;

  beforeEach(() => {
    vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
    vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
    vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
    vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
    root = mkdtempSync(join(tmpdir(), 'orgrt-fatal-narrow-'));
    const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/alpha.json'),
      JSON.stringify({
        name: 'alpha',
        goal: 'test fatal narrowing',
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

  it('restarts and recovers when the boss throws a file ENOENT error', async () => {
    let calls = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const call = ++calls;
        for await (const _raw of args.prompt) {
          if (call === 1) {
            throw Object.assign(
              new Error("ENOENT: no such file or directory, open '/srv/x/schema.json'"),
              { code: 'ENOENT', syscall: 'open' },
            );
          }
          yield { type: 'assistant', session_id: 's-ok', text: 'recovered from file ENOENT' };
          yield { type: 'result', session_id: 's-ok', subtype: 'success', input_tokens: 2, output_tokens: 2 };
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
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 5_000 });
    expect(daemon.getOrg('alpha')).toBe(running);
  });

  it('restarts and recovers when codex stream disconnects with an MCP server login message on stderr', async () => {
    let calls = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const call = ++calls;
        for await (const _raw of args.prompt) {
          if (call === 1) {
            throw codexTurnError(
              {
                exitCode: 1,
                error: 'stream disconnected before completion',
                stderrTail: 'The linear MCP server is not logged in. Run `codex mcp login linear`',
                timedOut: false,
              } as any,
              1,
              'codex',
            );
          }
          yield { type: 'assistant', session_id: 's-ok', text: 'recovered from stream disconnect' };
          yield { type: 'result', session_id: 's-ok', subtype: 'success', input_tokens: 2, output_tokens: 2 };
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
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 5_000 });
    expect(daemon.getOrg('alpha')).toBe(running);
  });
});
