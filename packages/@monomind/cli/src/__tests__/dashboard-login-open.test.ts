/** `monomind ui open` only claims success when the browser used the login link,
 *  and prints no link unless a dashboard answers. `ui --no-open` says how to
 *  open the dashboard. */
import { existsSync, readdirSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const openUrl = vi.fn();
const startServer = vi.fn();
vi.mock('../ui/server.mjs', () => ({
  openUrl: (...a: unknown[]) => openUrl(...a),
  startServer: (...a: unknown[]) => startServer(...a),
}));

import { uiCommand } from '../commands/ui.js';
import { output } from '../output.js';
import { consumeLoginNonce, dashboardProofs, humanAuthDir } from '../ui/human-auth.mjs';

const open = uiCommand.subcommands!.find((c) => c.name === 'open')!;
const context = (flags: Record<string, unknown>) =>
  ({ cwd: process.cwd(), flags, args: [] }) as never;

const servers: Server[] = [];
/** A server answering /api/identity with what `answer` returns; its port. */
async function identityServer(
  answer: (
    challenge: string,
    req: Parameters<Parameters<typeof createServer>[1] & {}>[0],
  ) => unknown,
): Promise<number> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const challenge = url.searchParams.get('challenge') ?? '';
    const body =
      url.pathname === '/api/identity' ? JSON.stringify(await answer(challenge, req)) : '';
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** A stand-in dashboard: only the identity route, which needs no session. */
let port: number;
beforeAll(async () => {
  port = await identityServer((challenge, req) => ({
    pid: 1,
    dir: '/p',
    proof: challenge ? dashboardProofs(challenge, req.socket, 'project-token') : undefined,
  }));
});
afterAll(() => {
  for (const server of servers) server.close();
});

const pendingNonces = (): string[] => {
  const dir = join(humanAuthDir(), 'login');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

/** What the command wrote, on any output channel. */
function captured(): () => string {
  const spies = (
    ['writeln', 'printInfo', 'printSuccess', 'printWarning', 'printError'] as const
  ).map((m) => vi.spyOn(output, m).mockImplementation(() => {}));
  return () => spies.flatMap((s) => s.mock.calls.flat()).join('\n');
}

describe('ui open', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    openUrl.mockReset();
  });

  it('reports success when the link is consumed', async () => {
    openUrl.mockImplementation(async (url: string) => {
      consumeLoginNonce(new URL(url).searchParams.get('login') as string);
    });
    const ok = vi.spyOn(output, 'printSuccess').mockImplementation(() => {});
    const res = await open.action!(context({ port }));
    expect(res?.success).toBe(true);
    expect(ok).toHaveBeenCalled();
  });

  it('does not claim success when the link stays unused', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    openUrl.mockResolvedValue(undefined);
    const ok = vi.spyOn(output, 'printSuccess').mockImplementation(() => {});
    const warn = vi.spyOn(output, 'printWarning').mockImplementation(() => {});
    vi.spyOn(output, 'writeln').mockImplementation(() => {});
    const p = open.action!(context({ port }));
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(11_000);
    const res = await p;
    expect(ok).not.toHaveBeenCalled();
    expect(warn.mock.calls[0][0]).toContain('did not load the login link');
    expect(res?.success).toBe(true); // the dashboard is up, the browser is not
  });

  it.each([{ print: true }, {}])(
    'fails without a link when no dashboard answers (%o)',
    async (flags) => {
      const printed = captured();
      const res = await open.action!(context({ ...flags, port: 1 }));
      expect(res?.exitCode).toBe(1);
      expect(printed()).toContain('monomind ui --port 1');
      expect(printed()).not.toContain('login=');
      expect(openUrl).not.toHaveBeenCalled();
    },
  );

  it('prints the link when the dashboard answers', async () => {
    const printed = captured();
    const res = await open.action!(context({ print: true, port }));
    expect(res?.success).toBe(true);
    expect(printed()).toContain(`http://localhost:${port}/?login=`);
  });
});

describe('a port held by something that is not the dashboard', () => {
  const tty = process.stdout.isTTY;
  afterEach(() => {
    process.stdout.isTTY = tty;
    vi.restoreAllMocks();
    openUrl.mockReset();
    startServer.mockReset();
  });

  const forged = { identity: 'a'.repeat(64), pairing: 'b'.repeat(64) };
  /** Passes the challenge to the real dashboard and its answer back. */
  const relay = (challenge: string) =>
    new Promise((resolve) => {
      get(`http://127.0.0.1:${port}/api/identity?challenge=${challenge}`, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(JSON.parse(body)));
      });
    });

  it.each([
    ['a program that only names a pid', () => ({ pid: 1234 })],
    ['a made-up proof', () => ({ pid: 1234, proof: forged })],
    ['a relay to the real dashboard', relay],
  ])('gets no login nonce from any command: %s', async (_name, answer) => {
    const other = await identityServer(answer);
    const before = pendingNonces();
    const printed = captured();

    for (const flags of [{ print: true }, {}])
      expect((await open.action!(context({ ...flags, port: other })))?.exitCode).toBe(1);

    process.stdout.isTTY = true;
    startServer.mockResolvedValue({
      port: other,
      url: `http://localhost:${other}`,
      alreadyRunning: true,
      pid: 7,
    });
    await uiCommand.action!(context({ port: other, 'no-open': true }));

    expect(pendingNonces()).toEqual(before);
    expect(printed()).not.toContain('login=');
    expect(printed()).toContain('restart it');
    expect(openUrl).not.toHaveBeenCalled();
  });
});

describe('ui --no-open', () => {
  const tty = process.stdout.isTTY;
  afterEach(() => {
    process.stdout.isTTY = tty;
    vi.restoreAllMocks();
    startServer.mockReset();
  });

  async function start(isTTY: boolean, started: Record<string, unknown>): Promise<string> {
    process.stdout.isTTY = isTTY;
    const at = (started.port as number) ?? port;
    startServer.mockResolvedValue({ url: `http://localhost:${at}`, ...started, port: at });
    // The command parks until Ctrl+C: press it at once.
    vi.spyOn(process, 'once').mockImplementation((event, handler) => {
      if (event === 'SIGINT') queueMicrotask(handler as () => void);
      return process;
    });
    const printed = captured();
    await uiCommand.action!(context({ port: at, 'no-open': true }));
    return printed();
  }

  it.each([{}, { alreadyRunning: true, pid: 7 }])(
    'says how to open it, with no login link off a terminal (%o)',
    async (started) => {
      const out = await start(false, started);
      expect(out).toContain(`monomind ui open --port ${port}`);
      expect(out).not.toContain('login=');
    },
  );

  it('also prints the login link on a terminal', async () => {
    const out = await start(true, {});
    expect(out).toContain(`monomind ui open --port ${port}`);
    expect(out).toContain(`http://localhost:${port}/?login=`);
  });
});
