/**
 * HTTP/WS transport error mapping: body-parser failures get JSON-RPC codes
 * (-32700 parse error, 413 for an oversized body), `id: 0` is kept as 0,
 * and on WebSocket a handler exception is -32603 with the request id rather
 * than a parse error.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createHttpTransport, type HttpTransport } from '../src/transport/http.js';
import type { ILogger, MCPRequest, MCPResponse } from '../src/types.js';

const logger = (): ILogger => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const notFound = async (req: MCPRequest): Promise<MCPResponse> => ({
  jsonrpc: '2.0',
  id: req.id,
  error: { code: -32601, message: `Method not found: ${req.method}` },
});

describe('HTTP transport error mapping', () => {
  let transport: HttpTransport;
  let port: number;

  const start = async (handler = notFound, maxRequestSize?: string) => {
    transport = createHttpTransport(logger(), {
      host: '127.0.0.1',
      port: 0,
      corsEnabled: false,
      ...(maxRequestSize ? { maxRequestSize } : {}),
    });
    transport.onRequest(handler);
    await transport.start();
    port = (transport as any).server.address().port;
  };

  const post = (body: string) =>
    fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

  const wsExchange = async (data: string): Promise<any> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const reply = new Promise<string>((resolve) => ws.once('message', (m) => resolve(m.toString())));
    ws.send(data);
    const parsed = JSON.parse(await reply);
    ws.close();
    return parsed;
  };

  afterEach(async () => {
    await transport?.stop();
  });

  it('answers invalid JSON with 400 and -32700', async () => {
    await start();
    const res = await post('{bad');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe(-32700);
    expect(body.id).toBeNull();
  });

  it('answers an oversized body with 413 and -32600', async () => {
    await start(notFound, '1kb');
    const res = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'x', params: { pad: 'a'.repeat(4096) } }));
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe(-32600);
  });

  it('keeps id 0 in replies', async () => {
    await start();
    expect((await (await post('{"jsonrpc":"2.0","id":0,"method":"nope"}')).json()).id).toBe(0);
    expect((await (await post('{"jsonrpc":"1.0","id":0,"method":"nope"}')).json()).id).toBe(0);
    expect((await (await post('{"jsonrpc":"2.0","id":0}')).json()).id).toBe(0);
  });

  it('on WebSocket reports a handler failure as -32603 with the request id', async () => {
    await start(async () => {
      throw new Error('boom');
    });
    const reply = await wsExchange('{"jsonrpc":"2.0","id":7,"method":"x"}');
    expect(reply.id).toBe(7);
    expect(reply.error.code).toBe(-32603);
  });

  it('on WebSocket reports unparsable data as -32700 with id null, and keeps id 0', async () => {
    await start();
    const parse = await wsExchange('{bad');
    expect(parse.error.code).toBe(-32700);
    expect(parse.id).toBeNull();
    expect((await wsExchange('{"jsonrpc":"1.0","id":0,"method":"x"}')).id).toBe(0);
  });
});
