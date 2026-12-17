/**
 * A vercel role against an OpenAI-compatible endpoint, over real HTTP: the
 * real `ai` and `@ai-sdk/openai` packages talk to a local server that speaks
 * the Chat Completions streaming protocol. Checks the wire path end to end —
 * the endpoint and key reach the request, a streamed tool call runs the
 * built-in tool, and the next request carries the tool result back.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentMessage } from '../orgrt/agent-runner.js';
import { VercelAgentRunner } from '../orgrt/vercel-runner.js';

const chunk = (delta: Record<string, unknown>, finish: string | null, usage?: unknown) =>
  `data: ${JSON.stringify({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'local-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;

const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
const replies = [
  [
    chunk(
      {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: {
              name: 'Write',
              arguments: JSON.stringify({ file_path: 'a.txt', content: 'hi' }),
            },
          },
        ],
      },
      null,
    ),
    chunk({}, 'tool_calls', usage),
  ],
  [chunk({ role: 'assistant', content: 'done' }, null), chunk({}, 'stop', usage)],
];

let server: Server;
let base: string;
let dir: string;
let requests: Array<{ url?: string; auth?: string; body: any }>;

const readBody = (req: IncomingMessage) =>
  new Promise<string>((done) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
    });
    req.on('end', () => done(s));
  });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vercel-oai-'));
  requests = [];
  server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const c of replies[requests.length - 1] ?? []) res.write(c);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

describe('vercel runtime against an OpenAI-compatible endpoint', () => {
  it('runs a streamed tool call through Chat Completions and sends the result back', async () => {
    const msgs: AgentMessage[] = [];
    for await (const m of new VercelAgentRunner().run({
      tools: [],
      prompt: (async function* () {
        yield 'write a.txt';
      })(),
      systemPrompt: 'sys',
      cwd: dir,
      env: { MONOMIND_ORG_DIR: dir, MONOMIND_ROLE_ID: 'dev', LOCAL_KEY: 'sk-local' },
      maxTurns: 5,
      model: 'local-model',
      providerConfig: {
        kind: 'vercel-api-key',
        vendor: 'openai-compatible',
        baseUrl: base,
        apiKeyEnv: 'LOCAL_KEY',
      },
      builtinTools: true,
      canUseTool: async () => ({ behavior: 'allow' }),
    } as any)) {
      msgs.push(m);
    }
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe('/v1/chat/completions');
    expect(requests[0].auth).toBe('Bearer sk-local');
    expect(requests[0].body.tools.map((t: any) => t.function.name)).toEqual([
      'Read',
      'Write',
      'Edit',
      'Bash',
    ]);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('hi');
    const toolMsg = requests[1].body.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg).toMatchObject({ tool_call_id: 'call_1' });
    expect(String(toolMsg.content)).toContain('wrote 2 characters');
    expect(msgs.find((m) => m.type === 'tool_result')).toMatchObject({
      tool_use_id: 'call_1',
      is_error: false,
    });
    const result = msgs.find((m) => m.type === 'result');
    expect(result).toMatchObject({ subtype: 'success', input_tokens: 24, output_tokens: 6 });
    // A custom endpoint is never priced.
    expect(result?.cost_usd).toBeUndefined();
  });
});
