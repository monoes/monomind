// packages/@monomind/cli/__tests__/orgrt/circuit-breaker-trip.test.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { collectOrgValidation } from '../../src/orgrt/validate-org.js';
import { deliveredMessages } from './support/delivered.js';

let root: string;
let daemon: OrgDaemon | undefined;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-cb-trip-'));
});

afterEach(async () => {
  await daemon?.stopAll().catch(() => {});
  daemon = undefined;
  vi.unstubAllEnvs();
});

function writeOrg(threshold: number): void {
  const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'test breaker',
      run_config: { idle_minutes: 0, circuit_breaker: { failure_threshold: threshold } },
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
}

describe('circuit breaker trip handling', () => {
  it('notifies the boss with role, failure count and subtype when a worker trips', async () => {
    writeOrg(2);
    const bossPrompts: string[] = [];
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const roleId = /You are agent "([^"]+)"/.exec(args.systemPrompt)?.[1] ?? 'unknown';
        for await (const raw of args.prompt) {
          const parts = deliveredMessages(raw.message.content);
          if (roleId === 'boss') {
            bossPrompts.push(...parts);
            yield { type: 'assistant', text: 'ok' };
            yield { type: 'result', subtype: 'success', input_tokens: 2, output_tokens: 2 };
          } else {
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              input_tokens: 2,
              output_tokens: 0,
            };
          }
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [10, 10, 10],
    });
    const running = await daemon.startOrg('alpha');
    await daemon.deliver('alpha', 'boss', 'worker', 't1', 'first try');
    await vi.waitFor(
      () => expect(running.busEvents().some((e) => e.reason === 'session-result-error')).toBe(true),
      { timeout: 5_000 },
    );
    await daemon.deliver('alpha', 'boss', 'worker', 't2', 'second try');

    await vi.waitFor(
      () => {
        expect(running.agents.get('worker')?.status).toBe('crashed');
        const notice = bossPrompts.find((p) => p.includes('Worker "worker" crashed'));
        expect(notice).toBeDefined();
        expect(notice).toContain('worker');
        expect(notice).toContain('2');
        expect(notice).toContain('error_during_execution');
      },
      { timeout: 5_000 },
    );
  });

  it('ends the run once as boss-circuit-breaker without restarting when the boss trips', async () => {
    writeOrg(2);
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            input_tokens: 2,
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
    const running = await daemon.startOrg('alpha');
    await vi.waitFor(
      () => expect(running.busEvents().some((e) => e.reason === 'session-result-error')).toBe(true),
      { timeout: 5_000 },
    );
    running.agents.get('boss')!.mailbox.push('second turn');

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
    expect(rt.closedBy).toBe('boss-circuit-breaker');
    expect(rt.error).toContain('boss');
    expect(rt.error).toContain('2');
    expect(rt.error).toContain('error_during_execution');
  });

  it('org validate warns that circuit_breaker.cooldown_ms has no effect', () => {
    const rawWithCooldown = {
      name: 'alpha',
      roles: [
        {
          id: 'boss',
          title: 'Boss',
          type: 'boss',
          reports_to: null,
          responsibilities: ['Write self-contained task briefs.'],
          budget_usd: 5,
          policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] },
        },
      ],
      run_config: { circuit_breaker: { failure_threshold: 3, cooldown_ms: 5000 } },
    };
    const withCooldown = collectOrgValidation(root, 'alpha', rawWithCooldown);
    expect(withCooldown.errors).toEqual([]);
    expect(
      withCooldown.warnings.some((w) => w.includes('cooldown_ms') && w.includes('has no effect')),
    ).toBe(true);

    const rawClean = {
      ...rawWithCooldown,
      run_config: { circuit_breaker: { failure_threshold: 3 } },
    };
    const clean = collectOrgValidation(root, 'alpha', rawClean);
    expect(clean.warnings.some((w) => w.includes('cooldown_ms'))).toBe(false);
  });
});
