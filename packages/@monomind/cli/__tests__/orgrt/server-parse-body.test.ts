// packages/@monomind/cli/__tests__/orgrt/server-parse-body.test.ts
//
// parseBody must decode the request once, after the last chunk: a multi-byte
// UTF-8 character split across two chunks must arrive intact, not as U+FFFD.
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { parseBody } from '../../src/orgrt/server.js';

let server: http.Server | undefined;
afterEach(() => server?.close());

async function serve(): Promise<{ port: number; results: Promise<unknown>[] }> {
  const results: Promise<unknown>[] = [];
  server = http.createServer((req, res) => {
    const p = parseBody(req);
    results.push(p);
    p.then(
      () => res.end('ok'),
      () => res.end('err'),
    );
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { port: (server.address() as { port: number }).port, results };
}

/** POST `chunks` as separate req.write() calls, flushing between them. */
async function post(port: number, chunks: Buffer[]): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/' }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', () => resolve());
    (async () => {
      for (const c of chunks) {
        req.write(c);
        await new Promise((r) => setTimeout(r, 30));
      }
      req.end();
    })();
  });
}

describe('parseBody', () => {
  it('keeps a 4-byte character split across two chunks intact', async () => {
    const { port, results } = await serve();
    const body = JSON.stringify({ body: 'hello \u{1F600} world' });
    const bytes = Buffer.from(body, 'utf8');
    const cut = bytes.indexOf(0xf0) + 2; // inside the emoji's 4 bytes
    await post(port, [bytes.subarray(0, cut), bytes.subarray(cut)]);
    await expect(results[0]).resolves.toEqual({ body: 'hello \u{1F600} world' });
  });

  it('still rejects a body over the size limit', async () => {
    const { port, results } = await serve();
    const big = Buffer.alloc(600_000, 'a');
    await post(port, [big, big]);
    await expect(results[0]).rejects.toThrow('body too large');
  });
});
