import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { appendNote } from '../../src/orgrt/notes.js';
import { MAX_PACKET_CHARS } from '../../src/orgrt/packet.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { SessionCounters } from '../../src/orgrt/session-cap.js';
import { runAgentSession } from '../../src/orgrt/session.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

const dir = () => mkdtempSync(join(tmpdir(), 'mb-caps-'));

const makeDef = (context: Record<string, unknown>) =>
  OrgDefSchema.parse({
    name: 'o',
    goal: 'g',
    run_config: { idle_minutes: 0, context },
    roles: [
      { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
      { id: 'w', title: 'Worker', type: 'specialist', reports_to: 'boss' },
    ],
  });

async function runWith(opts: {
  context: Record<string, unknown>;
  messages: string[];
  runDir?: string;
  orgDir?: string;
}) {
  const runDir = opts.runDir ?? dir();
  const bus = new OrgBus('o', 'r', runDir);
  const mailbox = new Mailbox();
  for (const m of opts.messages) mailbox.push(m);

  const queries: { messages: string[] }[] = [];
  const runner: AgentRunner = {
    async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
      const q = { messages: [] as string[] };
      queries.push(q);
      for await (const m of args.prompt) {
        q.messages.push(String(m.message.content));
        yield { type: 'assistant', text: 'ok', session_id: `s-${queries.length}`, input_tokens: 10, output_tokens: 0 };
        yield { type: 'result', subtype: 'success', session_id: `s-${queries.length}`, input_tokens: 10, output_tokens: 0 };
        if (mailbox.queuedCount === 0) mailbox.close();
      }
    },
  };

  const def = makeDef(opts.context);
  await runAgentSession({
    org: 'o',
    role: def.roles[1],
    bus,
    policy: new PolicyEngine('w', { maxUsd: 5 }, bus, '/work'),
    mailbox,
    cwd: '/work',
    orgDir: opts.orgDir,
    def,
    deliver: async () => 'ok',
    listTasks: () => JSON.stringify([{ id: 't1', title: 'Alpha', assignee: 'w', status: 'in_progress' }]),
    runner,
  });
  return { queries, runDir };
}

describe('Finding 4 — session task cap admits merged parts one by one', () => {
  it('session_cap.tasks: 1 keeps [task:t2] queued instead of merging it with [task:t1]', async () => {
    const { queries, runDir } = await runWith({
      context: { session_cap: { tasks: 1 } },
      messages: ['[task:t1] Alpha', '[task:t2] Beta'],
    });
    expect(queries).toHaveLength(2);
    expect(queries[0].messages).toEqual(['[task:t1] Alpha']);
    expect(queries[1].messages[0]).toContain('[task:t2] Beta');
    expect(queries[1].messages[0]).toMatch(/^You are continuing after a session rotation/);
    expect(new SessionCounters(runDir, 'w', '_role').state.tasks).toEqual(['t2']);
  });

  it('merges a reminder for the same task id but stops before a new task id past the cap', async () => {
    const { queries } = await runWith({
      context: { session_cap: { tasks: 1 } },
      messages: ['[task:t1] Alpha', '[task:t1] STILL OPEN — Alpha', '[task:t2] Beta'],
    });
    expect(queries).toHaveLength(2);
    expect(queries[0].messages).toHaveLength(1);
    expect(queries[0].messages[0]).toContain('[task:t1] Alpha');
    expect(queries[0].messages[0]).toContain('[task:t1] STILL OPEN — Alpha');
    expect(queries[0].messages[0]).not.toContain('[task:t2]');
    expect(queries[1].messages[0]).toContain('[task:t2] Beta');
  });

  it('session_cap.tasks: 2 merges the first two distinct tasks and leaves the third queued', async () => {
    const { queries } = await runWith({
      context: { session_cap: { tasks: 2 } },
      messages: ['[task:t1] A', '[task:t2] B', '[task:t3] C'],
    });
    expect(queries).toHaveLength(2);
    expect(queries[0].messages[0]).toContain('[task:t1] A');
    expect(queries[0].messages[0]).toContain('[task:t2] B');
    expect(queries[0].messages[0]).not.toContain('[task:t3]');
    expect(queries[1].messages[0]).toContain('[task:t3] C');
  });
});

describe('Finding 5 — first-packet budget preserves rotation digest and notes', () => {
  it('limits the first merged batch so a pending rotation digest and notes fit within MAX_PACKET_CHARS', async () => {
    const runDir = dir();
    const orgDir = dir();
    mkdirSync(orgDir, { recursive: true });
    appendNote(orgDir, 'w', 'Important persistent note about the repo.', 'current_state');

    // Seed a pending rotation digest on generation 1.
    const counters = new SessionCounters(runDir, 'w', '_role');
    counters.admit(['t0']);
    counters.addTokens(500);
    counters.rotate({ reason: 'tokens', cap: 400 }, 1);
    expect(counters.state.pending_rotation).toBeDefined();

    // Four 4 KB mails queued — together ~16 KB (> MAX_PACKET_CHARS 12,000).
    const mails = [1, 2, 3, 4].map(
      (i) => `[message from boss] subject: part ${i}\n\n${String(i).repeat(4_000)}`,
    );
    const { queries } = await runWith({
      context: { session_cap: { tokens: 400 }, notes: true },
      messages: mails,
      runDir,
      orgDir,
    });

    expect(queries).toHaveLength(1);
    // First message leaves room for the rotation digest and notes; remaining mails arrive in turn 2.
    expect(queries[0].messages.length).toBeGreaterThanOrEqual(2);
    const first = queries[0].messages[0];
    expect(first.length).toBeLessThanOrEqual(MAX_PACKET_CHARS);
    expect(first).toContain('You are continuing after a session rotation (generation 1)');
    expect(first).toContain('Important persistent note about the repo.');
    // Digest was really delivered, so pending_rotation is now cleared.
    expect(new SessionCounters(runDir, 'w', '_role').state.pending_rotation).toBeUndefined();
    // Every one of the 4 mails was delivered across the turns, in order.
    const all = queries[0].messages.join('\n');
    for (const i of [1, 2, 3, 4]) expect(all).toContain(`subject: part ${i}`);
  });

  it('does not clear pending_rotation when a single oversized message leaves no room for the digest', async () => {
    const runDir = dir();
    const counters = new SessionCounters(runDir, 'w', '_role');
    counters.admit(['t0']);
    counters.addTokens(500);
    counters.rotate({ reason: 'tokens', cap: 400 }, 1);

    const huge = `[message from boss] subject: huge\n\n${'X'.repeat(MAX_PACKET_CHARS)}`;
    const { queries } = await runWith({
      context: { session_cap: { tokens: 400 } },
      messages: [huge],
      runDir,
    });

    expect(queries).toHaveLength(1);
    expect(queries[0].messages).toEqual([huge]);
    // Because the digest could not fit (empty), pending_rotation must NOT be cleared.
    expect(new SessionCounters(runDir, 'w', '_role').state.pending_rotation).toBeDefined();
  });
});
