// packages/@monomind/cli/__tests__/orgrt/command-lifecycle-passthrough.test.ts
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type {
  AgentMessage,
  CommandLifecycleState,
} from '../../src/orgrt/agent-runner.js';
import type { AgentRunArgs } from '../../src/orgrt/agent-runner.js';
import { ClaudeAgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { MAX_UNCERTAIN_BATCHES } from '../../src/orgrt/context-limit.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { CodexAgentRunner } from '../../src/orgrt/codex-runner.js';
import { KiloAgentRunner } from '../../src/orgrt/kilo-runner.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { SessionBatchTracker } from '../../src/orgrt/session-batches.js';
import { runOneSession } from '../../src/orgrt/session-run.js';
import { openSessionStream, sessionRunArgs } from '../../src/orgrt/session-stream.js';
import { StateDetector } from '../../src/orgrt/state-detector.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Mailbox uuid stamping and runner passthrough', () => {
  it('stamps every yielded mailbox message with a fresh random uuid and preserves it across first-packet mapping', async () => {
    const mb = new Mailbox();
    mb.push('first message');
    mb.push('second message');
    const yieldedUuids: string[] = [];
    const it = mb
      .stream('sess-1', {
        onYield: (_content, meta) => {
          yieldedUuids.push(meta.uuid);
        },
      })
      [Symbol.asyncIterator]();

    const first = await it.next();
    const second = await it.next();
    mb.close();

    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    expect(first.value.uuid).toMatch(UUID_RE);
    expect(second.value.uuid).toMatch(UUID_RE);
    expect(first.value.uuid).not.toBe(second.value.uuid);
    expect(yieldedUuids).toEqual([first.value.uuid, second.value.uuid]);

    const dir = mkdtempSync(join(tmpdir(), 'orgrt-uuid-packet-'));
    const bus = new OrgBus('o', 'r', dir);
    const policy = new PolicyEngine('worker', {}, bus, dir);
    const mb2 = new Mailbox();
    mb2.push('packet payload');
    mb2.close();
    let callbackUuid: string | undefined;
    const args = sessionRunArgs(
      {
        org: 'o',
        orgDir: dir,
        def: {
          name: 'o',
          goal: 'g',
          run_config: {},
          context: { packet: true, notes: true },
          roles: [],
        } as any,
        role: {
          id: 'worker',
          title: 'Worker',
          type: 'specialist',
          reports_to: 'boss',
          responsibilities: [],
        } as any,
        bus,
        policy,
        mailbox: mb2,
        cwd: dir,
        deliver: async () => 'delivered',
      },
      {
        runner: new ClaudeAgentRunner(),
        tools: [],
        streamOpts: undefined,
        gitEnforcement: { env: {} } as any,
        model: undefined,
        tier: undefined,
        effort: undefined,
        prov: { kind: 'claude-subscription' } as any,
        resume: undefined,
        authorityMask: undefined,
        abort: new AbortController(),
        onPromptYield: (_c, meta) => {
          callbackUuid = meta.uuid;
        },
      },
    );
    writeFileSync(join(dir, 'notes-worker.md'), '- remembered note\n');
    const mapped = await (args.prompt as AsyncIterable<any>)[Symbol.asyncIterator]().next();
    expect(mapped.done).toBe(false);
    expect(mapped.value.uuid).toMatch(UUID_RE);
    expect(mapped.value.uuid).toBe(callbackUuid);
    expect(String(mapped.value.message.content)).toContain('packet payload');
  });

  it('non-Claude runners accept mailbox messages carrying uuid without changing what they send', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orgrt-other-runners-uuid-'));
    const kiloBin = join(dir, 'kilo');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ version: '7.8.3', bin: { kilo: 'kilo' } }),
    );
    writeFileSync(
      kiloBin,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('7.8.3'); process.exit(0); }
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const payload = JSON.stringify({ argv: process.argv.slice(2), input });
  console.log(JSON.stringify({ type: 'text', sessionID: 'ks', part: { id: 'p', text: payload } }));
});`,
      { mode: 0o700 },
    );

    const runKilo = async (prompt: AsyncIterable<unknown>): Promise<string> => {
      const out: AgentMessage[] = [];
      for await (const m of new KiloAgentRunner().run({
        tools: [],
        access: 'full',
        settingSources: ['user', 'project', 'local'],
        prompt,
        systemPrompt: 'sys',
        cwd: dir,
        env: { KILO_CLI_BIN: kiloBin },
        maxTurns: 3,
      })) {
        out.push(m);
      }
      return out.find((m) => m.type === 'assistant')?.text ?? '';
    };

    const mb = new Mailbox();
    mb.push('check runner payload');
    mb.close();
    const sentFromMailbox = await runKilo(
      mb.stream('ks', { onYield: (_c, m) => expect(m.uuid).toMatch(UUID_RE) }),
    );
    const sentWithoutUuid = await runKilo(
      (async function* () {
        yield {
          type: 'user',
          message: { role: 'user', content: 'check runner payload' },
          parent_tool_use_id: null,
          session_id: 'ks',
        };
      })(),
    );
    expect(sentFromMailbox).toBeTruthy();
    expect(sentFromMailbox).toBe(sentWithoutUuid);

    const codexBin = join(dir, 'codex');
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const payload = JSON.stringify({ argv: process.argv.slice(2), input });
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'ct' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: payload } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
});`,
      { mode: 0o700 },
    );

    const runCodex = async (prompt: AsyncIterable<unknown>): Promise<string> => {
      const out: AgentMessage[] = [];
      for await (const m of new CodexAgentRunner(codexBin).run({
        tools: [],
        prompt,
        systemPrompt: 'sys',
        cwd: dir,
        env: {},
        maxTurns: 3,
      } as AgentRunArgs)) {
        out.push(m);
      }
      return out.find((m) => m.type === 'assistant')?.text ?? '';
    };

    const mbCodex = new Mailbox();
    mbCodex.push('codex payload');
    mbCodex.close();
    const codexWithUuid = await runCodex(mbCodex.stream('ct'));
    const codexWithoutUuid = await runCodex(
      (async function* () {
        yield {
          type: 'user',
          message: { role: 'user', content: 'codex payload' },
          parent_tool_use_id: null,
          session_id: 'ct',
        };
      })(),
    );
    expect(codexWithUuid).toBeTruthy();
    expect(codexWithUuid).toBe(codexWithoutUuid);
  });

  it('ClaudeAgentRunner normalizes command_lifecycle queued, started, and completed events', async () => {
    const u1 = '00000000-0000-4000-8000-000000000001';
    const fakeQuery = () =>
      (async function* () {
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'queued' };
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'started' };
        yield {
          type: 'assistant',
          session_id: 's1',
          message: {
            content: [{ type: 'text', text: 'done' }],
            usage: { input_tokens: 2, output_tokens: 2 },
          },
        };
        yield {
          type: 'result',
          session_id: 's1',
          subtype: 'success',
          is_error: false,
          usage: { input_tokens: 2, output_tokens: 2 },
        };
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'completed' };
      })();

    const out: AgentMessage[] = [];
    for await (const m of new ClaudeAgentRunner(fakeQuery as any).run({
      tools: [],
      prompt: (async function* () {})(),
      systemPrompt: '',
      cwd: tmpdir(),
      env: {},
      maxTurns: 3,
    })) {
      out.push(m);
    }

    expect(out.map((m) => m.type)).toEqual([
      'command_lifecycle',
      'command_lifecycle',
      'assistant',
      'result',
      'command_lifecycle',
    ]);
    expect(out.filter((m) => m.type === 'command_lifecycle')).toEqual([
      { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'queued' },
      { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'started' },
      { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'completed' },
    ]);
  });
});

describe('command_lifecycle silence, activity, bus, and turn-timing isolation', () => {
  it('openSessionStream still detects a silent session after command_lifecycle and replays leading events when alive', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'orgrt-lifecycle-silent-'));
    const bus = new OrgBus('o', 'r', dir);
    const audits: string[] = [];
    bus.subscribe((e) => {
      if (e.type === 'audit') audits.push(e.reason ?? '');
    });
    const abort = new AbortController();
    const u1 = '00000000-0000-4000-8000-000000000001';
    const cl = (state: CommandLifecycleState, command_uuid = u1): AgentMessage => ({
      type: 'command_lifecycle',
      session_id: 's1',
      command_uuid,
      state,
    });
    const stalledAfterLifecycle = (async function* (): AsyncGenerator<AgentMessage> {
      yield cl('queued');
      yield cl('started');
      await new Promise<void>(() => {});
    })();

    const opened = openSessionStream(
      { org: 'o', role: { id: 'worker' } as any, bus, silentSessionMs: 5_000 } as any,
      stalledAfterLifecycle,
      abort,
    );
    opened.catch(() => {});
    await vi.advanceTimersByTimeAsync(8_000);

    expect(abort.signal.aborted).toBe(true);
    expect(audits).toContain('session-silent');
    await expect(opened).rejects.toThrow(/silent/i);

    const alive = (async function* (): AsyncGenerator<AgentMessage> {
      yield cl('queued');
      yield cl('started');
      yield { type: 'assistant', session_id: 's1', text: 'awake' };
    })();
    const replay = await openSessionStream(
      { org: 'o', role: { id: 'worker' } as any, bus, silentSessionMs: 5_000 } as any,
      alive,
      new AbortController(),
    );
    const seen: AgentMessage[] = [];
    for await (const m of replay) seen.push(m);
    expect(seen.map((m) => m.type)).toEqual(['command_lifecycle', 'command_lifecycle', 'assistant']);
  });

  it('StateDetector does not treat command_lifecycle as activity or state change', async () => {
    vi.useFakeTimers();
    const d = new StateDetector(undefined, 100);
    d.onMessage('assistant', undefined, 'working on task');
    expect(d.current()).toBe('working');
    const activeAt = d.lastActiveAt();

    await vi.advanceTimersByTimeAsync(60);
    expect(d.onMessage('command_lifecycle')).toBe('working');
    expect(d.lastActiveAt()).toBe(activeAt);

    await vi.advanceTimersByTimeAsync(60);
    expect(d.checkIdle()).toBe('idle');
  });

  it('does not log command_lifecycle on the bus or start the next turn timer on a trailing completed event', async () => {
    vi.useFakeTimers();
    vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
    vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
    const dir = mkdtempSync(join(tmpdir(), 'orgrt-lifecycle-timing-'));
    const bus = new OrgBus('o', 'r', dir);
    const events: any[] = [];
    bus.subscribe((e) => events.push(e));
    const policy = new PolicyEngine('worker', {}, bus, dir);
    const mailbox = new Mailbox();
    mailbox.push('turn one');

    const runner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        const u1 = (first.value as { uuid?: string })?.uuid ?? 'u1';
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'queued' };
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'started' };
        await vi.advanceTimersByTimeAsync(200);
        yield { type: 'assistant', session_id: 's1', text: 'first reply', input_tokens: 2, output_tokens: 2 };
        yield { type: 'result', session_id: 's1', subtype: 'success', input_tokens: 2, output_tokens: 2 };
        // Trailing completed right after result, followed by a long idle gap before Turn 2 starts.
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: u1, state: 'completed' };
        const eventsAfterTurn1 = events.length;
        await vi.advanceTimersByTimeAsync(50_000);
        // Periodic lifecycle noise during idle gap must emit zero bus events.
        yield { type: 'command_lifecycle', session_id: 's1', command_uuid: 'u2', state: 'queued' };
        expect(events.length).toBe(eventsAfterTurn1);

        // Turn 2 runs without a new prompt yield (e.g. runner starting a buffered turn) for 300ms.
        yield { type: 'assistant', session_id: 's1', text: 'second reply', input_tokens: 2, output_tokens: 2 };
        await vi.advanceTimersByTimeAsync(300);
        yield { type: 'result', session_id: 's1', subtype: 'success', input_tokens: 2, output_tokens: 2 };
        mailbox.close();
      },
    };

    await runOneSession({
      org: 'o',
      def: { name: 'o', goal: 'g', run_config: { host_isolation: 'off' }, roles: [] } as any,
      role: {
        id: 'worker',
        title: 'Worker',
        type: 'specialist',
        reports_to: 'boss',
        responsibilities: [],
        policy: { denyTools: ['Bash'] },
      } as any,
      bus,
      policy,
      mailbox,
      cwd: dir,
      deliver: async () => 'delivered',
      runner: runner as any,
    });

    expect(events.some((e) => JSON.stringify(e).includes('command_lifecycle'))).toBe(false);
    const usages = events.filter((e) => e.type === 'usage');
    expect(usages).toHaveLength(2);
    // Turn 2 ran for 300ms after a 50s idle gap; trailing command_lifecycle must not make it 50_300ms.
    expect(usages[1].traceDurationMs).toBeLessThan(2_000);
  });

  it('caps guessed batches after a success, and never what events or a failed turn prove open', () => {
    const mids = Array.from({ length: 13 }, (_, k) => [`m-${k + 1}`]);

    const withEvents = new SessionBatchTracker();
    for (const [i, parts] of mids.entries()) {
      withEvents.onYield(`u-${i}`, parts);
      withEvents.onCommandLifecycle(`u-${i}`, 'started');
      withEvents.onTurnIncomplete();
    }
    withEvents.onYield('u-14', ['m-14']);
    expect(withEvents.failureSnapshot()).toEqual({
      uncertainBatches: mids,
      unsettledPrompts: ['m-14'],
      exact: true,
    });

    const guess = (end: 'onTurnIncomplete' | 'onTurnSuccess') => {
      const t = new SessionBatchTracker();
      t.onYield('f-0', ['starter']);
      for (const [i, parts] of mids.entries()) t.onYield(`f-${i + 1}`, parts);
      t[end]();
      return t.failureSnapshot().uncertainBatches;
    };
    expect(guess('onTurnIncomplete')).toEqual(mids);
    expect(guess('onTurnSuccess')).toEqual(mids.slice(-MAX_UNCERTAIN_BATCHES));
  });

  it('does not reset the org idle/stuck watchdog or write bus heartbeat entries on command_lifecycle', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.stubEnv('MONOMIND_NO_AUTO_INSTALL', '1');
    vi.stubEnv('MONOMIND_MODEL_REFRESH', '0');
    vi.stubEnv('MONOMIND_SPAWN_STAGGER_MS', '1');
    vi.stubEnv('MONOMIND_MIN_FREE_MEM_MB', '1');
    const root = mkdtempSync(join(tmpdir(), 'orgrt-lifecycle-idle-'));
    const orgDir = join(root, '.monomind/orgs');
    const { mkdirSync, readFileSync } = await import('node:fs');
    mkdirSync(orgDir, { recursive: true });
    writeFileSync(
      join(orgDir, 'alpha.json'),
      JSON.stringify({
        name: 'alpha',
        goal: 'test idle watchdog isolation',
        run_config: { idle_minutes: 1 },
        roles: [
          {
            id: 'boss',
            title: 'Boss',
            type: 'boss',
            reports_to: null,
            responsibilities: ['Write self-contained task briefs.'],
            budget_usd: 5,
            policy: { denyTools: ['Bash'] },
          },
        ],
      }),
    );
    let emitNoise: (() => void) | undefined;
    const runner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        const u1 = (first.value as { uuid?: string })?.uuid ?? 'u1';
        yield { type: 'assistant', session_id: 'sb', text: 'started' };
        yield { type: 'result', session_id: 'sb', subtype: 'success', input_tokens: 1, output_tokens: 1 };
        for (let i = 0; !args.signal?.aborted; i++) {
          await new Promise<void>((r) => {
            emitNoise = r;
            args.signal?.addEventListener('abort', () => r(), { once: true });
          });
          if (args.signal?.aborted) return;
          yield { type: 'command_lifecycle', session_id: 'sb', command_uuid: `${u1}-${i}`, state: 'queued' };
        }
      },
    };
    const d = new OrgDaemon(root, { runner: runner as any, forward: false, crossProcess: false, stopWaitMs: 50 });
    try {
      const running = await d.startOrg('alpha', 'check idle');
      while (!running.busEvents().some((e) => e.type === 'usage' && e.from === 'boss'))
        await new Promise((r) => setTimeout(r, 10));
      await running.bus.flush();
      const busPath = join(running.bus.dir, 'bus.jsonl');
      const linesBefore = readFileSync(busPath, 'utf8').trim().split('\n').length;

      // Advance 40s and emit command_lifecycle events: zero lines added to bus.jsonl (the heartbeat file).
      await vi.advanceTimersByTimeAsync(20_000);
      emitNoise?.();
      await new Promise((r) => setTimeout(r, 10));
      await vi.advanceTimersByTimeAsync(20_000);
      emitNoise?.();
      await new Promise((r) => setTimeout(r, 10));
      await running.bus.flush();
      expect(readFileSync(busPath, 'utf8').trim().split('\n').length).toBe(linesBefore);

      // Advance past 1-minute idle threshold: idle-nudge still fires despite periodic command_lifecycle events.
      await vi.advanceTimersByTimeAsync(55_000);
      expect(running.busEvents().some((e) => e.reason === 'idle-nudge')).toBe(true);
    } finally {
      await d.stopAll().catch(() => {});
    }
  });
});
