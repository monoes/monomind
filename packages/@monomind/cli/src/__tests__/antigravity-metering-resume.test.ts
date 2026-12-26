/**
 * AntigravityAgentRunner token metering across resumed conversations and restarts.
 *
 * Wire semantics:
 *   - step_update.usage is per step; result.usage is cumulative across the whole
 *     conversation.
 *   - cache_read_tokens is reported separately from (not inside) input_tokens.
 */
import * as cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../orgrt/agent-runner.js';
import { AntigravityAgentRunner } from '../orgrt/antigravity-runner.js';
import { OrgBus } from '../orgrt/bus.js';
import { SessionTotals } from '../orgrt/cumulative-meter.js';
import { Mailbox } from '../orgrt/mailbox.js';
import { PolicyEngine } from '../orgrt/policy.js';
import { splitCachedInput } from '../orgrt/runner-usage.js';
import { runAgentSession } from '../orgrt/session.js';
import type { OrgRole } from '../orgrt/types.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function mockChild(lines: string[]): cp.ChildProcess {
  const child = new EventEmitter() as any;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stdout[Symbol.asyncIterator] = async function* () {
    for (const line of lines) yield Buffer.from(`${line}\n`);
  };
  child.stderr = new EventEmitter();
  child.stdin = { on: vi.fn(), end: vi.fn(), write: vi.fn() };
  child.kill = vi.fn(() => true);
  setTimeout(() => {
    child.exitCode = 0;
    child.emit('close', 0);
  }, 5);
  return child as cp.ChildProcess;
}

const agyStep = (index: number, text: string, usage?: object, cid = 'c1'): string =>
  JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: cid,
      step_index: index,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: text,
      ...(usage ? { usage } : {}),
    },
  });

const agyResult = (usage: object, cid = 'c1'): string =>
  JSON.stringify({
    event: 'result',
    result: { conversation_id: cid, status: 'SUCCESS', usage },
  });

const ROLE = { id: 'captain', title: 'C', type: 'boss', reports_to: null } as OrgRole;

let tmp: string;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(cp.spawn).mockReset();
  tmp = mkdtempSync(join(tmpdir(), 'agy-meter-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('AntigravityAgentRunner metering', () => {
  it('keeps agy cache_read_tokens separate from input_tokens without changing splitCachedInput for codex', async () => {
    // codex convention stays untouched: cached is inside input.
    expect(splitCachedInput({ input: 13_085, output: 5, cached: 9_984 })).toEqual({
      input: 3_101,
      output: 5,
      cacheRead: 9_984,
      cacheCreation: 0,
    });

    // agy convention: cache_read_tokens is a sibling and can exceed input_tokens.
    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(1, 'ok', { input_tokens: 1_200, output_tokens: 80, cache_read_tokens: 15_000 }),
        agyResult({ input_tokens: 1_200, output_tokens: 80, cache_read_tokens: 15_000 }),
      ]),
    );
    const out: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'hello';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
    })) {
      out.push(m);
    }

    const usageMsgs = out.filter((m) => m.type === 'assistant' && m.text === undefined);
    expect(usageMsgs).toHaveLength(1);
    expect(usageMsgs[0]).toMatchObject({
      input_tokens: 1_200,
      output_tokens: 80,
      cache_read_input_tokens: 15_000,
      cache_creation_input_tokens: 0,
    });
    expect(out.at(-1)).toMatchObject({
      type: 'result',
      input_tokens: 1_200,
      output_tokens: 80,
      cache_read_input_tokens: 15_000,
      cache_creation_input_tokens: 0,
    });
  });

  it('steps plus result: books each token once across resumed turns in a conversation', async () => {
    vi.mocked(cp.spawn)
      // Turn 1 (fresh): 2 steps totaling 1000 in / 100 out / 2000 cache
      .mockReturnValueOnce(
        mockChild([
          agyStep(1, 'part 1', { input_tokens: 600, output_tokens: 40, cache_read_tokens: 500 }),
          agyStep(2, 'part 2', { input_tokens: 400, output_tokens: 60, cache_read_tokens: 1_500 }),
          agyResult({ input_tokens: 1_000, output_tokens: 100, cache_read_tokens: 2_000 }),
        ]),
      )
      // Turn 2 (resumed --conversation c1): step reports its own 300/20/2500,
      // while result.usage carries the cumulative conversation total 1300/120/4500.
      .mockReturnValueOnce(
        mockChild([
          agyStep(3, 'next', { input_tokens: 300, output_tokens: 20, cache_read_tokens: 2_500 }),
          agyResult({ input_tokens: 1_300, output_tokens: 120, cache_read_tokens: 4_500 }),
        ]),
      )
      // Turn 3 (resumed --conversation c1): step reports 200/30/3000,
      // result.usage carries cumulative 1500/150/7500.
      .mockReturnValueOnce(
        mockChild([
          agyStep(4, 'done', { input_tokens: 200, output_tokens: 30, cache_read_tokens: 3_000 }),
          agyResult({ input_tokens: 1_500, output_tokens: 150, cache_read_tokens: 7_500 }),
        ]),
      );

    const out: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'm1';
        yield 'm2';
        yield 'm3';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
    })) {
      out.push(m);
    }

    const results = out.filter((m) => m.type === 'result');
    expect(results).toHaveLength(3);
    expect(
      results.map((r) => [r.input_tokens, r.output_tokens, r.cache_read_input_tokens]),
    ).toEqual([
      [1_000, 100, 2_000],
      [300, 20, 2_500],
      [200, 30, 3_000],
    ]);
    // No phantom rest-usage assistant messages emitted after steps.
    const usageMsgs = out.filter((m) => m.type === 'assistant' && m.text === undefined);
    expect(usageMsgs).toHaveLength(4);
  });

  it('resumed session (external args.resume): steps plus cumulative result books only the new step', async () => {
    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(5, 'resumed reply', {
          input_tokens: 250,
          output_tokens: 15,
          cache_read_tokens: 4_000,
        }),
        agyResult({ input_tokens: 10_250, output_tokens: 1_015, cache_read_tokens: 54_000 }),
      ]),
    );

    const out: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'continue';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
      resume: 'c1',
    })) {
      out.push(m);
    }

    const usageMsgs = out.filter((m) => m.type === 'assistant' && m.text === undefined);
    expect(usageMsgs).toHaveLength(1);
    expect(out.at(-1)).toMatchObject({
      type: 'result',
      input_tokens: 250,
      output_tokens: 15,
      cache_read_input_tokens: 4_000,
    });
  });

  it('result only (no steps): books fresh result, then only deltas across resumed turns, and avoids double-booking unknown external resume', async () => {
    vi.mocked(cp.spawn)
      .mockReturnValueOnce(
        mockChild([
          agyStep(1, 'first'),
          agyResult({ input_tokens: 1_000, output_tokens: 50, cache_read_tokens: 2_000 }),
        ]),
      )
      .mockReturnValueOnce(
        mockChild([
          agyStep(2, 'second'),
          agyResult({ input_tokens: 1_400, output_tokens: 80, cache_read_tokens: 5_000 }),
        ]),
      );

    const out: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'first';
        yield 'second';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
    })) {
      out.push(m);
    }

    const results = out.filter((m) => m.type === 'result');
    expect(
      results.map((r) => [r.input_tokens, r.output_tokens, r.cache_read_input_tokens]),
    ).toEqual([
      [1_000, 50, 2_000],
      [400, 30, 3_000],
    ]);

    // External resume with unknown prior total and no step usage: do not book
    // the whole conversation's cumulative total as this turn's spend.
    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(3, 'third', undefined, 'c-ext'),
        agyResult(
          { input_tokens: 20_000, output_tokens: 2_000, cache_read_tokens: 90_000 },
          'c-ext',
        ),
      ]),
    );
    const ext: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'third';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
      resume: 'c-ext',
    })) {
      ext.push(m);
    }
    expect(ext.at(-1)).toMatchObject({
      type: 'result',
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it('restart: new runner and restored SessionTotals book each token once (steps+result and result-only)', async () => {
    const runOne = async (
      policy: PolicyEngine,
      sessionTotals: SessionTotals,
      resumeSessionId: string | undefined,
    ): Promise<{ sessionId?: string; usageEvents: any[] }> => {
      const bus = new OrgBus('o', 'run-1', join(tmp, `run-${Math.random()}`));
      const usageEvents: any[] = [];
      bus.subscribe((e) => {
        if (e.type === 'usage') usageEvents.push(e.data);
      });
      const mailbox = new Mailbox();
      mailbox.push('go');
      let capturedSid: string | undefined;
      const runner = new AntigravityAgentRunner('agy');
      const wrapped = {
        budgetFloorGated: runner.budgetFloorGated,
        run(args: any) {
          mailbox.close();
          return runner.run(args);
        },
      };
      await runAgentSession({
        org: 'o',
        role: ROLE,
        bus,
        policy,
        mailbox,
        cwd: tmp,
        deliver: async () => 'ok',
        runner: wrapped,
        maxTurns: 5,
        resumeSessionId,
        sessionTotals,
        onSessionId: (id) => {
          capturedSid = id;
        },
      });
      return { sessionId: capturedSid, usageEvents };
    };

    // Process 1 (fresh): steps + result
    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(1, 'step1', { input_tokens: 1_000, output_tokens: 50, cache_read_tokens: 2_000 }),
        agyResult({ input_tokens: 1_000, output_tokens: 50, cache_read_tokens: 2_000 }),
      ]),
    );
    const policy1 = new PolicyEngine('captain', {} as any, { emit: () => {} } as any, tmp);
    const totals1 = new SessionTotals();
    const r1 = await runOne(policy1, totals1, undefined);
    expect(r1.sessionId).toBe('c1');
    expect(policy1.tokenUsage).toEqual({
      input: 1_000,
      output: 50,
      cacheRead: 2_000,
      cacheCreation: 0,
    });

    // Simulate checkpoint save + daemon restart with a brand new PolicyEngine,
    // SessionTotals, and AntigravityAgentRunner instance.
    const savedSnapshot = totals1.snapshot();
    const policy2 = new PolicyEngine('captain', {} as any, { emit: () => {} } as any, tmp);
    policy2.setTokenUsage(policy1.tokenUsage);
    const totals2 = new SessionTotals(savedSnapshot);

    // Process 2 (restarted, steps + cumulative result):
    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(2, 'step2', { input_tokens: 300, output_tokens: 20, cache_read_tokens: 2_500 }),
        agyResult({ input_tokens: 1_300, output_tokens: 70, cache_read_tokens: 4_500 }),
      ]),
    );
    const r2 = await runOne(policy2, totals2, r1.sessionId);
    expect(r2.usageEvents).toHaveLength(1);
    expect(r2.usageEvents[0]).toMatchObject({
      tokens_in: 300,
      tokens_out: 20,
      cache_read: 2_500,
    });
    expect(policy2.tokenUsage).toEqual({
      input: 1_300,
      output: 70,
      cacheRead: 4_500,
      cacheCreation: 0,
    });

    // Process 3 (second restart, result ONLY — no steps, cumulative result):
    const savedSnapshot2 = totals2.snapshot();
    const policy3 = new PolicyEngine('captain', {} as any, { emit: () => {} } as any, tmp);
    policy3.setTokenUsage(policy2.tokenUsage);
    const totals3 = new SessionTotals(savedSnapshot2);

    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(3, 'step3-no-usage'),
        agyResult({ input_tokens: 1_500, output_tokens: 100, cache_read_tokens: 7_500 }),
      ]),
    );
    const r3 = await runOne(policy3, totals3, r1.sessionId);
    expect(r3.usageEvents).toHaveLength(1);
    expect(r3.usageEvents[0]).toMatchObject({
      tokens_in: 200,
      tokens_out: 30,
      cache_read: 3_000,
    });
    expect(policy3.tokenUsage).toEqual({
      input: 1_500,
      output: 100,
      cacheRead: 7_500,
      cacheCreation: 0,
    });
  });

  it('books result excess beyond prior + steps when prior is known, and never when prior is unknown', async () => {
    vi.mocked(cp.spawn)
      // Turn 1 (fresh, prior = 0): step 100/10, result 100/10
      .mockReturnValueOnce(
        mockChild([
          agyStep(1, 't1', { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }),
          agyResult({ input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 }),
        ]),
      )
      // Turn 2 (resumed, prior known = 100/10): step 50/5, cumulative result 4150/215
      // Excess beyond prior + steps = (4150 - 100 - 50) / (215 - 10 - 5) = 4000 / 200.
      .mockReturnValueOnce(
        mockChild([
          agyStep(2, 't2', { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0 }),
          agyResult({ input_tokens: 4_150, output_tokens: 215, cache_read_tokens: 0 }),
        ]),
      );

    const out: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'm1';
        yield 'm2';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
    })) {
      out.push(m);
    }

    const results = out.filter((m) => m.type === 'result');
    expect(results.map((r) => [r.input_tokens, r.output_tokens])).toEqual([
      [100, 10],
      [4_050, 205],
    ]);

    // External resume with unknown prior: step 50/5, cumulative result 4150/215.
    // Must book only the step (50/5), never the unknown excess.
    vi.mocked(cp.spawn).mockReturnValueOnce(
      mockChild([
        agyStep(2, 'ext', { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0 }, 'c-unk'),
        agyResult({ input_tokens: 4_150, output_tokens: 215, cache_read_tokens: 0 }, 'c-unk'),
      ]),
    );
    const ext: AgentMessage[] = [];
    for await (const m of new AntigravityAgentRunner('agy').run({
      tools: [],
      prompt: (async function* () {
        yield 'ext';
      })(),
      systemPrompt: '',
      cwd: tmp,
      env: {},
      maxTurns: 5,
      resume: 'c-unk',
    })) {
      ext.push(m);
    }
    expect(ext.at(-1)).toMatchObject({
      type: 'result',
      input_tokens: 50,
      output_tokens: 5,
    });
  });
});
