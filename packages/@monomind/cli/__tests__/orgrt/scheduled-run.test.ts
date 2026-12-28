// packages/@monomind/cli/__tests__/orgrt/scheduled-run.test.ts
// Verifies runScheduledIteration waits on lazy-spawned workers and only stops
// the run it started (a manual run started afterwards survives).

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { runScheduledIteration } from '../../src/orgrt/scheduled-run.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

let root: string;
let activeDaemon: OrgDaemon | undefined;

function writeDef(dir: string) {
  mkdirSync(join(dir, '.monomind', 'orgs'), { recursive: true });
  const def = OrgDefSchema.parse({
    name: 'schedorg',
    goal: 'scheduled goal',
    roles: [
      { id: 'boss', type: 'boss' },
      { id: 'worker', type: 'worker', reports_to: 'boss' },
    ],
    run_config: { idle_minutes: 0 },
  });
  writeFileSync(join(dir, '.monomind', 'orgs', 'schedorg.json'), JSON.stringify(def));
}

beforeEach(() => {
  vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
  root = mkdtempSync(join(tmpdir(), 'orgrt-sched-run-'));
  writeDef(root);
});

afterEach(async () => {
  await activeDaemon?.stopAll().catch(() => {});
  activeDaemon = undefined;
  vi.unstubAllEnvs();
});

describe('runScheduledIteration run isolation and lazy workers', () => {
  it('does not adopt or stop a manual run started after the scheduled run ended', async () => {
    let releaseFirstBoss!: () => void;
    const firstBossHold = new Promise<void>((r) => {
      releaseFirstBoss = r;
    });
    let runs = 0;
    const daemon = new OrgDaemon(root, {
      forward: false,
      crossProcess: false,
      stopWaitMs: 30,
      queryFn: (async function* ({ prompt }: any) {
        const myRun = ++runs;
        if (myRun === 1) {
          // Outlives stopWaitMs briefly so the manual run is already live when
          // the scheduled run's agent.done settles.
          await firstBossHold;
          yield { type: 'result', session_id: 's1', subtype: 'success' };
          return;
        }
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const _m of prompt) {
            yield { type: 'result', session_id: 's2', subtype: 'success' };
          }
        }
      }) as any,
    });
    activeDaemon = daemon;

    const tick = runScheduledIteration(daemon, 'schedorg', 300);
    await vi.waitFor(() => expect(daemon.getOrg('schedorg')).toBeDefined(), { timeout: 5_000 });
    const scheduledOrg = daemon.getOrg('schedorg')!;

    // Scheduled run is stopped externally, then a manual run starts under the same name
    await daemon.stopOrg('schedorg');
    const manualOrg = await daemon.startOrg('schedorg', 'manual run task');
    expect(manualOrg.run).not.toBe(scheduledOrg.run);
    releaseFirstBoss();

    await tick;
    expect(daemon.getOrg('schedorg')).toBe(manualOrg);
    expect(daemon.getOrg('schedorg')?.runTask).toBe('manual run task');
    await daemon.stopOrg('schedorg');
  }, 10_000);

  it('waits on lazy-spawned workers instead of calling stopOrg as soon as the boss ends', async () => {
    let workerTurns = 0;
    let workerStarted!: () => void;
    const workerStartedP = new Promise<void>((r) => {
      workerStarted = r;
    });
    let daemon!: OrgDaemon;
    daemon = new OrgDaemon(root, {
      forward: false,
      crossProcess: false,
      stopWaitMs: 100,
      queryFn: (async function* ({ prompt, options }: any) {
        const isWorker = /agent "worker"/.test(options?.systemPrompt ?? '');
        if (!isWorker) {
          void daemon.deliver('schedorg', 'boss', 'worker', 'job1', 'turn one');
          await workerStartedP;
          yield { type: 'result', session_id: 'sb', subtype: 'success' };
          daemon.getOrg('schedorg')?.agents.get('boss')?.mailbox.close();
          return;
        }
        workerStarted();
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const _m of prompt) {
            workerTurns++;
            if (workerTurns === 1) {
              // Schedule a second message slightly after boss exits: if scheduled-run
              // called stopOrg as soon as boss ended, worker's mailbox is closed and
              // turn 2 never happens.
              await new Promise((r) => setTimeout(r, 80));
              await daemon.deliver('schedorg', 'worker', 'worker', 'job2', 'turn two');
            }
            yield { type: 'result', session_id: 'sw', subtype: 'success' };
            if (workerTurns >= 2) {
              daemon.getOrg('schedorg')?.agents.get('worker')?.mailbox.close();
            }
          }
        }
      }) as any,
    });
    activeDaemon = daemon;

    await runScheduledIteration(daemon, 'schedorg', 5_000);
    expect(workerTurns).toBe(2);
  }, 10_000);
});
