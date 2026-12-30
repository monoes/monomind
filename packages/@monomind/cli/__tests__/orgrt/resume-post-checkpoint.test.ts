// ORG-9: scripted-runner resume test — kill daemon after a side-effecting tool
// call and before the next checkpoint, then resume and verify the resumed role
// is told which calls after the checkpoint already ran (read from bus.jsonl).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import type { RunningOrg } from '../../src/orgrt/daemon-types.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

/** Simulate an abrupt daemon crash (SIGKILL) without writing a stop checkpoint:
 *  stops timers/listeners/sessions in memory while leaving runtime.json untouched. */
async function simulateHardKill(daemon: OrgDaemon, name: string, running: RunningOrg): Promise<void> {
  const cleanup = (running as RunningOrg & { _crashCleanup?: () => void })._crashCleanup;
  if (cleanup) process.removeListener('exit', cleanup);
  daemon.leadWatches.get(name)?.();
  daemon.leadWatches.delete(name);
  daemon.checkpointTimers.get(name)?.();
  daemon.checkpointTimers.delete(name);
  const wd = daemon.watchdogs.get(name);
  if (wd) {
    clearInterval(wd);
    daemon.watchdogs.delete(name);
  }
  daemon.leases.get(name)?.stop();
  daemon.leases.delete(name);
  for (const held of running.pendingDispatch?.values() ?? []) clearTimeout(held.timer);
  running.pendingDispatch?.clear();
  for (const a of running.agents.values()) a.mailbox.close();
  for (const slot of running.roleSlots.values()) slot.abort?.abort();
  await Promise.race([
    Promise.allSettled([...running.agents.values()].map((a) => a.done)),
    new Promise<void>((r) => setTimeout(r, 200)),
  ]);
  await running.bus.seal();
  daemon.orgs.delete(name);
}

describe('ORG-9: post-checkpoint replay notice on resume', () => {
  let testRoot: string;
  const orgName = 'replay-notice-org';

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), 'orgrt-replay-notice-'));
    mkdirSync(join(testRoot, '.monomind', 'orgs'), { recursive: true });
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  function writeOrgDef(): void {
    const def = OrgDefSchema.parse({
      name: orgName,
      goal: 'Create artifact once',
      roles: [
        {
          id: 'boss',
          type: 'boss',
          policy: { autoApproveTools: ['Bash', 'Write'] },
        },
      ],
      run_config: { idle_minutes: 0 },
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));
  }

  it('tells the resumed role which calls already ran after the last checkpoint (read from bus.jsonl)', async () => {
    writeOrgDef();
    const sideEffectFile = join(testRoot, 'side-effect.txt');
    let sideEffectDone!: () => void;
    const ranSideEffect = new Promise<void>((r) => {
      sideEffectDone = r;
    });

    // Run 1: execute a side-effecting tool call after the start checkpoint, then hang until hard kill.
    const runner1 = {
      run: async function* (args: any) {
        for await (const _msg of args.prompt) {
          const decision = await args.canUseTool(
            'Bash',
            { command: `echo applied > ${sideEffectFile}` },
            { toolUseId: 'tu-side-effect-1' },
          );
          expect(decision.behavior).toBe('allow');
          writeFileSync(sideEffectFile, 'applied\n');
          yield {
            type: 'tool_result',
            tool: 'Bash',
            tool_use_id: 'tu-side-effect-1',
            text: 'applied',
            is_error: false,
          };
          yield { type: 'result', session_id: 'sess-before-kill', subtype: 'success' };
          sideEffectDone();
          await new Promise<void>((resolve) => {
            args.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      },
    };

    const daemon1 = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      runner: runner1 as any,
    });
    const running1 = await daemon1.startOrg(orgName);
    await ranSideEffect;
    await running1.bus.flush();
    expect(existsSync(sideEffectFile)).toBe(true);

    // Snapshot runtime.json before hard kill to confirm no newer checkpoint is written.
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rtBeforeKill = readFileSync(rtPath, 'utf8');
    await simulateHardKill(daemon1, orgName, running1);
    expect(readFileSync(rtPath, 'utf8')).toBe(rtBeforeKill);

    // Run 2: resume from the pre-call checkpoint and inspect what the resumed role receives.
    const resumedPrompts: string[] = [];
    const runner2 = {
      run: async function* (args: any) {
        for await (const msg of args.prompt) {
          resumedPrompts.push(String(msg?.message?.content ?? ''));
          yield { type: 'result', session_id: 'sess-after-resume', subtype: 'success' };
        }
      },
    };

    const daemon2 = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      runner: runner2 as any,
    });
    const resumed = await daemon2.resumeOrg(orgName);
    expect(resumed).not.toBeNull();

    await vi.waitFor(
      () => {
        const joined = resumedPrompts.join('\n');
        expect(joined).toContain('Bash');
        expect(joined).toContain('side-effect.txt');
        expect(joined).toMatch(/already ran|already recorded/i);
      },
      { timeout: 5000, interval: 20 },
    );

    await daemon2.stopOrg(orgName);
  });

  it('does not send a replay notice after a clean stopOrg when no calls ran after the stop checkpoint', async () => {
    writeOrgDef();
    let callFinished!: () => void;
    const ranCall = new Promise<void>((r) => {
      callFinished = r;
    });

    const runner1 = {
      run: async function* (args: any) {
        for await (const _msg of args.prompt) {
          await args.canUseTool('Bash', { command: 'echo clean-stop' }, { toolUseId: 'tu-clean-1' });
          yield {
            type: 'tool_result',
            tool: 'Bash',
            tool_use_id: 'tu-clean-1',
            text: 'clean-stop',
            is_error: false,
          };
          yield { type: 'result', session_id: 'sess-clean', subtype: 'success' };
          callFinished();
        }
      },
    };

    const daemon1 = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      runner: runner1 as any,
    });
    await daemon1.startOrg(orgName);
    await ranCall;
    await daemon1.stopOrg(orgName);

    const resumedPrompts: string[] = [];
    const runner2 = {
      run: async function* (args: any) {
        for await (const msg of args.prompt) {
          resumedPrompts.push(String(msg?.message?.content ?? ''));
          yield { type: 'result', session_id: 'sess-clean-2', subtype: 'success' };
        }
      },
    };

    const daemon2 = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      runner: runner2 as any,
    });
    await daemon2.resumeOrg(orgName);
    await vi.waitFor(() => expect(resumedPrompts.length).toBeGreaterThan(0), {
      timeout: 5000,
      interval: 20,
    });
    expect(resumedPrompts.join('\n')).not.toContain('resume-replay-notice');
    await daemon2.stopOrg(orgName);
  });
});
