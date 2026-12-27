// packages/@monomind/cli/__tests__/orgrt/boss-restart-window.test.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgDaemon, type RunningOrg } from '../../src/orgrt/daemon.js';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

let root: string;
let daemon: OrgDaemon | undefined;

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
  vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
  vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
  root = mkdtempSync(join(tmpdir(), 'orgrt-restart-win-'));
  const base = { budget_usd: 5, policy: { denyTools: ['Bash', 'WebFetch', 'WebSearch'] } };
  mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
  writeFileSync(
    join(root, '.monomind/orgs/alpha.json'),
    JSON.stringify({
      name: 'alpha',
      goal: 'test restarted boss startup window',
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

describe('restarted boss dying before startOrg resolves', () => {
  it('retries and recovers when the restarted boss hits a transient error before startOrg resolves', async () => {
    const holdSecondStart = gate();
    const secondBossFailed = gate();
    let startCount = 0;
    let run2Attempts = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          if (startCount === 1) {
            yield {
              type: 'result',
              session_id: 's-run1',
              subtype: 'success',
              is_error: true,
              text: 'Prompt is too long',
              input_tokens: 0,
              output_tokens: 0,
            };
            continue;
          }
          const attempt = ++run2Attempts;
          if (attempt === 1) {
            queueMicrotask(() => secondBossFailed.open());
            throw new Error('transient startup error while startOrg is still pending');
          }
          yield { type: 'assistant', session_id: 's-run2-ok', text: 'restarted boss recovered' };
          yield {
            type: 'result',
            session_id: 's-run2-ok',
            subtype: 'success',
            input_tokens: 4,
            output_tokens: 4,
          };
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [15, 15],
      bossRestartBackoffMs: [20, 20],
    });
    const origStart = daemon.startOrg.bind(daemon);
    vi.spyOn(daemon, 'startOrg').mockImplementation(async (...args): Promise<RunningOrg> => {
      startCount++;
      const thisStart = startCount;
      const res = await origStart(...args);
      if (thisStart === 2) {
        await holdSecondStart.wait;
      }
      return res;
    });

    await daemon.startOrg('alpha');
    // Wait until the restarted boss has thrown while startOrg #2 is still unresolved
    await secondBossFailed.wait;
    await vi.waitFor(() => expect(run2Attempts).toBe(2), { timeout: 5_000 });
    holdSecondStart.open();

    await vi.waitFor(
      () => {
        const cur = daemon!.getOrg('alpha');
        expect(cur?.agents.get('boss')?.status).toBe('running');
        expect(cur?.agents.get('boss')?.sessionId).toBe('s-run2-ok');
      },
      { timeout: 5_000 },
    );
  });

  it('continues restarting and stops with boss-restart-exhausted when the restarted boss keeps dying before startOrg resolves', async () => {
    const holdSecondStart = gate();
    const secondBossDied = gate();
    let startCount = 0;

    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _raw of args.prompt) {
          if (startCount === 2) queueMicrotask(() => secondBossDied.open());
          throw new Error(`persistent coordinator crash on start ${startCount}`);
        }
      },
    };

    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      crossProcess: false,
      stopWaitMs: 50,
      crashBackoffsMs: [],
      bossRestartBackoffMs: [20, 20],
    });
    const origStart = daemon.startOrg.bind(daemon);
    vi.spyOn(daemon, 'startOrg').mockImplementation(async (...args): Promise<RunningOrg> => {
      startCount++;
      const thisStart = startCount;
      const res = await origStart(...args);
      if (thisStart === 2) {
        await holdSecondStart.wait;
      }
      return res;
    });

    await daemon.startOrg('alpha');
    await secondBossDied.wait;
    // Let the catch handler run while startOrg #2 is still pending
    await new Promise((r) => setTimeout(r, 30));
    holdSecondStart.open();

    await vi.waitFor(
      () =>
        expect(
          daemon!.getOrg('alpha') === undefined &&
            !daemon!.stopping.has('alpha') &&
            !daemon!.restarting.has('alpha'),
        ).toBe(true),
      { timeout: 5_000 },
    );
    expect(startCount).toBe(3);
    const rt = JSON.parse(readFileSync(join(root, '.monomind/orgs/alpha/runtime.json'), 'utf8'));
    expect(rt.closedBy).toBe('boss-restart-exhausted');
  });
});
