import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type DashboardServer, startDashboard } from '../browser/dashboard/server.js';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function get(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/', headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => {
        body += c.toString();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function upgrade(port: number, origin?: string): Promise<'open' | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { origin } : {});
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on('error', reject);
  });
}

async function waitListening(port: number): Promise<void> {
  for (let i = 0; i < 50; i++) {
    try {
      await get(port, `127.0.0.1:${port}`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error('dashboard did not start');
}

describe('browse dashboard origin and host checks', () => {
  let dash: DashboardServer;
  let port: number;
  let home: string;
  const savedHome = process.env.HOME;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'mb-dash-sec-'));
    process.env.HOME = home;
    port = await freePort();
    dash = startDashboard(port);
    await waitListening(port);
  });
  afterAll(async () => {
    dash.close();
    process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  });

  it('serves the page with its token to a loopback Host', async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      const res = await get(port, host);
      expect(res.status).toBe(200);
      expect(res.body).toContain('__MONOBROWSE_TOKEN__');
    }
  });

  it('refuses a foreign Host without sending the token', async () => {
    const res = await get(port, 'evil.example');
    expect(res.status).toBe(403);
    expect(res.body).not.toContain('__MONOBROWSE_TOKEN__');
  });

  it('refuses a WebSocket upgrade from a foreign Origin', async () => {
    expect(await upgrade(port, 'https://evil.example')).not.toBe('open');
  });

  it('accepts a WebSocket upgrade from a loopback Origin or with no Origin', async () => {
    expect(await upgrade(port, `http://127.0.0.1:${port}`)).toBe('open');
    expect(await upgrade(port, 'http://localhost:4242')).toBe('open');
    expect(await upgrade(port)).toBe('open');
  });
});
