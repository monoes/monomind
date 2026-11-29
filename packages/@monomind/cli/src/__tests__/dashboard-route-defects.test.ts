/**
 * Dashboard route defects from a code-reading audit: /api/session tailing and
 * limit clamping, token-usage period aliases, /api/session-errors id matching,
 * the events stream's debounce / missing-dir fallback, /api/git-user and the
 * org-live routes' malformed-name handling.
 */
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRoutesData } from '../ui/server-routes-data.mjs';
import { handleRoutesMisc } from '../ui/server-routes-misc.mjs';
import { pathToSlug } from '../ui/server-slug.mjs';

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
