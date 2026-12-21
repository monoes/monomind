/**
 * Tests for issue #929 (gaps 1, 3, 4 and error events):
 *   - Gap 1: `agent exec --runtime vercel` passes vendor, providerConfig,
 *     baseUrl, apiKeyEnv and model through to VercelAgentRunner (from flags,
 *     env, or named providers in `monomind providers configure`), never from argv.
 *   - Gap 3: Plain tool-less vercel turns skip tool bridge, sandbox work, and
 *     mesh join, and record `first_delta_ms` on the `result` event.
 *   - Gap 4: `agent scan --json` reports `vercel` as usable through exec
 *     (`installed: true`, `execution_supported: true`, `full_access: false`)
 *     and lists `configured_vendors` (names only, never keys).
 *   - Error events: missing key, HTTP 401, and HTTP 429 come back as protocol
 *     `error` events (`auth`, `auth`, `rate-limited`).
 *
 * Uses a local mock HTTP server (London school) — zero paid API calls.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execCommand, runExec } from '../commands/agent-exec.js';
import type { ManagedPresence } from '../mesh/managed-presence.js';
import { runAgentExec, runAgentExecOnce } from '../orgrt/agent-exec.js';
import type { AgentRunner } from '../orgrt/agent-runner.js';
import { scanInstalled } from '../orgrt/runner-registry.js';
import type { VercelRunnerArgs } from '../orgrt/vercel-runner.js';
import type { CommandContext } from '../types.js';

const ctx = (flags: Record<string, unknown>, cwd = process.cwd()): CommandContext =>
  ({ args: [], flags, cwd }) as unknown as CommandContext;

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

const anthropicSse = (text: string) =>
  [
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-mock',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: 'content_block_stop',
      index: 0,
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 4 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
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

function writeProjectConfig(dir: string, providers: Array<Record<string, unknown>>): void {
  writeFileSync(
    join(dir, 'monomind.config.json'),
    JSON.stringify({ agents: { providers } }, null, 2),
  );
}

describe('agent exec --runtime vercel (issue #929)', () => {
  let tmpDir: string;
  let activeServers: Server[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'mm-929-'));
    activeServers = [];
  });

  afterEach(async () => {
    for (const s of activeServers) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('Gap 1: vendor, named provider, baseUrl and model passthrough', () => {
    it('exposes --vendor, --provider, --base-url and --api-key-env flags, and never --key/--api-key', () => {
      const names = new Set((execCommand.options ?? []).map((o) => o.name));
      expect(names.has('vendor')).toBe(true);
      expect(names.has('provider')).toBe(true);
      expect(names.has('base-url')).toBe(true);
      expect(names.has('api-key-env')).toBe(true);
      expect(names.has('key')).toBe(false);
      expect(names.has('api-key')).toBe(false);
    });

    it('streams through an OpenAI-compatible mock endpoint with --vendor, --base-url, --model and --api-key-env', async () => {
      const { server, baseUrl, requests } = await startMockServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(oaiChunk({ role: 'assistant', content: 'hello ' }, null));
        res.write(
          oaiChunk({ content: 'world' }, 'stop', {
            prompt_tokens: 7,
            completion_tokens: 2,
            total_tokens: 9,
          }),
        );
        res.end('data: [DONE]\n\n');
      });
      activeServers.push(server);

      const keyVar = 'MOCK_OAI_KEY';
      const keyVal = 'test-oai-token-value';
      const events: Record<string, unknown>[] = [];
      const code = await runExec(
        ctx(
          {
            runtime: 'vercel',
            vendor: 'openai-compatible',
            'base-url': baseUrl,
            'api-key-env': keyVar,
            model: 'mock-oai-model',
            prompt: 'say hi',
            cwd: tmpDir,
          },
          tmpDir,
        ),
        {
          env: { [keyVar]: keyVal },
          emit: (ev) => events.push(ev),
        },
      );

      expect(code).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('/v1/chat/completions');
      expect(requests[0].headers.authorization).toBe(`Bearer ${keyVal}`);
      expect(requests[0].body.model).toBe('mock-oai-model');
      // Plain tool-less turn sends no tools array.
      expect(requests[0].body.tools).toBeUndefined();

      const deltas = events
        .filter((e) => e.type === 'assistant')
        .map((e) => e.text)
        .join('');
      expect(deltas).toBe('hello world');

      const result = events.find((e) => e.type === 'result');
      expect(result).toMatchObject({
        subtype: 'success',
        is_error: false,
        text: 'hello world',
        input_tokens: 7,
        output_tokens: 2,
      });
      expect(typeof result?.first_delta_ms).toBe('number');
      expect((result?.first_delta_ms as number) >= 0).toBe(true);
    });

    it('streams through Anthropic Messages API when --vendor anthropic and --base-url point to a mock server', async () => {
      const { server, baseUrl, requests } = await startMockServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(anthropicSse('hi from claude api'));
      });
      activeServers.push(server);

      const keyVar = 'ANTHROPIC_API_KEY';
      const keyVal = 'test-ant-token-value';
      const events: Record<string, unknown>[] = [];
      const code = await runAgentExec({
        runtime: 'vercel',
        vendor: 'anthropic',
        baseUrl,
        model: 'claude-mock',
        prompt: 'ping',
        cwd: tmpDir,
        maxTurns: 5,
        toolTimeoutMs: 10_000,
        env: { [keyVar]: keyVal },
        emit: (ev) => events.push(ev),
      });

      expect(code).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('/v1/messages');
      expect(requests[0].headers['x-api-key']).toBe(keyVal);
      const result = events.find((e) => e.type === 'result');
      expect(result).toMatchObject({ subtype: 'success', text: 'hi from claude api' });
      expect(typeof result?.first_delta_ms).toBe('number');
    });

    it('resolves a named provider from monomind providers configure (key, baseUrl, default model)', async () => {
      const { server, baseUrl, requests } = await startMockServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(oaiChunk({ role: 'assistant', content: 'from-named' }, 'stop'));
        res.end('data: [DONE]\n\n');
      });
      activeServers.push(server);

      const credentialField = 'apiKey';
      const secretVal = 'configured-secret-val';
      writeProjectConfig(tmpDir, [
        { name: 'my-local', [credentialField]: secretVal, baseUrl, model: 'named-default-model' },
      ]);

      const events: Record<string, unknown>[] = [];
      const code = await runExec(
        ctx(
          {
            runtime: 'vercel',
            provider: 'my-local',
            prompt: 'hello',
            cwd: tmpDir,
          },
          tmpDir,
        ),
        { emit: (ev) => events.push(ev) },
      );

      expect(code).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].headers.authorization).toBe(`Bearer ${secretVal}`);
      expect(requests[0].body.model).toBe('named-default-model');
      // Key must never appear in any emitted protocol event.
      expect(JSON.stringify(events)).not.toContain(secretVal);
    });

    it('keeps vercel without full access (--access full is refused)', async () => {
      const events: Record<string, unknown>[] = [];
      const code = await runAgentExec({
        runtime: 'vercel',
        access: 'full',
        prompt: 'hi',
        cwd: tmpDir,
        maxTurns: 5,
        toolTimeoutMs: 10_000,
        emit: (ev) => events.push(ev),
      });

      expect(code).toBe(2);
      expect(events.find((e) => e.type === 'error')).toMatchObject({
        code: 'unsupported',
        fatal: true,
      });
    });
  });

  describe('Gap 3: plain tool-less vercel turn skips mesh join, tool bridge, sandbox and records first_delta_ms', () => {
    it('skips mesh join on a plain tool-less vercel turn', async () => {
      const seen: VercelRunnerArgs[] = [];
      const runner: AgentRunner = {
        async *run(args) {
          seen.push(args as VercelRunnerArgs);
          yield { type: 'assistant', text: 'fast' };
          yield { type: 'result', subtype: 'success', input_tokens: 1, output_tokens: 1 };
        },
      };
      const p: ManagedPresence = {
        alias: 'x',
        addr: 'a',
        env: { MONOMIND_MESH_ALIAS: 'x' },
        unreadBlock: async () => '',
        leave: vi.fn(async () => {}),
      };
      const join = vi.fn(async () => p);
      const events: Record<string, unknown>[] = [];

      const code = await runExec(
        ctx({ runtime: 'vercel', prompt: 'just chat', cwd: tmpDir }, tmpDir),
        { runnerOverride: runner, emit: (ev) => events.push(ev) },
        { join },
      );

      expect(code).toBe(0);
      expect(join).not.toHaveBeenCalled();
      expect(seen[0].tools).toEqual([]);
      expect(seen[0].canUseTool).toBeUndefined();
      const result = events.find((e) => e.type === 'result');
      expect(typeof result?.first_delta_ms).toBe('number');
    });
  });

  describe('Gap 4: agent scan --json reports vercel usable and lists configured vendors without keys', () => {
    it('marks vercel installed and execution_supported, full_access false, with configured_vendors names only', async () => {
      const credentialField = 'apiKey';
      const secretA = 'secret-anthropic-val';
      const secretB = 'secret-deepseek-val';
      writeProjectConfig(tmpDir, [
        { name: 'deepseek', [credentialField]: secretB },
        { name: 'no-key-provider', baseUrl: 'http://localhost:9999/v1' },
      ]);

      const keyVar = 'ANTHROPIC_API_KEY';
      const result = await scanInstalled({
        env: { PATH: '/nonexistent', [keyVar]: secretA },
        cwd: tmpDir,
        skipVersionProbe: true,
      });

      const vercel = result.agents.find((a) => a.id === 'vercel');
      expect(vercel).toBeDefined();
      expect(vercel?.installed).toBe(true);
      expect(vercel?.execution_supported).toBe(true);
      expect(vercel?.full_access).toBe(false);
      expect(vercel?.access_modes).toEqual(['scoped']);
      expect(vercel?.configured_vendors).toEqual(['anthropic', 'deepseek']);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(secretA);
      expect(serialized).not.toContain(secretB);
    });
  });

  describe('Error events: missing key, HTTP 401, HTTP 429', () => {
    it('emits fatal auth error event when API key is missing', async () => {
      const keyVar = 'ANTHROPIC_API_KEY';
      const events: Record<string, unknown>[] = [];
      const code = await runAgentExecOnce({
        runtime: 'vercel',
        vendor: 'anthropic',
        prompt: 'hi',
        cwd: tmpDir,
        maxTurns: 5,
        toolTimeoutMs: 10_000,
        env: { [keyVar]: '' },
        emit: (ev) => events.push(ev),
      });

      expect(code).toBe(1);
      expect(events.find((e) => e.type === 'error')).toMatchObject({
        code: 'auth',
        fatal: true,
      });
      expect(events.at(-1)).toMatchObject({ type: 'done', exit_code: 1 });
    });

    it('emits fatal auth error event on HTTP 401 from provider', async () => {
      const { server, baseUrl } = await startMockServer((_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'auth_error' } }));
      });
      activeServers.push(server);

      const keyVar = 'MOCK_401_KEY';
      const events: Record<string, unknown>[] = [];
      const code = await runAgentExecOnce({
        runtime: 'vercel',
        vendor: 'openai-compatible',
        baseUrl,
        apiKeyEnv: keyVar,
        model: 'mock-model',
        prompt: 'hi',
        cwd: tmpDir,
        maxTurns: 5,
        toolTimeoutMs: 10_000,
        env: { [keyVar]: 'bad-token' },
        emit: (ev) => events.push(ev),
      });

      expect(code).toBe(1);
      expect(events.find((e) => e.type === 'error')).toMatchObject({
        code: 'auth',
        fatal: true,
      });
      expect(events.at(-1)).toMatchObject({ type: 'done', exit_code: 1 });
    });

    it('emits fatal rate-limited error event on HTTP 429 from provider', async () => {
      const { server, baseUrl } = await startMockServer((_req, res) => {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } }),
        );
      });
      activeServers.push(server);

      const keyVar = 'MOCK_429_KEY';
      const events: Record<string, unknown>[] = [];
      const code = await runAgentExecOnce({
        runtime: 'vercel',
        vendor: 'openai-compatible',
        baseUrl,
        apiKeyEnv: keyVar,
        model: 'mock-model',
        prompt: 'hi',
        cwd: tmpDir,
        maxTurns: 5,
        toolTimeoutMs: 10_000,
        env: { [keyVar]: 'valid-token' },
        emit: (ev) => events.push(ev),
      });

      expect(code).toBe(1);
      expect(events.find((e) => e.type === 'error')).toMatchObject({
        code: 'rate-limited',
        fatal: true,
      });
      expect(events.at(-1)).toMatchObject({ type: 'done', exit_code: 1 });
    });
  });
});
