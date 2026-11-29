/**
 * Dashboard route defects from a code-reading audit: /api/session tailing and
 * limit clamping, token-usage period aliases, /api/session-errors id matching,
 * the events stream's debounce / missing-dir fallback, /api/git-user and the
 * org-live routes' malformed-name handling.
 */
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleOrgLiveRoutes } from '../ui/routes-org-live.mjs';
import { handleRoutesData } from '../ui/server-routes-data.mjs';
import { handleRoutesEvents } from '../ui/server-routes-events.mjs';
import { handleRoutesMisc } from '../ui/server-routes-misc.mjs';
import { handleRoutesPages } from '../ui/server-routes-pages.mjs';
import { pathToSlug } from '../ui/server-slug.mjs';
import { dashboardScript, loadPageFunctions } from './dashboard-script.js';

// Lets a test make the bundled token tracker fail to load, so the route's fallback answers.
const mocks = vi.hoisted(() => ({ trackerThrows: false }));
vi.mock('node:module', async (orig) => {
  const actual = await orig<typeof import('node:module')>();
  const createRequire = (...a: Parameters<typeof actual.createRequire>) => {
    const real = actual.createRequire(...a);
    return Object.assign((id: string) => {
      if (mocks.trackerThrows && id.endsWith('token-tracker.cjs')) throw new Error('no tracker');
      return real(id);
    }, real);
  };
  return { ...actual, createRequire, default: { ...actual, createRequire } };
});

const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR || tmpdir(), p));

function fakeRes() {
  const res = {
    status: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(s: number, h?: Record<string, string>) {
      res.status = s;
      res.headers = h || {};
    },
    end(b?: string) {
      res.body = b || '';
    },
  };
  return res;
}

let home: string;
beforeEach(() => {
  home = tmp('dash-defects-home-');
  vi.stubEnv('HOME', home);
});
afterEach(() => {
  mocks.trackerThrows = false;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function sessionFile(lines: number, pad = '') {
  const dir = join(home, '.claude', 'projects', 'proj');
  mkdirSync(dir, { recursive: true });
  const f = join(dir, 'sess.jsonl');
  const row = (i: number) =>
    JSON.stringify({ type: 'user', timestamp: `t${i}`, message: { content: `m${i}${pad}` } });
  writeFileSync(f, `${Array.from({ length: lines }, (_, i) => row(i)).join('\n')}\n`);
  return f;
}

async function getSession(file: string, limit?: string) {
  const res = fakeRes();
  const q = `file=${encodeURIComponent(file)}${limit === undefined ? '' : `&limit=${limit}`}`;
  await handleRoutesData({ method: 'GET', url: `/api/session?${q}` }, res, '/api/session', '', {});
  return { res, data: JSON.parse(res.body) };
}

describe('GET /api/session', () => {
  it('falls back to 600 lines when limit is not a positive number', async () => {
    const f = sessionFile(1000);
    for (const limit of ['abc', '-5', '0']) {
      const { res, data } = await getSession(f, limit);
      expect(res.status).toBe(200);
      expect(data.shown).toBe(600);
    }
    expect((await getSession(f, '10')).data.shown).toBe(10);
    expect((await getSession(f, '99999')).data.shown).toBe(1000);
    expect((await getSession(f)).data.truncated).toBe(false);
  });

  it('tails a file over 4 MB instead of reading it whole', async () => {
    const f = sessionFile(5000, 'x'.repeat(1000));
    const spy = vi.spyOn(fs, 'readFileSync');
    const { res, data } = await getSession(f, '50');
    expect(res.status).toBe(200);
    expect(spy.mock.calls.some((c) => String(c[0]) === f)).toBe(false);
    expect(data.truncated).toBe(true);
    expect(data.shown).toBe(50);
  });
});

async function getTokenUsage(qs: string, projectDir: string) {
  const res = fakeRes();
  const url = `/api/token-usage?${qs}`;
  await handleRoutesMisc({ method: 'GET', url }, res, url, '', { projectDir });
  return JSON.parse(res.body);
}

describe('GET /api/token-usage', () => {
  it('accepts 30d as an alias for 30days', async () => {
    expect((await getTokenUsage('period=30d', home)).periodLabel).toBe('30days');
    expect((await getTokenUsage('period=30days', home)).periodLabel).toBe('30days');
  });

  it('without the tracker, does not label today’s numbers as another period', async () => {
    mocks.trackerThrows = true;
    mkdirSync(join(home, '.monomind', 'metrics'), { recursive: true });
    writeFileSync(
      join(home, '.monomind', 'metrics', 'token-summary.json'),
      JSON.stringify({ todayCost: 1.5, todayCalls: 7 }),
    );
    const today = await getTokenUsage('period=today', home);
    expect(today.summary.cost).toBe(1.5);
    expect(today.summary.calls).toBe(7);
    expect(today.partial).toBeUndefined();
    for (const period of ['week', '30d', 'month']) {
      const d = await getTokenUsage(`period=${period}`, home);
      expect(d.partial).toBe(true);
      expect(d.summary).toMatchObject({
        todayCost: null,
        cost: null,
        todayCalls: null,
        calls: null,
      });
      expect(d.totalCost).toBeNull();
      expect(d.totalCalls).toBeNull();
    }
  });
});

describe('GET /api/session-errors', () => {
  const errLine = (text: string) =>
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', is_error: true, content: text }] },
    });
  async function getErrors(id: string | null, projectDir: string) {
    const res = fakeRes();
    const q = id === null ? '' : `&id=${encodeURIComponent(id)}`;
    const url = `/api/session-errors?dir=${encodeURIComponent(projectDir)}${q}`;
    await handleRoutesData({ method: 'GET', url }, res, '/api/session-errors', '', {});
    return res;
  }
  function project() {
    const projectDir = join(home, 'work');
    const dir = join(home, '.claude', 'projects', pathToSlug(projectDir));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'abc-long.jsonl'), `${errLine('wrong session')}\n`);
    writeFileSync(join(dir, 'abc.jsonl'), `${errLine('right session')}\n`);
    return projectDir;
  }

  it('answers 400 JSON when id is missing', async () => {
    const projectDir = project();
    for (const id of [null, '']) {
      const res = await getErrors(id, projectDir);
      expect(res.status).toBe(400);
      expect(res.headers['Content-Type']).toBe('application/json');
    }
  });

  it('matches the session file exactly, not by substring', async () => {
    const projectDir = project();
    const ok = await getErrors('abc', projectDir);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).errors.map((e: { text: string }) => e.text)).toEqual([
      'right session',
    ]);
    const missing = await getErrors('ab', projectDir);
    expect(missing.status).toBe(404);
    expect(missing.headers['Content-Type']).toBe('application/json');
  });

  it('answers 500 with a JSON Content-Type when the project dir is unreadable', async () => {
    const res = await getErrors('abc', join(home, 'nowhere'));
    expect(res.status).toBe(500);
    expect(res.headers['Content-Type']).toBe('application/json');
  });
});

describe('GET /api/events-stream', () => {
  async function openStream(projectDir: string) {
    const writes: string[] = [];
    const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/api/events-stream' });
    const res = {
      writableLength: 0,
      destroyed: false,
      writableEnded: false,
      writeHead: vi.fn(),
      write: (m: string) => writes.push(m),
      destroy: vi.fn(),
    };
    await handleRoutesEvents(req, res, '/api/events-stream', '', { projectDir });
    return { req, res, writes };
  }
  const events = (writes: string[], ev: string) =>
    writes.filter((w) => w.startsWith(`event: ${ev}\n`)).length;

  it('collapses a burst of watch events into one update', async () => {
    vi.useFakeTimers();
    try {
      let onWatch: (evtype: string) => void = () => {};
      vi.spyOn(fs, 'watch').mockImplementation(((_p: string, _o: unknown, cb: never) => {
        onWatch = cb;
        return Object.assign(new EventEmitter(), { close: vi.fn() });
      }) as never);
      const { req, writes } = await openStream(home);
      expect(events(writes, 'connected')).toBe(1);
      for (let i = 0; i < 10; i++) {
        onWatch('change');
        vi.advanceTimersByTime(10);
      }
      vi.advanceTimersByTime(2000);
      expect(events(writes, 'update')).toBe(1);
      expect(events(writes, 'nowatch')).toBe(0);
      req.emit('close');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the client to poll when the transcript dir does not exist yet', async () => {
    const { req, writes } = await openStream(join(home, 'no-sessions-yet'));
    expect(events(writes, 'nowatch')).toBe(1);
    req.emit('close');
  });

  it('drops a stalled client instead of queueing without bound', async () => {
    vi.spyOn(fs, 'watch').mockImplementation((() =>
      Object.assign(new EventEmitter(), { close: vi.fn() })) as never);
    vi.useFakeTimers();
    try {
      const { req, res, writes } = await openStream(home);
      res.writableLength = 10 * 1024 * 1024;
      vi.advanceTimersByTime(20000);
      expect(res.destroy).toHaveBeenCalled();
      expect(writes.filter((w) => w.startsWith(': ping'))).toHaveLength(0);
      req.emit('close');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('dashboard live refresh', () => {
  it('runs one silent refresh at a time and re-runs once for calls made meanwhile', async () => {
    const pending: (() => void)[] = [];
    const ctx = loadPageFunctions(dashboardScript, ['refreshNowSilent'], {
      _refreshSilentBusy: false,
      _refreshSilentPending: false,
      liveTailMode: false,
      loadFeedSilent: vi.fn(() => new Promise<void>((r) => pending.push(r))),
      loadMetrics: vi.fn(async () => {}),
    });
    const first = ctx.refreshNowSilent();
    ctx.refreshNowSilent();
    ctx.refreshNowSilent();
    expect(ctx.loadFeedSilent).toHaveBeenCalledTimes(1);
    pending.shift()?.();
    await vi.waitFor(() => expect(ctx.loadFeedSilent).toHaveBeenCalledTimes(2));
    pending.shift()?.();
    await first;
    expect(ctx.loadFeedSilent).toHaveBeenCalledTimes(2);
    expect(ctx._refreshSilentBusy).toBe(false);
  });

  it('goes live on connect and polls on nowatch', () => {
    const listeners: Record<string, () => void> = {};
    const ctx = loadPageFunctions(dashboardScript, ['initSSE'], {
      DIR: '/p',
      enc: encodeURIComponent,
      _sseSource: null,
      _sseRetryTimer: null,
      _sseRetryMs: 8000,
      pollTimer: 42,
      _setLiveMode: vi.fn(),
      startPolling: vi.fn(),
      clearInterval: vi.fn(),
      window: {
        EventSource: true,
        mmEventSource: () => ({
          addEventListener: (ev: string, fn: () => void) => {
            listeners[ev] = fn;
          },
          close() {},
        }),
      },
    });
    ctx.initSSE();
    ctx.clearInterval.mockClear();
    listeners.connected();
    expect(ctx._setLiveMode).toHaveBeenCalledWith('live');
    expect(ctx.clearInterval).toHaveBeenCalledWith(42);
    expect(ctx._sseRetryMs).toBe(2000);
    listeners.nowatch();
    expect(ctx.startPolling).toHaveBeenCalled();
  });
});

describe('GET /api/git-user', () => {
  function repo(remote: string) {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, 'no-gitconfig'));
    const dir = join(home, 'repo');
    mkdirSync(dir, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.name', 'Ada');
    git('remote', 'add', 'origin', remote);
    return dir;
  }
  async function gitUser(projectDir: string) {
    const res = fakeRes();
    await handleRoutesPages({ method: 'GET', url: '/api/git-user' }, res, '/api/git-user', '', {
      projectDir,
      tokenState: {},
    });
    return JSON.parse(res.body);
  }

  it('keeps user.name when user.email is unset', async () => {
    const data = await gitUser(repo('https://example.com/o/r.git'));
    expect(data.name).toBe('Ada');
    expect(data.email).toBe('');
    expect(data.remoteUrl).toBe('https://example.com/o/r');
  });

  it('strips userinfo from an https remote', async () => {
    const data = await gitUser(repo('https://u:p4ss@example.com/o/r.git'));
    expect(data.remoteUrl).toBe('https://example.com/o/r');
    expect(JSON.stringify(data)).not.toContain('p4ss');
  });

  it('leaves an scp-style remote as it was normalised before', async () => {
    const data = await gitUser(repo('git@example.com:o/r.git'));
    expect(data.remoteUrl).toBe('https://example.com/o/r');
  });
});

describe('org live routes', () => {
  async function get(url: string) {
    const res = fakeRes();
    const ctx = {
      projectDir: home,
      activeOrgRuns: new Map(),
      _getGitMonomindDir: () => null,
    };
    await handleOrgLiveRoutes({ method: 'GET', url }, res, url, '', ctx);
    return res;
  }

  it('answers 400 JSON for a malformed % escape in the org name', async () => {
    for (const url of ['/api/orgs/%E0%A4%A/runs/current', '/api/orgs/%E0%A4%A/memory']) {
      const res = await get(url);
      expect(res.status).toBe(400);
      expect(res.headers['Content-Type']).toBe('application/json');
    }
  });

  it('sends a JSON Content-Type on 400 and 404', async () => {
    for (const url of ['/api/orgs/bad.name/runs/current', '/api/orgs/bad.name/memory']) {
      const res = await get(url);
      expect(res.status).toBe(400);
      expect(res.headers['Content-Type']).toBe('application/json');
    }
    const missing = await get('/api/orgs/acme/runs/current');
    expect(missing.status).toBe(404);
    expect(missing.headers['Content-Type']).toBe('application/json');
  });
});
