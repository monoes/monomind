/**
 * Issue #929 gap 2: `agent serve` persistent mode for `--runtime vercel` over
 * stdio NDJSON (client/module reuse, isolation, error events; local mock HTTP).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentServe } from '../orgrt/agent-serve.js';
import { WarmPool } from '../orgrt/agent-serve-warm.js';
import { VercelClientPool } from '../orgrt/vercel-client-pool.js';
import { loadVercelProvider } from '../orgrt/vercel-providers.js';

type Ev = Record<string, any>;

interface MockRequest {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((done) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
    });
    req.on('end', () => done(s));
  });

const oaiChunk = (delta: Record<string, unknown>, finish: string | null, usage?: unknown) =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;

const sse = (event: string, data: Record<string, unknown>) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const anthropicSse = (text: string) =>
  [
    sse('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-mock',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 0 },
      },
    }),
    sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
    sse('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('');

function startMockServer(
  handler: (req: MockRequest, res: import('node:http').ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string; requests: MockRequest[] }> {
  const requests: MockRequest[] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const parsed: MockRequest = {
      url: req.url,
      headers: req.headers,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    requests.push(parsed);
    handler(parsed, res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1`, requests });
    });
  });
}

describe('agent serve --runtime vercel (issue #929 gap 2)', () => {
  let tmpDir: string;
  let activeServers: Server[];
  let closeHandles: Array<() => Promise<void>>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'mm-929-serve-'));
    activeServers = [];
    closeHandles = [];
  });

  afterEach(async () => {
    for (const close of closeHandles.splice(0)) await close();
    for (const s of activeServers) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function startServe(vercelClients?: VercelClientPool) {
    const input = new PassThrough();
    const events: Ev[] = [];
    const waiting = new Set<() => void>();
    const stop = new AbortController();
    const clients = vercelClients ?? new VercelClientPool();
    const finished = runAgentServe({
      input,
      version: '0.0.0',
      pool: new WarmPool({ max: 2, idleMs: 60_000 }),
      vercelClients: clients,
      maxConcurrent: 8,
      signal: stop.signal,
      write: (e) => {
        events.push(e as Ev);
        for (const check of [...waiting]) check();
      },
    });
    closeHandles.push(async () => {
      input.end();
      await finished;
    });
    const until = (match: (e: Ev) => boolean): Promise<Ev> =>
      new Promise((resolve) => {
        const check = () => {
          const found = events.find(match);
          if (!found) return;
          waiting.delete(check);
          resolve(found);
        };
        waiting.add(check);
        check();
      });
    const send = (frame: Ev) => input.write(`${JSON.stringify(frame)}\n`);
    let n = 0;
    const turn = async (
      prompt: string,
      opts: {
        args: string[];
        env?: Record<string, string>;
        profile?: string;
        conversation?: string;
        cwd?: string;
      },
    ) => {
      const id = `v${++n}`;
      send({
        type: 'turn',
        turn: id,
        prompt,
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
        ...(opts.conversation !== undefined ? { conversation: opts.conversation } : {}),
        args: ['--runtime', 'vercel', '--cwd', opts.cwd ?? tmpDir, ...opts.args],
      });
      await until((e) => e.turn === id && e.type === 'done');
      const own = events.filter((e) => e.turn === id);
      const of = (type: string) => own.find((e) => e.type === type);
      return {
        id,
        events: own,
        start: of('start'),
        result: of('result'),
        text: of('result')?.text as string | undefined,
        session: of('session')?.session_id as string | undefined,
        exit: of('done')?.exit_code as number,
        error: of('error'),
      };
    };
    const oaiArgs = (baseUrl: string, keyEnv: string, model = 'mock-model') => [
      '--vendor',
      'openai-compatible',
      '--base-url',
      baseUrl,
      '--api-key-env',
      keyEnv,
      '--model',
      model,
    ];
    return { input, events, send, turn, until, finished, stop, clients, oaiArgs };
  }

  async function okOaiServer(reply = 'ok') {
    const srv = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(oaiChunk({ role: 'assistant', content: reply }, 'stop'));
      res.end('data: [DONE]\n\n');
    });
    activeServers.push(srv.server);
    return srv;
  }

  it('serves multiple OpenAI-compatible and Anthropic turns over one process and reuses loaded provider clients', async () => {
    const oai = await startMockServer((req, res) => {
      const msgs = (req.body.messages as Array<{ content: string }>) ?? [];
      const last = msgs.at(-1)?.content ?? '';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(oaiChunk({ role: 'assistant', content: `oai:${last}` }, null));
      res.write(oaiChunk({}, 'stop', { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }));
      res.end('data: [DONE]\n\n');
    });
    const ant = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(anthropicSse('ant:ok'));
    });
    activeServers.push(oai.server, ant.server);

    const loadSpy = vi.fn(loadVercelProvider);
    const clients = new VercelClientPool({ loadProvider: loadSpy });
    const s = startServe(clients);

    const ready = await s.until((e) => e.type === 'ready');
    expect(ready.capabilities).toContain('agent-serve');

    const oaiArgs = s.oaiArgs(oai.baseUrl, 'MOCK_OAI_KEY', 'mock-oai');
    const t1 = await s.turn('first', {
      args: oaiArgs,
      env: { MOCK_OAI_KEY: 'oai-key-1' },
      profile: 'alice',
    });
    const t2 = await s.turn('second', {
      args: oaiArgs,
      env: { MOCK_OAI_KEY: 'oai-key-1' },
      profile: 'alice',
    });
    const antKeyEnv = 'ANTHROPIC_API_KEY';
    const t3 = await s.turn('hello-claude', {
      args: ['--vendor', 'anthropic', '--base-url', ant.baseUrl, '--model', 'claude-mock'],
      env: { [antKeyEnv]: 'ant-tok-1' },
      profile: 'alice',
    });

    expect(t1.exit).toBe(0);
    expect(t1.text).toBe('oai:first');
    expect(typeof t1.result?.first_delta_ms).toBe('number');
    expect(t2.exit).toBe(0);
    expect(t2.text).toBe('oai:second');
    expect(t3.exit).toBe(0);
    expect(t3.text).toBe('ant:ok');

    // t1 and t2 reused the same OpenAI-compatible provider client; t3 built Anthropic's.
    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(clients.size).toBe(2);

    // Closing profile 'alice' evicts its cached clients; next turn rebuilds.
    s.send({ type: 'close', profile: 'alice' });
    const t4 = await s.turn('after-close', {
      args: oaiArgs,
      env: { MOCK_OAI_KEY: 'oai-key-1' },
      profile: 'alice',
    });
    expect(t4.exit).toBe(0);
    expect(loadSpy).toHaveBeenCalledTimes(3);
  });

  it('isolates API keys and env between requests and never leaks secrets into events or process.env', async () => {
    const oai = await okOaiServer('ok');

    const loadSpy = vi.fn(loadVercelProvider);
    const s = startServe(new VercelClientPool({ loadProvider: loadSpy }));
    const args = s.oaiArgs(oai.baseUrl, 'ISOLATED_KEY');

    const keyA = 'secret-key-alpha-111';
    const keyB = 'secret-key-beta-222';
    const [a, b] = await Promise.all([
      s.turn('a', { args, env: { ISOLATED_KEY: keyA }, profile: 'p' }),
      s.turn('b', { args, env: { ISOLATED_KEY: keyB }, profile: 'p' }),
    ]);

    expect(a.exit).toBe(0);
    expect(b.exit).toBe(0);
    expect(loadSpy).toHaveBeenCalledTimes(2);
    const authHeaders = oai.requests.map((r) => r.headers.authorization).sort();
    expect(authHeaders).toEqual([`Bearer ${keyA}`, `Bearer ${keyB}`]);
    expect(process.env.ISOLATED_KEY).toBeUndefined();

    // A third turn with no key in env must NOT inherit keyA or keyB.
    const c = await s.turn('c', { args, env: { ISOLATED_KEY: '' }, profile: 'p' });
    expect(c.exit).toBe(1);
    expect(c.error).toMatchObject({ code: 'auth', fatal: true });

    const serialized = JSON.stringify(s.events);
    expect(serialized).not.toContain(keyA);
    expect(serialized).not.toContain(keyB);
  });

  it('isolates conversation history across profiles and conversations even with the same --resume id', async () => {
    const oai = await okOaiServer('noted');

    const s = startServe();
    const baseArgs = s.oaiArgs(oai.baseUrl, 'MOCK_KEY');
    const env = { MOCK_KEY: 'tok' };

    // Turn 1: alice / conv-1 records a secret fact.
    const t1 = await s.turn('my secret is pineapple', {
      args: baseArgs,
      env,
      profile: 'alice',
      conversation: 'conv-1',
    });
    expect(t1.exit).toBe(0);
    expect(t1.session).toBeTruthy();

    // Turn 2: alice / conv-1 resumes -> sees 'pineapple'.
    const t2 = await s.turn('repeat it', {
      args: [...baseArgs, '--resume', t1.session!],
      env,
      profile: 'alice',
      conversation: 'conv-1',
    });
    expect(t2.exit).toBe(0);
    expect(JSON.stringify(oai.requests[1].body.messages)).toContain('pineapple');

    // Turn 3: bob / conv-1 tries to resume alice's session id -> MUST NOT see 'pineapple'.
    const t3 = await s.turn('what is alice secret?', {
      args: [...baseArgs, '--resume', t1.session!],
      env,
      profile: 'bob',
      conversation: 'conv-1',
    });
    expect(t3.exit).toBe(0);
    expect(JSON.stringify(oai.requests[2].body.messages)).not.toContain('pineapple');

    // Turn 4: alice / conv-2 tries to resume conv-1's session id -> MUST NOT see 'pineapple'.
    const t4 = await s.turn('what was in conv-1?', {
      args: [...baseArgs, '--resume', t1.session!],
      env,
      profile: 'alice',
      conversation: 'conv-2',
    });
    expect(t4.exit).toBe(0);
    expect(JSON.stringify(oai.requests[3].body.messages)).not.toContain('pineapple');

    // Turn 5: alice / conv-1 without --resume starts fresh -> MUST NOT see 'pineapple'.
    const t5 = await s.turn('fresh start', {
      args: baseArgs,
      env,
      profile: 'alice',
      conversation: 'conv-1',
    });
    expect(t5.exit).toBe(0);
    expect(JSON.stringify(oai.requests[4].body.messages)).not.toContain('pineapple');
  });

  it('keeps vercel without full or read access and refuses keys in argv', async () => {
    const s = startServe();

    const full = await s.turn('hi', { args: ['--access', 'full'] });
    expect(full.exit).toBe(2);
    expect(full.error).toMatchObject({ code: 'unsupported', fatal: true });

    const read = await s.turn('hi', { args: ['--access', 'read'] });
    expect(read.exit).toBe(2);
    expect(read.error).toMatchObject({ code: 'unsupported', fatal: true });

    const keyArgv = await s.turn('hi', { args: ['--api-key', 'sk-secret'] });
    expect(keyArgv.exit).toBe(2);
    expect(keyArgv.error).toMatchObject({ code: 'bad-request', fatal: true });
    expect(JSON.stringify(s.events)).not.toContain('sk-secret');
  });

  it('returns protocol error events for missing key, 401, 429, and bad provider while staying healthy', async () => {
    let mode: '401' | '429' | 'ok' = '401';
    const oai = await startMockServer((_req, res) => {
      if (mode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        return;
      }
      if (mode === '429') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(oaiChunk({ role: 'assistant', content: 'recovered' }, 'stop'));
      res.end('data: [DONE]\n\n');
    });
    activeServers.push(oai.server);

    const s = startServe();
    const baseArgs = s.oaiArgs(oai.baseUrl, 'ERR_TEST_KEY');

    // 1. Missing key
    const missing = await s.turn('hi', { args: baseArgs, env: { ERR_TEST_KEY: '' } });
    expect(missing.exit).toBe(1);
    expect(missing.error).toMatchObject({ code: 'auth', fatal: true });

    // 2. Unconfigured named provider
    const badProv = await s.turn('hi', { args: ['--provider', 'no-such-provider'] });
    expect(badProv.exit).toBe(1);
    expect(badProv.error).toMatchObject({ code: 'auth', fatal: true });

    // 3. HTTP 401
    mode = '401';
    const unauth = await s.turn('hi', { args: baseArgs, env: { ERR_TEST_KEY: 'bad' } });
    expect(unauth.exit).toBe(1);
    expect(unauth.error).toMatchObject({ code: 'auth', fatal: true });

    // 4. HTTP 429 (short --timeout avoids multi-second retry backoff in tests)
    mode = '429';
    const limited = await s.turn('hi', {
      args: [...baseArgs, '--timeout', '500ms'],
      env: { ERR_TEST_KEY: 'good' },
    });
    expect(limited.exit).toBe(1);
    expect(limited.error).toMatchObject({ code: 'rate-limited', fatal: true });

    // 5. Server still serves a healthy turn afterward (including via named provider config)
    mode = 'ok';
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: {
          providers: [
            { name: 'local-ok', [keyField]: 'cfg-tok', baseUrl: oai.baseUrl, model: 'm' },
          ],
        },
      }),
    );
    const ok = await s.turn('hi', { args: ['--provider', 'local-ok'] });
    expect(ok.exit).toBe(0);
    expect(ok.text).toBe('recovered');
    expect(JSON.stringify(s.events)).not.toContain('cfg-tok');
  });

  it('cancels an in-flight vercel turn without affecting another concurrent turn', async () => {
    let releaseSlow: (() => void) | undefined;
    const oai = await startMockServer((req, res) => {
      const msgs = (req.body.messages as Array<{ content: string }>) ?? [];
      const last = msgs.at(-1)?.content ?? '';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (last === 'slow') {
        res.write(oaiChunk({ role: 'assistant', content: 'start...' }, null));
        releaseSlow = () => res.end();
        return;
      }
      res.write(oaiChunk({ role: 'assistant', content: 'fast-ok' }, 'stop'));
      res.end('data: [DONE]\n\n');
    });
    activeServers.push(oai.server);

    const s = startServe();
    const args = s.oaiArgs(oai.baseUrl, 'CANCEL_KEY');
    const slow = s.turn('slow', { args, env: { CANCEL_KEY: 'k' }, profile: 'p1' });
    await s.until((e) => e.turn === 'v1' && e.type === 'assistant');
    const fast = s.turn('fast', { args, env: { CANCEL_KEY: 'k' }, profile: 'p2' });
    s.send({ type: 'cancel', turn: 'v1' });

    expect((await slow).exit).toBe(130);
    expect((await fast).text).toBe('fast-ok');
    releaseSlow?.();
  });

  it('isolates caller tools per turn so a plain vercel turn never inherits another turn tools', async () => {
    const oai = await okOaiServer('done');

    const s = startServe();
    const baseArgs = s.oaiArgs(oai.baseUrl, 'TOOLS_KEY');

    const withTools = await s.turn('use tools', {
      args: [...baseArgs, '--tools', 'stdio', '--tool-names', 'lookup'],
      env: { TOOLS_KEY: 'k' },
    });
    const plain = await s.turn('plain chat', {
      args: baseArgs,
      env: { TOOLS_KEY: 'k' },
    });

    expect(withTools.exit).toBe(0);
    expect(plain.exit).toBe(0);
    expect(Array.isArray(oai.requests[0].body.tools)).toBe(true);
    expect(oai.requests[1].body.tools).toBeUndefined();
  });
});
