/**
 * Direct-API (#929) integration & constraint tests (second CLI test tree):
 *   - Enforces the #929 constraint: Claude Free/Pro/Max subscription OAuth
 *     tokens (CLAUDE_CODE_OAUTH_TOKEN or sk-ant-oat* prefixes) are rejected
 *     for direct API calls in both `agent exec` and `agent serve`, without
 *     sending any outbound HTTP request.
 *   - Verifies Anthropic and OpenAI-compatible direct-API turns work with
 *     PATH=/nonexistent (no agent CLI binary installed) and keep pinned model
 *     IDs as written on custom `--base-url` endpoints.
 *   - Verifies HTTP 429 flows through full `runAgentExec` (with retry wrapper)
 *     as a protocol `error { code: "rate-limited", fatal: true }` event.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgentExec } from '../../src/orgrt/agent-exec.js';
import { runAgentServe } from '../../src/orgrt/agent-serve.js';
import { WarmPool } from '../../src/orgrt/agent-serve-warm.js';
import { scanInstalled } from '../../src/orgrt/runner-registry.js';
import { VercelClientPool } from '../../src/orgrt/vercel-client-pool.js';
import { VercelAgentRunner } from '../../src/orgrt/vercel-runner.js';
import { AGENT_PROTOCOL_CAPABILITIES } from '../../src/protocol-capabilities.js';

interface ReqRecord {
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

const sse = (event: string, data: Record<string, unknown>) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const anthropicSse = (text: string, model: string) =>
  [
    sse('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 6, output_tokens: 0 },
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
      usage: { output_tokens: 2 },
    }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('');

const oaiSse = (text: string, model: string) =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  })}\n\ndata: [DONE]\n\n`;

function startFakeServer(
  handler: (req: ReqRecord, res: import('node:http').ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string; requests: ReqRecord[] }> {
  const requests: ReqRecord[] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const rec: ReqRecord = {
      url: req.url,
      headers: req.headers,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    requests.push(rec);
    handler(rec, res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1`, requests });
    });
  });
}

describe('direct-API #929 constraints, custom endpoints, and serve isolation', () => {
  let tmpDir: string;
  let servers: Server[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'mm-929-direct-'));
    servers = [];
  });

  afterEach(async () => {
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('advertises agent-exec-direct-api capability in the handshake', () => {
    expect(AGENT_PROTOCOL_CAPABILITIES).toContain('agent-exec-direct-api');
  });

  it('refuses Claude subscription OAuth tokens on Anthropic own API, but keeps custom gateways working', async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(anthropicSse('gateway-ok', 'claude-mock'));
    });
    servers.push(fake.server);

    const oauthTok = ['sk-ant-oat01', 'fake-subscription-token'].join('-');
    const oauthEnvName = 'CLAUDE_CODE_OAUTH_TOKEN';
    const keyEnvName = 'ANTHROPIC_API_KEY';

    // Case 1: Anthropic own API + --api-key-env CLAUDE_CODE_OAUTH_TOKEN -> refused
    const ev1: Record<string, unknown>[] = [];
    const code1 = await runAgentExec({
      runtime: 'vercel',
      vendor: 'anthropic',
      apiKeyEnv: oauthEnvName,
      model: 'claude-mock',
      prompt: 'hi',
      cwd: tmpDir,
      maxTurns: 3,
      toolTimeoutMs: 5_000,
      env: { [oauthEnvName]: 'some-val' },
      emit: (e) => ev1.push(e),
    });
    expect(code1).toBe(1);
    expect(ev1.find((e) => e.type === 'error')).toMatchObject({ code: 'auth', fatal: true });
    expect(String(ev1.find((e) => e.type === 'error')?.message)).toMatch(/oauth|subscription/i);
    expect(JSON.stringify(ev1)).not.toContain('some-val');

    // Case 2: Anthropic own API (default & explicit api.anthropic.com) + sk-ant-oat* -> refused
    for (const baseUrl of [undefined, 'https://api.anthropic.com/v1']) {
      const ev2: Record<string, unknown>[] = [];
      const code2 = await runAgentExec({
        runtime: 'vercel',
        vendor: 'anthropic',
        ...(baseUrl ? { baseUrl } : {}),
        model: 'claude-mock',
        prompt: 'hi',
        cwd: tmpDir,
        maxTurns: 3,
        toolTimeoutMs: 5_000,
        env: { [keyEnvName]: oauthTok },
        emit: (e) => ev2.push(e),
      });
      expect(code2).toBe(1);
      expect(ev2.find((e) => e.type === 'error')).toMatchObject({ code: 'auth', fatal: true });
      expect(JSON.stringify(ev2)).not.toContain(oauthTok);
    }

    // Case 3: Custom gateway (--base-url + --api-key-env) keeps working as on origin/main
    const gwEvents: Record<string, unknown>[] = [];
    const gwCode = await runAgentExec({
      runtime: 'vercel',
      vendor: 'anthropic',
      baseUrl: fake.baseUrl,
      apiKeyEnv: 'MY_GW_KEY',
      model: 'claude-mock',
      prompt: 'hi',
      cwd: tmpDir,
      maxTurns: 3,
      toolTimeoutMs: 5_000,
      env: { MY_GW_KEY: oauthTok },
      emit: (e) => gwEvents.push(e),
    });
    expect(gwCode).toBe(0);
    expect(gwEvents.find((e) => e.type === 'result')?.text).toBe('gateway-ok');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].headers['x-api-key']).toBe(oauthTok);

    // Case 4: Configured provider key wins over ambient OAuth token (finding 1)
    const realKey = ['sk-ant-api03', 'cfg-real-key'].join('-');
    const keyField = 'apiKey';
    writeFileSync(
      join(tmpDir, 'monomind.config.json'),
      JSON.stringify({
        agents: { providers: [{ name: 'anthropic', baseUrl: fake.baseUrl, [keyField]: realKey }] },
      }),
    );
    const cfgEvents: Record<string, unknown>[] = [];
    const cfgCode = await runAgentExec({
      runtime: 'vercel',
      provider: 'anthropic',
      model: 'claude-mock',
      prompt: 'hi',
      cwd: tmpDir,
      maxTurns: 3,
      toolTimeoutMs: 5_000,
      env: { [keyEnvName]: oauthTok },
      emit: (e) => cfgEvents.push(e),
    });
    expect(cfgCode).toBe(0);
    expect(fake.requests[1].headers['x-api-key']).toBe(realKey);
  });

  it('VercelAgentRunner (org roles) refuses subscription OAuth on Anthropic own API but allows custom base URLs (finding 4)', async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(anthropicSse('role-gw-ok', 'claude-mock'));
    });
    servers.push(fake.server);

    const runner = new VercelAgentRunner();
    const oauthTok = ['sk-ant-oat01', 'org-role-sub-token'].join('-');
    const promptOf = (text: string) =>
      (async function* () {
        yield text;
      })();

    const drain = async (args: Parameters<VercelAgentRunner['run']>[0]) => {
      const msgs = [];
      for await (const m of runner.run(args)) msgs.push(m);
      return msgs;
    };

    // Org role targeting Anthropic's own API (default & explicit URL) with sk-ant-oat* -> refused
    const antEnv = 'ANTHROPIC_API_KEY';
    const keyField = 'apiKey' as const;
    for (const baseUrl of [undefined, 'https://api.anthropic.com/v1']) {
      await expect(
        drain({
          vendor: 'anthropic',
          ...(baseUrl ? { providerConfig: { kind: 'vercel-api-key', baseUrl } } : {}),
          model: 'claude-mock',
          prompt: promptOf('hi'),
          systemPrompt: '',
          tools: [],
          cwd: tmpDir,
          env: { [antEnv]: oauthTok },
          maxTurns: 1,
        }),
      ).rejects.toThrow(/Claude subscription OAuth tokens/i);
    }

    // Org role with apiKeyEnv: CLAUDE_CODE_OAUTH_TOKEN or configured OAuth apiKey on Anthropic's own API -> refused
    await expect(
      drain({
        vendor: 'anthropic',
        providerConfig: { kind: 'vercel-api-key', apiKeyEnv: 'CLAUDE_CODE_OAUTH_TOKEN' },
        model: 'claude-mock',
        prompt: promptOf('hi'),
        systemPrompt: '',
        tools: [],
        cwd: tmpDir,
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'anything' },
        maxTurns: 1,
      }),
    ).rejects.toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
    await expect(
      drain({
        vendor: 'anthropic',
        providerConfig: { kind: 'vercel-api-key', [keyField]: oauthTok },
        model: 'claude-mock',
        prompt: promptOf('hi'),
        systemPrompt: '',
        tools: [],
        cwd: tmpDir,
        env: {},
        maxTurns: 1,
      }),
    ).rejects.toThrow(/Claude subscription OAuth tokens/i);

    // Org role using a custom base URL keeps working as on origin/main
    const gwMsgs = await drain({
      vendor: 'anthropic',
      providerConfig: { kind: 'vercel-api-key', baseUrl: fake.baseUrl, apiKeyEnv: 'ROLE_GW_KEY' },
      model: 'claude-mock',
      prompt: promptOf('hi'),
      systemPrompt: '',
      tools: [],
      cwd: tmpDir,
      env: { ROLE_GW_KEY: oauthTok },
      maxTurns: 1,
    });
    expect(gwMsgs.find((m) => m.type === 'assistant')?.text).toBe('role-gw-ok');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].headers['x-api-key']).toBe(oauthTok);
  });

  it('allows ANTHROPIC_BASE_URL gateways with sk-ant-oat* in exec, org roles, and scan without --base-url', async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(anthropicSse('env-gateway-ok', 'claude-mock'));
    });
    servers.push(fake.server);

    const oauthTok = ['sk-ant-oat01', 'env-gw-token'].join('-');
    const antEnv = 'ANTHROPIC_API_KEY';

    // 1. exec with ANTHROPIC_BASE_URL in opts.env (no --base-url) reaches the gateway.
    const execEnvEvents: Record<string, unknown>[] = [];
    const execEnvCode = await runAgentExec({
      runtime: 'vercel',
      vendor: 'anthropic',
      model: 'claude-mock',
      prompt: 'hi',
      cwd: tmpDir,
      maxTurns: 3,
      toolTimeoutMs: 5_000,
      env: { [antEnv]: oauthTok, ANTHROPIC_BASE_URL: fake.baseUrl },
      emit: (e) => execEnvEvents.push(e),
    });
    expect(execEnvCode).toBe(0);
    expect(execEnvEvents.find((e) => e.type === 'result')?.text).toBe('env-gateway-ok');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].headers['x-api-key']).toBe(oauthTok);

    // 2. exec & org role with process.env.ANTHROPIC_BASE_URL (no --base-url / providerConfig.baseUrl) reach the gateway.
    const prevBase = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = fake.baseUrl;
    try {
      const execProcEvents: Record<string, unknown>[] = [];
      const execProcCode = await runAgentExec({
        runtime: 'vercel',
        vendor: 'anthropic',
        model: 'claude-mock',
        prompt: 'hi',
        cwd: tmpDir,
        maxTurns: 3,
        toolTimeoutMs: 5_000,
        env: { [antEnv]: oauthTok },
        emit: (e) => execProcEvents.push(e),
      });
      expect(execProcCode).toBe(0);
      expect(execProcEvents.find((e) => e.type === 'result')?.text).toBe('env-gateway-ok');
      expect(fake.requests).toHaveLength(2);

      const runner = new VercelAgentRunner();
      const roleMsgs = [];
      for await (const m of runner.run({
        vendor: 'anthropic',
        providerConfig: { kind: 'vercel-api-key', vendor: 'anthropic' },
        model: 'claude-mock',
        prompt: (async function* () {
          yield 'hi';
        })(),
        systemPrompt: '',
        tools: [],
        cwd: tmpDir,
        env: { [antEnv]: oauthTok },
        maxTurns: 1,
      })) {
        roleMsgs.push(m);
      }
      expect(roleMsgs.find((m) => m.type === 'assistant')?.text).toBe('env-gateway-ok');
      expect(fake.requests).toHaveLength(3);
      expect(fake.requests[2].headers['x-api-key']).toBe(oauthTok);

      // Explicit first-party providerConfig.baseUrl overrides process.env.ANTHROPIC_BASE_URL -> still refused.
      await expect(
        (async () => {
          for await (const _ of runner.run({
            vendor: 'anthropic',
            providerConfig: {
              kind: 'vercel-api-key',
              vendor: 'anthropic',
              baseUrl: 'https://api.anthropic.com/v1',
            },
            model: 'claude-mock',
            prompt: (async function* () {
              yield 'hi';
            })(),
            systemPrompt: '',
            tools: [],
            cwd: tmpDir,
            env: { [antEnv]: oauthTok },
            maxTurns: 1,
          })) {
            /* drain */
          }
        })(),
      ).rejects.toThrow(/Claude subscription OAuth tokens/i);
      expect(fake.requests).toHaveLength(3);
    } finally {
      if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = prevBase;
    }

    // 3. org role with ANTHROPIC_BASE_URL in args.env only (process.env unset) reaches the gateway.
    const runner = new VercelAgentRunner();
    const roleArgsEnvMsgs = [];
    for await (const m of runner.run({
      vendor: 'anthropic',
      providerConfig: { kind: 'vercel-api-key', vendor: 'anthropic' },
      model: 'claude-mock',
      prompt: (async function* () {
        yield 'hi';
      })(),
      systemPrompt: '',
      tools: [],
      cwd: tmpDir,
      env: { [antEnv]: oauthTok, ANTHROPIC_BASE_URL: fake.baseUrl },
      maxTurns: 1,
    })) {
      roleArgsEnvMsgs.push(m);
    }
    expect(roleArgsEnvMsgs.find((m) => m.type === 'assistant')?.text).toBe('env-gateway-ok');
    expect(fake.requests).toHaveLength(4);

    // 4. agent scan keeps anthropic when ANTHROPIC_BASE_URL points at a gateway.
    const scan = await scanInstalled({
      env: { PATH: '/nonexistent', [antEnv]: oauthTok, ANTHROPIC_BASE_URL: fake.baseUrl },
      cwd: tmpDir,
      skipVersionProbe: true,
    });
    const vercel = scan.agents.find((a) => a.id === 'vercel');
    expect(vercel?.configured_vendors).toContain('anthropic');
  });

  it('keeps pinned model IDs unchanged on custom --base-url for both Anthropic and OpenAI-compatible with no CLI on PATH', async () => {
    const ant = await startFakeServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(anthropicSse('ant-reply', String(req.body.model)));
    });
    const oai = await startFakeServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(oaiSse('oai-reply', String(req.body.model)));
    });
    servers.push(ant.server, oai.server);

    const antKey = 'ANTHROPIC_API_KEY';
    const oaiKey = 'LOCAL_OAI_KEY';

    const antEvents: Record<string, unknown>[] = [];
    const antCode = await runAgentExec({
      runtime: 'vercel',
      vendor: 'anthropic',
      baseUrl: ant.baseUrl,
      model: 'claude-sonnet-4-5',
      prompt: 'hello',
      cwd: tmpDir,
      maxTurns: 3,
      toolTimeoutMs: 5_000,
      env: { PATH: '/nonexistent', [antKey]: 'ant-key-ok' },
      emit: (e) => antEvents.push(e),
    });
    expect(antCode).toBe(0);
    expect(ant.requests[0].body.model).toBe('claude-sonnet-4-5');
    expect(antEvents.find((e) => e.type === 'start')?.model).toBe('claude-sonnet-4-5');
    expect(antEvents.find((e) => e.type === 'result')?.text).toBe('ant-reply');

    const oaiEvents: Record<string, unknown>[] = [];
    const oaiCode = await runAgentExec({
      runtime: 'vercel',
      vendor: 'openai-compatible',
      baseUrl: oai.baseUrl,
      apiKeyEnv: oaiKey,
      model: 'claude-sonnet-4-5',
      prompt: 'hello',
      cwd: tmpDir,
      maxTurns: 3,
      toolTimeoutMs: 5_000,
      env: { PATH: '/nonexistent', [oaiKey]: 'oai-key-ok' },
      emit: (e) => oaiEvents.push(e),
    });
    expect(oaiCode).toBe(0);
    expect(oai.requests[0].body.model).toBe('claude-sonnet-4-5');
    expect(oaiEvents.find((e) => e.type === 'result')?.text).toBe('oai-reply');
  });

  it('surfaces HTTP 429 through full runAgentExec (with retry wrapper) as fatal rate-limited error', async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
    });
    servers.push(fake.server);

    const keyEnv = 'MOCK_429_FULL_KEY';
    const events: Record<string, unknown>[] = [];
    const code = await runAgentExec({
      runtime: 'vercel',
      vendor: 'openai-compatible',
      baseUrl: fake.baseUrl,
      apiKeyEnv: keyEnv,
      model: 'mock-model',
      prompt: 'hi',
      cwd: tmpDir,
      maxTurns: 3,
      timeoutMs: 500,
      toolTimeoutMs: 5_000,
      env: { [keyEnv]: 'tok' },
      emit: (e) => events.push(e),
    });

    expect(code).toBe(1);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      code: 'rate-limited',
      fatal: true,
    });
    expect(events.at(-1)).toMatchObject({ type: 'done', exit_code: 1 });
  });

  it('agent serve refuses OAuth subscription tokens on vercel turns and stays healthy', async () => {
    const ant = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(anthropicSse('ok-after-oauth-refusal', 'claude-mock'));
    });
    servers.push(ant.server);

    const input = new PassThrough();
    const events: Record<string, any>[] = [];
    const waiters = new Set<() => void>();
    const donePromise = runAgentServe({
      input,
      version: '0.0.0',
      pool: new WarmPool({ max: 1, idleMs: 60_000 }),
      vercelClients: new VercelClientPool(),
      maxConcurrent: 4,
      write: (ev) => {
        events.push(ev);
        for (const fn of [...waiters]) fn();
      },
    });
    const until = (pred: (e: Record<string, any>) => boolean) =>
      new Promise<Record<string, any>>((resolve) => {
        const check = () => {
          const hit = events.find(pred);
          if (!hit) return;
          waiters.delete(check);
          resolve(hit);
        };
        waiters.add(check);
        check();
      });

    try {
      const ready = await until((e) => e.type === 'ready');
      expect(ready.capabilities).toContain('agent-exec-direct-api');

      const oauthTok = ['sk-ant-oat01', 'serve-sub-token'].join('-');
      const keyEnv = 'ANTHROPIC_API_KEY';
      input.write(
        `${JSON.stringify({
          type: 'turn',
          turn: 'bad1',
          prompt: 'hi',
          env: { [keyEnv]: oauthTok },
          args: ['--runtime', 'vercel', '--vendor', 'anthropic', '--model', 'claude-mock', '--cwd', tmpDir],
        })}\n`,
      );
      await until((e) => e.turn === 'bad1' && e.type === 'done');
      const badEvents = events.filter((e) => e.turn === 'bad1');
      expect(badEvents.find((e) => e.type === 'error')).toMatchObject({
        code: 'auth',
        fatal: true,
      });
      expect(ant.requests).toHaveLength(0);

      input.write(
        `${JSON.stringify({
          type: 'turn',
          turn: 'ok1',
          prompt: 'hi',
          env: { [keyEnv]: 'real-api-key-val' },
          args: [
            '--runtime',
            'vercel',
            '--vendor',
            'anthropic',
            '--base-url',
            ant.baseUrl,
            '--model',
            'claude-mock',
            '--cwd',
            tmpDir,
          ],
        })}\n`,
      );
      await until((e) => e.turn === 'ok1' && e.type === 'done');
      const okEvents = events.filter((e) => e.turn === 'ok1');
      expect(okEvents.find((e) => e.type === 'result')?.text).toBe('ok-after-oauth-refusal');
      expect(JSON.stringify(events)).not.toContain(oauthTok);
    } finally {
      input.end();
      await donePromise;
    }
  });
});
