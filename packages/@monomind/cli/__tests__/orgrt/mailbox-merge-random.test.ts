// Seeded comparison of merged and one-by-one delivery through the real session loop: random turn endings,
// lazy and read-ahead runners, restarts as the daemon does them.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from '../../src/__tests__/tmp-track.js';
import type { AgentMessage, AgentRunArgs, AgentRunner } from '../../src/orgrt/agent-runner.js';
import { OrgBus } from '../../src/orgrt/bus.js';
import { Mailbox, type StreamOptions } from '../../src/orgrt/mailbox.js';
import { PolicyEngine } from '../../src/orgrt/policy.js';
import { runAgentSession } from '../../src/orgrt/session.js';
import { OrgDefSchema } from '../../src/orgrt/types.js';
import { deliveredMessages } from './support/delivered.js';

class OneByOne extends Mailbox {
  override stream(sessionId = '', opts: StreamOptions = {}) {
    return super.stream(sessionId, { ...opts, mergeQueued: false });
  }
}

const ENDINGS = ['no-result', 'throw', 'max-throw', 'max-sid', 'max-nosid'] as const;
type Ending = (typeof ENDINGS)[number];
/** How far past the message it is working on the runner reads. */
const DEPTHS = { lazy: 0, ahead: 1, eager: Number.POSITIVE_INFINITY };

/** What happens the first time each message is worked on, and what arrives meanwhile. */
function script(seed: number, midTurnMail: boolean) {
  let s = seed;
  const rnd = (n: number) => {
    s = (s * 48271) % 2147483647;
    return s % n;
  };
  const ids: string[] = [];
  const ending = new Map<string, Ending>();
  const arrivals = new Map<string, string[]>();
  const make = () => {
    const id = `mail-${ids.length + arrivalsCount()}`;
    if (rnd(10) < 4) ending.set(id, ENDINGS[rnd(ENDINGS.length)]);
    return id;
  };
  const arrivalsCount = () => [...arrivals.values()].reduce((n, a) => n + a.length, 0);
  for (let i = 2 + rnd(4); i > 0; i--) ids.push(make());
  if (midTurnMail) {
    for (const id of ids) {
      if (rnd(3) > 0) continue;
      const more: string[] = [];
      arrivals.set(id, more);
      for (let i = 1 + rnd(3); i > 0; i--) more.push(make());
    }
  }
  return { ids, ending, arrivals };
}

async function run(seed: number, depth: number, mb: Mailbox, midTurnMail: boolean) {
  const { ids, ending, arrivals } = script(seed, midTurnMail);
  const order = [...ids];
  const done: string[] = [];
  const lastInMerge = new Map<string, boolean>();
  for (const id of ids) mb.push(id);
  const tick = () => new Promise((r) => setImmediate(r));

  const runner: AgentRunner = {
    async *run(args: AgentRunArgs): AsyncIterable<AgentMessage> {
      const it = args.prompt[Symbol.asyncIterator]();
      const buffer: string[] = [];
      let finished = false;
      let dead = false;
      let pulling: Promise<void> | undefined;
      let known = args.resume !== undefined; // the session has an id to resume
      const pull = (): Promise<void> =>
        (pulling ??= it.next().then((r) => {
          pulling = undefined;
          if (r.done) {
            finished = true;
            return;
          }
          const content = String(r.value.message.content);
          const parts = deliveredMessages(content);
          for (const p of parts) lastInMerge.set(p, parts.length > 1);
          buffer.push(content);
          fill();
        }));
      const fill = () => {
        if (!dead && !finished && buffer.length < depth) void pull();
      };
      try {
        while (true) {
          if (!buffer.length) {
            if (finished) return;
            if (mb.queuedCount === 0) mb.close();
            await pull();
            if (!buffer.length) return;
          }
          const parts = deliveredMessages(buffer.shift()!);
          fill();
          await tick();
          const bad = parts.find((p) => ending.has(p));
          const end = bad ? ending.get(bad)! : 'ok';
          if (bad) ending.delete(bad);
          for (const p of parts) {
            for (const id of arrivals.get(p) ?? []) {
              order.push(id);
              mb.push(id);
            }
            arrivals.delete(p);
          }
          await tick();
          // Until some message carries a session id there is nothing to resume.
          const session = end === 'max-nosid' ? undefined : 's1';
          known ||= session !== undefined;
          yield { type: 'assistant', text: 'working', session_id: session };
          const mail = parts.filter((p) => p.startsWith('mail-'));
          if (end === 'ok') {
            done.push(...mail);
            yield { type: 'result', subtype: 'success', session_id: 's1' };
            continue;
          }
          if (end === 'throw') throw new Error('provider went away');
          if (end === 'max-throw') throw new Error('Reached maximum number of turns (40)');
          if (end === 'max-sid') {
            done.push(...mail); // the resumed conversation holds it
            yield { type: 'result', subtype: 'error_max_turns', session_id: 's1' };
          }
          if (end === 'max-nosid') {
            if (known) done.push(...mail);
            yield { type: 'result', subtype: 'error_max_turns' };
          }
          return;
        }
      } finally {
        dead = true;
      }
    },
  };

  const root = mkdtempSync(join(tmpdir(), 'mb-rnd-'));
  const bus = new OrgBus('o', 'r', root);
  const def = OrgDefSchema.parse({
    name: 'o',
    goal: 'g',
    run_config: { idle_minutes: 0 },
    roles: [{ id: 'boss', title: 'Boss', type: 'boss', reports_to: null }],
  });
  let resume: string | undefined;
  let ended = false;
  for (let restarts = 0; restarts < 40 && !ended; restarts++) {
    try {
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
        resumeSessionId: resume,
        onSessionId: (id) => {
          resume = id;
        },
      });
      ended = true;
    } catch {
      mb.detach(); // what the daemon's restart path does
      mb.reclaimInFlight();
    }
  }
  await bus.flush();
  return { ended, order, done, lost: order.filter((id) => !done.includes(id)), lastInMerge };
}

describe('merged delivery against one-by-one delivery, seeded', () => {
  for (const [name, depth] of Object.entries(DEPTHS)) {
    it(`${name} runner: nothing extra lost, order kept, always ends`, async () => {
      const failures: string[] = [];
      for (let seed = 1; seed <= 12; seed++) {
        for (const midTurnMail of [false, true]) {
          const merged = await run(seed, depth, new Mailbox(), midTurnMail);
          const tag = `seed ${seed}${midTurnMail ? ' mid-turn' : ''}`;
          if (!merged.ended) failures.push(`${tag}: did not end`);
          const inOrder = merged.order.filter((id) => merged.done.includes(id));
          const firstDone = [...new Set(merged.done)];
          if (String(firstDone) !== String(inOrder)) failures.push(`${tag}: order ${firstDone}`);
          if (firstDone.length !== merged.done.length)
            failures.push(`${tag}: done twice ${merged.done}`);
          const dropped = merged.lost.filter((id) => merged.lastInMerge.get(id));
          if (dropped.length) failures.push(`${tag}: merged batch dropped ${dropped}`);
          if (midTurnMail) continue; // arrival timing differs between the two runs
          const single = await run(seed, depth, new OneByOne(), false);
          const extra = merged.lost.filter((id) => !single.lost.includes(id));
          if (extra.length) failures.push(`${tag}: lost ${extra}, kept one by one`);
        }
      }
      expect(failures).toEqual([]);
    }, 60_000);
  }
});
