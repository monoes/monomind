import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args),
  };
});

import { serveMonograph } from '../../mcp-tools/serve.js';
import { closeDb, openDb } from '../../storage/db.js';
import { startServer, stopActiveServer } from '../../web/server.js';

const SHELL_SPECIAL_OTHER_THAN_QUERY_AND_EQUALS = /[&;|<>^%!$"'`\\()[\]{}*~#\s]/;

describe('serveMonograph browser opener', () => {
  let baseDir: string;
  let repoDir: string;
  let db: ReturnType<typeof openDb>;

  beforeEach(() => {
    vi.useRealTimers();
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => ({
      unref: vi.fn(),
      on: vi.fn(),
    }));
    baseDir = mkdtempSync(join(tmpdir(), 'monograph-serve-open-'));
    repoDir = join(baseDir, 'repo');
    mkdirSync(join(repoDir, '.monomind'), { recursive: true });
    db = openDb(join(repoDir, '.monomind', 'monograph.db'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stopActiveServer();
    closeDb(db);
    rmSync(baseDir, { recursive: true, force: true });
  });

  it('passes a single-use launch code URL to the browser opener and exchanges it once for the session cookie', async () => {
    const result = await serveMonograph({ port: 0, open: true, db, repoRoot: repoDir });
    expect(result.status).toBe('started');

    const parsedReturn = new URL(result.url);
    const token = parsedReturn.searchParams.get('token') ?? '';
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args] = spawnMock.mock.calls[0] as [string, string[]];
    const argv = [bin, ...args];
    expect(argv.join(' ')).not.toContain(token);
    expect(argv.join(' ')).not.toContain('token=');

    const launchUrl = args[args.length - 1]!;
    expect(launchUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?code=[0-9a-f]{64}$/);
    expect(SHELL_SPECIAL_OTHER_THAN_QUERY_AND_EQUALS.test(launchUrl)).toBe(false);

    const parsedLaunch = new URL(launchUrl);
    const code = parsedLaunch.searchParams.get('code') ?? '';
    expect(code).not.toBe(token);
    expect(parsedLaunch.origin).toBe(parsedReturn.origin);

    // The launch code is only accepted on browser entry routes to set the session cookie
    const apiBearer = await fetch(`${parsedLaunch.origin}/api/stats`, {
      headers: { Authorization: `Bearer ${code}` },
    });
    expect(apiBearer.status).toBe(401);

    const apiQuery = await fetch(`${parsedLaunch.origin}/api/stats?code=${code}`);
    expect(apiQuery.status).toBe(401);

    const apiCookie = await fetch(`${parsedLaunch.origin}/api/stats`, {
      headers: { Cookie: `monograph_token_${parsedLaunch.port}=${code}` },
    });
    expect(apiCookie.status).toBe(401);

    const wrongParam = await fetch(`${parsedLaunch.origin}/?token=${code}`);
    expect(wrongParam.status).toBe(401);

    const postEntry = await fetch(launchUrl, { method: 'POST' });
    expect(postEntry.status).toBe(401);

    const vendorQuery = await fetch(
      `${parsedLaunch.origin}/vendor/graphology.umd.min.js?code=${code}`,
    );
    expect(vendorQuery.status).toBe(401);

    // First valid redemption sets the session cookie and returns a 200 refresh page
    const firstUse = await fetch(launchUrl, { redirect: 'manual' });
    expect(firstUse.status).toBe(200);
    expect(firstUse.headers.get('location')).toBeNull();
    expect(firstUse.headers.get('cache-control')).toContain('no-store');
    expect(firstUse.headers.get('referrer-policy')).toBe('no-referrer');
    expect(firstUse.headers.get('content-type')).toContain('text/html');

    const setCookie = firstUse.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`monograph_token_${parsedLaunch.port}=${token}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');

    const html = await firstUse.text();
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('<meta http-equiv="refresh" content="0;url=/">');
    expect(html).not.toContain(token);
    expect(html).not.toContain(code);

    const cookiePair = setCookie.split(';')[0]!;
    const pageRes = await fetch(`${parsedLaunch.origin}/`, { headers: { Cookie: cookiePair } });
    expect(pageRes.status).toBe(200);

    const statsRes = await fetch(`${parsedLaunch.origin}/api/stats`, {
      headers: { Cookie: cookiePair },
    });
    expect(statsRes.status).toBe(200);

    // Second use of the same launch code is refused
    const secondUse = await fetch(launchUrl, { redirect: 'manual' });
    expect(secondUse.status).toBe(401);
    expect(secondUse.headers.get('set-cookie')).toBeNull();
  });

  it('exchanges a valid single-use ?code= on /index.html with a 200 refresh page and refuses reuse', async () => {
    const result = await serveMonograph({ port: 0, open: true, db, repoRoot: repoDir });
    const token = new URL(result.url).searchParams.get('token') ?? '';
    const [, args] = spawnMock.mock.calls[0] as [string, string[]];
    const parsedLaunch = new URL(args[args.length - 1]!);
    const code = parsedLaunch.searchParams.get('code') ?? '';

    const indexRes = await fetch(`${parsedLaunch.origin}/index.html?code=${code}`, {
      redirect: 'manual',
    });
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('location')).toBeNull();
    expect(indexRes.headers.get('cache-control')).toContain('no-store');
    expect(indexRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(indexRes.headers.get('set-cookie')).toContain(
      `monograph_token_${parsedLaunch.port}=${token}`,
    );

    const html = await indexRes.text();
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('<meta http-equiv="refresh" content="0;url=/index.html">');
    expect(html).not.toContain(token);
    expect(html).not.toContain(code);

    const reuseRes = await fetch(`${parsedLaunch.origin}/?code=${code}`, { redirect: 'manual' });
    expect(reuseRes.status).toBe(401);
    expect(reuseRes.headers.get('set-cookie')).toBeNull();
  });

  it('expires single-use launch codes after 60 seconds while accepting them before expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const handle = await startServer({ port: 0, db, repoRoot: repoDir });
    try {
      const earlyUrl = handle.createLaunchUrl();
      const expiredUrl = handle.createLaunchUrl();
      expect(earlyUrl).not.toBe(expiredUrl);

      vi.advanceTimersByTime(59_000);
      const beforeExpiry = await fetch(earlyUrl, { redirect: 'manual' });
      expect(beforeExpiry.status).toBe(200);
      expect(beforeExpiry.headers.get('set-cookie')).toContain(`=${handle.token};`);

      vi.advanceTimersByTime(1_000);
      const afterExpiry = await fetch(expiredUrl, { redirect: 'manual' });
      expect(afterExpiry.status).toBe(401);
      expect(afterExpiry.headers.get('set-cookie')).toBeNull();
    } finally {
      await handle.stop();
    }
  });

  it.each([
    { platform: 'darwin' as const, expectedBin: 'open', expectedPrefix: [] as string[] },
    { platform: 'linux' as const, expectedBin: 'xdg-open', expectedPrefix: [] as string[] },
    {
      platform: 'win32' as const,
      expectedBin: 'cmd',
      expectedPrefix: ['/c', 'start', ''] as string[],
    },
  ])(
    'invokes the platform browser opener on $platform with the single-use launch URL',
    async ({ platform, expectedBin, expectedPrefix }) => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        const result = await serveMonograph({ port: 0, open: true, db, repoRoot: repoDir });
        const token = new URL(result.url).searchParams.get('token') ?? '';

        expect(spawnMock).toHaveBeenCalledTimes(1);
        const [bin, args] = spawnMock.mock.calls[0] as [string, string[]];
        expect(bin).toBe(expectedBin);
        expect(args.slice(0, expectedPrefix.length)).toEqual(expectedPrefix);

        const target = args[args.length - 1]!;
        expect(target).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?code=[0-9a-f]{64}$/);
        expect(SHELL_SPECIAL_OTHER_THAN_QUERY_AND_EQUALS.test(target)).toBe(false);
        expect([bin, ...args].join(' ')).not.toContain(token);
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process, 'platform', originalDescriptor);
        }
      }
    },
  );

  it('still returns the server URL when spawning the browser throws synchronously', async () => {
    spawnMock.mockImplementation(() => {
      throw new Error('spawn ENOENT');
    });

    const result = await serveMonograph({ port: 0, open: true, db, repoRoot: repoDir });
    expect(result.status).toBe('started');
    const parsed = new URL(result.url);
    expect(parsed.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(parsed.pathname).toBe('/');
    expect(parsed.searchParams.get('token')).toMatch(/^[0-9a-f]{64}$/);

    const statsRes = await fetch(`${parsed.origin}/api/stats`, {
      headers: { Authorization: `Bearer ${parsed.searchParams.get('token')}` },
    });
    expect(statsRes.status).toBe(200);
  });

  it('still returns the server URL when the browser opener emits an asynchronous error or TMPDIR is missing', async () => {
    let errorHandler: ((err: Error) => void) | undefined;
    spawnMock.mockImplementation(() => ({
      unref: vi.fn(),
      on: vi.fn((event: string, handler: (err: Error) => void) => {
        if (event === 'error') errorHandler = handler;
      }),
    }));

    const originalTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = join(baseDir, 'does-not-exist');
    try {
      const result = await serveMonograph({ port: 0, open: true, db, repoRoot: repoDir });
      expect(result.status).toBe('started');
      const parsed = new URL(result.url);
      expect(parsed.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(parsed.pathname).toBe('/');
      expect(parsed.searchParams.get('token')).toMatch(/^[0-9a-f]{64}$/);
      expect(errorHandler).toBeDefined();
      expect(() => errorHandler!(new Error('spawn ENOENT'))).not.toThrow();
    } finally {
      if (originalTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpdir;
    }
  });
});
