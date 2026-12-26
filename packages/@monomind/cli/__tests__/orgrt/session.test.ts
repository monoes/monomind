// packages/@monomind/cli/__tests__/orgrt/session.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgBus } from '../../src/orgrt/bus.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import {
  runAgentSession,
  buildOrgTools,
  buildRolePrompt,
  type SessionOpts,
} from '../../src/orgrt/session.js';

const dir = () => mkdtempSync(join(tmpdir(), 'sess-'));

describe('buildOrgTools', () => {
  it('only exposes task tools whose callbacks are available', () => {
    const tools = buildOrgTools({
      org: 'o',
      role: { id: 'coder', title: 'Coder', type: 'specialist', responsibilities: [] } as any,
      bus: {} as OrgBus,
      policy: {} as PolicyEngine,
      mailbox: {} as Mailbox,
      cwd: '/work',
      deliver: async () => 'delivered',
      createTask: () => 'created',
    } satisfies SessionOpts);

    expect(tools.map((tool) => tool.name)).toContain('org_task');
    expect(tools.map((tool) => tool.name)).not.toContain('org_task_done');
    expect(tools.map((tool) => tool.name)).not.toContain('org_tasks');
  });
});

describe('runAgentSession', () => {
  it('emits chat events for assistant text and usage on result', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const events: string[] = [];
    bus.subscribe(e => events.push(e.type));
    const mailbox = new Mailbox();
    mailbox.push('do the thing'); mailbox.close();

    const fakeQuery = ({ prompt, options }: any) => (async function* () {
      // drain input like the real SDK does
      for await (const _ of prompt) break;
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.001 };
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    await runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    expect(events).toContain('chat');
    expect(events).toContain('usage');
    expect(policy.usage).toBe(15);
  });

  it('restarts the SDK session when it ends on its own (maxTurns) while the mailbox is still open, instead of deadlocking', async () => {
    // Regression: maxTurns bounds ONE query() call's total turns, and that one
    // call stays open across every mailbox message for the role's whole life —
    // so hitting the limit used to end the session for good (status 'ended',
    // no crash, no alert) while deliver() kept queuing into a mailbox nobody
    // was reading anymore. Simulate that by having the fake SDK consume
    // exactly one message per invocation and then end, as if maxTurns had cut
    // it off after a single turn — a real fix must call queryFn again.
    const bus = new OrgBus('o', 'r', dir());
    const chats: string[] = [];
    const statuses: string[] = [];
    bus.subscribe(e => {
      if (e.type === 'chat') chats.push(e.msg ?? '');
      if (e.type === 'status') statuses.push(e.msg ?? '');
    });
    const mailbox = new Mailbox();
    mailbox.push('m1');

    let callCount = 0;
    const fakeQuery = ({ prompt }: any) => (async function* () {
      callCount++;
      const it = prompt[Symbol.asyncIterator]();
      const { value } = await it.next(); // consume exactly one message, like a maxTurns-truncated session
      yield { type: 'assistant', message: { content: [{ type: 'text', text: `reply-${callCount}: ${value.message.content}` }] } };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
      // generator ends here without draining further input — session "ended" on its own
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    const donePromise = runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    // let the first (truncated) session run to completion and the restart fire
    await new Promise(r => setTimeout(r, 20));
    expect(mailbox.isClosed).toBe(false); // still open — deliver() would still be accepted
    mailbox.push('m2');
    mailbox.close();
    await donePromise;

    expect(callCount).toBe(2); // queryFn was invoked twice — proves an actual restart, not a stall
    expect(chats).toEqual(['reply-1: m1', 'reply-2: m2']);
    expect(statuses).toContain('session restarting (turn limit reached, mailbox still open)');
  });

  it('resumes the SDK conversation on maxTurns restart instead of starting fresh', async () => {
    // Regression: runOneSession's restart used to call queryFn again with no
    // memory of the prior SDK session, so the role lost all in-progress
    // reasoning/context on every maxTurns cutoff. The fix must capture the
    // session_id the SDK reports and pass it back as `resume` on the next call.
    const bus = new OrgBus('o', 'r', dir());
    const mailbox = new Mailbox();
    mailbox.push('m1');

    const seenResumeOptions: (string | undefined)[] = [];
    let callCount = 0;
    const fakeQuery = ({ prompt, options }: any) => (async function* () {
      callCount++;
      seenResumeOptions.push(options.resume);
      const it = prompt[Symbol.asyncIterator]();
      await it.next(); // consume exactly one message, like a maxTurns-truncated session
      yield { type: 'result', subtype: 'error_max_turns', usage: { input_tokens: 1, output_tokens: 1 }, session_id: 'sdk-session-abc' };
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    const donePromise = runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    // Let the first session (m1) run and the turn-limit continuation drive a
    // restart that resumes the SDK session id, then close to stop the loop.
    await new Promise(r => setTimeout(r, 20));
    mailbox.close();
    await donePromise;

    expect(callCount).toBeGreaterThanOrEqual(2); // at least one restart happened
    expect(seenResumeOptions[0]).toBeUndefined(); // first call: no prior session to resume
    expect(seenResumeOptions[1]).toBe('sdk-session-abc'); // restart resumes the SDK's own session id
  });

  it('pushes a turn-limit continuation so a capped role resumes instead of parking idle', async () => {
    // The fix for the 10-minute stall: a session that ends on maxTurns (mailbox
    // still open) gets a continuation pushed so the restarted query() has input
    // to act on immediately, instead of blocking on an empty mailbox until the
    // idle watchdog.
    const bus = new OrgBus('o', 'r', dir());
    const statuses: string[] = [];
    bus.subscribe(e => { if (e.type === 'status') statuses.push(e.reason ?? e.msg ?? ''); });
    const mailbox = new Mailbox();
    mailbox.push('m1');

    const fakeQuery = ({ prompt }: any) => (async function* () {
      const it = prompt[Symbol.asyncIterator]();
      const { value } = await it.next();
      yield { type: 'assistant', message: { content: [{ type: 'text', text: `got ${value?.message?.content}` }] } };
      yield { type: 'result', subtype: 'error_max_turns', usage: { input_tokens: 1, output_tokens: 1 } };
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    const donePromise = runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    await new Promise(r => setTimeout(r, 20));
    mailbox.close();
    await donePromise;

    expect(statuses).toContain('turn-limit-resume'); // continuation was pushed
  });

  it('bounds self-continuation when a role spins on the turn limit without new input', async () => {
    // Safety: a role that hits maxTurns every turn and gets no real message must
    // not re-engage forever on its own continuation pushes (a token-burn loop).
    // After a few no-progress continuations it parks for the idle watchdog.
    const bus = new OrgBus('o', 'r', dir());
    const mailbox = new Mailbox();
    mailbox.push('m1'); // the only real message

    let callCount = 0;
    const fakeQuery = ({ prompt }: any) => (async function* () {
      callCount++;
      const it = prompt[Symbol.asyncIterator]();
      await it.next();
      yield { type: 'result', subtype: 'error_max_turns', usage: { input_tokens: 1, output_tokens: 1 } };
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    const donePromise = runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    await new Promise(r => setTimeout(r, 30)); // long enough to spin through continuations and park
    expect(mailbox.isClosed).toBe(false); // parked (waiting for the watchdog), not crashed/closed
    mailbox.close();
    await donePromise;

    // m1 + at most MAX_CONTINUATIONS(3) no-progress continuations + 1 parked call.
    // Without the bound this hangs (unbounded self-continuation).
    expect(callCount).toBeLessThanOrEqual(6);
  });

  it('aborts a silent SDK session instead of hanging on it forever (issue #59: scheduled cycles opened a stream and got zero messages back)', async () => {
    // Regression for orgrt#59: 9 of 11 scheduled cycles opened an SDK stream
    // that never yielded anything - no assistant message, no result, no
    // error, no end - and the only recovery was the org-wide idle watchdog
    // 20 minutes later, which kills the whole run. A stalled first pull must
    // instead be treated as a failure so the caller's crash-retry-with-backoff
    // loop gets a chance to recover within the same cycle.
    vi.useFakeTimers();
    try {
      const bus = new OrgBus('o', 'r', dir());
      const audits: string[] = [];
      bus.subscribe(e => { if (e.type === 'audit') audits.push(e.reason ?? ''); });
      const mailbox = new Mailbox();
      mailbox.push('do the thing');

      // Fake SDK that opens a stream and never yields anything, ever - the
      // exact failure mode reported in the issue.
      const fakeQuery = () => (async function* () {
        await new Promise<void>(() => { /* never resolves */ });
      })();

      const policy = new PolicyEngine('coder', {}, bus, '/work');
      const donePromise = runAgentSession({
        org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
        bus, policy, mailbox, cwd: '/work',
        deliver: async () => 'delivered',
        queryFn: fakeQuery as any,
      });
      donePromise.catch(() => { /* asserted via rejects below */ });

      await vi.advanceTimersByTimeAsync(4 * 60_000 + 3_000);

      expect(audits).toContain('session-silent');
      await expect(donePromise).rejects.toThrow(/silent/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the silent-stream abort fires the runner\'s AgentRunArgs.signal before throwing, so a subprocess runner kills its child instead of stacking a live CLI per retry', async () => {
    vi.useFakeTimers();
    try {
      const bus = new OrgBus('o', 'r', dir());
      const mailbox = new Mailbox();
      mailbox.push('do the thing');

      // A subprocess-style runner: blocked on its child's stdout, which only
      // the abort signal can unblock (iterator.return() queues behind it).
      let seen: AbortSignal | undefined;
      const runner = {
        async *run(a: { signal?: AbortSignal }) {
          seen = a.signal;
          await new Promise<void>((resolve) => a.signal?.addEventListener('abort', () => resolve()));
          throw new Error('child killed');
        },
      };

      const policy = new PolicyEngine('coder', {}, bus, '/work');
      const donePromise = runAgentSession({
        org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
        bus, policy, mailbox, cwd: '/work',
        deliver: async () => 'delivered',
        runner: runner as any,
      });
      donePromise.catch(() => { /* asserted via rejects below */ });

      await vi.advanceTimersByTimeAsync(4 * 60_000 + 3_000);

      expect(seen).toBeDefined();
      expect(seen?.aborted).toBe(true);
      await expect(donePromise).rejects.toThrow(/silent/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits per-result cost DELTAS, not the SDK\'s cumulative session total_cost_usd', async () => {
    // Regression: in streaming-input mode one query() call emits one result
    // per mailbox message, and each result's total_cost_usd is the CUMULATIVE
    // cost of the whole SDK session. daemon.ts and reporting.ts sum usage
    // events, so forwarding the raw cumulative value re-charged every previous
    // turn on each new message (~10-20x inflation on long org runs). The
    // emitted cost_usd must be the delta since the previous result.
    const bus = new OrgBus('o', 'r', dir());
    const costs: (number | undefined)[] = [];
    bus.subscribe(e => { if (e.type === 'usage') costs.push((e.data as { cost_usd?: number }).cost_usd); });
    const mailbox = new Mailbox();
    const pending = ['m1', 'm2', 'm3'];
    mailbox.push(pending.shift()!);

    const fakeQuery = ({ prompt }: any) => (async function* () {
      let cumulative = 0;
      for await (const _ of prompt) {
        cumulative += 0.5;
        yield { type: 'result', subtype: 'success', session_id: 'sdk-sess-1', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: cumulative };
        const next = pending.shift();
        if (next) mailbox.push(next);
        else mailbox.close();
      }
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    await runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    expect(costs).toEqual([0.5, 0.5, 0.5]); // deltas summing to 1.5, not cumulative 0.5+1.0+1.5=3.0
  });

  it('treats a fresh SDK session id as a new cost baseline (no negative deltas)', async () => {
    // A maxTurns restart resumes the same session id (cumulative continues),
    // but a genuinely new session id starts its own cumulative total — the
    // first result of the new session must count in full.
    const bus = new OrgBus('o', 'r', dir());
    const costs: (number | undefined)[] = [];
    bus.subscribe(e => { if (e.type === 'usage') costs.push((e.data as { cost_usd?: number }).cost_usd); });
    const mailbox = new Mailbox();
    mailbox.push('m1');

    let callCount = 0;
    const fakeQuery = ({ prompt }: any) => (async function* () {
      callCount++;
      const it = prompt[Symbol.asyncIterator]();
      await it.next(); // consume one message, then the session "ends" like a crash/maxTurns cutoff
      // Each query() call is its own SDK session with its own cumulative total.
      yield { type: 'result', subtype: 'success', session_id: `sdk-sess-${callCount}`, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.5 };
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    const donePromise = runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    await new Promise(r => setTimeout(r, 20)); // first session ends, restart fires
    mailbox.push('m2');
    mailbox.close();
    await donePromise;

    expect(costs.reduce((a, c) => (a ?? 0) + (c ?? 0), 0)).toBeCloseTo(1.0); // 0.5 per session, both counted
  });

  it('floors the delta at 0 on a same-session cost dip instead of re-adding the full cumulative value', async () => {
    // Regression (mastermind:review finding): the SAME session_id can report
    // a total_cost_usd that ticks down between results (float rounding, a
    // provider-side cost correction) without the session having restarted.
    // The old code treated any decrease as "session restarted" and re-added
    // the full cumulative value as the delta — since this feeds real USD
    // budget enforcement (ORG-7, policy.addUsageUsd -> overBudgetUsd closes
    // the mailbox), that could massively over-count usage and incorrectly
    // kill a well-behaved, still-under-budget session.
    const bus = new OrgBus('o', 'r', dir());
    const costs: (number | undefined)[] = [];
    bus.subscribe(e => { if (e.type === 'usage') costs.push((e.data as { cost_usd?: number }).cost_usd); });
    const mailbox = new Mailbox();
    const pending = ['m1', 'm2'];
    mailbox.push(pending.shift()!);

    const totals = [1.0, 0.9999999999]; // same sid, tiny float-rounding dip on the 2nd result
    let i = 0;
    const fakeQuery = ({ prompt }: any) => (async function* () {
      for await (const _ of prompt) {
        yield { type: 'result', subtype: 'success', session_id: 'sdk-sess-stable', usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: totals[i++] };
        const next = pending.shift();
        if (next) mailbox.push(next);
        else mailbox.close();
      }
    })();

    const policy = new PolicyEngine('coder', {}, bus, '/work');
    await runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    expect(costs[0]).toBeCloseTo(1.0); // first result: full cumulative
    expect(costs[1]).toBe(0); // dip floored at 0, NOT re-added as ~1.0 (which would ~double-count usage)
  });

  it('trips the token budget DURING a runaway message, not only after it completes', async () => {
    // Regression (HIGH): policy.used only updated once per WHOLE mailbox
    // message, on the terminal 'result' - which in streaming-input mode
    // arrives only after every internal model/tool turn of that message has
    // already happened (max_turns_per_message defaults to 100,000). A single
    // message could blow through the budget many times over before the check
    // ever ran. Each 'assistant' SDK message now carries its own turn's real
    // usage, so overBudget must trip mid-message - long before the 5th turn
    // or the terminal result arrives, not after the full overspend completes.
    const bus = new OrgBus('o', 'r', dir());
    const policy = new PolicyEngine('coder', { maxTokens: 120 }, bus, '/work');
    const usageAtEachTrip: number[] = [];
    bus.subscribe(e => {
      if (e.type === 'status' && e.reason === 'budget-exhausted') usageAtEachTrip.push(policy.usage);
    });
    const mailbox = new Mailbox();
    mailbox.push('do a huge amount of internal tool-call work');

    // Simulates the SDK's model looping through many internal turns for this
    // ONE message before ever finishing: 5 turns of 50 tokens each (250
    // total, unchecked) plus a terminal result - but maxTokens is 120, so
    // overBudget must trip on the 3rd turn (150 >= 120), long before turn 5
    // or the result.
    const fakeQuery = ({ prompt }: any) => (async function* () {
      for await (const _ of prompt) break; // consume the one real message
      for (let i = 0; i < 5; i++) {
        yield { type: 'assistant', message: { content: [], usage: { input_tokens: 40, output_tokens: 10 } } };
      }
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 5, output_tokens: 5 }, total_cost_usd: 0.01 };
    })();

    await runAgentSession({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy, mailbox, cwd: '/work',
      deliver: async () => 'delivered',
      queryFn: fakeQuery as any,
    });

    expect(mailbox.closeReason).toBe('token-budget'); // closed by the session itself, mid-message
    expect(usageAtEachTrip[0]).toBe(150); // tripped at turn 3 (150), not turn 5 or later (200/250)
    // The 'result' message's own usage (10 tokens) is NOT double-added on top
    // of the 250 already accounted for turn-by-turn above.
    expect(policy.usage).toBe(250);
  });

  describe('hook-quieting env (#249)', () => {
    const HOOK_VARS = ['MONOMIND_HOOK_QUIET', 'MONOMIND_GRAPH_GATE', 'MONOMIND_SDK_AGENT'];
    // Runners merge process.env underneath the session env; a developer shell
    // under Claude Code often has these set, so clear them to see only what
    // session.ts itself injects.
    let saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      saved = Object.fromEntries(HOOK_VARS.map((k) => [k, process.env[k]]));
      for (const k of HOOK_VARS) delete process.env[k];
    });
    afterEach(() => {
      for (const k of HOOK_VARS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    const sessionOpts = (bus: OrgBus, mailbox: Mailbox) => ({
      org: 'o', role: { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      bus, policy: new PolicyEngine('coder', {}, bus, '/work'), mailbox, cwd: '/work',
      deliver: async () => 'delivered',
    });

    it('keeps them out of the Claude SDK process env — it loads no filesystem hooks, so they only reached the Bash tool', async () => {
      const bus = new OrgBus('o', 'r', dir());
      const mailbox = new Mailbox();
      mailbox.push('run the tests'); mailbox.close();
      let sdkEnv: Record<string, string | undefined> = {};
      const fakeQuery = ({ prompt, options }: any) => (async function* () {
        sdkEnv = options.env;
        for await (const _ of prompt) break;
        yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } };
      })();

      await runAgentSession({ ...sessionOpts(bus, mailbox), queryFn: fakeQuery as any });

      // The spawned CLI's env is what every Bash command the role runs inherits.
      for (const k of HOOK_VARS) expect(sdkEnv[k], k).toBeUndefined();
      expect(sdkEnv.MONOMIND_ORG_ROLE).toBe('coder'); // attribution still reaches role commands
    });

    // codex/kimi/opencode give their hooks and their shell tool one env, so
    // the runner passes only the MONOMIND_ORG_ROLE marker and the generated
    // hook bridges set the quieting vars on the hook-handler process alone
    // (src/__tests__/bridge-org-role-hook-env.test.ts).
    const captureRunnerEnv = async () => {
      const bus = new OrgBus('o', 'r', dir());
      const mailbox = new Mailbox();
      mailbox.push('run the tests'); mailbox.close();
      let runnerEnv: Record<string, string> = {};
      const runner = {
        async *run(args: any) {
          runnerEnv = args.env;
          for await (const _ of args.prompt) break;
          yield { type: 'result' as const, subtype: 'success', input_tokens: 1, output_tokens: 1 };
        },
      };
      await runAgentSession({ ...sessionOpts(bus, mailbox), runner });
      return runnerEnv;
    };

    it('keeps them out of non-Claude runners too, passing only the org-role marker their hook bridges read', async () => {
      const runnerEnv = await captureRunnerEnv();

      for (const k of HOOK_VARS) expect(runnerEnv[k], k).toBeUndefined();
      expect(runnerEnv.MONOMIND_ORG_ROLE).toBe('coder');
    });

    it('a command the role runs (a child of the runner CLI) sees a normal environment', async () => {
      const runnerEnv = await captureRunnerEnv();

      // Subprocess runners start their CLI with { ...process.env, ...args.env };
      // the CLI's shell tool hands that env to the command.
      const res = spawnSync(
        process.execPath,
        ['-e', `process.stdout.write(JSON.stringify(${JSON.stringify(HOOK_VARS)}.map((k) => process.env[k] ?? null)))`],
        { env: { ...process.env, ...runnerEnv }, encoding: 'utf-8' },
      );
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual([null, null, null]);
    });
  });

  it('buildRolePrompt names the role, goal, and org_send protocol', () => {
    const p = buildRolePrompt(
      { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: ['write code'] } as any,
      { name: 'my-org', goal: 'ship v2' } as any,
      ['boss', 'coder', 'tester'],
    );
    expect(p).toContain('coder');
    expect(p).toContain('ship v2');
    expect(p).toContain('org_send');
    expect(p).toContain('boss, coder, tester');
    expect(p).toContain('ask_human');
  });

  it('buildRolePrompt includes extraGuidance when provided, between responsibilities and the communication protocol', () => {
    const p = buildRolePrompt(
      { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: ['write code'] } as any,
      { name: 'my-org', goal: 'ship v2' } as any,
      ['boss', 'coder'],
      undefined,
      'ALWAYS write tests first.',
    );
    expect(p).toContain('ALWAYS write tests first.');
    expect(p.indexOf('ALWAYS write tests first.')).toBeLessThan(p.indexOf('## Communication protocol'));
  });

  it('buildRolePrompt omits any extraGuidance block when not provided', () => {
    const p = buildRolePrompt(
      { id: 'coder', title: 'Coder', type: 'specialist', reports_to: 'boss', responsibilities: [] } as any,
      { name: 'my-org', goal: 'ship v2' } as any,
      ['boss', 'coder'],
    );
    // no stray blank paragraph from a falsy extraGuidance slot
    expect(p).not.toMatch(/\n\n\n/);
  });
});

describe('resolveRoleExtraGuidance', () => {
  it('inlines a pinned library skill named in role.skills', async () => {
    const { resolveRoleExtraGuidance } = await import('../../src/orgrt/session.js');
    const text = resolveRoleExtraGuidance({ id: 'x', skills: ['coder'] } as any);
    expect(text).toContain('## Skill: coder');
    expect(text).toContain('Best Practices');
  });

  it('returns undefined for a role with no skills and no instructions_file', async () => {
    const { resolveRoleExtraGuidance } = await import('../../src/orgrt/session.js');
    expect(resolveRoleExtraGuidance({ id: 'x' } as any)).toBeUndefined();
  });

  it('ignores ui.icon — an icon is a picture, not a skill', async () => {
    const { resolveRoleExtraGuidance } = await import('../../src/orgrt/session.js');
    expect(resolveRoleExtraGuidance({ id: 'x', ui: { icon: 'coder' } } as any)).toBeUndefined();
  });

  it('includes instructions_file content, and combines it with the built-in skill when both are present', async () => {
    const { resolveRoleExtraGuidance } = await import('../../src/orgrt/session.js');
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const project = mkdtempSync(join(tmpdir(), 'instr-'));
    const path = join(project, 'notes.md');
    writeFileSync(path, 'Follow the client\'s custom style guide.');

    const both = resolveRoleExtraGuidance({ id: 'x', skills: ['coder'], instructions_file: path } as any, project);
    expect(both).toContain('Best Practices');
    expect(both).toContain('Follow the client');

    const customOnly = resolveRoleExtraGuidance({ id: 'x', instructions_file: 'notes.md' } as any, project);
    expect(customOnly).toContain('Follow the client');
    expect(customOnly).not.toContain('Best Practices');
  });

  it('does not throw when instructions_file points at a nonexistent path — just skips it', async () => {
    const { resolveRoleExtraGuidance } = await import('../../src/orgrt/session.js');
    expect(() =>
      resolveRoleExtraGuidance({ id: 'x', instructions_file: '/nonexistent/path/notes.md' } as any),
    ).not.toThrow();
    expect(resolveRoleExtraGuidance({ id: 'x', instructions_file: '/nonexistent/path/notes.md' } as any)).toBeUndefined();
  });
});
