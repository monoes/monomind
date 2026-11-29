/**
 * createBrowserPage() opens a tab with /json/new before connecting to it. A
 * setup failure (CDP error, load timeout) used to close only the client, so
 * every failed call left an orphan tab behind in the browser.
 */
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { createBrowserPage } from '../browser/cdp.js';

let server: WebSocketServer | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

/** A DevTools page endpoint that refuses Page.enable. */
async function refusingPageEndpoint(): Promise<string> {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
  server.on('connection', (ws) => {
    ws.on('message', (data) => {
      const { id, method } = JSON.parse(data.toString()) as { id: number; method: string };
      if (method === 'Page.enable') {
        ws.send(JSON.stringify({ id, error: { code: -32000, message: 'Page.enable refused' } }));
      } else {
        ws.send(JSON.stringify({ id, result: {} }));
      }
    });
  });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/page/tab-1`;
}

describe('createBrowserPage cleanup', () => {
  it('closes the tab it opened when page setup fails', async () => {
    const wsUrl = await refusingPageEndpoint();
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requested.push(url);
        if (url.includes('/json/new')) {
          return new Response(
            JSON.stringify({ id: 'tab-1', type: 'page', webSocketDebuggerUrl: wsUrl }),
          );
        }
        return new Response('Target is closing');
      }),
    );

    await expect(createBrowserPage('https://example.test', 9333)).rejects.toThrow(
      /Page.enable refused/,
    );
    expect(requested).toContain('http://127.0.0.1:9333/json/close/tab-1');
  });
});
