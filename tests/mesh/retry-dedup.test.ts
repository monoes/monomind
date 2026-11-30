import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hubCallStarting } from '../../.pi/extensions/monomind-mesh.js';
import { callWithHub, meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub, socketPathFor } from '../../packages/@monomind/cli/src/mesh/hub.js';
import { MeshStore } from '../../packages/@monomind/cli/src/mesh/store.js';
import { restartHub } from './restart-hub.js';

/**
 * A request whose reply comes too late has still been acted on. Retrying it must not deliver a
 * message twice or throw away the messages an inbox read already marked as read (#862).
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'mesh-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
async function startHub(dir: string) {
  const hub = await MeshHub.start({ dir, host: 'h', isAlive: () => true });
  cleanups.push(() => hub.stop());
  return hub;
}

type Auth = { addr: string; key: string };
const ask = (dir: string, req: Record<string, unknown>) => meshCall(req, { dir, timeoutMs: 4000 });

/** A running hub with two agents, `alpha` and `beta`. */
async function two() {
  const dir = tmpDir();
  const hub = await startHub(dir);
  const join_ = async (sessionId: string, alias: string): Promise<Auth> => {
    const r = await ask(dir, {
      op: 'hello',
      id: sessionId,
      tier: 'session',
      runtime: 'claude-code',
      pid: 4242,
      project: 'p1',
      projectPath: '/w/p1',
      sessionId,
      alias,
    });
    return { addr: r.addr as string, key: r.key as string };
  };
  return { dir, hub, a: await join_('sa', 'alpha'), b: await join_('sb', 'beta') };
}

const send = (from: Auth, over: Record<string, unknown> = {}) => ({
  op: 'send',
  id: 'send-1',
  ...from,
  to: 'beta',
  body: 'hello',
  ...over,
});
const unread = async (dir: string, who: Auth) =>
  (await ask(dir, { op: 'inbox', id: 'i', ...who, peek: true })).messages as Array<{
    body: string;
  }>;

/** The next call of a store method does its work, then keeps the (in-process) hub busy. */
function delayOnce(method: 'addMessage' | 'takeInbox', ms: number): void {
  const real = MeshStore.prototype[method] as (...args: unknown[]) => unknown;
  vi.spyOn(MeshStore.prototype, method).mockImplementationOnce(function (
    this: MeshStore,
    ...args: unknown[]
  ) {
    const result = real.apply(this, args);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return result as never;
  });
}

const quick = { timeoutMs: 300, retryDelayMs: 20, spawnHub: () => {} };

/** The two clients that retry: the package's own and the self-contained one in the Pi extension. */
type Client = (
  req: Record<string, unknown>,
  dir: string,
  startHub?: () => void,
) => Promise<Record<string, unknown>>;
const monomind: Client = (req, dir, startHub = () => {}) =>
  callWithHub(req, { dir, ...quick, spawnHub: startHub });
const pi: Client = (req, dir, startHub = () => {}) =>
  hubCallStarting(req, dir, dir, {
    retryDelayMs: 20,
    launch: async () => {
      startHub();
      return true;
    },
  });
/** How each client reports a send or an inbox read whose outcome it cannot know. */
const clients = [
  {
    name: 'mesh client',
    call: monomind,
    unknown: { send: 'may or may not', inbox: 'may or may not' },
  },
  { name: 'pi extension', call: pi, unknown: { send: 'may or may not', inbox: 'mesh offline' } },
];

describe.each(clients)('$name: retried requests against a delayed hub', ({ call }) => {
  it('delivers a send once and still reports its result', async () => {
    const { dir, a, b } = await two();
    delayOnce('addMessage', 900);
    const r = await call(send(a), dir);
    expect((await unread(dir, b)).map((m) => m.body)).toEqual(['hello']);
    expect(r).toMatchObject({ ok: true, to: b.addr, seq: 1 });
  });

  it('returns the messages of an inbox read whose first reply was too late', async () => {
    const { dir, a, b } = await two();
    await ask(dir, send(a, { body: 'one' }));
    await ask(dir, send(a, { body: 'two' }));
    await ask(dir, send(a, { body: 'three' }));
    delayOnce('takeInbox', 900);
    const r = await call({ op: 'inbox', id: 'i', ...b, limit: 2 }, dir);
    expect(r).toMatchObject({ ok: true, messages: [{ body: 'one' }, { body: 'two' }], more: 1 });
    expect((await unread(dir, b)).map((m) => m.body)).toEqual(['three']);
  });

  it('delivers two calls with equal content as two messages', async () => {
    const { dir, a, b } = await two();
    await call(send(a), dir);
    await call(send(a), dir);
    expect(await unread(dir, b)).toHaveLength(2);
  });
});

it('delivers once with the default client timeout too', async () => {
  const { dir, a, b } = await two();
  delayOnce('addMessage', 700);
  await callWithHub(send(a), { dir });
  expect(await unread(dir, b)).toHaveLength(1);
});

describe('hub deduplication by msgId', () => {
  const msgId = 'm'.repeat(32);

  it('applies one msgId of a sender once, even after a hub restart', async () => {
    const { dir, hub, a, b } = await two();
    const first = await ask(dir, send(a, { msgId }));
    await restartHub(hub, () => startHub(dir));
    const again = await ask(dir, send(a, { msgId, op: 'send.retry' }));
    expect(again).toMatchObject({ ok: true, seq: first.seq, to: b.addr });
    expect(await unread(dir, b)).toHaveLength(1);
  });

  it('reports the delivery even when the recipient has left since', async () => {
    const { dir, a, b } = await two();
    const first = await ask(dir, send(a, { msgId }));
    await ask(dir, { op: 'bye', id: 'b', ...b });
    expect(await ask(dir, send(a, { msgId, op: 'send.retry' }))).toMatchObject({
      ok: true,
      seq: first.seq,
    });
  });

  it('keeps the ids of different senders apart, and needs no id from older clients', async () => {
    const { dir, a, b } = await two();
    await ask(dir, send(a, { msgId }));
    await ask(dir, send(b, { msgId }));
    await ask(dir, send(a));
    await ask(dir, send(a));
    expect(await unread(dir, b)).toHaveLength(4);
  });
});

it('adds the id columns to a database from an older hub, keeping its messages', async () => {
  const file = join(tmpDir(), 'mesh.db');
  const { default: Database } = (await import('better-sqlite3')) as unknown as {
    default: new (f: string) => { exec(sql: string): void; close(): void };
  };
  const old = new Database(file);
  old.exec(`CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL,
    kind TEXT NOT NULL, body TEXT NOT NULL, reply_to INTEGER, ts INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0);
    INSERT INTO messages (from_addr, to_addr, kind, body, ts) VALUES ('a', 'b', 'say', 'kept', 1)`);
  old.close();
  const store = await MeshStore.open(file);
  cleanups.push(() => store.close());
  const seq = store.addMessage('a', 'b', 'say', 'new', 2, undefined, 'id-1');
  expect(store.sentAs('a', 'id-1')).toEqual({ seq, to: 'b' });
  expect(store.takeInbox('b', 5, false, 'id-2').messages.map((m) => m.body)).toEqual([
    'kept',
    'new',
  ]);
  expect(store.takeInbox('b', 5, false, 'id-2').messages).toHaveLength(2);
});

/**
 * A hub from before msgId: it drops fields it does not know and answers `invalid` to an unknown
 * op. It takes `send` and `inbox` requests but never answers them in time.
 */
async function olderHub(dir: string, received: string[]) {
  const server = createServer((s) => {
    s.setEncoding('utf8');
    s.on('error', () => {});
    s.on('data', (line: string) => {
      const req = JSON.parse(line) as { op: string; id: string };
      received.push(req.op);
      if (req.op === 'send' || req.op === 'inbox') return;
      s.write(`${JSON.stringify({ id: req.id, ok: false, error: 'invalid' })}\n`);
    });
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(socketPathFor(dir), () => resolve()));
}

describe.each(clients)('$name against an older hub', ({ call, unknown }) => {
  const fake = { addr: 'h/p1/sa', key: 'k' };

  it.each(['send', 'inbox'] as const)('does not have a %s applied a second time', async (op) => {
    const dir = tmpDir();
    const received: string[] = [];
    await olderHub(dir, received);
    const req = op === 'send' ? send(fake) : { op, id: 'i', ...fake };
    await expect(call(req, dir)).rejects.toThrow(unknown[op]);
    expect(received).toEqual([op, `${op}.retry`]);
  });

  it('sends the plain op when no earlier attempt reached a hub', async () => {
    const dir = tmpDir();
    const received: string[] = [];
    let up: Promise<void> | undefined;
    const startHub = () => {
      up ??= olderHub(dir, received);
    };
    await expect(call(send(fake), dir, startHub)).rejects.toThrow(unknown.send);
    await up;
    expect(received).toEqual(['send', 'send.retry']);
  });
});
