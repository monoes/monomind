/** `monomind ui open` only claims success when the browser used the login link,
 *  and prints no link unless a dashboard answers. `ui --no-open` says how to
 *  open the dashboard. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const openUrl = vi.fn();
const startServer = vi.fn();
vi.mock('../ui/server.mjs', () => ({
  openUrl: (...a: unknown[]) => openUrl(...a),
  startServer: (...a: unknown[]) => startServer(...a),
}));

import { uiCommand } from '../commands/ui.js';
import { output } from '../output.js';
import { consumeLoginNonce } from '../ui/human-auth.mjs';

const open = uiCommand.subcommands!.find((c) => c.name === 'open')!;
const context = (flags: Record<string, unknown>) =>
  ({ cwd: process.cwd(), flags, args: [] }) as never;

/** A stand-in dashboard: only the identity route, which needs no session. */
let dashboard: Server;
let port: number;
beforeAll(async () => {
  dashboard = createServer((req, res) => {
    res.end(req.url === '/api/identity' ? JSON.stringify({ pid: 1, dir: '/p' }) : '');
  });
  await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
  port = (dashboard.address() as AddressInfo).port;
});
afterAll(() => {
  dashboard.close();
});

/** What the command wrote, on any output channel. */
function captured(): () => string {
  const spies = (['writeln', 'printInfo', 'printSuccess', 'printWarning', 'printError'] as const).map(
    (m) => vi.spyOn(output, m).mockImplementation(() => {}),
  );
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

describe('ui --no-open', () => {
  const tty = process.stdout.isTTY;
  afterEach(() => {
    process.stdout.isTTY = tty;
    vi.restoreAllMocks();
    startServer.mockReset();
  });

  async function start(isTTY: boolean, started: Record<string, unknown>): Promise<string> {
    process.stdout.isTTY = isTTY;
    startServer.mockResolvedValue({ port: 4300, url: 'http://localhost:4300', ...started });
    // The command parks until Ctrl+C: press it at once.
    vi.spyOn(process, 'once').mockImplementation((event, handler) => {
      if (event === 'SIGINT') queueMicrotask(handler as () => void);
      return process;
    });
    const printed = captured();
    await uiCommand.action!(context({ port: 4300, 'no-open': true }));
    return printed();
  }

  it.each([{}, { alreadyRunning: true, pid: 7 }])(
    'says how to open it, with no login link off a terminal (%o)',
    async (started) => {
      const out = await start(false, started);
      expect(out).toContain('monomind ui open --port 4300');
      expect(out).not.toContain('login=');
    },
  );

  it('also prints the login link on a terminal', async () => {
    const out = await start(true, {});
    expect(out).toContain('monomind ui open --port 4300');
    expect(out).toContain('http://localhost:4300/?login=');
  });
});
