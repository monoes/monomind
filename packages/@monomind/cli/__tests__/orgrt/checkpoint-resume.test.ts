// Test: Semantic checkpoint/resume with full state restoration
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { generateChecksum } from '../../src/orgrt/checkpoint.js';
import { existsSync } from 'node:fs';

describe('Semantic Checkpointing (Pattern 3)', () => {
  // A fixed shared path here previously raced with lingering async daemon
  // writes from the prior test's beforeEach cleanup (ENOTEMPTY on rmSync) —
  // a unique dir per test removes the possibility of the race entirely.
  let testRoot: string;
  const orgName = 'test-checkpoint-org';

  beforeEach(() => {
    testRoot = mkdtempSync(join(tmpdir(), 'orgrt-checkpoint-'));
    mkdirSync(join(testRoot, '.monomind', 'orgs'), { recursive: true });
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  function createTestDef(goal = 'Test goal'): ReturnType<typeof OrgDefSchema.parse> {
    return OrgDefSchema.parse({
      name: orgName,
      goal,
      roles: [
        { id: 'boss', type: 'boss' },
        { id: 'worker', type: 'worker', reports_to: 'boss' },
      ],
      run_config: {
        budget_tokens: 100_000,
        idle_minutes: 0, // disable watchdog for tests
      },
    });
  }

  // Improvement 11: after a stop, runtime.json must not claim every role is
  // still running — the stop checkpoint is captured before sessions drain, so
  // a role that was live at that moment is recorded as 'stopped'.
  it('records no role as running in the runtime.json checkpoint after stopOrg', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(createTestDef()));
    const running = await daemon.startOrg(orgName);
    for (const a of running.agents.values()) a.status = 'running';
    await daemon.stopOrg(orgName);
    const rt = JSON.parse(readFileSync(join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json'), 'utf8'));
    expect(rt.status).toBe('stopped');
    const statuses = Object.values(rt.checkpoint.roleState).map((r: any) => r.status);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses).not.toContain('running');
    expect(statuses.every((st: string) => st === 'stopped' || st === 'ended' || st === 'crashed')).toBe(true);
    // a role recorded as 'stopped' comes back live on resume
    const { restoredRoleStatus } = await import('../../src/orgrt/checkpoint.js');
    expect(restoredRoleStatus({ status: 'stopped' })).toBe('running');
    expect(restoredRoleStatus({ status: 'crashed' })).toBe('crashed');
    expect(restoredRoleStatus(undefined)).toBe('running');
  });

  it('should persist mailbox queues in runtime.json', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Mailbox queue persistence test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const running = await daemon.startOrg(orgName);
    const bossMailbox = running.agents.get('boss')?.mailbox;
    expect(bossMailbox).toBeDefined();

    // Test serialize/deserialize mechanism directly
    const testMailbox = new (await import('../../src/orgrt/mailbox.js')).Mailbox();
    testMailbox.push('Message 1');
    testMailbox.push('Message 2');
    testMailbox.push('Message 3');

    const serialized = testMailbox.serialize();
    expect(serialized.queue).toHaveLength(3);
    expect(serialized.queue).toEqual(['Message 1', 'Message 2', 'Message 3']);

    // Test deserialization
    const newMailbox = new (await import('../../src/orgrt/mailbox.js')).Mailbox();
    newMailbox.deserialize(serialized);
    expect(newMailbox.serialize().queue).toHaveLength(3);
    expect(newMailbox.serialize().queue).toEqual(['Message 1', 'Message 2', 'Message 3']);

    // Now test the full checkpoint flow with the actual org
    await daemon.stopOrg(orgName);

    // Read runtime.json and verify checkpoint structure was captured
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    expect(existsSync(rtPath)).toBe(true);
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(rt.checkpoint).toBeDefined();
    expect(rt.checkpoint.roleState.boss).toBeDefined();
    // The checkpoint structure should exist even if queue is empty (agent consumed messages)
    expect(rt.checkpoint.roleState.boss.mailboxQueue).toBeDefined();
    expect(typeof rt.checkpoint.roleState.boss.mailboxQueue).toBe('object');
  });

  it('should restore mailbox queues on resume', async () => {
    const receivedPrompts: string[] = [];
    const daemon = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      queryFn: (async function* ({ prompt }: any) {
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const msg of prompt) {
            receivedPrompts.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
          }
        }
        yield { type: 'result', session_id: 'test-session', subtype: 'success' };
      }) as any,
    });
    const def = createTestDef('Mailbox queue restoration test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    // Start org and run it briefly
    const running = await daemon.startOrg(orgName);
    const bossMailbox = running.agents.get('boss')?.mailbox;
    expect(bossMailbox).toBeDefined();

    // Stop org to create checkpoint
    await daemon.stopOrg(orgName);

    // Manually inject messages into the checkpoint to test restoration
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    // Add test messages to the checkpoint
    rt.checkpoint.roleState.boss.mailboxQueue = ['Queued message 1', 'Queued message 2'];
    // Reseal: resumeOrg validates the checksum over all state, so any manual
    // edit must recompute it or the checkpoint is (correctly) rejected as tampered.
    const { checksum: _old, ...state } = rt.checkpoint;
    rt.checkpoint.checksum = generateChecksum(state);
    writeFileSync(rtPath, JSON.stringify(rt));

    // Resume and check mailbox queue was restored and processed by the live session
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();

    // The resumed agent should be active
    const resumedAgent = resumed!.agents.get('boss');
    expect(resumedAgent).toBeDefined();

    // Wait for the live session to process restored queued messages
    await vi.waitFor(() => {
      expect(receivedPrompts.some((p) => p.includes('Queued message 1'))).toBe(true);
      expect(receivedPrompts.some((p) => p.includes('Queued message 2'))).toBe(true);
    }, { timeout: 5000, interval: 20 });
    await daemon.stopOrg(orgName);
  });

  it('should persist policy counters (budget tracking)', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Policy counter persistence test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const running = await daemon.startOrg(orgName);
    const bossPolicy = running.agents.get('boss')?.policy;
    expect(bossPolicy).toBeDefined();

    // Simulate token usage
    bossPolicy!.addUsage(5000);

    // Stop org
    await daemon.stopOrg(orgName);

    // Read runtime.json and verify policy counters
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(rt.checkpoint).toBeDefined();
    expect(rt.checkpoint.roleState.boss).toBeDefined();
    expect(rt.checkpoint.roleState.boss.tokensUsed).toBe(5000);
  });

  it('should restore policy counters on resume', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Policy counter restoration test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    // Start org and use tokens
    const running = await daemon.startOrg(orgName);
    const bossPolicy = running.agents.get('boss')?.policy;
    bossPolicy!.addUsage(7500);
    await daemon.stopOrg(orgName);

    // Resume and check policy state
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();

    const resumedPolicy = resumed!.agents.get('boss')?.policy;
    expect(resumedPolicy).toBeDefined();
    expect(resumedPolicy!.usage).toBe(7500);
    await daemon.stopOrg(orgName);
  });

  it('should restore session state (lastMessageId)', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Session state restoration test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const running = await daemon.startOrg(orgName);

    // Simulate a message being sent (which would set lastMessageId)
    running.bus.emit({
      type: 'message',
      from: 'boss',
      to: 'worker',
      subject: 'Test',
      msg: 'Test message',
    });

    await daemon.stopOrg(orgName);

    // Resume and verify lastMessageId is preserved
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();

    const resumedAgent = resumed!.agents.get('boss');
    expect(resumedAgent).toBeDefined();
    expect(resumedAgent!.lastMessageId).toBeDefined();
    await daemon.stopOrg(orgName);
  });

  it('should enforce checkpoint TTL (expire stale checkpoints)', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Checkpoint TTL test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    await daemon.startOrg(orgName);
    await daemon.stopOrg(orgName);

    // Manually age the checkpoint
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    rt.checkpoint.updated = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(); // 48 hours ago
    writeFileSync(rtPath, JSON.stringify(rt));

    // Attempt resume - should fail TTL check
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeNull();
  });

  it('should not create zombie agents on resume', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Zombie agent test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    // Start org
    const running = await daemon.startOrg(orgName);

    // Check if worker exists - it might be pending (lazy spawn)
    const worker = running.agents.get('worker');
    if (worker) {
      // Worker exists, mark it as crashed
      worker.status = 'crashed';
      worker.error = 'Test crash';
      worker.mailbox.close();
    } else {
      // Worker is pending, spawn it first
      const workerRole = def.roles.find(r => r.id === 'worker');
      if (workerRole && running.pendingRoles?.has('worker')) {
        running.pendingRoles.delete('worker');
        running.spawnRole?.(workerRole);
        const spawnedWorker = running.agents.get('worker');
        if (spawnedWorker) {
          spawnedWorker.status = 'crashed';
          spawnedWorker.error = 'Test crash';
          spawnedWorker.mailbox.close();
        }
      }
    }

    await daemon.stopOrg(orgName);

    // Resume and verify crashed state is preserved
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();

    // Check that boss is reconstructed (it should always be there)
    expect(resumed!.agents.has('boss')).toBe(true);

    // Worker might not be in checkpoint if it wasn't running when stopped
    // That's expected behavior - pending roles don't get checkpointed
    const resumedWorker = resumed!.agents.get('worker');
    if (resumedWorker) {
      // If worker was in checkpoint, verify crashed state
      expect(resumedWorker.status).toBe('crashed');
      expect(resumedWorker.mailbox.isClosed).toBe(true);
    } else {
      // If worker wasn't in checkpoint, it should be in pending roles
      expect(resumed!.pendingRoles?.has('worker')).toBe(true);
    }
    await daemon.stopOrg(orgName);
  });

  it('should restore pendingRoles for lazy spawn', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Lazy spawn restoration test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    // Start org - boss spawns immediately, worker is pending
    const running = await daemon.startOrg(orgName);
    expect(running.agents.has('boss')).toBe(true);
    expect(running.agents.has('worker')).toBe(false);
    expect(running.pendingRoles?.has('worker')).toBe(true);

    await daemon.stopOrg(orgName);

    // Resume and verify pendingRoles is restored
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();
    expect(resumed!.agents.has('boss')).toBe(true);
    expect(resumed!.agents.has('worker')).toBe(false);
    expect(resumed!.pendingRoles?.has('worker')).toBe(true);
    await daemon.stopOrg(orgName);
  });

  it('should restore the TaskDag on resume instead of discarding task state', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('TaskDag restoration test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const running = await daemon.startOrg(orgName);
    running.taskDag?.add('Task one', 'boss');
    running.taskDag?.add('Task two', 'worker');
    expect(running.taskDag?.all()).toHaveLength(2);

    await daemon.stopOrg(orgName);

    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(rt.checkpoint.tasks).toHaveLength(2);

    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();
    expect(resumed!.taskDag?.all()).toHaveLength(2);
    await daemon.stopOrg(orgName);
  });

  it('re-dispatches a running task whose role session was not resumed, and leaves one whose session was', async () => {
    const daemon = new OrgDaemon(testRoot, { stopWaitMs: 100, crossProcess: false });
    const def = createTestDef('Running-task resume test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const running = await daemon.startOrg(orgName);
    // Boss task: its role checkpoints with a session id, so the resumed SDK
    // session still carries the task — it must NOT be re-sent.
    const bossTask = running.taskDag!.add('Boss task', 'boss');
    running.taskDag!.markRunning(bossTask.id);
    running.agents.get('boss')!.sessionId = 'sess-boss';
    // Worker task: the worker never spawned (pending), so nothing on resume
    // knows about the task unless it is put back to 'ready' and dispatched.
    const workerTask = running.taskDag!.add('Worker task', 'worker');
    running.taskDag!.markRunning(workerTask.id);
    expect(running.taskDag!.get(workerTask.id)!.status).toBe('running');

    await daemon.stopOrg(orgName);

    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).toBeDefined();
    expect(resumed!.taskDag!.get(bossTask.id)!.status).toBe('running');
    expect(
      resumed!.busEvents().find(
        (e) => e.reason === 'task-dispatched' && (e.data as any)?.taskId === bossTask.id,
      ),
    ).toBeUndefined();

    const dispatched = resumed!
      .busEvents()
      .find((e) => e.reason === 'task-dispatched' && (e.data as any)?.taskId === workerTask.id);
    expect(dispatched).toBeTruthy();
    expect(resumed!.agents.has('worker')).toBe(true);
    expect(resumed!.taskDag!.get(workerTask.id)!.status).toBe('running');
    await daemon.stopOrg(orgName);
  });

  it('persists and restores runTask across stop and resumeOrg (including system prompt)', async () => {
    const systemPrompts: string[] = [];
    const daemon = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      queryFn: (async function* ({ prompt, options }: any) {
        if (options?.systemPrompt) systemPrompts.push(options.systemPrompt);
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const _msg of prompt) {
            yield { type: 'result', session_id: 'sess-task', subtype: 'success' };
          }
        }
      }) as any,
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(createTestDef('Default org goal')));

    const first = await daemon.startOrg(orgName, 'Ship the payments fix');
    expect(first.runTask).toBe('Ship the payments fix');
    await daemon.stopOrg(orgName);

    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    expect(rt.checkpoint.runTask).toBe('Ship the payments fix');

    systemPrompts.length = 0;
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).not.toBeNull();
    expect(resumed!.runTask).toBe('Ship the payments fix');
    await vi.waitFor(() => {
      expect(systemPrompts.some((p) => p.includes('Ship the payments fix'))).toBe(true);
    }, { timeout: 5000, interval: 20 });
    await daemon.stopOrg(orgName);
  });

  it('resumes a checkpoint that has no runTask field', async () => {
    const systemPrompts: string[] = [];
    const daemon = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      queryFn: (async function* ({ prompt, options }: any) {
        if (options?.systemPrompt) systemPrompts.push(options.systemPrompt);
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const _msg of prompt) {
            yield { type: 'result', session_id: 'sess-legacy', subtype: 'success' };
          }
        }
      }) as any,
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(createTestDef('Fallback org goal')));

    await daemon.startOrg(orgName);
    await daemon.stopOrg(orgName);

    // Strip runTask (if present) and reseal to simulate a pre-field v2 checkpoint
    const rtPath = join(testRoot, '.monomind', 'orgs', orgName, 'runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    delete rt.checkpoint.runTask;
    const { checksum: _old, ...state } = rt.checkpoint;
    rt.checkpoint.checksum = generateChecksum(state);
    writeFileSync(rtPath, JSON.stringify(rt));

    systemPrompts.length = 0;
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).not.toBeNull();
    expect(resumed!.runTask).toBeUndefined();
    await vi.waitFor(() => {
      expect(systemPrompts.some((p) => p.includes('Fallback org goal'))).toBe(true);
    }, { timeout: 5000, interval: 20 });
    await daemon.stopOrg(orgName);
  });

  it('prefers an explicit --task override over the checkpointed runTask on resume', async () => {
    const systemPrompts: string[] = [];
    const daemon = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      queryFn: (async function* ({ prompt, options }: any) {
        if (options?.systemPrompt) systemPrompts.push(options.systemPrompt);
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const _msg of prompt) {
            yield { type: 'result', session_id: 'sess-override', subtype: 'success' };
          }
        }
      }) as any,
    });
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(createTestDef('Default org goal')));

    await daemon.startOrg(orgName, 'Original task');
    await daemon.stopOrg(orgName);

    systemPrompts.length = 0;
    const resumed = await daemon.startOrg(orgName, 'New explicit task', { resume: true });
    expect(resumed.runTask).toBe('New explicit task');
    await vi.waitFor(() => {
      expect(systemPrompts.some((p) => p.includes('New explicit task'))).toBe(true);
    }, { timeout: 5000, interval: 20 });
    expect(systemPrompts.every((p) => !p.includes('Original task'))).toBe(true);
    await daemon.stopOrg(orgName);
  });

  it('requeues and re-dispatches a running task when its resumed session cannot be loaded', async () => {
    const workerPrompts: string[] = [];
    let failStoredResume = false;
    const daemon = new OrgDaemon(testRoot, {
      stopWaitMs: 100,
      crossProcess: false,
      forward: false,
      queryFn: (async function* ({ prompt, options }: any) {
        const isWorker = /agent "worker"/.test(options?.systemPrompt ?? '');
        if (isWorker && failStoredResume && options?.resume === 'sess-worker-gone') {
          throw new Error('No conversation found with session ID: sess-worker-gone');
        }
        if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
          for await (const msg of prompt) {
            const text = typeof msg === 'string' ? msg : (msg?.message?.content ?? JSON.stringify(msg));
            if (isWorker) workerPrompts.push(text);
            yield {
              type: 'result',
              session_id: isWorker ? 'sess-worker-fresh' : 'sess-boss',
              subtype: 'success',
            };
          }
        }
      }) as any,
    });
    const def = createTestDef('Stale session resume test');
    writeFileSync(join(testRoot, '.monomind', 'orgs', `${orgName}.json`), JSON.stringify(def));

    const running = await daemon.startOrg(orgName);
    const workerRole = def.roles.find((r) => r.id === 'worker')!;
    running.pendingRoles?.delete('worker');
    running.spawnRole?.(workerRole);
    running.agents.get('worker')!.sessionId = 'sess-worker-gone';
    const workerTask = running.taskDag!.add('Finish migration', 'worker');
    running.taskDag!.markRunning(workerTask.id);
    await daemon.stopOrg(orgName);

    failStoredResume = true;
    const resumed = await daemon.resumeOrg(orgName);
    expect(resumed).not.toBeNull();

    await vi.waitFor(
      () => {
        expect(
          resumed!.busEvents().some((e) => e.reason === 'resume-session-stale' && e.from === 'worker'),
        ).toBe(true);
        expect(
          resumed!.busEvents().some(
            (e) => e.reason === 'task-dispatched' && (e.data as any)?.taskId === workerTask.id,
          ),
        ).toBe(true);
        expect(workerPrompts.some((p) => p.includes('Finish migration'))).toBe(true);
      },
      { timeout: 5000, interval: 20 },
    );
    await daemon.stopOrg(orgName);
  });
});
