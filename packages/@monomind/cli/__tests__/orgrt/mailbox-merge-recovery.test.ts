import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { Mailbox, parseMergedMessages } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { BUDGET_STOP_SUBTYPE } from '../../src/orgrt/runner-usage.js';
import { runAgentSession } from '../../src/orgrt/session.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';

const dir = () => mkdtempSync(join(tmpdir(), 'mb-rec-'));

const unwrap = (msg: string): string[] => parseMergedMessages(msg) ?? [msg];

const roleDef = (extraRunConfig: Record<string, unknown> = {}) =>
  OrgDefSchema.parse({
    name: 'o',
    goal: 'g',
    run_config: { idle_minutes: 0, ...extraRunConfig },
    roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
  });

const THREE = ['mail-A', 'mail-B', 'mail-C'];

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return pred();
}

let daemon: OrgDaemon | undefined;
afterEach(async () => {
  await daemon?.stopAll();
  daemon = undefined;
});

describe('merged batch recovery across every turn ending', () => {
  it('1. success: delivers all 3 once and never redelivers on a later crash', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const seen: string[] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        call++;
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        if (first.done) return;
        seen.push(String(first.value.message.content));
        yield { type: 'assistant', text: 'ok', session_id: 's1' };
        yield { type: 'result', subtype: 'success', session_id: 's1', input_tokens: 1, output_tokens: 1 };
        if (call === 1) throw new Error('teardown glitch after result');
      },
    };
    const def = roleDef();
    await expect(
      runAgentSession({
        org: 'o',
        role: def.roles[0],
        bus,
        policy: new PolicyEngine('boss', {}, bus, '/work'),
        mailbox: mb,
        cwd: '/work',
        def,
        deliver: async () => 'ok',
        runner,
      }),
    ).rejects.toThrow('teardown glitch');

    mb.reclaimInFlight();
    expect(mb.serialize().queue).toEqual([]);
    expect(seen.flatMap(unwrap)).toEqual(THREE);
  });

  it('2a. max turns (error_max_turns result with session_id): resumes conversation without duplicating the batch', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const seen: { resume?: string; content: string }[] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        call++;
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        if (first.done) return;
        seen.push({ resume: args.resume, content: String(first.value.message.content) });
        if (call === 1) {
          yield { type: 'assistant', text: 'partial', session_id: 's-keep' };
          yield { type: 'result', subtype: 'error_max_turns', session_id: 's-keep' };
        } else {
          yield { type: 'assistant', text: 'finished', session_id: 's-keep' };
          yield { type: 'result', subtype: 'success', session_id: 's-keep' };
          mb.close();
        }
      },
    };
    const def = roleDef();
    await runAgentSession({
      org: 'o',
      role: def.roles[0],
      bus,
      policy: new PolicyEngine('boss', {}, bus, '/work'),
      mailbox: mb,
      cwd: '/work',
      def,
      deliver: async () => 'ok',
      runner,
    });

    expect(seen).toHaveLength(2);
    expect(seen[0].resume).toBeUndefined();
    expect(unwrap(seen[0].content)).toEqual(THREE);
    expect(seen[1].resume).toBe('s-keep');
    expect(seen[1].content).toMatch(/^\[system:turn-continue\]/);
    expect(seen[1].content).not.toContain('mail-A');
  });

  it('2b. max turns (thrown error, fresh session): reclaims all 3 in order and delivers one at a time', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const calls: string[][] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        call++;
        const mine: string[] = [];
        calls.push(mine);
        for await (const m of args.prompt) {
          const content = String(m.message.content);
          mine.push(content);
          if (call === 1) throw new Error('Reached maximum number of turns (40)');
          yield { type: 'assistant', text: 'ok', session_id: `s-${call}` };
          yield { type: 'result', subtype: 'success', session_id: `s-${call}` };
          if (mine.length === 3) mb.close();
        }
      },
    };
    const def = roleDef();
    await runAgentSession({
      org: 'o',
      role: def.roles[0],
      bus,
      policy: new PolicyEngine('boss', {}, bus, '/work'),
      mailbox: mb,
      cwd: '/work',
      def,
      deliver: async () => 'ok',
      runner,
    });

    expect(calls).toHaveLength(2);
    expect(unwrap(calls[0][0])).toEqual(THREE);
    // Fresh retry delivers each reclaimed message one at a time, in order.
    expect(calls[1]).toEqual(THREE);
  });

  it('2c. max turns (repeated error_max_turns without session_id): splits merged batch once and bounds retries without looping forever', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const seen: string[] = [];
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        if (first.done) return;
        seen.push(String(first.value.message.content));
        // Always hits max turns with no session_id (cannot resume).
        yield { type: 'result', subtype: 'error_max_turns' };
      },
    };
    const def = roleDef();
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
    });
    // Wait until the loop parks (bounded continuations exhausted on the last single message).
    expect(await waitUntil(() => mb.awaitingMail, 5_000)).toBe(true);
    mb.close();
    await done;

    // Merged batch of 3 failed once -> split into single deliveries mail-A, mail-B, mail-C,
    // each real message delivered once (no redelivery), and bounded continuations parked cleanly.
    expect(unwrap(seen[0])).toEqual(THREE);
    expect(seen.slice(1, 4)).toEqual(THREE);
    expect(seen.slice(4).every((m) => m.startsWith(Mailbox.CONTINUE_PREFIX))).toBe(true);
    expect(seen.length).toBeLessThanOrEqual(15);
  });

  it('2d. max turns (repeated thrown error on every message): splits batch once, then singles fare as before merging', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const seen: string[] = [];
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        if (first.done) return;
        seen.push(String(first.value.message.content));
        throw new Error('Reached maximum number of turns (40)');
      },
    };
    const def = roleDef();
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
    });
    expect(await waitUntil(() => mb.awaitingMail, 5_000)).toBe(true);
    mb.close();
    await done;

    expect(unwrap(seen[0])).toEqual(THREE);
    expect(seen.slice(1, 4)).toEqual(THREE);
    expect(seen.slice(4).every((m) => m.startsWith(Mailbox.CONTINUE_PREFIX))).toBe(true);
    expect(seen.length).toBeLessThanOrEqual(15);
  });

  it('3. stale resume (role scope): reclaims all 3 in order and delivers one at a time to the fresh session', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const seenByCall: { resume?: string; msgs: string[] }[] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        call++;
        const rec: { resume?: string; msgs: string[] } = { resume: args.resume, msgs: [] };
        seenByCall.push(rec);
        for await (const m of args.prompt) {
          rec.msgs.push(String(m.message.content));
          if (call === 1) throw new Error('session not found');
          yield { type: 'assistant', text: 'ok', session_id: 's-fresh' };
          yield { type: 'result', subtype: 'success', session_id: 's-fresh' };
          if (rec.msgs.length === 3) mb.close();
        }
      },
    };
    const def = roleDef();
    await runAgentSession({
      org: 'o',
      role: def.roles[0],
      bus,
      policy: new PolicyEngine('boss', {}, bus, '/work'),
      mailbox: mb,
      cwd: '/work',
      def,
      deliver: async () => 'ok',
      runner,
      resumeSessionId: 'stale-checkpoint-sid',
    });

    expect(seenByCall).toHaveLength(2);
    expect(seenByCall[0].resume).toBe('stale-checkpoint-sid');
    expect(unwrap(seenByCall[0].msgs[0])).toEqual(THREE);
    expect(seenByCall[1].resume).toBeUndefined();
    expect(seenByCall[1].msgs).toEqual(THREE);
  });

  it('4a. process fault WITH session_id: resumes conversation without duplicating the batch', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const FAULT = "bwrap: Can't create file at /org/.gitconfig: Read-only file system";
    const calls: { resume?: string; first: string }[] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        call++;
        const it = args.prompt[Symbol.asyncIterator]();
        const first = await it.next();
        if (first.done) return;
        calls.push({ resume: args.resume, first: String(first.value.message.content) });
        if (call === 1) {
          yield { type: 'tool_result', tool: 'Bash', text: FAULT, session_id: 's-fault' };
          yield { type: 'tool_result', tool: 'Bash', text: FAULT, session_id: 's-fault' };
          yield { type: 'result', subtype: 'success', session_id: 's-fault' };
        } else {
          yield { type: 'assistant', text: 'recovered', session_id: 's-fault' };
          yield { type: 'result', subtype: 'success', session_id: 's-fault' };
          mb.close();
        }
      },
    };
    const def = roleDef();
    await runAgentSession({
      org: 'o',
      role: def.roles[0],
      bus,
      policy: new PolicyEngine('boss', {}, bus, '/work'),
      mailbox: mb,
      cwd: '/work',
      def,
      deliver: async () => 'ok',
      runner,
    });

    expect(calls).toHaveLength(2);
    expect(unwrap(calls[0].first)).toEqual(THREE);
    expect(calls[1].resume).toBe('s-fault');
    expect(calls[1].first).toMatch(/^\[system:turn-continue\]/);
    expect(calls[1].first).not.toContain('mail-A');
  });

  it('4b. process fault WITHOUT session_id: reclaims all 3 in order and delivers one at a time', async () => {
    const bus = new OrgBus('o', 'r', dir());
    const mb = new Mailbox();
    for (const m of THREE) mb.push(m);
    const FAULT = "bwrap: Can't create file at /org/.gitconfig: Read-only file system";
    const seenByCall: string[][] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        call++;
        const mine: string[] = [];
        seenByCall.push(mine);
        for await (const m of args.prompt) {
          mine.push(String(m.message.content));
          if (call === 1) {
            yield { type: 'tool_result', tool: 'Bash', text: FAULT };
            yield { type: 'tool_result', tool: 'Bash', text: FAULT };
            return;
          }
          yield { type: 'assistant', text: 'ok', session_id: 's-new' };
          yield { type: 'result', subtype: 'success', session_id: 's-new' };
          if (mine.length === 3) mb.close();
        }
      },
    };
    const def = roleDef();
    await runAgentSession({
      org: 'o',
      role: def.roles[0],
      bus,
      policy: new PolicyEngine('boss', {}, bus, '/work'),
      mailbox: mb,
      cwd: '/work',
      def,
      deliver: async () => 'ok',
      runner,
    });

    expect(seenByCall).toHaveLength(2);
    expect(unwrap(seenByCall[0][0])).toEqual(THREE);
    expect(seenByCall[1].slice(0, 3)).toEqual(THREE);
    // The restart notice follows the batch, as it follows queued mail.
    expect(seenByCall[1][3]).toMatch(/^\[system:turn-continue\]/);
  });

  it('5. abort: external abort ends cleanly without retrying or duplicating', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(join(root, '.monomind/orgs/o.json'), JSON.stringify(roleDef()));
    const pulled: string[] = [];
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const m of args.prompt) {
          pulled.push(String(m.message.content));
          if (pulled.length === 1) {
            yield { type: 'assistant', text: 'boot', session_id: 's1' };
            yield { type: 'result', subtype: 'success', session_id: 's1' };
            continue;
          }
          await new Promise<void>((_, reject) => {
            args.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
      },
    };
    daemon = new OrgDaemon(root, { runner, forward: false, stopWaitMs: 300 });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => pulled.length === 1)).toBe(true);
    const bossMb = running.agents.get('boss')!.mailbox;
    for (const m of THREE) bossMb.push(m);
    expect(await waitUntil(() => pulled.length === 2)).toBe(true);
    expect(unwrap(pulled[1])).toEqual(THREE);

    await daemon.stopOrg('o');
    expect(running.agents.get('boss')!.status).toBe('ended');
    expect(pulled).toHaveLength(2);
  });

  it('6a. content error: poison message splits the failed batch so good messages succeed and poison is bounded', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(join(root, '.monomind/orgs/o.json'), JSON.stringify(roleDef()));
    const delivered: string[] = [];
    const succeeded: string[] = [];
    let bootDone = false;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const m of args.prompt) {
          const text = String(m.message.content);
          if (!bootDone) {
            bootDone = true;
            yield { type: 'assistant', text: 'boot', session_id: 's1' };
            yield { type: 'result', subtype: 'success', session_id: 's1' };
            continue;
          }
          delivered.push(text);
          if (text.includes('POISON')) {
            throw new Error('400 invalid content block');
          }
          succeeded.push(text);
          yield { type: 'assistant', text: 'ok', session_id: 's1' };
          yield { type: 'result', subtype: 'success', session_id: 's1' };
        }
      },
    };
    daemon = new OrgDaemon(root, {
      runner,
      forward: false,
      stopWaitMs: 200,
      crashBackoffsMs: [5, 5],
    });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => bootDone)).toBe(true);
    const bossMb = running.agents.get('boss')!.mailbox;
    bossMb.push('good-1');
    bossMb.push('POISON-2');
    bossMb.push('good-3');

    expect(await waitUntil(() => succeeded.includes('good-3'))).toBe(true);
    // First attempt tried the merged batch of 3, failed on POISON-2, split to one-by-one:
    // good-1 succeeded alone; POISON-2 failed alone, then fared as any single message does
    // (the resumed session fails before replying, so a fresh one takes over).
    expect(unwrap(delivered[0])).toEqual(['good-1', 'POISON-2', 'good-3']);
    expect(succeeded).toEqual(['good-1', 'good-3']);
    expect(delivered.slice(1)).toEqual(['good-1', 'POISON-2', 'POISON-2', 'good-3']);
  });

  it('6b. fatal auth error: reclaims all 3 in order and stops without retrying', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(join(root, '.monomind/orgs/o.json'), JSON.stringify(roleDef()));
    let bootDone = false;
    let attempts = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const _m of args.prompt) {
          if (!bootDone) {
            bootDone = true;
            yield { type: 'assistant', text: 'boot', session_id: 's1' };
            yield { type: 'result', subtype: 'success', session_id: 's1' };
            continue;
          }
          attempts++;
          const err = Object.assign(new Error('401 unauthorized'), { fatal: true });
          throw err;
        }
      },
    };
    daemon = new OrgDaemon(root, { runner, forward: false, stopWaitMs: 200, crashBackoffsMs: [5, 5] });
    const running = await daemon.startOrg('o');
    expect(await waitUntil(() => bootDone)).toBe(true);
    const bossMb = running.agents.get('boss')!.mailbox;
    for (const m of THREE) bossMb.push(m);
    expect(await waitUntil(() => running.agents.get('boss')!.status === 'crashed')).toBe(true);
    expect(attempts).toBe(1);
    expect(bossMb.serialize().queue).toEqual(THREE);
  });

  it('7. compaction: internal compaction request never merges with 3 queued messages', async () => {
    const mb = new Mailbox();
    const compactReq = '[system: context compaction] <<<SUMMARY deadbeef>>>';
    mb.pushInternal(compactReq);
    for (const m of THREE) mb.push(m);
    mb.close();

    const yielded: string[] = [];
    for await (const msg of mb.stream('s1', { mergeQueued: true })) {
      yielded.push(msg.message.content);
    }
    expect(yielded).toHaveLength(2);
    expect(yielded[0]).toBe(compactReq);
    expect(unwrap(yielded[1])).toEqual(THREE);
  });

  it('8. rotation: queued messages past a token-cap rotation stay in order for the fresh generation', async () => {
    const runDir = dir();
    const bus = new OrgBus('o', 'r', runDir);
    const mb = new Mailbox();
    mb.push('first-turn');
    const gens: string[][] = [];
    let call = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const g: string[] = [];
        gens.push(g);
        const myCall = ++call;
        for await (const m of args.prompt) {
          g.push(String(m.message.content));
          if (myCall === 1) {
            // Queue 3 messages while turn 1 crosses the token cap.
            for (const q of THREE) mb.push(q);
            yield { type: 'assistant', text: 'ok', session_id: 's1', input_tokens: 500, output_tokens: 0 };
            yield { type: 'result', subtype: 'success', session_id: 's1', input_tokens: 500, output_tokens: 0 };
          } else {
            yield { type: 'assistant', text: 'ok', session_id: 's2', input_tokens: 10, output_tokens: 0 };
            yield { type: 'result', subtype: 'success', session_id: 's2', input_tokens: 10, output_tokens: 0 };
            mb.close();
          }
        }
      },
    };
    const def = roleDef({ context: { session_cap: { tokens: 200 } } });
    await runAgentSession({
      org: 'o',
      role: def.roles[0],
      bus,
      policy: new PolicyEngine('boss', {}, bus, '/work'),
      mailbox: mb,
      cwd: '/work',
      def,
      deliver: async () => 'ok',
      runner,
    });

    expect(gens).toHaveLength(2);
    expect(gens[0]).toEqual(['first-turn']);
    expect(gens[1].flatMap((x) => {
      const idx = x.indexOf('[system:batched-delivery');
      return idx >= 0 ? unwrap(x.slice(idx)) : [x];
    })).toEqual(THREE);
  });

  it('9. forced respawn: in-flight merged batch of 3 is reclaimed in order and delivered to replacement', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/o.json'),
      JSON.stringify({
        name: 'o',
        goal: 'g',
        run_config: {
          idle_minutes: 0,
          max_role_respawns: 2,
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
    let workerCall = 0;
    const runner: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        const isWorker = args.env.MONOMIND_ROLE_ID === 'worker';
        if (!isWorker) {
          for await (const _m of args.prompt) {
            yield { type: 'assistant', text: 'boss', session_id: 'b1' };
            yield { type: 'result', subtype: 'success', session_id: 'b1' };
          }
          return;
        }
        const myCall = ++workerCall;
        const mine: string[] = [];
        workerSeen.push(mine);
        for await (const m of args.prompt) {
          mine.push(String(m.message.content));
          if (myCall === 1) {
            // Hang mid-turn on the 3-message batch until forced respawn aborts us.
            await new Promise<void>((_, reject) => {
              args.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          }
          yield { type: 'assistant', text: 'ok', session_id: `w-${myCall}` };
          yield { type: 'result', subtype: 'success', session_id: `w-${myCall}` };
        }
      },
    };
    daemon = new OrgDaemon(root, { runner, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    // Spawn worker and queue 3 messages before it pulls.
    const wRole = running.def.roles.find((r) => r.id === 'worker')!;
    running.pendingRoles?.delete('worker');
    running.spawnRole?.(wRole);
    const wMb = running.agents.get('worker')!.mailbox;
    for (const m of THREE) wMb.push(m);
    expect(await waitUntil(() => (workerSeen[0]?.length ?? 0) === 1)).toBe(true);
    expect(unwrap(workerSeen[0][0])).toEqual(THREE);

    const res = await daemon.respawnRole('o', 'boss', {
      roleId: 'worker',
      reason: 'stuck',
      briefing: 'take over',
      gracefulTimeoutMs: 50,
    });
    expect(res.success).toBe(true);
    expect(await waitUntil(() => (workerSeen[1]?.flatMap(unwrap).filter((x) => x.startsWith('mail-')).length ?? 0) === 3)).toBe(true);
    const migrated = workerSeen[1].flatMap(unwrap).filter((x) => x.startsWith('mail-'));
    expect(migrated).toEqual(THREE);
  });

  it('10. budget closure: pre-turn budget stop preserves all 3 in order for reopen after reload', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    const write = (devTokens: number) =>
      writeFileSync(
        join(root, '.monomind/orgs/o.json'),
        JSON.stringify({
          name: 'o',
          goal: 'g',
          run_config: { idle_minutes: 0, budget_tokens: 100_000 },
          roles: [
            { id: 'boss', title: 'Boss', type: 'boss', reports_to: null },
            { id: 'dev', title: 'Dev', type: 'specialist', reports_to: 'boss', budget_tokens: devTokens },
          ],
        }),
      );
    write(100);
    const devSeen: string[][] = [];
    let devCall = 0;
    const runner: AgentRunner = {
      budgetFloorGated: true,
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        if (args.env.MONOMIND_ROLE_ID !== 'dev') {
          for await (const _m of args.prompt) {
            yield { type: 'assistant', text: 'ok', session_id: 'b1' };
            yield { type: 'result', subtype: 'success', session_id: 'b1' };
          }
          return;
        }
        const myCall = ++devCall;
        const mine: string[] = [];
        devSeen.push(mine);
        for await (const m of args.prompt) {
          mine.push(String(m.message.content));
          if (myCall === 1) {
            // Runner stopped BEFORE processing the batch due to budget floor.
            yield { type: 'result', subtype: BUDGET_STOP_SUBTYPE };
            return;
          }
          yield { type: 'assistant', text: 'ok', session_id: 'd2' };
          yield { type: 'result', subtype: 'success', session_id: 'd2' };
        }
      },
    };
    daemon = new OrgDaemon(root, { runner, forward: false, stopWaitMs: 200 });
    const running = await daemon.startOrg('o');
    const dRole = running.def.roles.find((r) => r.id === 'dev')!;
    running.pendingRoles?.delete('dev');
    running.spawnRole?.(dRole);
    const dMb = running.agents.get('dev')!.mailbox;
    for (const m of THREE) dMb.push(m);
    expect(await waitUntil(() => running.agents.get('dev')?.mailbox.closeReason === 'token-budget')).toBe(true);

    // Raise budget and reload: the unprocessed batch of 3 is preserved and delivered in order.
    write(10_000);
    daemon.reloadOrgDef('o');
    expect(await waitUntil(() => (devSeen[1]?.flatMap(unwrap).length ?? 0) === 3)).toBe(true);
    expect(devSeen[1].flatMap(unwrap)).toEqual(THREE);
  });
});
