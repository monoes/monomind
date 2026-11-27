import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import monomindMesh, { hubCallStarting } from '../../.pi/extensions/monomind-mesh.js';
import { callWithHub, meshCall } from '../../packages/@monomind/cli/src/mesh/client.js';
import { MeshHub, socketPathFor } from '../../packages/@monomind/cli/src/mesh/hub.js';
import { joinManaged } from '../../packages/@monomind/cli/src/mesh/managed-presence.js';
import { MeshStore } from '../../packages/@monomind/cli/src/mesh/store.js';

/**
 * A reply that comes too late must not cost anything (#865): a one-shot inbox read marks messages
 * read only after it has shown them, and a send nobody answered is not reported as undelivered.
 */

const HOOK = join(__dirname, '../../.claude/helpers/mesh-inbox.cjs');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'mesh-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

type Auth = { addr: string; key: string };
const ask = (dir: string, req: Record<string, unknown>) => meshCall(req, { dir, timeoutMs: 4000 });

/** A running hub with two agents; the hook finds beta's credentials under this process's pid. */
async function two() {
  const dir = tmpDir();
  const hub = await MeshHub.start({ dir, host: 'h', isAlive: () => true });
  cleanups.push(() => hub.stop());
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
  const a = await join_('sa', 'alpha');
  const b = await join_('sb', 'beta');
  mkdirSync(join(dir, 'sessions'), { mode: 0o700 });
  writeFileSync(join(dir, 'sessions', `${process.pid}.json`), JSON.stringify(b));
  const send = (body: string, to = 'beta') => ask(dir, { op: 'send', id: body, ...a, to, body });
  return { dir, a, b, send };
}
const unread = async (dir: string, who: Auth) =>
  (
    (await ask(dir, { op: 'inbox', id: 'i', ...who, peek: true })).messages as Array<{
      body: string;
    }>
  ).map((m) => m.body);

/** Async: the hub runs in this process, so a blocking spawn would starve it of the hook's call. */
const runHook = (dir: string) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [HOOK],
      { env: { ...process.env, MONOMIND_MESH_DIR: dir } },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });

type Take = (this: MeshStore, ...args: unknown[]) => unknown;
const realTake = MeshStore.prototype.takeInbox as unknown as Take;
const block = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** The hub does its work, then answers only after the one-shot reader has given up. */
const late: Take = function (...args) {
  const result = realTake.apply(this, args);
  block(1500);
  return result;
};
const spyTake = () => vi.spyOn(MeshStore.prototype, 'takeInbox');

describe('mesh-inbox hook and a slow hub', () => {
  it('shows on the next prompt what a late reply could not show', async () => {
    const { dir, b, send } = await two();
    await send('one');
    spyTake().mockImplementationOnce(late as never);
    expect(await runHook(dir)).toBe('');
    expect(await unread(dir, b)).toEqual(['one']);
    expect(await runHook(dir)).toContain('>one</peer-message>');
    expect(await unread(dir, b)).toEqual([]);
  });

  it('still shows the messages when only the acknowledgement is slow', async () => {
    const { dir, send } = await two();
    await send('one');
    spyTake()
      .mockImplementationOnce(realTake as never)
      .mockImplementationOnce(late as never);
    expect(await runHook(dir)).toContain('>one</peer-message>');
    expect(await runHook(dir)).toBe('');
  });

  it('marks nothing read that arrived after what it showed', async () => {
    const { dir, a, b, send } = await two();
    await send('one');
    const meanwhile: Take = function (...args) {
      const result = realTake.apply(this, args);
      realTake.call(this, b.addr, 10, false); // another reader takes what the hook is showing
      this.addMessage(a.addr, b.addr, 'say', 'newer', Date.now());
      return result;
    };
    spyTake().mockImplementationOnce(meanwhile as never);
    const out = await runHook(dir);
    expect(out).toContain('>one</peer-message>');
    expect(out).not.toContain('newer');
    expect(await unread(dir, b)).toEqual(['newer']);
  });
});

/** A hub that predates msgId and upTo: it knows peek, and otherwise takes the oldest `limit`. */
async function olderHub(dir: string, received: Array<Record<string, unknown>>) {
  let queue = ['one', 'two'];
  const server = createServer((s) => {
    s.setEncoding('utf8');
    s.on('error', () => {});
    s.on('data', (line: string) => {
      const req = JSON.parse(line) as { id: string; limit: number; peek?: boolean };
      received.push(req);
      const messages = queue
        .slice(0, req.limit)
        .map((body) => ({ seq: body === 'one' ? 1 : 2, from: 'h/p/a', kind: 'say', body, ts: 1 }));
      if (!req.peek) queue = queue.slice(req.limit);
      s.write(`${JSON.stringify({ id: req.id, ok: true, messages, more: 0 })}\n`);
    });
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(socketPathFor(dir), () => resolve()));
}

describe('mesh-inbox hook against an older hub', () => {
  it('shows each message once', async () => {
    const dir = tmpDir();
    mkdirSync(join(dir, 'sessions'), { mode: 0o700 });
    const creds = join(dir, 'sessions', `${process.pid}.json`);
    writeFileSync(creds, JSON.stringify({ addr: 'h/p/sb', key: 'k' }));
    const received: Array<Record<string, unknown>> = [];
    await olderHub(dir, received);
    expect(await runHook(dir)).toContain('2 new message(s)');
    expect(received).toMatchObject([{ peek: true }, { limit: 2, upTo: 2 }]);
    expect(received[1].peek).toBeFalsy();
    expect(await runHook(dir)).not.toContain('peer-message');
  });
});

describe('managed presence unreadBlock and a slow hub', () => {
  it('returns on the next read what a late reply could not return', async () => {
    const { dir, send } = await two();
    vi.stubEnv('MONOMIND_MESH_DIR', dir);
    const p = await joinManaged({ tier: 'external', runtime: 'cli', cwd: dir, alias: 'ext' });
    cleanups.push(() => p?.leave());
    await send('one', p?.addr);
    spyTake().mockImplementationOnce(late as never);
    expect(await p?.unreadBlock()).toBe('');
    expect(await p?.unreadBlock()).toContain('>one</peer-message>');
    expect(await p?.unreadBlock()).toBe('');
  });
});

/** A hub that joins agents but drops the connection on a send, without saying what it did. */
async function dropsSends(dir: string) {
  const server = createServer((s) => {
    s.setEncoding('utf8');
    s.on('error', () => {});
    s.on('data', (line: string) => {
      const req = JSON.parse(line) as { op: string; id: string };
      if (req.op.startsWith('send')) return void s.destroy();
      s.write(`${JSON.stringify({ id: req.id, ok: true, addr: 'h/p/pi', key: 'k' })}\n`);
    });
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(socketPathFor(dir), () => resolve()));
}

describe('a send nobody answered', () => {
  const send = { op: 'send', id: 's', addr: 'h/p/sa', key: 'k', to: 'beta', body: 'hi' };
  const unknown = 'the message may or may not have been delivered';

  it('has an unknown outcome in the mesh client, also while it stops retrying', async () => {
    const dir = tmpDir();
    await dropsSends(dir);
    const call = () => callWithHub(send, { dir, retries: 2, retryDelayMs: 5, spawnHub: () => {} });
    const expected = { sent: true, message: expect.stringContaining(unknown) };
    await expect(call()).rejects.toMatchObject(expected);
    await expect(call()).rejects.toMatchObject(expected); // within the fail cooldown
  });

  it('stays "unreachable" when it never reached a hub', async () => {
    const dir = tmpDir();
    await expect(
      callWithHub(send, { dir, retries: 1, retryDelayMs: 5, spawnHub: () => {} }),
    ).rejects.toMatchObject({ sent: false, message: 'mesh hub did not start' });
  });

  it('has an unknown outcome in the Pi extension client', async () => {
    const dir = tmpDir();
    await dropsSends(dir);
    const launch = async () => true;
    await expect(
      hubCallStarting(send, dir, dir, { retries: 2, retryDelayMs: 5, launch }),
    ).rejects.toThrow(unknown);
  });

  it('is reported by the Pi mesh_send tool as unknown, not offline', async () => {
    const dir = tmpDir();
    await dropsSends(dir);
    vi.stubEnv('MONOMIND_MESH_DIR', dir);
    vi.stubEnv('MONOMIND_MESH_HUB_START', '0');
    const tools = new Map<string, { execute: (id: string, p: unknown) => Promise<unknown> }>();
    const handlers = new Map<string, () => Promise<unknown>>();
    monomindMesh({
      on: (name: string, fn: () => Promise<unknown>) => handlers.set(name, fn),
      registerTool: (t: { name: string }) => tools.set(t.name, t as never),
      setSessionName: () => {},
    });
    cleanups.push(async () => void (await handlers.get('session_shutdown')?.()));
    const r = (await tools.get('mesh_send')?.execute('1', { to: 'beta', body: 'hi' })) as {
      content: Array<{ text: string }>;
    };
    const out = JSON.parse(r.content[0].text);
    expect(out).toMatchObject({ delivery: 'unknown', note: expect.stringContaining(unknown) });
    expect(out.offline).toBeUndefined();
  });
});
