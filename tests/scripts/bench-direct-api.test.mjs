/**
 * Tests for scripts/bench-direct-api.mjs (#929):
 * stats aggregation, CLI arg parsing, local mock OpenAI-compatible HTTP server,
 * raw API measurement, London-school mocked agent serve (including graceful skip),
 * and report formatting.
 */

import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatReport,
  measurePersistentServe,
  measureRawApi,
  parseArgs,
  percentile,
  startMockServer,
  summarizeSamples,
} from '../../scripts/bench-direct-api.mjs';

/** Create a fake ChildProcess with controllable stdin/stdout/stderr for London-school tests. */
function createFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

describe('stats helpers', () => {
  it('computes interpolated percentiles accurately', () => {
    expect(percentile([10], 50)).toBe(10);
    expect(percentile([10], 95)).toBe(10);
    expect(percentile([10, 20, 30, 40], 50)).toBe(25);
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 50], 95)).toBe(48);
  });

  it('summarizes ttftMs and totalMs samples', () => {
    const summary = summarizeSamples([
      { ttftMs: 20, totalMs: 50 },
      { ttftMs: 10, totalMs: 30 },
      { ttftMs: 30, totalMs: 70 },
    ]);
    expect(summary.count).toBe(3);
    expect(summary.ttftMs).toEqual({ min: 10, median: 20, p95: 29, max: 30, mean: 20 });
    expect(summary.totalMs).toEqual({ min: 30, median: 50, p95: 68, max: 70, mean: 50 });
  });

  it('returns null stats for empty samples', () => {
    expect(summarizeSamples([])).toEqual({ count: 0, ttftMs: null, totalMs: null });
  });
});

describe('parseArgs', () => {
  it('uses safe zero-cost mock defaults', () => {
    const cfg = parseArgs([]);
    expect(cfg.live).toBe(false);
    expect(cfg.runs).toBe(5);
    expect(cfg.vendor).toBe('openai-compatible');
    expect(cfg.model).toBe('mock-model');
    expect(cfg.json).toBe(false);
  });

  it('parses --runs, --live, --vendor, --base-url, --api-key-env, and --json', () => {
    const cfg = parseArgs([
      '--runs',
      '3',
      '--warmup',
      '0',
      '--live',
      '--vendor',
      'anthropic',
      '--model',
      'claude-sonnet-4-5',
      '--api-key-env',
      'MY_KEY',
      '--json',
    ]);
    expect(cfg.runs).toBe(3);
    expect(cfg.warmup).toBe(0);
    expect(cfg.live).toBe(true);
    expect(cfg.vendor).toBe('anthropic');
    expect(cfg.model).toBe('claude-sonnet-4-5');
    expect(cfg.apiKeyEnv).toBe('MY_KEY');
    expect(cfg.json).toBe(true);
  });

  it('rejects invalid --runs or secret-in-argv flags', () => {
    expect(() => parseArgs(['--runs', '0'])).toThrow(/--runs/);
    expect(() => parseArgs(['--api-key', 'sk-secret'])).toThrow(/--api-key-env|unknown/i);
  });
});

describe('startMockServer and measureRawApi', () => {
  let server;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
  });

  it('streams OpenAI-compatible SSE chunks and tracks request count', async () => {
    server = await startMockServer({ firstTokenDelayMs: 5, tokenDelayMs: 2, chunks: 3 });
    expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);

    const res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const body = await res.text();
    expect(body).toContain('chat.completion.chunk');
    expect(body).toContain('data: [DONE]');
    expect(server.requestCount()).toBe(1);
  });

  it('serves non-streaming JSON and returns 404 for unknown routes', async () => {
    server = await startMockServer({ firstTokenDelayMs: 0, tokenDelayMs: 0, chunks: 2 });

    const okRes = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.model).toBe('test-model');
    expect(json.choices[0].message.content).toBeTruthy();

    const notFound = await fetch(`${server.baseUrl}/unknown`);
    expect(notFound.status).toBe(404);
  });

  it('measures raw API ttftMs and totalMs over N runs against the mock server', async () => {
    server = await startMockServer({ firstTokenDelayMs: 5, tokenDelayMs: 2, chunks: 2 });
    const leg = await measureRawApi({
      runs: 2,
      vendor: 'openai-compatible',
      baseUrl: server.baseUrl,
      model: 'mock-model',
      prompt: 'hi',
      credential: 'mock-local-token',
      timeoutMs: 5000,
    });

    expect(leg.status).toBe('ok');
    expect(leg.samples).toHaveLength(2);
    for (const sample of leg.samples) {
      expect(sample.ttftMs).toBeGreaterThanOrEqual(0);
      expect(sample.totalMs).toBeGreaterThanOrEqual(sample.ttftMs);
    }
    expect(leg.summary.count).toBe(2);
    expect(server.requestCount()).toBe(2);
  });
});

describe('measurePersistentServe (London-school mocks)', () => {
  it('skips cleanly with a clear message when agent serve is missing', async () => {
    const fakeChild = createFakeChild();
    const spawnMock = vi.fn(() => {
      queueMicrotask(() => {
        fakeChild.stderr.end('Unknown command: serve\n');
        fakeChild.stdout.end();
        fakeChild.emit('exit', 1, null);
      });
      return fakeChild;
    });

    const leg = await measurePersistentServe(
      {
        cliPath: '/fake/cli.js',
        runs: 2,
        warmup: 0,
        vendor: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        model: 'mock-model',
        prompt: 'hi',
        workCwd: tmpdir(),
        env: {},
        timeoutMs: 5000,
      },
      { spawn: spawnMock },
    );

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(leg.status).toBe('skipped');
    expect(leg.reason).toMatch(/agent serve/i);
  });

  it('measures ttftMs and totalMs across sequential turns on a persistent serve process', async () => {
    const fakeChild = createFakeChild();
    const receivedTurns = [];
    const spawnMock = vi.fn(() => {
      queueMicrotask(() => {
        fakeChild.stdout.write(`${JSON.stringify({ v: 1, type: 'ready', version: '2.32.1' })}\n`);
      });
      fakeChild.stdin.setEncoding('utf8');
      let buf = '';
      fakeChild.stdin.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const frame = JSON.parse(line);
          receivedTurns.push(frame);
          fakeChild.stdout.write(
            `${JSON.stringify({ v: 1, type: 'start', turn: frame.turn })}\n` +
              `${JSON.stringify({ v: 1, type: 'assistant', text: 'ok', turn: frame.turn })}\n` +
              `${JSON.stringify({ v: 1, type: 'done', exit_code: 0, turn: frame.turn })}\n`,
          );
        }
      });
      fakeChild.stdin.on('end', () => {
        fakeChild.emit('exit', 0, null);
      });
      return fakeChild;
    });

    const mockEnv = Object.fromEntries([['OPENAI_API_KEY', 'mock-local-value']]);
    const leg = await measurePersistentServe(
      {
        cliPath: '/fake/cli.js',
        runs: 2,
        warmup: 1,
        vendor: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        model: 'mock-model',
        prompt: 'hi',
        workCwd: tmpdir(),
        env: mockEnv,
        turnEnv: mockEnv,
        timeoutMs: 5000,
      },
      { spawn: spawnMock },
    );

    expect(leg.status).toBe('ok');
    expect(leg.samples).toHaveLength(2);
    expect(receivedTurns).toHaveLength(3); // 1 warmup + 2 timed
    // Credentials must never appear in args
    for (const frame of receivedTurns) {
      expect(frame.args.join(' ')).not.toContain('mock-local-value');
    }
  });
});

describe('formatReport', () => {
  it('prints completed and skipped legs clearly', () => {
    const text = formatReport({
      mode: 'mock',
      vendor: 'openai-compatible',
      model: 'mock-model',
      runs: 2,
      legs: {
        raw: {
          status: 'ok',
          summary: {
            count: 2,
            ttftMs: { min: 10, median: 12, p95: 14, max: 14, mean: 12 },
            totalMs: { min: 20, median: 22, p95: 24, max: 24, mean: 22 },
          },
        },
        coldExec: {
          status: 'ok',
          summary: {
            count: 2,
            ttftMs: { min: 200, median: 210, p95: 220, max: 220, mean: 210 },
            totalMs: { min: 220, median: 230, p95: 240, max: 240, mean: 230 },
          },
        },
        persistentServe: {
          status: 'skipped',
          reason: 'monomind agent serve is unavailable',
        },
      },
    });
    expect(text).toContain('raw API');
    expect(text).toContain('cold agent exec');
    expect(text).toContain('persistent agent serve');
    expect(text).toContain('skipped: monomind agent serve is unavailable');
    expect(text).toContain('+208.0ms');
    expect(text).not.toContain('+-');
  });
});
