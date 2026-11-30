/**
 * .claude/helpers/utils/dashboard-link.cjs: the one connection every dashboard
 * sender uses, proven before anything is sent over it.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beyondChallenges,
  closeListeners,
  genuine,
  given,
  IMPOSTORS,
  impostor,
  listen,
  PAIRED,
  writeIdentity,
} from './fake-dashboard.mjs';

const require = createRequire(import.meta.url);
const {
  dashboardPoster,
  dashboardTokens,
  openDashboard,
} = require('../../.claude/helpers/utils/dashboard-link.cjs');

let dir;
let mono;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-link-'));
  mono = path.join(dir, '.monomind');
  fs.mkdirSync(mono, { recursive: true });
  const home = path.join(dir, 'home');
  writeIdentity(home);
  // Spied, not set through HOME: a worker thread's env does not reach homedir().
  vi.spyOn(require('node:os'), 'homedir').mockReturnValue(home);
});

afterEach(async () => {
  await closeListeners();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const token = (name = 'dashboard-token', value = PAIRED) =>
  fs.writeFileSync(path.join(mono, name), value);
const within = (ms = 5000) => ({ signal: AbortSignal.timeout(ms) });
const EVENT = '{"type":"x","note":"event text"}';

describe('openDashboard', () => {
  it('sends the request and the token over the connection that was proven', async () => {
    const dash = await genuine();
    const session = await openDashboard(
      `http://localhost:${dash.port}`,
      ['another-value', PAIRED],
      within(),
    );
    expect(session).toMatchObject({ origin: dash.url, token: PAIRED });
    expect(session.identity.pid).toBe(process.pid);
    const answer = await session.request({ method: 'POST', path: '/api/x', body: EVENT });
    session.close();
    expect(answer).toEqual({ status: 200, text: '{}' });
    expect(dash.seen.map((r) => r.method)).toEqual(['GET', 'POST']);
    expect(dash.seen[1].headers['x-monomind-token']).toBe(PAIRED);
    expect(dash.seen[1].body).toBe(EVENT);
    expect(dash.seen[1].peerPort).toBe(dash.seen[0].peerPort);
    expect(dash.sockets.size).toBe(1);
  });

  it.each(IMPOSTORS)('refuses a listener that %s', async (_name, how) => {
    const other = await impostor(how);
    await expect(openDashboard(other.url, [PAIRED], within())).resolves.toBeNull();
    expect(other.seen).toHaveLength(1);
    expect(beyondChallenges(other.seen)).toEqual([]);
    expect(given(other.seen)).not.toContain(PAIRED);
  });

  it.each([
    'https://127.0.0.1:1',
    'http://192.0.2.7:1',
    'http://dashboard.invalid:1',
    'http://user@127.0.0.1:1',
    'not a url',
  ])('contacts nothing for %s', async (origin) => {
    await expect(openDashboard(origin, [PAIRED], within())).resolves.toBeNull();
  });

  it('contacts nothing without a token', async () => {
    const dash = await genuine();
    await expect(openDashboard(dash.url, [], within())).resolves.toBeNull();
    expect(dash.seen).toEqual([]);
  });

  it('does not connect again when the proven connection is gone', async () => {
    const dash = await genuine();
    const session = await openDashboard(dash.url, [PAIRED], within());
    // Whatever holds the port from now on gets no connection from this session.
    let connections = 0;
    dash.server.on('connection', () => connections++);
    dash.server.closeAllConnections();
    for (let i = 0; i < 2; i++)
      await expect(
        session.request({ method: 'POST', path: '/api/x', body: EVENT, ...within() }),
      ).rejects.toThrow();
    session.close();
    await new Promise((done) => setTimeout(done, 100));
    expect(connections).toBe(0);
    expect(dash.seen).toHaveLength(1);
  });

  it('sends nothing more to a server that closes after proving itself', async () => {
    const { proofs } = await import('./fake-dashboard.mjs');
    const dash = await listen({
      proves: null,
      reply: (req, res) => {
        res.setHeader('Connection', 'close');
        res.end(JSON.stringify({ proof: proofs(req.url, req.socket) }));
      },
    });
    const session = await openDashboard(dash.url, [PAIRED], within());
    expect(session).not.toBeNull();
    await expect(
      session.request({ method: 'POST', path: '/api/x', body: EVENT, ...within() }),
    ).rejects.toThrow();
    session.close();
    expect(dash.seen).toHaveLength(1);
  });

  it('does not follow a redirect', async () => {
    const other = await genuine();
    const dash = await listen({
      reply: (_req, res) => {
        res.writeHead(307, { Location: `${other.url}/api/x` });
        res.end();
      },
    });
    const session = await openDashboard(dash.url, [PAIRED], within());
    expect((await session.request({ method: 'POST', path: '/api/x', body: EVENT })).status).toBe(
      307,
    );
    session.close();
    expect(other.seen).toEqual([]);
  });

  it('stops waiting when the signal says so', async () => {
    const silent = await listen({ proves: null, reply: () => {} });
    const started = Date.now();
    await expect(openDashboard(silent.url, [PAIRED], within(200))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses an answer too large to be a proof', async () => {
    const huge = await listen({
      proves: null,
      reply: (_req, res) => res.end('x'.repeat(200 * 1024)),
    });
    await expect(openDashboard(huge.url, [PAIRED], within())).rejects.toThrow(/too large/);
  });
});

describe('dashboardTokens', () => {
  it('lists the token for the port first, then the primary one', () => {
    token('dashboard-token', 'primary');
    token('dashboard-token-4999', 'of-the-port');
    expect(dashboardTokens([mono], 'http://127.0.0.1:4999')).toEqual(['of-the-port', 'primary']);
    expect(dashboardTokens([mono], 'http://127.0.0.1:4998')).toEqual(['primary']);
    expect(dashboardTokens([path.join(dir, 'none')], 'http://127.0.0.1:4999')).toEqual([]);
  });
});

describe('dashboardPoster', () => {
  it('posts one after another over one proven connection', async () => {
    token();
    const dash = await genuine();
    const poster = dashboardPoster([mono], dash.url);
    const statuses = await Promise.all(
      [1, 2, 3].map((n) => poster.post('/api/x', `{"n":${n}}`, within())),
    );
    poster.close();
    expect(statuses).toEqual([200, 200, 200]);
    expect(dash.sockets.size).toBe(1);
    expect(dash.seen.slice(1).map((r) => r.body)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
  });

  it('keeps the connection when an earlier request’s signal expires later', async () => {
    token();
    const dash = await genuine({
      reply: (_req, res) => setTimeout(() => res.end('{}'), 150),
    });
    const poster = dashboardPoster([mono], dash.url);
    expect(await poster.post('/api/x', EVENT, within(1000))).toBe(200);
    const first = within(400);
    await poster.post('/api/x', EVENT, first);
    // `first` expires while this one waits for its answer.
    await new Promise((done) => setTimeout(done, 200));
    expect(await poster.post('/api/x', EVENT, within())).toBe(200);
    poster.close();
    expect(dash.sockets.size).toBe(1);
  });

  it('proves the server again on a new connection', async () => {
    token();
    const dash = await genuine();
    const poster = dashboardPoster([mono], dash.url);
    await poster.post('/api/x', EVENT, within());
    dash.server.closeAllConnections();
    await new Promise((done) => setTimeout(done, 50));
    expect(await poster.post('/api/x', EVENT, within())).toBe(200);
    poster.close();
    expect(dash.seen.map((r) => r.method)).toEqual(['GET', 'POST', 'GET', 'POST']);
  });

  it('does not reuse a connection left idle', async () => {
    token();
    const dash = await genuine();
    const poster = dashboardPoster([mono], dash.url);
    await poster.post('/api/x', EVENT, within());
    const later = Date.now() + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await poster.post('/api/x', EVENT, within());
    poster.close();
    expect(dash.sockets.size).toBe(2);
  });

  it.each(IMPOSTORS)('resolves null, quietly, for a listener that %s', async (_name, how) => {
    token();
    const printed = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')];
    const other = await impostor(how);
    const poster = dashboardPoster([mono], other.url);
    expect(await poster.post('/api/x', EVENT, within())).toBeNull();
    poster.close();
    expect(beyondChallenges(other.seen)).toEqual([]);
    for (const spy of printed) expect(spy).not.toHaveBeenCalled();
  });

  it('resolves null when nothing answers', async () => {
    token();
    const poster = dashboardPoster([mono], 'http://127.0.0.1:1');
    expect(await poster.post('/api/x', EVENT, within())).toBeNull();
    poster.close();
  });
});
