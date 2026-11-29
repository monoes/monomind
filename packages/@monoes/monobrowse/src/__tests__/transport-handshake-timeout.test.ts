/**
 * An endpoint that accepts the TCP connection but never answers the HTTP
 * upgrade used to leave WebSocketTransport.open() pending forever: the CDP
 * send timeouts only apply once the socket is open.
 */
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketTransport } from '../browser/transport.js';

let server: Server | null = null;
const sockets: Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

describe('WebSocketTransport handshake timeout', () => {
  it('rejects open() when the upgrade never completes', async () => {
    server = createServer((s) => void sockets.push(s)); // accepts, never writes
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;

    const t = new WebSocketTransport(`ws://127.0.0.1:${port}/devtools/page/x`, undefined, {
      handshakeTimeoutMs: 100,
    });
    const started = Date.now();
    await expect(t.open({ message: () => {}, close: () => {}, error: () => {} })).rejects.toThrow(
      /handshake/i,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    t.close();
  });
});
