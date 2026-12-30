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
import { formatPostCheckpointNotice } from '../../src/orgrt/resume-post-checkpoint.js';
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
  if (wd) clearInterval(wd);
  daemon.watchdogs.delete(name);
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

    const daemon2 = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false, forward: false, runner: runner2 as any });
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

    const daemon2 = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false, forward: false, runner: runner2 as any });
    await daemon2.resumeOrg(orgName);
    await vi.waitFor(() => expect(resumedPrompts.length).toBeGreaterThan(0), {
      timeout: 5000,
      interval: 20,
    });
    expect(resumedPrompts.join('\n')).not.toContain('resume-replay-notice');
    await daemon2.stopOrg(orgName);
  });

  it('caps the replay notice to the newest 50 calls instead of the oldest 50', () => {
    const calls = Array.from({ length: 55 }, (_, i) => ({
      tool: 'Bash',
      inputSummary: `cmd-${i + 1}`,
      ok: true,
    }));
    const notice = formatPostCheckpointNotice(calls);
    expect(notice).toContain('cmd-55');
    expect(notice).toContain('cmd-6');
    expect(notice).not.toContain('(cmd-1)');
    expect(notice).not.toContain('(cmd-5)');
    expect(notice).toMatch(/5 earlier call\(s\)/);
  });

  it('delivers the replay notice to the task session that redoes the task (session_scope: task)', async () => {
    const scopedOrg = 'replay-task-scope-org';
    const def = OrgDefSchema.parse({
      name: scopedOrg,
      goal: 'Run task once',
      roles: [
        { id: 'boss', type: 'boss' },
        {
          id: 'worker',
          reports_to: 'boss',
          session_scope: 'task',
          policy: { autoApproveTools: ['Bash'] },
        },
      ],
      run_config: { idle_minutes: 0 },
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${scopedOrg}.json`), JSON.stringify(def));

    let workerToolDone!: () => void;
    const waitWorkerTool = new Promise<void>((r) => {
      workerToolDone = r;
    });
    const runner1 = {
      run: async function* (args: any) {
        const isWorker = /agent "worker"/.test(args.systemPrompt ?? '');
        for await (const _msg of args.prompt) {
          if (isWorker) {
            await args.canUseTool('Bash', { command: 'echo task-side-effect' }, { toolUseId: 'tu-t1' });
            yield {
              type: 'tool_result',
              tool: 'Bash',
              tool_use_id: 'tu-t1',
              text: 'task-side-effect',
              is_error: false,
            };
            workerToolDone();
            await new Promise<void>((resolve) => {
              args.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
          } else {
            yield { type: 'result', session_id: 'boss-1', subtype: 'success' };
          }
        }
      },
    };
    const daemon1 = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      runner: runner1 as any,
    });
    const running1 = await daemon1.startOrg(scopedOrg);
    const created = JSON.parse(daemon1.dagCreateTask(scopedOrg, 'boss', 'do task-1', 'worker', []));
    // Persist a checkpoint BEFORE the worker finishes its tool call (task is running, worker has no sessionId yet).
    daemon1.persistState(scopedOrg, 'running', running1.run);
    await waitWorkerTool;
    await running1.bus.flush();
    await simulateHardKill(daemon1, scopedOrg, running1);

    // Resume: record every distinct runner.run() session for worker and the prompts it sees.
    const workerSessions: string[][] = [];
    const runner2 = {
      run: async function* (args: any) {
        const isWorker = /agent "worker"/.test(args.systemPrompt ?? '');
        const seen: string[] = [];
        if (isWorker) workerSessions.push(seen);
        for await (const msg of args.prompt) {
          seen.push(String(msg?.message?.content ?? ''));
          yield { type: 'result', session_id: `sess-${workerSessions.length}`, subtype: 'success' };
        }
      },
    };
    const daemon2 = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false, forward: false, runner: runner2 as any });
    await daemon2.resumeOrg(scopedOrg);

    await vi.waitFor(
      () => {
        const taskSession = workerSessions.find((s) =>
          s.some((m) => m.includes(`[task:${created.id}]`)),
        );
        expect(taskSession).toBeDefined();
        expect(taskSession!.join('\n')).toContain('resume-replay-notice');
        expect(taskSession!.join('\n')).toContain('task-side-effect');
      },
      { timeout: 5000, interval: 20 },
    );
    // Must not have wasted a separate _role session on an untagged notice alone.
    expect(workerSessions).toHaveLength(1);
    await daemon2.stopOrg(scopedOrg);
  });

  it('delivers the replay notice to the cold session that redoes work (review_input: artifact-only)', async () => {
    const coldOrg = 'replay-cold-scope-org';
    const def = OrgDefSchema.parse({
      name: coldOrg,
      goal: 'Cold review once',
      roles: [
        { id: 'boss', type: 'boss' },
        {
          id: 'reviewer',
          reports_to: 'boss',
          review_input: 'artifact-only',
          policy: { autoApproveTools: ['Bash'] },
        },
      ],
      run_config: { idle_minutes: 0 },
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${coldOrg}.json`), JSON.stringify(def));

    let reviewToolDone!: () => void;
    const waitReviewTool = new Promise<void>((r) => {
      reviewToolDone = r;
    });
    const runner1 = {
      run: async function* (args: any) {
        const isReviewer = /agent "reviewer"/.test(args.systemPrompt ?? '');
        for await (const _msg of args.prompt) {
          if (isReviewer) {
            await args.canUseTool('Bash', { command: 'echo cold-side-effect' }, { toolUseId: 'tu-c1' });
            yield {
              type: 'tool_result',
              tool: 'Bash',
              tool_use_id: 'tu-c1',
              text: 'cold-side-effect',
              is_error: false,
            };
            reviewToolDone();
            await new Promise<void>((resolve) => {
              args.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
          } else {
            yield { type: 'result', session_id: 'boss-1', subtype: 'success' };
          }
        }
      },
    };
    const daemon1 = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      runner: runner1 as any,
    });
    const running1 = await daemon1.startOrg(coldOrg);
    await daemon1.deliver(coldOrg, 'human', 'reviewer', 'review', 'COLD-WORK-1');
    // Persist checkpoint with reviewer spawned, before tool call completes.
    daemon1.persistState(coldOrg, 'running', running1.run);
    await waitReviewTool;
    await running1.bus.flush();
    await simulateHardKill(daemon1, coldOrg, running1);

    const reviewerSessions: string[][] = [];
    const runner2 = {
      run: async function* (args: any) {
        const isReviewer = /agent "reviewer"/.test(args.systemPrompt ?? '');
        const seen: string[] = [];
        if (isReviewer) reviewerSessions.push(seen);
        for await (const msg of args.prompt) {
          seen.push(String(msg?.message?.content ?? ''));
          yield { type: 'result', session_id: `cold-${reviewerSessions.length}`, subtype: 'success' };
        }
      },
    };
    const daemon2 = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false, forward: false, runner: runner2 as any });
    await daemon2.resumeOrg(coldOrg);
    await vi.waitFor(
      () => {
        const redoSession = reviewerSessions.find((s) =>
          s.some((m) => m.includes('COLD-WORK-1')),
        );
        expect(redoSession).toBeDefined();
        const joined = redoSession!.join('\n');
        expect(joined).toContain('resume-replay-notice');
        expect(joined).toContain('cold-side-effect');
      },
      { timeout: 5000, interval: 20 },
    );
    // Must not have spun up a separate cold session for an untagged notice alone.
    expect(reviewerSessions).toHaveLength(1);
    await daemon2.stopOrg(coldOrg);
  });

  it('applying a replay notice on resume with 500 queued messages does not drop any queued message', async () => {
    writeOrgDef();
    let sideEffectDone!: () => void;
    const ranSideEffect = new Promise<void>((r) => {
      sideEffectDone = r;
    });
    const runner1 = {
      run: async function* (args: any) {
        for await (const _msg of args.prompt) {
          await args.canUseTool('Bash', { command: 'echo full-queue-effect' }, { toolUseId: 'tu-fq' });
          yield {
            type: 'tool_result',
            tool: 'Bash',
            tool_use_id: 'tu-fq',
            text: 'ok',
            is_error: false,
          };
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
    await simulateHardKill(daemon1, orgName, running1);

    // Patch the checkpoint in runtime.json so boss has 500 queued messages (and recompute checksum).
    const { generateChecksum } = await import('../../src/orgrt/checkpoint.js');
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    rt.checkpoint.roleState.boss.mailboxQueue = Array.from({ length: 500 }, (_, i) => `queued-msg-${i + 1}`);
    const { checksum: _old, ...stateNoSum } = rt.checkpoint;
    rt.checkpoint.checksum = generateChecksum(stateNoSum);
    writeFileSync(rtPath, JSON.stringify(rt, null, 2));

    const resumedPrompts: string[] = [];
    const runner2 = {
      run: async function* (args: any) {
        for await (const msg of args.prompt) {
          resumedPrompts.push(String(msg?.message?.content ?? ''));
          yield { type: 'result', session_id: 'sess-fq', subtype: 'success' };
        }
      },
    };
    const daemon2 = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false, forward: false, runner: runner2 as any });
    const resumed = await daemon2.resumeOrg(orgName);
    expect(resumed).not.toBeNull();
    const overflows = resumed!
      .busEvents()
      .filter((e) => e.type === 'audit' && e.reason === 'mailbox-overflow');
    expect(overflows).toHaveLength(0);

    await vi.waitFor(
      () => {
        const joined = resumedPrompts.join('\n');
        expect(joined).toContain('queued-msg-1');
        expect(joined).toContain('queued-msg-500');
        expect(joined).toContain('resume-replay-notice');
        expect(joined).toContain('full-queue-effect');
      },
      { timeout: 5000, interval: 20 },
    );
    await daemon2.stopOrg(orgName);
  });
});
