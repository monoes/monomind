// Where merging must change nothing: a single message is recovered as before it, and mail queued behind a
// merged batch stays behind it through a role replacement.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { Mailbox } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { runAgentSession } from '../../src/orgrt/session.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { deliveredMessages } from './support/delivered.js';

const dir = () => mkdtempSync(join(tmpdir(), 'mb-par-'));
const FAULT = "bwrap: Can't create file at /org/.gitconfig: Read-only file system";

let daemon: OrgDaemon | undefined;
afterEach(async () => {
  await daemon?.stopAll();
  daemon = undefined;
});

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return pred();
}

/** One message, whose first session ends by `end`; returns every delivery made. */
async function deliveries(
  end: (args: AgentRunArgs) => AsyncGenerator<AgentMessage>,
  resumeSessionId?: string,
): Promise<string[]> {
  const root = dir();
  const bus = new OrgBus('o', 'r', root);
  const mb = new Mailbox();
  mb.push('mail-A');
  const seen: string[] = [];
  let call = 0;
  const runner: AgentRunner = {
    async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
      const first = await args.prompt[Symbol.asyncIterator]().next();
      if (first.done) return;
      seen.push(String(first.value.message.content));
      if (++call === 1) return yield* end(args);
      mb.close();
      yield { type: 'result', subtype: 'success', session_id: 's2' };
    },
  };
  const def = OrgDefSchema.parse({
    name: 'o',
    goal: 'g',
    run_config: { idle_minutes: 0 },
    roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
  });
  const done = runAgentSession({
    org: 'o',
    role: def.roles[0],
    bus,
    policy: new PolicyEngine('boss', {}, bus, '/work'),
    mailbox: mb,
    cwd: '/work',
    def,
    deliver: async () => 'ok',
    runner,
    resumeSessionId,
  });
  // A lost message leaves the next session waiting on an empty queue.
  await waitUntil(() => mb.isClosed || (mb.awaitingMail && seen.length === 1), 5_000);
  mb.close();
  await done;
  return seen;
}

describe('a single message is recovered as it was before merging', () => {
  it('thrown turn limit: the role gets the continuation, not the message again', async () => {
    const seen = await deliveries(async function* () {
      throw new Error('Reached maximum number of turns (40)');
    });
    expect(seen.map((m) => m.slice(0, 22))).toEqual(['mail-A', '[system:turn-continue]']);
  });

  it('stale checkpoint resume: the message is not delivered again', async () => {
    const seen = await deliveries(async function* () {
      throw new Error('session not found');
    }, 'stale-sid');
    expect(seen).toEqual(['mail-A']);
  });

  it('process fault before any session id: the role gets the restart notice only', async () => {
    const seen = await deliveries(async function* () {
      yield { type: 'tool_result', tool: 'Bash', text: FAULT };
      yield { type: 'tool_result', tool: 'Bash', text: FAULT };
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatch(/^\[system:turn-continue\]/);
  });
});

describe('role replacement with a merged batch in flight', () => {
  it('delivers mail queued behind the batch after it', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/o.json'),
      JSON.stringify({
        name: 'o',
        goal: 'g',
        run_config: {
          idle_minutes: 0,
          max_role_respawns: 1,
          respawn_drain_timeout_ms: 50,
          respawn_start_timeout_ms: 50,
        },
        roles: [
          { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
          { id: 'worker', title: 'Worker', type: 'specialist', reports_to: 'boss' },
        ],
      }),
    );
    const workerSeen: string[][] = [];
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const worker = args.env.MONOMIND_ROLE_ID === 'worker';
        const mine: string[] = [];
        if (worker) workerSeen.push(mine);
        const hangs = worker && workerSeen.length === 1;
        for await (const m of args.prompt) {
          mine.push(...deliveredMessages(String(m.message.content)));
          if (hangs)
            await new Promise<void>((_, reject) =>
              args.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
            );
          yield { type: 'result', subtype: 'success', session_id: 's1' };
        }
      },
    };
    daemon = new OrgDaemon(root, { runner, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    running.pendingRoles?.delete('worker');
    running.spawnRole?.(running.def.roles[1]);
    const mailbox = running.agents.get('worker')!.mailbox;
    for (const m of ['mail-A', 'mail-B', 'mail-C']) mailbox.push(m);
    expect(await waitUntil(() => workerSeen[0]?.length === 3)).toBe(true);
    mailbox.push('mail-D');

    const res = await daemon.respawnRole('o', 'boss', {
      roleId: 'worker',
      reason: 'stuck',
      briefing: 'take over',
      gracefulTimeoutMs: 50,
    });
    expect(res.success).toBe(true);
    const mail = () => (workerSeen[1] ?? []).filter((m) => m.startsWith('mail-'));
    expect(await waitUntil(() => mail().length === 4)).toBe(true);
    expect(mail()).toEqual(['mail-A', 'mail-B', 'mail-C', 'mail-D']);
  });
});
