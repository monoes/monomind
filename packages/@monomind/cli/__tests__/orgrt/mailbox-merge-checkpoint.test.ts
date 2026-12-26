import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { captureCheckpoint } from '../../src/orgrt/checkpoint.js';
import { OrgDaemon } from '../../src/orgrt/daemon.js';
import { Mailbox, parseMergedMessages } from '../../src/orgrt/mailbox.js';

const dir = () => mkdtempSync(join(tmpdir(), 'mb-ckpt-'));
const unwrap = (msg: string): string[] => parseMergedMessages(msg) ?? [msg];

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return pred();
}

const daemons: OrgDaemon[] = [];
afterEach(async () => {
  while (daemons.length) {
    await daemons.pop()!.stopAll();
  }
});

describe('Finding 2 — mid-turn checkpoint keeps merged batch ahead of queue', () => {
  it('serialize() puts an in-flight merged batch ahead of queued messages, while a single in-flight message keeps prior behavior', async () => {
    const mb = new Mailbox();
    mb.push('a');
    mb.push('b');
    mb.push('c');
    const it = mb.stream('s1', { mergeQueued: true })[Symbol.asyncIterator]();
    const first = await it.next();
    expect(unwrap(first.value.message.content)).toEqual(['a', 'b', 'c']);
    mb.push('d');

    // Merged batch in flight: all 3 appear ahead of 'd' in order.
    expect(mb.serialize().queue).toEqual(['a', 'b', 'c', 'd']);

    // Once the turn is confirmed processed, only 'd' remains.
    mb.confirmTurnProcessed();
    expect(mb.serialize().queue).toEqual(['d']);

    // Pull single message 'd' and push 'e': single in-flight behaves as before (omitted).
    const second = await it.next();
    expect(second.value.message.content).toBe('d');
    mb.push('e');
    expect(mb.serialize().queue).toEqual(['e']);
    mb.close();
  });

  it('mid-turn kill + resume from checkpoint delivers all 3 merged messages and later queued mail in order', async () => {
    const root = dir();
    mkdirSync(join(root, '.monomind/orgs'), { recursive: true });
    writeFileSync(
      join(root, '.monomind/orgs/o.json'),
      JSON.stringify({
        name: 'o',
        goal: 'g',
        run_config: { idle_minutes: 0 },
        roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
      }),
    );

    const seen1: string[] = [];
    let releaseHang: (() => void) | undefined;
    const runner1: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const m of args.prompt) {
          seen1.push(String(m.message.content));
          if (seen1.length === 1) {
            yield { type: 'assistant', text: 'boot', session_id: 's1' };
            yield { type: 'result', subtype: 'success', session_id: 's1' };
            continue;
          }
          // Stuck mid-turn on the 3-message merged batch when the daemon is killed.
          await new Promise<void>((resolve) => {
            releaseHang = resolve;
            args.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return;
        }
      },
    };

    const d1 = new OrgDaemon(root, { runner: runner1, forward: false, stopWaitMs: 200 });
    daemons.push(d1);
    const running1 = await d1.startOrg('o');
    expect(await waitUntil(() => seen1.length === 1)).toBe(true);

    const mb1 = running1.agents.get('boss')!.mailbox;
    mb1.push('mail-A');
    mb1.push('mail-B');
    mb1.push('mail-C');
    expect(await waitUntil(() => seen1.length === 2)).toBe(true);
    expect(unwrap(seen1[1])).toEqual(['mail-A', 'mail-B', 'mail-C']);

    // Another message arrives while the merged batch is still in flight.
    mb1.push('mail-D');

    // Simulate periodic checkpoint written right before a sudden kill (no graceful stop).
    const ckpt = captureCheckpoint(running1, 'running');
    expect(ckpt.roleState.boss.mailboxQueue).toEqual(['mail-A', 'mail-B', 'mail-C', 'mail-D']);
    d1.persistState('o', 'running', running1.run);

    // Tear down d1 without overwriting the mid-turn checkpoint (simulate SIGKILL).
    d1.orgs.delete('o');
    for (const slot of running1.roleSlots.values()) slot.abort?.abort();
    releaseHang?.();
    d1.releaseDaemonLock('o');
    const wd = d1.watchdogs.get('o');
    if (wd) clearInterval(wd);
    d1.checkpointTimers.get('o')?.();
    d1.leadWatches.get('o')?.();

    // Fresh daemon resumes from the mid-turn checkpoint.
    const seen2: string[] = [];
    const runner2: AgentRunner = {
      async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
        for await (const m of args.prompt) {
          seen2.push(String(m.message.content));
          yield { type: 'assistant', text: 'ok', session_id: 's2' };
          yield { type: 'result', subtype: 'success', session_id: 's2' };
        }
      },
    };
    const d2 = new OrgDaemon(root, { runner: runner2, forward: false, stopWaitMs: 200 });
    daemons.push(d2);
    await d2.startOrg('o', undefined, { resume: true });
    expect(await waitUntil(() => seen2.flatMap(unwrap).length >= 4)).toBe(true);
    expect(seen2.flatMap(unwrap)).toEqual(['mail-A', 'mail-B', 'mail-C', 'mail-D']);
  });
});
