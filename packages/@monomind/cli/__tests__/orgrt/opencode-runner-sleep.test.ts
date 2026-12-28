/** The OpenCode turn timeout counts time awake, not time the computer slept. */
import { describe, expect, it, vi } from 'vitest';

function makeEventStream() {
  // The real server greets every new event stream.
  const queue: unknown[] = [{ type: 'server.connected', properties: {} }];
  const waiters: Array<(r: IteratorResult<unknown>) => void> = [];
  const stream = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next(): Promise<IteratorResult<unknown>> {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
  return {
    stream,
    push(ev: unknown) {
      const w = waiters.shift();
      if (w) w({ value: ev, done: false });
      else queue.push(ev);
    },
  };
}

const events = vi.hoisted(() => ({ prompt: vi.fn(), subscribe: vi.fn() }));
vi.mock('../../src/utils/optional-deps.js', () => ({
  ensureOptionalDependency: async () => ({
    createOpencodeClient: () => ({
      session: { create: async () => ({ data: { id: 's' } }), promptAsync: events.prompt },
      event: { subscribe: events.subscribe },
    }),
  }),
}));

import { OpencodeAgentRunner } from '../../src/orgrt/opencode-runner.js';

function textPartUpdated(sessionID: string, messageID: string, partID: string, text: string) {
  return { type: 'message.part.updated', properties: { part: { id: partID, sessionID, messageID, type: 'text', text } } };
}

function assistantMessageCreated(sessionID: string, messageID: string) {
  return {
    type: 'message.updated',
    properties: { info: { id: messageID, sessionID, role: 'assistant', time: { created: Date.now() }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } },
  };
}

function assistantMessageCompleted(
  sessionID: string,
  messageID: string,
  usage: { input: number; output: number },
  cost = 0,
) {
  return {
    type: 'message.updated',
    properties: {
      info: {
        id: messageID,
        sessionID,
        role: 'assistant',
        time: { created: Date.now(), completed: Date.now() },
        tokens: { input: usage.input, output: usage.output, reasoning: 0, cache: { read: 0, write: 0 } },
        cost,
      },
    },
  };
}

/** A round whose reply has started and then waits for the server. */
async function waiting() {
  vi.useFakeTimers();
  const es = makeEventStream();
  events.subscribe.mockResolvedValue({ stream: es.stream });
  events.prompt.mockReset().mockImplementation(async () => {
    es.push(assistantMessageCreated('s', 'm1'));
  });
  const done = (async () => {
    const texts: (string | undefined)[] = [];
    const run = new OpencodeAgentRunner('http://127.0.0.1:1').run({
      tools: [],
      prompt: (async function* () {
        yield 'do work';
      })(),
      systemPrompt: 'test role',
      cwd: process.cwd(),
      env: {},
      maxTurns: 5,
    });
    for await (const m of run) texts.push(m.text);
    return texts;
  })();
  done.catch(() => {});
  // The runner's imports take real time; wait until it has prompted and reads events.
  await vi.waitFor(() => expect(events.prompt).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(1_000);
  return { es, done };
}

describe('OpencodeAgentRunner round timeout across a host sleep', () => {
  it('a sleep longer than the turn timeout does not end the turn', async () => {
    try {
      const { es, done } = await waiting();
      vi.setSystemTime(Date.now() + 3 * 3_600_000);
      await vi.advanceTimersByTimeAsync(10_000);
      es.push(textPartUpdated('s', 'm1', 'p1', 'after the wake'));
      es.push(assistantMessageCompleted('s', 'm1', { input: 1, output: 1 }));
      await vi.advanceTimersByTimeAsync(10);
      expect(await done).toContain('after the wake');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a server silent for the whole timeout after the wake still ends it', async () => {
    try {
      const { done } = await waiting();
      vi.setSystemTime(Date.now() + 3 * 3_600_000);
      await vi.advanceTimersByTimeAsync(2 * 3_600_000 + 60_000);
      await expect(done).rejects.toThrow(/turn timeout/);
    } finally {
      vi.useRealTimers();
    }
  });
});
