/**
 * Shared helpers for scripts/bench-direct-api.mjs (#929):
 * percentile/summary stats, local mock OpenAI-compatible HTTP server, and report formatting.
 */

import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

const VENDOR_DEFAULTS = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  anthropic: {
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-5',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  },
  'openai-compatible': {
    baseUrl: '',
    model: 'mock-model',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
};

function parseIntFlag(name, raw, min) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min} (got "${raw}")`);
  }
  return n;
}

export function parseArgs(argv) {
  const cfg = {
    runs: 5,
    warmup: 1,
    prompt: 'Reply with the single word: ok',
    live: false,
    vendor: undefined,
    model: undefined,
    baseUrl: undefined,
    apiKeyEnv: undefined,
    firstTokenDelayMs: 10,
    tokenDelayMs: 5,
    chunks: 3,
    cliPath: DEFAULT_CLI,
    timeoutMs: 30_000,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') cfg.help = true;
    else if (arg === '--live') cfg.live = true;
    else if (arg === '--json') cfg.json = true;
    else if (arg === '--runs' || arg === '-n') cfg.runs = parseIntFlag('--runs', next(), 1);
    else if (arg === '--warmup') cfg.warmup = parseIntFlag('--warmup', next(), 0);
    else if (arg === '--prompt' || arg === '-p') cfg.prompt = next();
    else if (arg === '--vendor') cfg.vendor = next();
    else if (arg === '--model' || arg === '-m') cfg.model = next();
    else if (arg === '--base-url') cfg.baseUrl = next();
    else if (arg === '--api-key-env') cfg.apiKeyEnv = next();
    else if (arg === '--cli') cfg.cliPath = resolve(next());
    else if (arg === '--timeout-ms') cfg.timeoutMs = parseIntFlag('--timeout-ms', next(), 100);
    else if (arg === '--first-token-delay-ms')
      cfg.firstTokenDelayMs = parseIntFlag('--first-token-delay-ms', next(), 0);
    else if (arg === '--token-delay-ms')
      cfg.tokenDelayMs = parseIntFlag('--token-delay-ms', next(), 0);
    else if (arg === '--chunks') cfg.chunks = parseIntFlag('--chunks', next(), 1);
    else if (arg === '--api-key' || arg === '--key') {
      throw new Error('never pass API keys in argv; use --api-key-env NAME to read from env');
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  const vendor = cfg.vendor ?? (cfg.live ? 'openai' : 'openai-compatible');
  const defaults = VENDOR_DEFAULTS[vendor] ?? VENDOR_DEFAULTS['openai-compatible'];
  cfg.vendor = vendor;
  cfg.model = cfg.model ?? defaults.model;
  cfg.apiKeyEnv = cfg.apiKeyEnv ?? defaults.apiKeyEnv;
  if (cfg.live && !cfg.baseUrl && defaults.baseUrl) {
    cfg.baseUrl = defaults.baseUrl;
  }
  return cfg;
}

export function usageText() {
  return [
    'Usage: node scripts/bench-direct-api.mjs [options]',
    '',
    'Options:',
    '  --runs, -n N             Timed runs per leg (default: 5)',
    '  --warmup N               Warmup turns for persistent serve (default: 1)',
    '  --prompt, -p TEXT        Prompt to send',
    '  --live                   Use real API endpoint & key from env (default: local mock)',
    '  --vendor NAME            Vendor slug: openai-compatible, openai, anthropic',
    '  --model, -m ID           Model ID',
    '  --base-url URL           Custom API base URL (with --live)',
    '  --api-key-env NAME       Env var holding API key (never pass keys in argv)',
    '  --first-token-delay-ms N Mock server TTFT delay in ms (default: 10)',
    '  --token-delay-ms N       Mock server inter-token delay in ms (default: 5)',
    '  --chunks N               Mock server streamed chunks (default: 3)',
    '  --cli PATH               Path to monomind CLI entrypoint',
    '  --timeout-ms N           Per-run timeout in ms (default: 30000)',
    '  --json                   Output JSON report',
    '  --help, -h               Show this help',
  ].join('\n');
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeSeries(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    min: sorted[0],
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

export function summarizeSamples(samples) {
  if (!samples || samples.length === 0) {
    return { count: 0, ttftMs: null, totalMs: null };
  }
  return {
    count: samples.length,
    ttftMs: summarizeSeries(samples.map((s) => s.ttftMs)),
    totalMs: summarizeSeries(samples.map((s) => s.totalMs)),
  };
}

export const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** Start a local loopback OpenAI-compatible HTTP server for zero-cost benchmarking. */
export async function startMockServer(opts = {}) {
  const firstTokenDelayMs = opts.firstTokenDelayMs ?? 10;
  const tokenDelayMs = opts.tokenDelayMs ?? 5;
  const chunkCount = opts.chunks ?? 3;
  const tokens = Array.from({ length: chunkCount }, (_, idx) => (idx === 0 ? 'ok' : ` ${idx}`));
  let requests = 0;

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || !/^(?:\/v1)?\/chat\/completions$/.test(urlPath)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    requests++;
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }

    const model = typeof body.model === 'string' && body.model ? body.model : 'mock-model';
    const created = Math.floor(Date.now() / 1000);
    const id = `chatcmpl-mock-${requests}`;

    if (body.stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      await sleep(firstTokenDelayMs);
      for (let i = 0; i < tokens.length; i++) {
        if (i > 0) await sleep(tokenDelayMs);
        const delta = i === 0 ? { role: 'assistant', content: tokens[i] } : { content: tokens[i] };
        const payload = {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
      const stopPayload = {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: tokens.length,
          total_tokens: 10 + tokens.length,
        },
      };
      res.write(`data: ${JSON.stringify(stopPayload)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    await sleep(firstTokenDelayMs);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: tokens.join('') },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: tokens.length,
          total_tokens: 10 + tokens.length,
        },
      }),
    );
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  return {
    port,
    baseUrl,
    requestCount: () => requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

const fmtMs = (n) => `${n.toFixed(1)}ms`;
const fmtDeltaMs = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}ms`;

export function formatReport(report) {
  const lines = [
    `Direct-API benchmark (#929) — mode=${report.mode} vendor=${report.vendor} model=${report.model} runs=${report.runs}`,
    '',
    `${'Leg'.padEnd(24)} ${'TTFT med'.padStart(10)} ${'TTFT p95'.padStart(10)} ${'Total med'.padStart(11)} ${'Total p95'.padStart(11)}`,
    '-'.repeat(70),
  ];

  const entries = [
    ['raw API', report.legs.raw],
    ['cold agent exec', report.legs.coldExec],
    ['persistent agent serve', report.legs.persistentServe],
  ];

  for (const [label, leg] of entries) {
    if (!leg || leg.status === 'skipped') {
      lines.push(`${label.padEnd(24)} skipped: ${leg?.reason ?? 'unavailable'}`);
      continue;
    }
    const { ttftMs, totalMs } = leg.summary;
    lines.push(
      `${label.padEnd(24)} ${fmtMs(ttftMs.median).padStart(10)} ${fmtMs(ttftMs.p95).padStart(10)} ${fmtMs(totalMs.median).padStart(11)} ${fmtMs(totalMs.p95).padStart(11)}`,
    );
  }

  const rawMed = report.legs.raw?.summary?.totalMs?.median;
  const coldMed = report.legs.coldExec?.summary?.totalMs?.median;
  const serveMed = report.legs.persistentServe?.summary?.totalMs?.median;
  if (rawMed !== undefined && (coldMed !== undefined || serveMed !== undefined)) {
    lines.push('');
    if (coldMed !== undefined) {
      lines.push(`Overhead vs raw API (median total): cold exec ${fmtDeltaMs(coldMed - rawMed)}`);
    }
    if (serveMed !== undefined) {
      lines.push(
        `Overhead vs raw API (median total): persistent serve ${fmtDeltaMs(serveMed - rawMed)}`,
      );
    }
  }
  return lines.join('\n');
}
