/**
 * Real integration test (no stubs of undici, @opencode-ai/sdk, or HTTP):
 * exercises createOpencodeFetch with the real @opencode-ai/sdk client and real
 * undici against a real local node:http server (session.create, promptAsync,
 * and SSE event.subscribe) while proving undici's global dispatcher is untouched.
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createOpencodeFetch, openEventStream } from '../../src/orgrt/opencode-runner-server.js';

function findPnpmPkg(relPath: string): string | undefined {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'node_modules', '.pnpm', 'node_modules', relPath);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const sdkEntry = findPnpmPkg('@opencode-ai/sdk/dist/index.js');
const undiciEntry = findPnpmPkg('undici/index.js');

// reason: both packages are optional; without them there is nothing real to test
describe.runIf(Boolean(sdkEntry && undiciEntry))(
  'createOpencodeFetch with real @opencode-ai/sdk, real undici, and real HTTP server',
  () => {
    it('completes session.create, promptAsync, and SSE event.subscribe without touching global dispatcher', async () => {
      const sdk: any = await import(pathToFileURL(sdkEntry!).href);
      const undici: any = await import(pathToFileURL(undiciEntry!).href);

      let sseRes: http.ServerResponse | undefined;
      let promptBody = '';
      const server = http.createServer((req, res) => {
        if (req.url?.startsWith('/event')) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          });
          res.write(`data: ${JSON.stringify({ type: 'server.connected', properties: {} })}\n\n`);
          sseRes = res;
          return;
        }
        if (req.method === 'POST' && req.url === '/session') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'sess_real_http' }));
          return;
        }
        if (req.method === 'POST' && req.url?.includes('/prompt_async')) {
          let buf = '';
          req.on('data', (c) => {
            buf += c.toString();
          });
          req.on('end', () => {
            promptBody = buf;
            res.writeHead(204);
            res.end();
            setTimeout(() => {
              sseRes?.write(
                `data: ${JSON.stringify({
                  type: 'message.updated',
                  properties: {
                    info: {
                      id: 'm1',
                      sessionID: 'sess_real_http',
                      role: 'assistant',
                      time: { created: 1, completed: 2 },
                      tokens: { input: 3, output: 2 },
                    },
                  },
                })}\n\n`,
              );
            }, 15);
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      const dispatcherBefore = undici.getGlobalDispatcher();

      const scoped = await createOpencodeFetch(10_000, async () => undici);
      try {
        expect(typeof scoped.fetch).toBe('function');
        const client = sdk.createOpencodeClient({ baseUrl, fetch: scoped.fetch });
        const sub = await client.event.subscribe();
        const events = await openEventStream(sub.stream);
        const created = await client.session.create({ body: { title: 'real-test' } });
        expect(created.data?.id).toBe('sess_real_http');

        await client.session.promptAsync({
          path: { id: 'sess_real_http' },
          body: { parts: [{ type: 'text', text: 'hello server' }] },
        });
        expect(JSON.parse(promptBody)).toMatchObject({
          parts: [{ type: 'text', text: 'hello server' }],
        });

        const seenTypes: string[] = [];
        for (;;) {
          const next: any = await events.next();
          if (next.done) break;
          const ev = next.value;
          seenTypes.push(ev.type);
          if (ev.type === 'message.updated' && ev.properties?.info?.time?.completed) break;
        }
        expect(seenTypes).toContain('server.connected');
        expect(seenTypes).toContain('message.updated');
        expect(undici.getGlobalDispatcher()).toBe(dispatcherBefore);
      } finally {
        sseRes?.end();
        scoped.close();
        server.close();
      }
    }, 10_000);
  },
);
